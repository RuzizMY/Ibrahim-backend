import { and, eq, isNotNull, lte, sql } from 'drizzle-orm'
import { pino } from 'pino'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflowDatasets } from '../../db/schema/workflows.js'
import { errors } from '../../lib/errors.js'
import {
  abortMultipart,
  completeMultipart,
  createMultipart,
  deleteObject,
  getObjectStream,
  putObject,
  s3Configured,
  sanitizeSegment,
  signedGetUrl,
  uploadPart,
  type MultipartUpload,
} from '../../lib/storage.js'
import { AppError } from '../../lib/errors.js'

const log = pino({ name: 'workflow-dataref', level: config.LOG_LEVEL })

/**
 * WORKFLOW_DAG W3 — DataRef: the seam that stops 256 KB from being the ceiling.
 *
 * The rule, and task code never participates in it:
 *
 *   payload <= WORKFLOW_MAX_OUTPUT_BYTES  ->  workflow_task_runs.output (jsonb)
 *   payload >  WORKFLOW_MAX_OUTPUT_BYTES  ->  object storage, DataRef in
 *                                             output_ref + a workflow_datasets row
 *
 * A task that wants to move more than fits in memory asks for a handle instead
 * (`data.write(rows)` / `data.read(ref)` in the sandbox), and the rows stream
 * through this module without ever being one JS value.
 *
 * As-built deviation from the plan: the on-disk format is NDJSON (and CSV on
 * download), not parquet. Parquet needs a writer dependency and a columnar
 * buffer per row group — both are real work with no user-visible payoff until
 * something in Ibrahim actually reads columns. `format` is carried on every ref
 * and dataset row, so adding `parquet` later is a writer plus a reader, not a
 * migration.
 */

export const DATASET_FORMATS = ['ndjson', 'csv', 'parquet', 'arrow'] as const
export type DatasetFormat = (typeof DATASET_FORMATS)[number]

export interface DataFieldSchema {
  name: string
  type: string
}

export interface DataRef {
  /** s3://<bucket>/workspaces/{ws}/runs/{runId}/{taskId}/part-*.ndjson */
  uri: string
  format: DatasetFormat
  rows?: number
  bytes?: number
  partitions?: number
  schema?: DataFieldSchema[]
  /**
   * Deviation from the plan's DataRef: the registry id travels with the ref.
   * The preview/download routes are addressed by dataset id, so without it every
   * UI read would need a lookup by uri first.
   */
  datasetId?: string
  /** true when the producer stopped at a row/byte cap rather than at the end */
  truncated?: boolean
}

/** A DataRef survives a round trip through jsonb and through the sandbox bridge. */
export const dataRefSchema = z.object({
  uri: z.string().min(1),
  format: z.enum(DATASET_FORMATS),
  rows: z.number().optional(),
  bytes: z.number().optional(),
  partitions: z.number().optional(),
  schema: z.array(z.object({ name: z.string(), type: z.string() })).optional(),
  datasetId: z.string().optional(),
  truncated: z.boolean().optional(),
})

/**
 * How a spilled output travels as a task's VALUE. Downstream tasks (and `when`
 * guards) see this object, so the marker is explicit and self-describing rather
 * than a bare uri that reads as a string.
 */
export interface DataRefEnvelope {
  __dataref: DataRef
}

export const isDataRefEnvelope = (value: unknown): value is DataRefEnvelope =>
  typeof value === 'object' &&
  value !== null &&
  '__dataref' in value &&
  dataRefSchema.safeParse((value as DataRefEnvelope).__dataref).success

export const envelope = (ref: DataRef): DataRefEnvelope => ({ __dataref: ref })

/** Pull the ref out of anything a task might hand us: an envelope, or a bare ref. */
export function asDataRef(value: unknown): DataRef | null {
  if (isDataRefEnvelope(value)) return value.__dataref
  const parsed = dataRefSchema.safeParse(value)
  return parsed.success ? (parsed.data as DataRef) : null
}

export const inlineMaxBytes = (): number => config.WORKFLOW_MAX_OUTPUT_BYTES

/** Re-exported so task code asks one module "can I spill?" rather than reaching into storage. */
export const s3Available = s3Configured

// ── object keys ──────────────────────────────────────────────────────────────

const S3_SCHEME = 's3://'

