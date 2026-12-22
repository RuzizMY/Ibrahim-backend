import { createHash } from 'node:crypto'
import { ClickHouseError, type ClickHouseSettings } from '@clickhouse/client'
import { pino } from 'pino'
import { config } from '../../config.js'
import { clickhouse } from '../../lib/clickhouse.js'
import { onShutdownFinal } from '../../lib/shutdown.js'
import type { BulkResult, Scope, Signal, TelemetryWriter, WriteOptions } from '../types.js'
import { retentionFor } from './retention.js'
import { ROW, TABLE, type Row } from './rows.js'

const log = pino({ name: 'telemetry-store-clickhouse', level: config.LOG_LEVEL })

/**
 * docs/CLICKHOUSE.md §6 — the ClickHouse writer.
 *
 * Batches (§6.1) are one `INSERT … FORMAT JSONEachRow` with `async_insert = 1,
 * wait_for_async_insert = 1`: many small jobs coalesce server-side, and the call returns only
 * once the rows are durable, so queue retry semantics are unchanged. Every batch carries an
 * `insert_deduplication_token` (the caller's, or a hash of the documents' ids — they are
 * UUIDv7s stamped at enqueue, so a retried job hashes to the same token) and the tables keep
 * `non_replicated_deduplication_window`, so a retried job inserts nothing twice. Verified on
 * 26.8.36.3: async inserts deduplicate by token on a plain MergeTree.
 *
 * ClickHouse refuses a whole insert over one bad row, so a DATA error bisects the batch (§6.2)
 * to find the rows it cannot take; they come back as `rejected` for the DLQ and the rest are
 * written. Anything that is not a data error (node down, timeout, memory) throws, so the queue
 * retries the job — bisecting an outage would just multiply the failing calls.
 */

export interface ClickHouseWriteOptions extends WriteOptions {
  /** overrides the id-derived token; a lag replay passes the one the original insert used */
  dedupToken?: string
}

/**
 * Server errors that mean "this data", not "this server". Codes from ClickHouse's
 * ErrorCodes.cpp: parse failures (6 · 26 · 27 · 32 · 38 · 41 · 72 · 117), type and range
 * mismatches (53 · 69 · 70 · 321 · 349), oversized strings (131) and a malformed row (62).
 */
const DATA_ERROR_CODES = new Set(['6', '26', '27', '32', '38', '41', '53', '62', '69', '70', '72', '117', '131', '321', '349'])

export const isDataError = (err: unknown): boolean => err instanceof ClickHouseError && DATA_ERROR_CODES.has(String(err.code))

/** Deterministic per batch content: the same documents always yield the same token. */
export function dedupTokenFor(signal: Signal, docs: Array<Record<string, unknown>>): string | undefined {
  const ids = docs.map((d) => d.id)
  if (ids.length === 0 || ids.some((id) => typeof id !== 'string' || !id)) return undefined
  return `${signal}:${createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 32)}`
}

const BASE_INSERT: ClickHouseSettings = {
  // ISO 8601 with a zone, as the normalizer writes it
  date_time_input_format: 'best_effort',
  async_insert: 1,
  wait_for_async_insert: 1,
  async_insert_deduplicate: 1,
}

async function insert(signal: Signal, rows: Row[], token: string | undefined): Promise<void> {
  await clickhouse('writer').insert({
    table: TABLE[signal],
    values: rows,
    format: 'JSONEachRow',
    clickhouse_settings: { ...BASE_INSERT, ...(token ? { insert_deduplication_token: token } : {}) },
  })
}

type Rejected = NonNullable<BulkResult['rejected']>

/**
 * Insert, bisecting on a data error. A sub-range gets its own token derived from the parent's
 * and its position, so a retried job bisects to the same tokens and still writes nothing twice.
 */
async function insertOrBisect(
  signal: Signal,
  rows: Row[],
  docs: Array<Record<string, unknown>>,
  token: string | undefined,
): Promise<Rejected> {
  try {
    await insert(signal, rows, token)
    return []
  } catch (err) {
    if (!isDataError(err)) throw err
    if (rows.length === 1) return [{ doc: docs[0]!, error: `clickhouse ${(err as ClickHouseError).code}: ${(err as Error).message.split('\n')[0]}` }]
    const mid = rows.length >> 1
    const left = await insertOrBisect(signal, rows.slice(0, mid), docs.slice(0, mid), token && `${token}/0`)
    const right = await insertOrBisect(signal, rows.slice(mid), docs.slice(mid), token && `${token}/1`)
    return [...left, ...right]
  }
}

