import type { FastifyReply } from 'fastify'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { esClient } from '../../events/index.js'
import { AppError } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { METRIC_INDEX } from '../observe/service.js'

/**
 * DATADOG_IMPLT_2 O7 — the guard in front of every telemetry read route.
 *
 *   time range → concurrency slot → Elasticsearch timeout → one `telemetry.query` metric point
 *
 * A search, histogram or facet request without a time range is REFUSED
 * (`time_range_required`), never widened to "all time": an unbounded scan over a
 * busy workspace is the one query that can take the cluster down for everyone else,
 * and silently choosing a window would return an answer to a question nobody asked.
 * A range wider than the signal's ceiling is refused the same way.
 *
 * Concurrency is a per-workspace sliding semaphore in Redis (a sorted set of in-flight
 * tokens scored by their expiry), so a crashed process cannot leak a slot forever. It
 * fails OPEN on a Redis error, like the ingest guards (O2): refusing every read because
 * a counter is unreachable would turn a Redis blip into a dark explorer.
 *
 * The guard lives at the routes. Server-side readers (alert evaluation, support
 * correlation, canary analysis) carry their own windows and are not browser traffic.
 */

const log = pino({ name: 'telemetry-query-guard', level: config.LOG_LEVEL })

export type QuerySignal = 'logs' | 'traces' | 'events'

// ---- time range ---------------------------------------------------------------------------------

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
}

/** `7d` → ms. Throws on anything else — these come from config, so a typo should fail loudly. */
export function durationMs(spec: string): number {
  const m = /^(\d+)(ms|s|m|h|d|w)$/.exec(spec.trim())
  if (!m) throw new Error(`"${spec}" is not a duration like 15m / 7d`)
  return Number(m[1]) * UNIT_MS[m[2]!]!
}

/**
 * Resolve a time anchor the read API accepts to epoch ms: `now`, `now-15m` (Elasticsearch
 * date math; a trailing rounding like `/d` is ignored — it moves the bound by less than the
 * unit, which cannot change a width check by a meaningful amount) or an ISO instant.
 */
export function resolveAnchor(anchor: string, now: number): number {
  const a = anchor.trim()
  const math = /^now(?:([+-])(\d+)(ms|s|m|h|d|w|M|y))?(?:\/[smhdwMy])?$/.exec(a)
  if (math) {
    if (!math[1]) return now
    const unit = math[3]!
    const ms = unit === 'M' ? 30 * 86_400_000 : unit === 'y' ? 365 * 86_400_000 : UNIT_MS[unit]!
    const delta = Number(math[2]) * ms
    return math[1] === '-' ? now - delta : now + delta
  }
  // bare dates and instants; a number-only string is an epoch, which Date.parse would misread
  const parsed = /^\d+$/.test(a) ? Number(a) : Date.parse(a)
  if (!Number.isFinite(parsed)) {
    throw new AppError('invalid_time_range', `"${anchor}" is not a time — use now-15m style or an ISO instant`, 400)
  }
  return parsed
}

export function maxRangeMs(signal: QuerySignal): number {
  const spec =
    signal === 'logs'
      ? config.TELEMETRY_QUERY_MAX_RANGE_LOGS
      : signal === 'traces'
        ? config.TELEMETRY_QUERY_MAX_RANGE_TRACES
        : config.TELEMETRY_QUERY_MAX_RANGE_EVENTS
  return durationMs(spec)
}

export type RangeRule = 'required' | 'optional' | 'none'

/**
 * `required`: search / histogram / facets. `optional`: bounded by something else (a sample
 * size, `terminate_after`) but a range that IS given must still be sane and within the ceiling.
 */
export function checkTimeRange(
  signal: QuerySignal,
  range: { from?: string; to?: string },
  rule: RangeRule,
  now = Date.now(),
): { fromMs: number; toMs: number } | null {
  if (rule === 'none') return null
  if (!range.from) {
    if (rule === 'optional') return null
    throw new AppError(
      'time_range_required',
      `A ${signal} query needs a time range (from) — it is never widened to all time`,
      400,
      { maxRange: rangeLabel(signal) },
    )
  }
  const fromMs = resolveAnchor(range.from, now)
  const toMs = range.to ? resolveAnchor(range.to, now) : now
  if (fromMs > toMs) throw new AppError('invalid_time_range', 'The range starts after it ends', 400)
  if (toMs - fromMs > maxRangeMs(signal)) {
    throw new AppError(
      'time_range_too_wide',
      `A ${signal} query can span at most ${rangeLabel(signal)} — narrow the range`,
      400,
      { maxRange: rangeLabel(signal) },
    )
  }
  return { fromMs, toMs }
}

const rangeLabel = (signal: QuerySignal): string =>
  signal === 'logs'
    ? config.TELEMETRY_QUERY_MAX_RANGE_LOGS
    : signal === 'traces'
      ? config.TELEMETRY_QUERY_MAX_RANGE_TRACES
      : config.TELEMETRY_QUERY_MAX_RANGE_EVENTS