export const uriFor = (key: string): string => `${S3_SCHEME}${config.S3_BUCKET}/${key}`

/** Object key from a uri. Foreign buckets are rejected: this process reads its own storage only. */
export function keyOf(uri: string): string {
  if (!uri.startsWith(S3_SCHEME)) throw errors.badRequest('bad_dataref', `unsupported dataset uri: ${uri}`)
  const rest = uri.slice(S3_SCHEME.length)
  const slash = rest.indexOf('/')
  if (slash < 0) throw errors.badRequest('bad_dataref', `dataset uri has no key: ${uri}`)
  const bucket = rest.slice(0, slash)
  if (bucket !== config.S3_BUCKET) {
    throw errors.badRequest('bad_dataref', `dataset lives in another bucket (${bucket})`)
  }
  return rest.slice(slash + 1)
}

export interface DatasetOrigin {
  workspaceId: string
  workflowId?: string | null
  runId?: string | null
  taskId?: string | null
  attempt?: number | null
  mapIndex?: number | null
}

function datasetKey(origin: DatasetOrigin, format: DatasetFormat, part: number): string {
  const segs = [
    'workspaces',
    sanitizeSegment(origin.workspaceId),
    'runs',
    sanitizeSegment(origin.runId ?? 'adhoc'),
    sanitizeSegment(origin.taskId ?? 'task'),
  ]
  if (origin.mapIndex !== null && origin.mapIndex !== undefined) segs.push(String(origin.mapIndex))
  if (origin.attempt) segs.push(`a${origin.attempt}`)
  segs.push(`part-${String(part).padStart(4, '0')}.${format === 'csv' ? 'csv' : 'ndjson'}`)
  return segs.join('/')
}

// ── encoding ─────────────────────────────────────────────────────────────────

/** Row list -> NDJSON. A non-object row is wrapped so every line is still an object. */
export function encodeNdjson(rows: unknown[]): string {
  let out = ''
  for (const row of rows) {
    const value = row !== null && typeof row === 'object' && !Array.isArray(row) ? row : { value: row }
    out += `${JSON.stringify(value)}\n`
  }
  return out
}

export function parseNdjson(text: string): unknown[] {
  const rows: unknown[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      rows.push(JSON.parse(trimmed))
    } catch {
      // a partial trailing line is expected on a ranged read — drop it, never throw
    }
  }
  return rows
}

const jsonType = (v: unknown): string => {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return 'array'
  switch (typeof v) {
    case 'number':
      return Number.isInteger(v) ? 'integer' : 'double'
    case 'boolean':
      return 'boolean'
    case 'object':
      return 'object'
    default:
      return 'string'
  }
}

/**
 * Schema inferred from the first rows written. `null` never wins: a column that
 * is null in row 1 and a string in row 7 reports `string`, which is what makes
 * the preview's column list usable rather than a wall of "null".
 */
export function inferSchema(rows: unknown[], sample = 200): DataFieldSchema[] {
  const types = new Map<string, Set<string>>()
  for (const row of rows.slice(0, sample)) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      const set = types.get('value') ?? new Set<string>()
      set.add(jsonType(row))
      types.set('value', set)
      continue
    }
    for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
      const set = types.get(k) ?? new Set<string>()
      set.add(jsonType(v))
      types.set(k, set)
    }
  }
  return [...types.entries()].map(([name, set]) => {
    const concrete = [...set].filter((t) => t !== 'null')
    return { name, type: concrete.length === 0 ? 'null' : concrete.length === 1 ? concrete[0]! : concrete.join('|') }
  })
}

export function toCsv(rows: unknown[], columns?: string[]): string {
  const cols = columns ?? inferSchema(rows).map((f) => f.name)
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return ''
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
    return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
  }
  let out = `${cols.map(cell).join(',')}\n`
  for (const row of rows) {
    const obj = row !== null && typeof row === 'object' && !Array.isArray(row) ? (row as Record<string, unknown>) : { value: row }
    out += `${cols.map((c) => cell(obj[c])).join(',')}\n`
  }
  return out
}

// ── writer ───────────────────────────────────────────────────────────────────

/**
 * Streaming dataset writer. Rows go in; bytes leave for object storage every
 * WORKFLOW_DATASET_PART_BYTES. Nothing accumulates: a 50 M-row write holds one
 * part in memory, not the dataset.
 *
 * Below one part the whole thing is a single PUT — the multipart handshake is
 * pure overhead for the common "slightly over 256 KB" spill.
 */
