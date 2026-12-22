import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { datasets } from '../../db/schema/dashboards.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import { loadSource } from '../data-sources/service.js'
import { SQL_SOURCE_TYPES, sqlDialectOf } from '../data-sources/registry.js'
import type { EsSearchRequest } from '../query-proxy/es.js'
import { queryProxy } from '../query-proxy/service.js'
import { MAX_ROWS_CAP } from '../query-proxy/sql.js'
import { writeAudit } from '../../lib/audit.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { DOCUMENT_SOURCE_TYPES, deriveDocumentFields, readDocumentRows } from './documents.js'
import { parseObjectUri } from './objects.js'
import { applyTimeRange, loadFileRows } from './source.js'
import { loadUpload } from './uploads.js'
import { interpolateEs, interpolateSql, normalizeVariables, type Variables } from './interpolate.js'
import type { DataTimeRange, DatasetCache, DatasetField, DatasetSource } from './schemas.js'

/**
 * Datasets (§10.1–10.2) — saved queries producing tabular data. Execution goes
 * through queryProxy so RBAC, pooling, SSRF and error mapping are inherited;
 * runs are cached in Redis keyed by (dataset, variables) when the dataset opts
 * into caching.
 */

export type DatasetRow = typeof datasets.$inferSelect

/** Source kinds a dataset/custom viz query can run against (§10.2). */
export const TABULAR_SOURCE_TYPES = [...SQL_SOURCE_TYPES, 'elasticsearch', ...DOCUMENT_SOURCE_TYPES]

export const PREVIEW_MAX_ROWS = 100

