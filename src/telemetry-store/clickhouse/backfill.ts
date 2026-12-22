import { createHash } from 'node:crypto'
import { config } from '../../config.js'
import { durationSeconds } from '../../clickhouse/bootstrap.js'
import { clickhouse } from '../../lib/clickhouse.js'
import type { BulkResult } from '../types.js'
import type { ScanCursor, ScanHit, ScanOptions } from '../es/scan.js'
import { retentionFor } from './retention.js'
import { writeModes } from '../modes.js'

/**
 * docs/CLICKHOUSE.md §7.3 / §13.1 — `telemetry:backfill-metrics`, the ONLY backfill in the plan.
 *
 * Run it after `TELEMETRY_WRITE_METRICS=dual` is live, with `--to T` = the instant dual write
 * started: everything at or after T is already being written to ClickHouse by the worker, so the
 * backfill copies `[now − retention, T)` and stops. Rows already past retention are not read at
 * all (the lower bound), and every row is stamped with today's metric retention — the same value
 * the worker stamps, so a backfilled row and a live one expire by the same rule.
 *
 * Writing nothing twice is the whole difficulty, and it is handled in three layers:
 *
 *   1. ids are deterministic — the UUIDv7 `_id` C1 writes, or for an older document a UUID
 *      derived from its ES `_id` — and every page's dedup token is a hash of those ids, so the
 *      same page inserted twice inside the dedup window is one copy;
 *   2. the cursor (`{ ts, idsAtTs }`, see es/scan.ts) is saved after each insert, so a resumed
 *      run starts exactly after the last page that landed;
 *   3. the one page that may have landed WITHOUT its cursor being saved (a crash between the
 *      two) and the pages near T (a late point the live dual write has already copied) are
 *      checked against ClickHouse by id first, and ids already there are skipped.
 *
 * Throttled (`rate` rows/s) so it never starves the live worker of ClickHouse inserts.
 */

export interface BackfillState {
  version: 1
  to: string
  from: string
  cursor: ScanCursor | null
  pages: number
  read: number
  written: number
  skippedExisting: number
  rejected: number
  firstError?: string
  startedAt: string
  updatedAt: string
  doneAt?: string
  /** the last `--verify` (the C6 cutover gate reads these) */
  verifiedAt?: string
  verifyOk?: boolean
}

export interface BackfillStateStore {
  get(): Promise<BackfillState | null>
  set(state: BackfillState): Promise<void>
}