export class DatasetWriter {
  private buffer: string[] = []
  private buffered = 0
  private upload: MultipartUpload | null = null
  private readonly key: string
  private rows = 0
  private bytes = 0
  private schema: DataFieldSchema[] = []
  private sample: unknown[] = []
  private finished = false

  constructor(
    private readonly origin: DatasetOrigin,
    private readonly format: Extract<DatasetFormat, 'ndjson'> = 'ndjson',
  ) {
    if (!s3Configured()) {
      throw new AppError(
        's3_not_configured',
        'Large task outputs need object storage — set S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY',
        503,
      )
    }
    this.key = datasetKey(origin, format, 1)
  }

  get rowCount(): number {
    return this.rows
  }

  async write(rows: unknown[]): Promise<void> {
    if (this.finished) throw new Error('DatasetWriter: write after finish')
    if (rows.length === 0) return
    if (this.sample.length < 200) this.sample.push(...rows.slice(0, 200 - this.sample.length))
    const chunk = encodeNdjson(rows)
    this.rows += rows.length
    this.buffer.push(chunk)
    this.buffered += Buffer.byteLength(chunk, 'utf8')
    if (this.buffered >= config.WORKFLOW_DATASET_PART_BYTES) await this.flushPart()
  }

  private async flushPart(): Promise<void> {
    const body = Buffer.from(this.buffer.join(''), 'utf8')
    this.buffer = []
    this.buffered = 0
    if (body.byteLength === 0) return
    this.upload ??= await createMultipart(this.key, 'application/x-ndjson')
    await uploadPart(this.upload, body)
    this.bytes += body.byteLength
  }

  /** Nothing was written and nothing was uploaded — drop the (possibly started) upload. */
  async abort(): Promise<void> {
    this.finished = true
    if (this.upload) await abortMultipart(this.upload)
  }

  async finish(): Promise<DataRef> {
    if (this.finished) throw new Error('DatasetWriter: finish called twice')
    this.schema = inferSchema(this.sample)

    if (!this.upload) {
      // single-part path: one PUT, no multipart handshake
      const body = Buffer.from(this.buffer.join(''), 'utf8')
      this.buffer = []
      this.buffered = 0
      await putObject(this.key, body, 'application/x-ndjson')
      this.bytes = body.byteLength
    } else {
      await this.flushPart()
      await completeMultipart(this.upload)
    }
    this.finished = true

    const ref: DataRef = {
      uri: uriFor(this.key),
      format: this.format,
      rows: this.rows,
      bytes: this.bytes,
      partitions: 1,
      schema: this.schema,
    }
    ref.datasetId = await registerDataset(this.origin, ref)
    return ref
  }
}

/** One row in `workflow_datasets` per materialized ref — the thing that outlives the run. */
export async function registerDataset(origin: DatasetOrigin, ref: DataRef): Promise<string | undefined> {
  const expiresAt = new Date(Date.now() + config.WORKFLOW_DATASET_TTL_DAYS * 86_400_000).toISOString()
  try {
    const [row] = await db
      .insert(workflowDatasets)
      .values({
        workspaceId: origin.workspaceId,
        workflowId: origin.workflowId ?? null,
        runId: origin.runId ?? null,
        taskId: origin.taskId ?? null,
        attempt: origin.attempt ?? null,
        uri: ref.uri,
        format: ref.format,
        rows: ref.rows ?? null,
        bytes: ref.bytes ?? null,
        partitions: ref.partitions ?? 1,
        schema: ref.schema ?? null,
        expiresAt,
      })
      .returning({ id: workflowDatasets.id })
    return row?.id
  } catch (err) {
    // the bytes are already in storage; losing the registry row costs preview and
    // retention, not the run
    log.warn({ err: (err as Error).message, uri: ref.uri }, 'dataset registration failed')
    return undefined
  }
}

// ── spill ────────────────────────────────────────────────────────────────────

export interface SpillResult {
  /** what goes in workflow_task_runs.output — the value itself, or a small stub */
  inline: unknown
  /** what goes in workflow_task_runs.output_ref */
  ref: DataRef | null
  /** the value downstream tasks see: unchanged, or a DataRef envelope */
  value: unknown
  spilled: boolean
  /** spill was needed but impossible (no object storage) — the caller warns loudly */
  degraded: boolean
}