export async function loadDataset(workspaceId: string, id: string): Promise<DatasetRow> {
  const [row] = await db
    .select()
    .from(datasets)
    .where(and(eq(datasets.id, id), eq(datasets.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('dataset', id)
  return row
}

export interface TabularResult {
  fields: DatasetField[]
  rows: Array<Record<string, unknown>>
  elapsedMs: number
}

const SQL_METRIC_TYPES = new Set([
  'int2', 'int4', 'int8', 'float4', 'float8', 'numeric', 'decimal', 'double',
  'tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'float', 'year', 'bit',
])

const deriveField = (key: string, metric: boolean): DatasetField => ({
  key,
  label: key,
  kind: metric ? 'metric' : 'dimension',
})

interface RunOptions {
  maxRows?: number
  timeRange?: DataTimeRange
}

/** ES dataset queries are stored as a JSON search request: { index, query?, size?, sort? }. */
export function parseEsDatasetQuery(query: string): EsSearchRequest {
  let parsed: unknown
  try {
    parsed = JSON.parse(query)
  } catch {
    throw errors.badRequest('invalid_query', 'query must be a JSON object { index, query? } for elasticsearch sources')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as { index?: unknown }).index !== 'string') {
    throw errors.badRequest('invalid_query', 'query must be a JSON object with a string "index" for elasticsearch sources')
  }
  return parsed as unknown as EsSearchRequest
}

interface EsHitsResponse {
  took?: number
  hits?: { hits?: Array<{ _id: string; _source?: unknown }> }
}

/**
 * Run one query against a source and normalize to tabular { fields, rows }.
 * Shared by dataset run, builder preview, custom-query visualizations and
 * dashboard variable queries.
 */
export async function runTabularQuery(
  workspaceId: string,
  sourceId: string,
  query: string,
  variables: Record<string, unknown>,
  opts: RunOptions = {},
): Promise<TabularResult> {
  const source = await loadSource(workspaceId, sourceId)
  const vars = normalizeVariables(variables as Variables)

  const dialect = sqlDialectOf(source.type)
  if (dialect) {
    const bound = interpolateSql(query, vars, dialect)
    const res = await queryProxy.sql.execute(workspaceId, sourceId, {
      query: bound.query,
      params: bound.params,
      maxRows: opts.maxRows,
    })
    return {
      fields: res.columns.map((c) => deriveField(c.name, SQL_METRIC_TYPES.has(c.type))),
      rows: res.rows.map((row) => Object.fromEntries(res.columns.map((c, i) => [c.name, row[i]]))),
      elapsedMs: res.elapsedMs,
    }
  }

  if (source.type === 'elasticsearch') {
    const started = Date.now()
    const req = interpolateEs(parseEsDatasetQuery(query), vars) as EsSearchRequest
    if (opts.timeRange) req.timeRange = opts.timeRange
    if (opts.maxRows !== undefined) req.size = Math.min(req.size ?? opts.maxRows, opts.maxRows)
    const res = (await queryProxy.es.search(workspaceId, sourceId, req)) as EsHitsResponse
    const hits = res.hits?.hits ?? []
    const rows = hits.map((hit) => {
      const source = hit._source
      return source !== null && typeof source === 'object' && !Array.isArray(source)
        ? { _id: hit._id, ...(source as Record<string, unknown>) }
        : { _id: hit._id, value: source }
    })
    const first = rows[0] ?? {}
    return {
      fields: Object.entries(first).map(([key, value]) => deriveField(key, typeof value === 'number')),
      rows,
      elapsedMs: res.took ?? Date.now() - started,
    }
  }

  if (DOCUMENT_SOURCE_TYPES.includes(source.type)) {
    // The proxy's own ceiling, as the SQL branch above gets from `execute`.
    // The broker reads these sources with its larger one (`analytics/federate.ts`).
    const read = await readDocumentRows(workspaceId, source, query, vars, { maxRows: opts.maxRows ?? MAX_ROWS_CAP })
    const fields = deriveDocumentFields(read.rows)
    // Neither source takes a range the way Elasticsearch does, so it is applied
    // over the rows, as it is for a file — never dropped.
    const data = opts.timeRange ? applyTimeRange({ fields, rows: read.rows }, opts.timeRange) : { fields, rows: read.rows }
    return { fields, rows: data.rows, elapsedMs: read.elapsedMs }
  }

  throw errors.badRequest('wrong_source_type', `Datasets require a ${TABULAR_SOURCE_TYPES.join(', ')} source`)
}

/**
 * PLAN_12 D0.2 — a row's source object, whatever era it was written in.
 *
 * `datasets.source` is null on every row created before the column existed, and
 * that reads as the connection it always was. No backfill: the projection is
 * exact, so a migration would only be a chance to get it wrong.
 */
export function datasetSourceOf(row: Pick<DatasetRow, 'sourceId' | 'query' | 'source'>): DatasetSource {
  const stored = row.source as DatasetSource | null
  if (stored) return stored
  if (!row.sourceId) {
    throw errors.internal('dataset has neither a source object nor a data source')
  }
  return { kind: 'connection', sourceId: row.sourceId, query: row.query }
}

/**
 * Run any dataset source and normalize to tabular `{ fields, rows }`.
 *
 * A connection source goes through `runTabularQuery` — `query-proxy`, RBAC,
 * pooling, SSRF, the lot. A file or object-storage source is read and parsed
 * here instead, because there is no database underneath it to ask.
 */
export async function runDatasetSource(
  workspaceId: string,
  source: DatasetSource,
  variables: Record<string, unknown>,
  opts: RunOptions = {},
): Promise<TabularResult> {
  if (source.kind === 'connection') {
    return runTabularQuery(workspaceId, source.sourceId, source.query, variables, opts)
  }
  const started = Date.now()
  const loaded = await loadFileRows(workspaceId, source)
  // A connection source has the range applied by the database; a file has no
  // database, so it is applied over the rows here rather than dropped — a range
  // silently ignored would answer a different question from the one asked.
  const data = opts.timeRange ? applyTimeRange(loaded, opts.timeRange) : loaded
  const rows = opts.maxRows === undefined ? data.rows : data.rows.slice(0, opts.maxRows)
  return { fields: data.fields, rows, elapsedMs: Date.now() - started }
}

export interface DatasetRunResult extends TabularResult {
  fromCache: boolean
}

/** Cache key hashes the query content + variables + time range, so editing the
 * query rotates the key and never serves stale rows (updatedAt would rotate on
 * every refreshedAt write, defeating the cache). */
function cacheKey(dataset: DatasetRow, variables: Variables, timeRange?: DataTimeRange): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify({
        source: datasetSourceOf(dataset),
        variables: Object.fromEntries(Object.entries(variables).sort(([a], [b]) => a.localeCompare(b))),
        timeRange: timeRange ?? null,
      }),
    )
    .digest('hex')
  return `dataset:${dataset.workspaceId}:${dataset.id}:${hash}`
}

/** §10.2 dataset run — Redis-cached when the dataset declares { ttlSeconds }. */
export async function runDataset(
  redis: Redis,
  workspaceId: string,
  dataset: DatasetRow,
  variables: Record<string, unknown>,
  opts: { timeRange?: DataTimeRange } = {},
): Promise<DatasetRunResult> {
  const cache = dataset.cache as { ttlSeconds: number } | null
  const vars = normalizeVariables(variables as Variables)
  const key = cache ? cacheKey(dataset, vars, opts.timeRange) : null

  if (key) {
    const cached = await redis.get(key).catch(() => null)
    if (cached) return { ...(JSON.parse(cached) as TabularResult), fromCache: true }
  }

  const result = await runDatasetSource(workspaceId, datasetSourceOf(dataset), vars, {
    timeRange: opts.timeRange,
  })
  const declared = dataset.fields as DatasetField[]
  const out: TabularResult = { ...result, fields: declared.length > 0 ? declared : result.fields }

  if (key && cache) await redis.set(key, JSON.stringify(out), 'EX', cache.ttlSeconds).catch(() => {})
  await db
    .update(datasets)
    .set({ refreshedAt: new Date().toISOString() })
    .where(eq(datasets.id, dataset.id))
    .catch(() => {})

  return { ...out, fromCache: false }
}

