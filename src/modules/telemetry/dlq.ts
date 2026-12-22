import { gunzipSync, gzipSync } from 'node:zlib'
import { ListObjectsV2Command } from '@aws-sdk/client-s3'
import { pino } from 'pino'
import { config } from '../../config.js'
import { deleteObject, getObjectBuffer, putObject, s3, s3Configured, sanitizeSegment } from '../../lib/storage.js'
import type { TelemetrySignal } from './store.js'

/**
 * P1 — the telemetry dead-letter queue.
 *
 * Two kinds of batch land here instead of vanishing:
 *   - `final`    a job that exhausted every retry (ES down for hours, a poison batch);
 *   - `rejected` the documents ES refused one by one inside an otherwise-good bulk call.
 *
 * Each is one gzipped NDJSON object: line 1 is a `{"_dlq": header}` carrying everything
 * a replay needs (signal, stream, workspace, why), every following line one document,
 * exactly as it would have been written. `scripts/telemetry-dlq-replay.ts` re-enqueues
 * them through the normal ingest queue.
 *
 * Writing here is best-effort and LOUD: it runs at the moment something already went
 * wrong, so it must never throw into the caller — but a failure to dead-letter is data
 * loss and is logged at error level, never debug.
 */

const log = pino({ name: 'telemetry-dlq', level: config.LOG_LEVEL })

export type DlqKind = 'final' | 'rejected'

export interface DlqHeader {
  version: 1
  kind: DlqKind
  signal: TelemetrySignal
  workspaceId: string
  /** O3b tier stream; absent for the default stream */
  stream?: string
  jobId: string
  attemptsMade: number
  enqueuedAt?: string
  failedAt: string
  error: string
  count: number
  /** per-document errors for `rejected`, aligned with the document lines (may be shorter) */
  errors?: string[]
}

export interface DlqEntry {
  header: DlqHeader
  docs: unknown[]
}

const day = (iso: string): string => iso.slice(0, 10)

/** `<prefix>/<signal>/<yyyy-mm-dd>/<workspace>/<jobId>-<ts>[-rejected].ndjson.gz` */
export function dlqKey(h: Pick<DlqHeader, 'signal' | 'workspaceId' | 'jobId' | 'failedAt' | 'kind'>): string {
  const ts = Date.parse(h.failedAt) || Date.now()
  const suffix = h.kind === 'rejected' ? '-rejected' : ''
  return [
    config.TELEMETRY_DLQ_PREFIX,
    sanitizeSegment(h.signal),
    day(h.failedAt),
    sanitizeSegment(h.workspaceId || 'unknown'),
    `${sanitizeSegment(h.jobId || 'nojob')}-${ts}${suffix}.ndjson.gz`,
  ].join('/')
}

export function encodeDlq(entry: DlqEntry): Buffer {
  const lines = [JSON.stringify({ _dlq: entry.header }), ...entry.docs.map((d) => JSON.stringify(d))]
  return gzipSync(Buffer.from(lines.join('\n') + '\n'))
}

export function decodeDlq(body: Buffer): DlqEntry {
  const text = gunzipSync(body).toString('utf8')
  const lines = text.split('\n').filter((l) => l.length > 0)
  const first = lines.shift()
  const header = first ? (JSON.parse(first) as { _dlq?: DlqHeader })._dlq : undefined
  if (!header || !header.signal || !header.workspaceId) throw new Error('not a telemetry DLQ object (missing header)')
  return { header, docs: lines.map((l) => JSON.parse(l) as unknown) }
}

/**
 * Persist a dead-lettered batch. Returns the object key, or null when it could not be
 * written — in which case the batch is lost unless the failed job is still in Redis,
 * and the error log says so.
 */
export async function writeDlq(entry: DlqEntry): Promise<string | null> {
  const { header } = entry
  const ctx = {
    kind: header.kind,
    signal: header.signal,
    workspaceId: header.workspaceId,
    jobId: header.jobId,
    count: header.count,
    error: header.error,
  }
  if (entry.docs.length === 0) return null
  if (!s3Configured()) {
    log.error(ctx, 'telemetry DLQ: S3 is not configured — dead-lettered documents are NOT persisted')
    return null
  }
  const key = dlqKey(header)
  try {
    await putObject(key, encodeDlq(entry), 'application/x-ndjson+gzip')
    log.warn({ ...ctx, key }, 'telemetry batch dead-lettered to object storage')
    return key
  } catch (err) {
    log.error({ ...ctx, key, err: (err as Error).message }, 'telemetry DLQ write FAILED — documents lost')
    return null
  }
}

// ---- replay ------------------------------------------------------------------------------

/** Every DLQ object key under `prefix` (relative to TELEMETRY_DLQ_PREFIX when not absolute). */
export async function listDlqObjects(prefix = '', limit = Infinity): Promise<string[]> {
  const full = prefix.startsWith(config.TELEMETRY_DLQ_PREFIX)
    ? prefix
    : `${config.TELEMETRY_DLQ_PREFIX}/${prefix.replace(/^\/+/, '')}`
  const out: string[] = []
  let token: string | undefined
  do {
    const res = await s3().send(
      new ListObjectsV2Command({ Bucket: config.S3_BUCKET, Prefix: full, ContinuationToken: token }),
    )
    for (const o of res.Contents ?? []) {
      if (o.Key?.endsWith('.ndjson.gz')) out.push(o.Key)
      if (out.length >= limit) return out
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (token)
  return out
}

/** where a replayed object is moved to, unless the caller deletes it */
export const replayedKey = (key: string): string =>
  key.replace(new RegExp(`^${config.TELEMETRY_DLQ_PREFIX}/`), `${config.TELEMETRY_DLQ_PREFIX}-replayed/`)

export type Enqueue = (workspaceId: string, signal: TelemetrySignal, docs: never[], stream?: string) => Promise<number>

/**
 * Re-enqueue one DLQ object, then move it to `<prefix>-replayed/` (or delete it).
 * The object is only removed after the enqueue succeeded, so a crash mid-replay
 * re-delivers rather than drops (ES `create` of a duplicate is the cheap side).
 */
export async function replayDlqObject(
  key: string,
  enqueue: Enqueue,
  opts: { remove?: 'move' | 'delete'; dryRun?: boolean } = {},
): Promise<{ key: string; docs: number; header: DlqHeader }> {
  const body = await getObjectBuffer(key, 512 * 1024 * 1024)
  if (!body) throw new Error(`${key}: not found`)
  const { header, docs } = decodeDlq(body)
  if (opts.dryRun) return { key, docs: docs.length, header }
  await enqueue(header.workspaceId, header.signal, docs as never[], header.stream)
  if ((opts.remove ?? 'move') === 'move') await putObject(replayedKey(key), body, 'application/x-ndjson+gzip')
  await deleteObject(key)
  return { key, docs: docs.length, header }
}