// ---- Elasticsearch timeouts ---------------------------------------------------------------------

/**
 * Two bounds on purpose. The body `timeout` makes a shard stop collecting and return what it
 * has, flagged `timed_out` — every search response passes that flag on as `timedOut`, because
 * a partial result that looks complete is a wrong answer. The transport timeout is the hard
 * stop when the cluster does not answer at all, a little past the body one so the partial
 * answer wins when there is one.
 */
export const esTimeout = (): string => `${config.TELEMETRY_QUERY_TIMEOUT_MS}ms`
export const esTransport = (): { requestTimeout: number } => ({
  requestTimeout: config.TELEMETRY_QUERY_TIMEOUT_MS + 5_000,
})

// ---- concurrency --------------------------------------------------------------------------------

const SLOT_KEY = (workspaceId: string) => `tel:query:inflight:${workspaceId}`

/** prune expired → count → admit, in one round trip so two processes cannot both take the last slot */
const ACQUIRE = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1
`

/** A token, `null` when every slot is taken, or `'open'` when Redis could not be asked. */
export async function acquireQuerySlot(
  redis: Redis,
  workspaceId: string,
  limit = config.TELEMETRY_QUERY_CONCURRENCY,
): Promise<string | null> {
  const token = newId()
  // a slot outlives the query it guards only if the process died mid-query
  const ttl = config.TELEMETRY_QUERY_TIMEOUT_MS + 10_000
  const now = Date.now()
  try {
    const ok = await redis.eval(ACQUIRE, 1, SLOT_KEY(workspaceId), now, now + ttl, limit, token, ttl)
    return ok === 1 ? token : null
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'query concurrency check failed open')
    return 'open'
  }
}

export async function releaseQuerySlot(redis: Redis, workspaceId: string, token: string): Promise<void> {
  if (token === 'open') return
  await redis.zrem(SLOT_KEY(workspaceId), token).catch(() => {})
}

// ---- self-observability -------------------------------------------------------------------------

export type QueryOutcome = 'ok' | 'error' | 'timeout' | 'concurrency'

/** Rides the shipped metric datastream like the ingest self-metrics, best-effort by construction. */
export function recordQueryMetric(
  workspaceId: string,
  point: { signal: QuerySignal; op: string; latencyMs: number; hits: number | null; outcome: QueryOutcome },
): void {
  const ts = new Date().toISOString()
  const labels = { kind: 'query', signal: point.signal, op: point.op, outcome: point.outcome }
  const docs: Array<[string, number]> = [['telemetry.query.latency_ms', point.latencyMs]]
  if (point.hits !== null) docs.push(['telemetry.query.hits', point.hits])
  const operations = docs.flatMap(([metric, value]) => [
    { create: {} },
    { '@timestamp': ts, workspaceId, serviceId: 'telemetry-query', metric, value, labels },
  ])
  void esClient
    .bulk({ index: METRIC_INDEX, refresh: false, operations })
    .catch((err: Error) => log.debug({ err: err.message }, 'query self-metric dropped'))
}

// ---- the guard ---------------------------------------------------------------------------------

export interface GuardArgs {
  redis: Redis
  workspaceId: string
  signal: QuerySignal
  /** `search` · `histogram` · `facets` · `fields` · `trace` … — the metric label */
  op: string
  range: { from?: string; to?: string }
  rule: RangeRule
  /** set Retry-After on a concurrency refusal */
  reply?: FastifyReply
}

export async function runGuardedQuery<T>(
  args: GuardArgs,
  run: () => Promise<T>,
  hitsOf?: (result: T) => number,
): Promise<T> {
  // a malformed or unbounded range is the caller's mistake, not load: checked before a slot
  checkTimeRange(args.signal, args.range, args.rule)

  const token = await acquireQuerySlot(args.redis, args.workspaceId)
  if (token === null) {
    recordQueryMetric(args.workspaceId, { signal: args.signal, op: args.op, latencyMs: 0, hits: null, outcome: 'concurrency' })
    args.reply?.header('Retry-After', '1')
    throw new AppError(
      'query_concurrency',
      `This workspace already has ${config.TELEMETRY_QUERY_CONCURRENCY} telemetry queries running — retry in a moment`,
      429,
      { limit: config.TELEMETRY_QUERY_CONCURRENCY },
    )
  }

  const started = Date.now()
  try {
    const result = await run()
    recordQueryMetric(args.workspaceId, {
      signal: args.signal,
      op: args.op,
      latencyMs: Date.now() - started,
      hits: hitsOf ? hitsOf(result) : null,
      outcome: 'ok',
    })
    return result
  } catch (err) {
    const outcome: QueryOutcome = (err as AppError).code === 'query_timeout' ? 'timeout' : 'error'
    recordQueryMetric(args.workspaceId, { signal: args.signal, op: args.op, latencyMs: Date.now() - started, hits: null, outcome })
    throw err
  } finally {
    await releaseQuerySlot(args.redis, args.workspaceId, token)
  }
}