export interface BackfillDeps {
  scan: (opts: ScanOptions) => AsyncIterable<ScanHit[]>
  write: (signal: 'metrics', docs: Array<Record<string, unknown>>, opts: { dedupToken: string }) => Promise<BulkResult>
  /** ids in `ids` that ClickHouse already holds, within `[minTs, maxTs]` (epoch millis) */
  existingIds: (ids: string[], minTs: number, maxTs: number) => Promise<Set<string>>
  /** rows ClickHouse refused one by one — parked for a person, never retried blindly */
  reject: (rejected: NonNullable<BulkResult['rejected']>, dedupToken: string) => Promise<void>
  store: BackfillStateStore
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface BackfillOptions {
  to: Date
  pageSize?: number
  /** rows per second; 0 = unthrottled */
  rate?: number
  /** pages whose newest point is within this of T are checked against ClickHouse first */
  lateWindowMs?: number
  /**
   * ignore a saved cursor (and a finished run) and start over. Safe but slow: with no cursor to
   * trust, EVERY page is checked against ClickHouse by id before it is written.
   */
  restart?: boolean
  /** refuse unless the live dual write is on; off only for tests and a deliberate one-off */
  requireDual?: boolean
  signal?: AbortSignal
  onPage?: (state: BackfillState) => void
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The ClickHouse id for an ES metric document. C1 writes the document's UUIDv7 as `_id`; a
 * document from before C1 has an ES-generated `_id`, and gets a name-based UUID (version 8,
 * RFC 9562 "custom") from it — the same `_id` always yields the same UUID, which is what lets a
 * re-run recognise a row it already copied.
 */
export function backfillId(hit: Pick<ScanHit, '_id' | 'source'>): string {
  if (UUID_RE.test(hit._id)) return hit._id.toLowerCase()
  const own = hit.source.id
  if (typeof own === 'string' && UUID_RE.test(own)) return own.toLowerCase()
  const h = createHash('sha256').update(`ibrahim-metrics:${hit._id}`).digest('hex')
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

export const pageToken = (ids: string[]): string => `backfill:${createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 32)}`

/** The cursor after handing over `page`: its last timestamp, and every id seen at it. */
export function advanceCursor(prev: ScanCursor | null, page: ScanHit[]): ScanCursor {
  const ts = page[page.length - 1]!.ts
  const at = page.filter((h) => h.ts === ts).map((h) => h._id)
  return { ts, idsAtTs: prev && prev.ts === ts ? [...prev.idsAtTs, ...at] : at }
}

export async function backfillMetrics(opts: BackfillOptions, deps: BackfillDeps): Promise<BackfillState> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const to = opts.to.getTime()
  if (!Number.isFinite(to)) throw new Error('--to is not a valid instant')
  if (to > now()) throw new Error('--to is in the future: T is the instant dual write STARTED, so it has already happened')
  if ((opts.requireDual ?? true) && writeModes().metrics === 'es') {
    throw new Error(
      'metrics are written to es only (TELEMETRY_STORE / TELEMETRY_WRITE_METRICS): start dual write first and pass its start instant as --to; a backfill without it leaves a gap after T',
    )
  }
  const pageSize = opts.pageSize ?? 1_000
  const rate = opts.rate ?? 2_000
  const lateWindow = opts.lateWindowMs ?? 3_600_000
  const retentionS = retentionFor('metrics')
  const lower = retentionS ? Math.max(0, now() - retentionS * 1000) : 0
  if (lower >= to) throw new Error('nothing to backfill: T is older than the metric retention')

  const saved = opts.restart ? null : await deps.store.get()
  if (saved?.doneAt) return saved
  // a resumed run keeps the bound it started with, so every run of one T reads the same range
  const from = saved ? Date.parse(saved.from) : lower
  const startedAt = new Date(now()).toISOString()
  const state: BackfillState = saved ?? {
    version: 1,
    to: new Date(to).toISOString(),
    from: new Date(from).toISOString(),
    cursor: null,
    pages: 0,
    read: 0,
    written: 0,
    skippedExisting: 0,
    rejected: 0,
    startedAt,
    updatedAt: startedAt,
  }
  // Any resumed run: its first page may have landed before its cursor was saved. The state is
  // written BEFORE the first page, so even a crash inside page one is recognised as a resume.
  let checkNext = saved !== null
  const checkAll = opts.restart === true
  if (!saved) await deps.store.set(state)
  const runStart = now()
  let runRows = 0

  for await (const page of deps.scan({ from, to, pageSize, after: state.cursor })) {
    if (opts.signal?.aborted) break
    const docs = page.map((h) => ({ ...h.source, id: backfillId(h) }))
    const ids = docs.map((d) => d.id)
    const minTs = page[0]!.ts
    const maxTs = page[page.length - 1]!.ts
    let toWrite = docs
    if (checkAll || checkNext || maxTs >= to - lateWindow) {
      const existing = await deps.existingIds(ids, minTs, maxTs)
      if (existing.size) {
        toWrite = docs.filter((d) => !existing.has(d.id))
        state.skippedExisting += docs.length - toWrite.length
      }
    }
    checkNext = false
    if (toWrite.length) {
      const token = pageToken(toWrite.map((d) => d.id))
      const res = await deps.write('metrics', toWrite, { dedupToken: token })
      state.written += res.indexed
      if (res.failed) {
        state.rejected += res.failed
        state.firstError ??= res.firstError
        if (res.rejected?.length) await deps.reject(res.rejected, token)
      }
    }
    state.read += page.length
    state.pages += 1
    state.cursor = advanceCursor(state.cursor, page)
    state.updatedAt = new Date(now()).toISOString()
    await deps.store.set(state)
    opts.onPage?.(state)

    runRows += page.length
    if (rate > 0) {
      const due = runStart + (runRows / rate) * 1000 - now()
      if (due > 0) await sleep(due)
    }
  }
  if (!opts.signal?.aborted) {
    state.doneAt = new Date(now()).toISOString()
    await deps.store.set(state)
  }
  return state
}

// ---- ClickHouse side (admin: the writer cannot SELECT, by design) -----------------------------

const table = (): string => `${config.CLICKHOUSE_DATABASE}.metrics`

export async function clickhouseExistingIds(ids: string[], minTs: number, maxTs: number): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const res = await clickhouse('admin').query({
    // not `AS id`: an alias is visible in WHERE and would shadow the UUID column there
    query: `SELECT toString(id) AS sid FROM ${table()}
            WHERE timestamp >= fromUnixTimestamp64Milli({a:Int64}, 'UTC') AND timestamp <= fromUnixTimestamp64Milli({b:Int64}, 'UTC')
              AND id IN {ids:Array(UUID)}`,
    query_params: { a: minTs, b: maxTs, ids },
    format: 'JSONEachRow',
  })
  return new Set((await res.json<{ sid: string }>()).map((r) => r.sid))
}

export async function clickhouseMetricDayCounts(from: number, to: number): Promise<Map<string, number>> {
  const res = await clickhouse('admin').query({
    query: `SELECT formatDateTime(timestamp, '%F', 'UTC') AS day, count() AS n FROM ${table()}
            WHERE timestamp >= fromUnixTimestamp64Milli({a:Int64}, 'UTC') AND timestamp < fromUnixTimestamp64Milli({b:Int64}, 'UTC')
            GROUP BY day ORDER BY day`,
    query_params: { a: from, b: to },
    format: 'JSONEachRow',
  })
  return new Map((await res.json<{ day: string; n: string | number }>()).map((r) => [r.day, Number(r.n)]))
}

/** Active metric parts per day and disk — `(retention_s, yyyymmdd)` is the partition key. */
export async function clickhouseMetricDisks(): Promise<Array<{ day: string; disk: string; rows: number }>> {
  const res = await clickhouse('admin').query({
    query: `SELECT partition, disk_name AS disk, sum(rows) AS rows FROM system.parts
            WHERE database = {db:String} AND table = 'metrics' AND active GROUP BY partition, disk`,
    query_params: { db: config.CLICKHOUSE_DATABASE },
    format: 'JSONEachRow',
  })
  return (await res.json<{ partition: string; disk: string; rows: string | number }>()).flatMap((r) => {
    const m = /(\d{4})(\d{2})(\d{2})\)?$/.exec(r.partition)
    return m ? [{ day: `${m[1]}-${m[2]}-${m[3]}`, disk: r.disk, rows: Number(r.rows) }] : []
  })
}