/** Referential validation: the source must exist in the workspace and be a tabular kind. */
async function validateSourceRef(workspaceId: string, sourceId: string): Promise<void> {
  const source = await loadSource(workspaceId, sourceId)
  if (!TABULAR_SOURCE_TYPES.includes(source.type)) {
    throw errors.badRequest('wrong_source_type', `Datasets require a ${TABULAR_SOURCE_TYPES.join(' or ')} source`)
  }
}

/**
 * Referential validation per kind. A file must name an upload IN THIS
 * workspace — the ref is a row id, so without this check one workspace could
 * read another's file by guessing one. An object URI is parsed now rather than
 * at the first query, so a typo is a save-time error.
 */
export async function validateSource(workspaceId: string, source: DatasetSource): Promise<void> {
  if (source.kind === 'connection') return validateSourceRef(workspaceId, source.sourceId)
  if (source.kind === 'file') {
    await loadUpload(workspaceId, source.uploadRef)
    return
  }
  if (source.kind === 'google_drive') {
    // Same reasoning as the upload ref: the connector is named by id, so
    // without a workspace-scoped load one workspace could read through
    // another's Google credential by guessing one.
    const connector = await loadSource(workspaceId, source.connectorId)
    if (connector.type !== 'google_drive') {
      throw errors.badRequest('wrong_source_type', `"${connector.name}" is a ${connector.type} connector, not Google Drive`)
    }
    return
  }
  parseObjectUri(source.uri, source.provider)
}

/**
 * What the row stores. `source_id` and `query` stay populated for a connection,
 * so every reader written before D0.2 — the data-source delete guard, the SQL
 * compiler's subquery — keeps working unchanged; a file dataset has no
 * connection, so they hold null and the human-readable name of the file.
 */
export function sourceColumns(source: DatasetSource): { sourceId: string | null; query: string; source: DatasetSource } {
  if (source.kind === 'connection') return { sourceId: source.sourceId, query: source.query, source }
  return { sourceId: null, query: sourceLabel(source), source }
}

/** The human-readable name of a sourceless dataset — what `query` holds on those rows. */
function sourceLabel(source: DatasetSource): string {
  if (source.kind === 'file') return source.filename
  if (source.kind === 'google_drive') return source.fileName
  if (source.kind === 'object_storage') return source.uri
  return source.query
}

/**
 * Who is creating a dataset, for a caller outside the request lifecycle (the
 * assistant's approved `createDataset`). The role is re-read, never passed in.
 */
export interface DatasetActor {
  workspaceId: string
  userId: string
  ip?: string
}

/**
 * The one place a dataset row is created. The HTTP route and the assistant's
 * approved action both come through here, so the source check, the role gate and
 * the audit row cannot hold for one caller and be skipped for the other.
 */
export async function createDataset(
  actor: DatasetActor,
  input: { label: string; source: DatasetSource; fields: DatasetField[]; cache: DatasetCache | null },
): Promise<DatasetRow> {
  await requireMemberRole(actor.workspaceId, actor.userId, 'editor')
  await validateSource(actor.workspaceId, input.source)
  const [row] = await db
    .insert(datasets)
    .values({
      label: input.label,
      fields: input.fields,
      cache: input.cache,
      ...sourceColumns(input.source),
      workspaceId: actor.workspaceId,
      createdBy: actor.userId,
    })
    .returning()
  if (!row) throw errors.internal('dataset insert failed')
  await writeAudit({
    workspaceId: actor.workspaceId,
    actorId: actor.userId,
    action: 'dataset.create',
    resourceType: 'dataset',
    resourceId: row.id,
    metadata: { label: row.label },
    ip: actor.ip,
  })
  return row
}

// §5.2 DELETE guard: a data source cannot be deleted while a dataset references
// it. Module-level so it registers exactly once per process.
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({ id: datasets.id, label: datasets.label })
    .from(datasets)
    .where(and(eq(datasets.workspaceId, workspaceId), eq(datasets.sourceId, sourceId)))
  return rows.map((r) => ({ type: 'dataset', id: r.id, name: r.label }))
})