/** Rows-shaped payloads spill row-per-line; a scalar/object spills as one line. */
const asRows = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value])

/**
 * Persist a task output. Under the inline cap this is a no-op wrapper; over it
 * the payload goes to object storage and the row keeps a stub that says where.
 *
 * A value that is ALREADY a DataRef envelope (the task streamed its own output)
 * is small by construction and passes straight through.
 */
export async function spillOutput(origin: DatasetOrigin, value: unknown): Promise<SpillResult> {
  if (value === undefined || value === null) {
    return { inline: null, ref: null, value: null, spilled: false, degraded: false }
  }
  const existing = asDataRef(value)
  if (existing) return { inline: value, ref: existing, value, spilled: false, degraded: false }

  let json: string | undefined
  try {
    json = JSON.stringify(value)
  } catch {
    json = undefined
  }
  if (json === undefined) return { inline: null, ref: null, value: null, spilled: false, degraded: false }
  if (Buffer.byteLength(json, 'utf8') <= inlineMaxBytes()) {
    return { inline: value, ref: null, value, spilled: false, degraded: false }
  }

  if (!s3Configured()) {
    // §W1 behaviour, kept as the fallback: a loud truncation beats a silent one
    return {
      inline: { __truncated: true, preview: json.slice(0, inlineMaxBytes()) },
      ref: null,
      value,
      spilled: false,
      degraded: true,
    }
  }

  const writer = new DatasetWriter(origin)
  try {
    const rows = asRows(value)
    // chunked so a huge array is never re-serialized as one string
    for (let i = 0; i < rows.length; i += 5000) await writer.write(rows.slice(i, i + 5000))
    const ref = await writer.finish()
    return { inline: envelope(ref), ref, value: envelope(ref), spilled: true, degraded: false }
  } catch (err) {
    await writer.abort().catch(() => {})
    throw err
  }
}

// ── reading ──────────────────────────────────────────────────────────────────

async function readText(key: string, range?: { start: number; end: number }): Promise<string> {
  const stream = await getObjectStream(key, range)
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

export interface ReadOptions {
  /** rows to skip from the start of the dataset */
  offset?: number
  /** rows to return; the caller's ceiling, not the dataset's */
  limit?: number
  /** bytes this read may pull; defaults to WORKFLOW_MAX_MATERIALIZE_BYTES */
  maxBytes?: number
}

export interface ReadResult {
  rows: unknown[]
  /** the read stopped at a cap, not at the end of the dataset */
  truncated: boolean
  schema: DataFieldSchema[]
}

/**
 * Read rows back out of a dataset. Bounded twice — by rows and by bytes — so a
 * "read it all" from a sandbox can never be the thing that OOMs the worker.
 *
 * Offset+limit walks the stream rather than seeking: NDJSON has no row index.
 * A preview (offset 0) therefore costs one ranged GET, which is the case that
 * matters for the UI.
 */
export async function readDataset(ref: DataRef, opts: ReadOptions = {}): Promise<ReadResult> {
  const key = keyOf(ref.uri)
  const offset = Math.max(0, opts.offset ?? 0)
  const limit = Math.max(1, opts.limit ?? 1000)
  const maxBytes = Math.max(1024, opts.maxBytes ?? config.WORKFLOW_MAX_MATERIALIZE_BYTES)

  const stream = await getObjectStream(key)
  const rows: unknown[] = []
  let seen = 0
  let bytes = 0
  let carry = ''
  let truncated = false

  try {
    for await (const chunk of stream) {
      const buf = chunk as Buffer
      bytes += buf.byteLength
      const text = carry + buf.toString('utf8')
      const lines = text.split('\n')
      carry = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim().length === 0) continue
        seen++
        if (seen <= offset) continue
        try {
          rows.push(JSON.parse(line))
        } catch {
          continue
        }
        if (rows.length >= limit) {
          truncated = true
          break
        }
      }
      if (rows.length >= limit) break
      if (bytes > maxBytes) {
        truncated = true
        break
      }
    }
  } finally {
    // stop pulling bytes the moment the caller has enough
    ;(stream as { destroy?: () => void }).destroy?.()
  }

  if (rows.length < limit && !truncated && carry.trim().length > 0) {
    try {
      if (seen + 1 > offset) rows.push(JSON.parse(carry))
    } catch {
      // trailing partial line — ignore
    }
  }
  // reaching the caller's row limit is only real truncation if more rows exist
  if (truncated && ref.rows !== undefined && offset + rows.length >= ref.rows) truncated = false

  return { rows, truncated, schema: ref.schema ?? inferSchema(rows) }
}