async function write(signal: Signal, docs: Array<Record<string, unknown>>, opts: ClickHouseWriteOptions = {}): Promise<BulkResult> {
  if (docs.length === 0) return { indexed: 0, failed: 0 }
  const retention = retentionFor(signal, opts.stream)
  const rows: Row[] = []
  const kept: Array<Record<string, unknown>> = []
  const rejected: Rejected = []
  for (const doc of docs) {
    try {
      rows.push(ROW[signal](doc, retention))
      kept.push(doc)
    } catch (err) {
      // a document the mapper cannot even serialize (a cycle) never reaches the server
      rejected.push({ doc, error: `unmappable: ${(err as Error).message}` })
    }
  }
  if (rows.length) rejected.push(...(await insertOrBisect(signal, rows, kept, opts.dedupToken ?? dedupTokenFor(signal, docs))))
  const failed = rejected.length
  if (failed) log.warn({ signal, failed, firstError: rejected[0]?.error }, 'clickhouse insert partially rejected')
  return { indexed: docs.length - failed, failed, ...(failed ? { firstError: rejected[0]!.error, rejected } : {}) }
}

// ---- §6.3 the emit buffer --------------------------------------------------------------------

/**
 * One document per call is how the platform's own emitters write (events, ingest/query-guard
 * metrics, the API builder, the assistant), and ClickHouse punishes many tiny inserts. They are
 * buffered per signal and flushed every CLICKHOUSE_EMIT_FLUSH_MS or at CLICKHOUSE_EMIT_MAX_ROWS,
 * whichever comes first, as an async insert that is NOT waited for. Best-effort by construction,
 * as the ES path is: a failed flush is logged and dropped, never retried into a request.
 */
const buffers: Record<'metrics' | 'events', Row[]> = { metrics: [], events: [] }
let timer: NodeJS.Timeout | null = null
let shutdownHooked = false

export async function flushEmits(): Promise<void> {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  await Promise.all(
    (['metrics', 'events'] as const).map(async (signal) => {
      const rows = buffers[signal].splice(0)
      if (rows.length === 0) return
      try {
        await clickhouse('writer').insert({
          table: TABLE[signal],
          values: rows,
          format: 'JSONEachRow',
          clickhouse_settings: { date_time_input_format: 'best_effort', async_insert: 1, wait_for_async_insert: 0 },
        })
      } catch (err) {
        log.debug({ err: (err as Error).message, signal, rows: rows.length }, 'clickhouse emit flush dropped')
      }
    }),
  )
}

/** Rows waiting in the buffer — a test seam. */
export const pendingEmits = (): number => buffers.metrics.length + buffers.events.length

function emit(signal: 'metrics' | 'events', doc: Record<string, unknown>): void {
  let row: Row
  try {
    row = ROW[signal](doc, retentionFor(signal))
  } catch {
    return
  }
  if (!shutdownHooked) {
    shutdownHooked = true
    onShutdownFinal(flushEmits)
  }
  const buf = buffers[signal]
  buf.push(row)
  if (buf.length >= config.CLICKHOUSE_EMIT_MAX_ROWS) void flushEmits()
  else if (!timer) {
    timer = setTimeout(() => void flushEmits(), config.CLICKHOUSE_EMIT_FLUSH_MS)
    timer.unref()
  }
}

// ---- purge -----------------------------------------------------------------------------------

/**
 * The per-service retention sweep (observe scraper → metrics, `serviceId = <id>`). A lightweight
 * DELETE, not waited for, like the ES `delete_by_query` it mirrors. Only equality on a column
 * is accepted: anything wider needs C4's compiler, and a purge must never guess what it deletes.
 * The writer holds ALTER DELETE on `metrics` alone (C0 bootstrap) — it still cannot read.
 */
const PURGE_COLUMNS: Partial<Record<Signal, Record<string, string>>> = {
  metrics: { serviceId: 'service_id', metric: 'metric', kind: 'kind', resourceType: 'resource_type', resourceId: 'resource_id' },
}

async function purge(s: Omit<Scope, 'from' | 'to' | 'q'>, before: string): Promise<void> {
  const columns = PURGE_COLUMNS[s.signal]
  if (!columns) throw new Error(`clickhouse purge is not supported for ${s.signal}`)
  if (s.anyOf?.length) throw new Error('clickhouse purge does not take anyOf')
  const where = ['workspace_id = {ws:String}', `timestamp < parseDateTime64BestEffort({before:String}, 3)`]
  const params: Record<string, unknown> = { ws: s.workspaceId, before }
  ;(s.filters ?? []).forEach((f, i) => {
    const col = columns[f.field]
    if (!col || f.op !== 'eq' || typeof f.value !== 'string') throw new Error(`clickhouse purge cannot filter on ${f.field} ${f.op}`)
    where.push(`${col} = {f${i}:String}`)
    params[`f${i}`] = f.value
  })
  await clickhouse('writer').command({
    query: `DELETE FROM ${TABLE[s.signal]} WHERE ${where.join(' AND ')}`,
    query_params: params,
    clickhouse_settings: { lightweight_deletes_sync: '0' },
  })
}

export const clickhouseWriter: TelemetryWriter & {
  write(signal: Signal, docs: Array<Record<string, unknown>>, opts?: ClickHouseWriteOptions): Promise<BulkResult>
} = { write, emit, purge }