// ---- verification (§12 C6: per-day counts within 0.5 %, old rows on cold) ---------------------

export interface DayComparison {
  day: string
  es: number
  clickhouse: number
  /** (clickhouse − es) / es; Infinity when ES has none */
  diff: number
  ok: boolean
}

export interface BackfillVerdict {
  days: DayComparison[]
  countsOk: boolean
  /** days older than CLICKHOUSE_COLD_AFTER that still have parts on a hot disk */
  notYetCold: string[]
  /** days newer than that with parts already on cold — a TTL misconfiguration */
  coldTooEarly: string[]
  ok: boolean
}

export const COUNT_TOLERANCE = 0.005

export function compareDays(
  es: Map<string, number>,
  ch: Map<string, number>,
  disks: Array<{ day: string; disk: string; rows: number }>,
  coldBefore: string,
): BackfillVerdict {
  const all = [...new Set([...es.keys(), ...ch.keys()])].sort()
  const days = all.map((day) => {
    const e = es.get(day) ?? 0
    const c = ch.get(day) ?? 0
    const diff = e === 0 ? (c === 0 ? 0 : Infinity) : (c - e) / e
    return { day, es: e, clickhouse: c, diff, ok: Math.abs(diff) <= COUNT_TOLERANCE }
  })
  // the `tiered` policy's cold volume is the `s3_cold_cache` disk (deploy/clickhouse/config.d)
  const isCold = (d: string) => d.includes('cold')
  const notYetCold = [...new Set(disks.filter((p) => p.day < coldBefore && !isCold(p.disk)).map((p) => p.day))].sort()
  const coldTooEarly = [...new Set(disks.filter((p) => p.day > coldBefore && isCold(p.disk)).map((p) => p.day))].sort()
  const countsOk = days.every((d) => d.ok)
  return { days, countsOk, notYetCold, coldTooEarly, ok: countsOk && notYetCold.length === 0 && coldTooEarly.length === 0 }
}

/** The UTC day before which every metric part should sit on the cold volume. */
export function coldBeforeDay(now: number): string {
  const cutoff = now - durationSeconds(config.CLICKHOUSE_COLD_AFTER) * 1000
  // the day CONTAINING the cutoff straddles it; only whole days before it must be cold
  return new Date(cutoff).toISOString().slice(0, 10)
}