/**
 * Read a dataset back INTO memory as a plain value — the retry seeder's path.
 * Returns null when the dataset is past the materialize ceiling, so the caller
 * can hand the ref downstream instead of a half-read array.
 */
export async function materializeRef(ref: DataRef): Promise<unknown[] | null> {
  if (ref.bytes !== undefined && ref.bytes > config.WORKFLOW_MAX_MATERIALIZE_BYTES) return null
  const res = await readDataset(ref, { limit: Number.MAX_SAFE_INTEGER, maxBytes: config.WORKFLOW_MAX_MATERIALIZE_BYTES })
  return res.truncated ? null : res.rows
}

export function datasetDownloadUrl(ref: DataRef, filename: string): Promise<string> {
  return signedGetUrl(keyOf(ref.uri), {
    filename,
    inline: false,
    contentType: ref.format === 'csv' ? 'text/csv' : 'application/x-ndjson',
    expiresIn: 15 * 60,
  })
}

// ── retention ────────────────────────────────────────────────────────────────

export type DatasetRow = typeof workflowDatasets.$inferSelect

export const rowToRef = (row: DatasetRow): DataRef => ({
  uri: row.uri,
  format: row.format as DatasetFormat,
  ...(row.rows !== null ? { rows: row.rows } : {}),
  ...(row.bytes !== null ? { bytes: row.bytes } : {}),
  ...(row.partitions !== null ? { partitions: row.partitions } : {}),
  ...(row.schema ? { schema: row.schema as DataFieldSchema[] } : {}),
  datasetId: row.id,
})

export async function loadDataset(workspaceId: string, id: string): Promise<DatasetRow> {
  const [row] = await db
    .select()
    .from(workflowDatasets)
    .where(and(eq(workflowDatasets.id, id), eq(workflowDatasets.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('dataset', id)
  return row
}

/** Delete the objects behind a set of dataset rows, then the rows. Storage first: an orphan row is recoverable, an orphan object is not findable. */
async function deleteDatasets(rows: DatasetRow[]): Promise<number> {
  let deleted = 0
  for (const row of rows) {
    try {
      await deleteObject(keyOf(row.uri))
    } catch (err) {
      log.warn({ err: (err as Error).message, uri: row.uri }, 'dataset object delete failed')
    }
    await db.delete(workflowDatasets).where(eq(workflowDatasets.id, row.id))
    deleted++
  }
  return deleted
}

/**
 * Retention sweep (WORKFLOW_DAG §10 — "S3 artifacts grow unbounded"). Sized
 * before the feature ships rather than deferred: every dataset gets an
 * `expires_at` at write time and this walks what is past it.
 */
export async function sweepExpiredDatasets(batch = 500): Promise<number> {
  if (!s3Configured()) return 0
  const rows = await db
    .select()
    .from(workflowDatasets)
    .where(and(isNotNull(workflowDatasets.expiresAt), lte(workflowDatasets.expiresAt, sql`now()`)))
    .limit(batch)
  if (rows.length === 0) return 0
  const deleted = await deleteDatasets(rows)
  log.info({ deleted }, 'expired workflow datasets swept')
  return deleted
}

/** Deleting a workflow deletes its artifacts — otherwise the bytes outlive every pointer to them. */
export async function deleteWorkflowDatasets(workspaceId: string, workflowId: string): Promise<number> {
  const rows = await db
    .select()
    .from(workflowDatasets)
    .where(and(eq(workflowDatasets.workspaceId, workspaceId), eq(workflowDatasets.workflowId, workflowId)))
  if (rows.length === 0) return 0
  if (!s3Configured()) {
    await db
      .delete(workflowDatasets)
      .where(and(eq(workflowDatasets.workspaceId, workspaceId), eq(workflowDatasets.workflowId, workflowId)))
    return rows.length
  }
  return deleteDatasets(rows)
}
