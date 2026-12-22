import { gunzipSync, gzipSync } from 'node:zlib'
import { ListObjectsV2Command } from '@aws-sdk/client-s3'
import { pino } from 'pino'
import { config } from '../../config.js'
import { deleteObject, getObjectBuffer, putObject, s3, s3Configured, sanitizeSegment } from '../../lib/storage.js'
import type { Signal } from '../types.js'

/**
 * docs/CLICKHOUSE.md §6.4 — the "ClickHouse lag" dead-letter queue. During `dual` write
 * Elasticsearch is the source of truth, so a ClickHouse failure must not fail the job — but the
 * batch it failed is exactly what ClickHouse is now missing. It lands here, and the sweep
 * (`replayClickHouseLag`) writes it into ClickHouse ONLY: ES already has it.
 *
 * Same layout as the ingest DLQ (`telemetry/dlq.ts`: gzipped NDJSON, a `{"_lag": header}` first
 * line) under its own sibling prefix, `<TELEMETRY_DLQ_PREFIX>-clickhouse-lag/`, so the ingest DLQ's
 * replay script — which would re-enqueue through ES too — never picks one up.
 *
 *   `failed`    the whole ClickHouse insert failed (node down, timeout) — replayed by the sweep
 *   `rejected`  rows ClickHouse refused one by one that ES accepted — kept for a human, since
 *               writing the same row again fails the same way
 */

const log = pino({ name: 'telemetry-clickhouse-lag', level: config.LOG_LEVEL })

export type LagKind = 'failed' | 'rejected'

export interface LagHeader {
  version: 1
  kind: LagKind
  signal: Signal
  workspaceId: string
  stream?: string
  /** the insert's dedup token: a replay that lands twice is still one copy */
  dedupToken?: string
  failedAt: string
  error: string
  count: number
  errors?: string[]
}

export const lagPrefix = (): string => `${config.TELEMETRY_DLQ_PREFIX}-clickhouse-lag`

export function lagKey(h: Pick<LagHeader, 'kind' | 'signal' | 'workspaceId' | 'failedAt' | 'dedupToken'>): string {
  const ts = Date.parse(h.failedAt) || Date.now()
  const name = `${sanitizeSegment(h.dedupToken?.slice(0, 40) || 'batch')}-${ts}${h.kind === 'rejected' ? '-rejected' : ''}.ndjson.gz`
  return [lagPrefix(), h.signal, h.failedAt.slice(0, 10), sanitizeSegment(h.workspaceId || 'unknown'), name].join('/')
}

export function encodeLag(header: LagHeader, docs: unknown[]): Buffer {
  return gzipSync(Buffer.from([JSON.stringify({ _lag: header }), ...docs.map((d) => JSON.stringify(d))].join('\n') + '\n'))
}

export function decodeLag(body: Buffer): { header: LagHeader; docs: Array<Record<string, unknown>> } {
  const lines = gunzipSync(body).toString('utf8').split('\n').filter(Boolean)
  const header = lines.length ? (JSON.parse(lines.shift()!) as { _lag?: LagHeader })._lag : undefined
  if (!header?.signal) throw new Error('not a ClickHouse lag object (missing header)')
  return { header, docs: lines.map((l) => JSON.parse(l) as Record<string, unknown>) }
}

/** Best-effort and loud, like the ingest DLQ: never throws, but a lost batch is an error log. */
export async function writeLag(header: LagHeader, docs: unknown[]): Promise<string | null> {
  if (docs.length === 0) return null
  const ctx = { kind: header.kind, signal: header.signal, workspaceId: header.workspaceId, count: header.count, error: header.error }
  if (!s3Configured()) {
    log.error(ctx, 'ClickHouse lag DLQ: S3 is not configured — ClickHouse is now missing this batch')
    return null
  }
  const key = lagKey(header)
  try {
    await putObject(key, encodeLag(header, docs), 'application/x-ndjson+gzip')
    log.warn({ ...ctx, key }, 'dual write: batch parked for ClickHouse replay')
    return key
  } catch (err) {
    log.error({ ...ctx, key, err: (err as Error).message }, 'ClickHouse lag DLQ write FAILED — ClickHouse is missing this batch')
    return null
  }
}

async function listLag(limit: number): Promise<string[]> {
  const out: string[] = []
  let token: string | undefined
  do {
    const res = await s3().send(new ListObjectsV2Command({ Bucket: config.S3_BUCKET, Prefix: `${lagPrefix()}/`, ContinuationToken: token }))
    for (const o of res.Contents ?? []) {
      // rejected rows would only fail again — they wait for a person
      if (o.Key?.endsWith('.ndjson.gz') && !o.Key.endsWith('-rejected.ndjson.gz')) out.push(o.Key)
      if (out.length >= limit) return out
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (token)
  return out
}

export type LagWrite = (
  signal: Signal,
  docs: Array<Record<string, unknown>>,
  opts: { stream?: string; dedupToken?: string },
) => Promise<{ failed: number; rejected?: Array<{ doc: Record<string, unknown>; error: string }> }>

/**
 * The sweep. Each parked batch is written to ClickHouse with its ORIGINAL dedup token, then
 * deleted; a crash between the two re-delivers and the token makes the second insert a no-op.
 * Rows ClickHouse now refuses one by one are re-parked as `rejected`. Stops at the first batch
 * that fails whole: the node is still down, and hammering it helps nobody.
 */
export async function replayClickHouseLag(write: LagWrite, opts: { limit?: number } = {}): Promise<{ replayed: number; docs: number; stopped?: string }> {
  if (!s3Configured()) return { replayed: 0, docs: 0 }
  let replayed = 0
  let docCount = 0
  for (const key of await listLag(opts.limit ?? 100)) {
    const body = await getObjectBuffer(key, 512 * 1024 * 1024)
    if (!body) continue
    const { header, docs } = decodeLag(body)
    try {
      const res = await write(header.signal, docs, { stream: header.stream, dedupToken: header.dedupToken })
      if (res.rejected?.length) {
        await writeLag(
          { ...header, kind: 'rejected', failedAt: new Date().toISOString(), count: res.rejected.length, errors: res.rejected.map((r) => r.error) },
          res.rejected.map((r) => r.doc),
        )
      }
    } catch (err) {
      return { replayed, docs: docCount, stopped: (err as Error).message }
    }
    await deleteObject(key)
    replayed += 1
    docCount += docs.length
  }
  return { replayed, docs: docCount }
}
