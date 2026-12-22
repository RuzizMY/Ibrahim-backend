import { createHash } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { telemetryDropLabels, workspaceLimits } from '../../db/schema/workspace-limits.js'
import { emitEvent } from '../../events/index.js'
import { createRedis } from '../../redis.js'
import type { DropLabelRule, MetricDocument } from './schemas.js'
import type { TelemetrySignal } from './store.js'

/**
 * DATADOG_IMPLT_2 O2 — ingest guards: rate limits, daily quotas, metric cardinality.
 *
 * Called from `acceptTelemetry`, so OTLP/HTTP (JSON + protobuf), OTLP/gRPC and the plain
 * log batch all pass the same checks. Ingest stays plugin-free: every guard here is a
 * Redis call, and the only Postgres reads (limits, drop rules) are cached per process.
 *
 * Three rules shape the file:
 *   - **Counters before enforcement.** Everything is counted whether or not
 *     TELEMETRY_ENFORCE_LIMITS is on; with it off, what WOULD have been refused is
 *     tallied instead, so the settings page shows the effect a release before it bites.
 *   - **Exact or stated.** The rate limit and quota are exact (one Lua script, one round
 *     trip, atomic). Cardinality is an HLL estimate, so it only ever WARNS — the hard
 *     control is an explicit drop rule a human adds (D14).
 *   - **Fail open.** A Redis error admits the batch. The queue it is about to be written
 *     to is Redis too, so a guard outage that refused everything would turn a counting
 *     problem into data loss.
 */

const log = pino({ name: 'telemetry-guards', level: config.LOG_LEVEL })

export type GuardCode = 'ingest_rate_limited' | 'ingest_quota_exceeded'

export type GuardDecision =
  | { allowed: true; wouldRefuse: GuardCode | null }
  | { allowed: false; code: GuardCode; retryAfterSeconds: number; message: string }

// ---- limits ------------------------------------------------------------------------------

/** `value: null` means unlimited; `source` says whether the workspace row or the env decided. */
export interface ResolvedLimit {
  value: number | null
  source: 'workspace' | 'default'
}

export interface TelemetryLimits {
  bytesPerDay: ResolvedLimit
  recordsPerSecond: ResolvedLimit
  bytesPerSecond: ResolvedLimit
  metricSeriesPerDay: ResolvedLimit
  logRetentionTier: string | null
}

const resolve = (column: number | null | undefined, fallback: number): ResolvedLimit =>
  column === null || column === undefined
    ? { value: fallback > 0 ? fallback : null, source: 'default' }
    : { value: column > 0 ? column : null, source: 'workspace' }

const limitCache = new Map<string, { expires: number; value: TelemetryLimits }>()

export async function telemetryLimits(workspaceId: string, opts: { fresh?: boolean } = {}): Promise<TelemetryLimits> {
  const hit = limitCache.get(workspaceId)
  if (!opts.fresh && hit && hit.expires > Date.now()) return hit.value
  const [row] = await db.select().from(workspaceLimits).where(eq(workspaceLimits.workspaceId, workspaceId)).limit(1)
  const value: TelemetryLimits = {
    bytesPerDay: resolve(row?.telemetryBytesPerDay, config.TELEMETRY_DEFAULT_BYTES_PER_DAY),
    recordsPerSecond: resolve(row?.telemetryRecordsPerSecond, config.TELEMETRY_DEFAULT_RECORDS_PER_SECOND),
    bytesPerSecond: resolve(undefined, config.TELEMETRY_DEFAULT_BYTES_PER_SECOND),
    metricSeriesPerDay: resolve(row?.metricSeriesPerDay, config.TELEMETRY_DEFAULT_METRIC_SERIES_PER_DAY),
    logRetentionTier: row?.logRetentionTier ?? null,
  }
  limitCache.set(workspaceId, { expires: Date.now() + config.TELEMETRY_LIMITS_CACHE_MS, value })
  return value
}

/** A process only sees its own invalidation; others converge within TELEMETRY_LIMITS_CACHE_MS. */
export function invalidateTelemetryLimits(workspaceId?: string): void {
  if (workspaceId) limitCache.delete(workspaceId)
  else limitCache.clear()
}

// ---- redis -------------------------------------------------------------------------------

type GuardRedis = Redis & {
  telemetryGuard(
    recordsBucket: string,
    bytesBucket: string,
    usage: string,
    ...args: Array<string | number>
  ): Promise<[number, string, number]>
}

let redis: GuardRedis | null = null

function client(): GuardRedis {
  if (!redis) {
    const r = createRedis('telemetry-guards')
    r.defineCommand('telemetryGuard', { numberOfKeys: 3, lua: GUARD_LUA })
    redis = r as GuardRedis
  }
  return redis
}

export function closeTelemetryGuards(): void {
  redis?.disconnect()
  redis = null
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '')

export function secondsUntilUtcMidnight(ms: number): number {
  const d = new Date(ms)
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
  return Math.max(1, Math.ceil((next - ms) / 1000))
}

/** long enough for O6's rollup to finalize yesterday and for the 7-day usage view */
const USAGE_TTL_SECONDS = 8 * 86_400
const CARDINALITY_TTL_SECONDS = 2 * 86_400

const usageKey = (workspaceId: string, day: string) => `tel:usage:${workspaceId}:${day}`

/**
 * Two token buckets (records, bytes) and the daily byte quota, decided and counted in
 * one atomic script. Returns `{admitted, code, retryAfterSeconds}`.
 *
 * A batch larger than a whole bucket is admitted from a FULL bucket and leaves debt —
 * otherwise a single big export could never be admitted at any rate. With enforcement
 * off an over-limit batch is admitted, counted, and tallied under `would_refuse:`, and
 * its debt is capped at one bucket so the tally stops shortly after the load does.
 */
const GUARD_LUA = `
local now = tonumber(ARGV[1])
local records = tonumber(ARGV[2])
local bytes = tonumber(ARGV[3])
local rRate, rCap = tonumber(ARGV[4]), tonumber(ARGV[5])
local bRate, bCap = tonumber(ARGV[6]), tonumber(ARGV[7])
local quota = tonumber(ARGV[8])
local enforce = ARGV[9] == '1'
local signal = ARGV[10]
local ttl = tonumber(ARGV[11])
local untilMidnight = tonumber(ARGV[12])

local function level(key, rate, cap)
  if rate <= 0 then return nil end
  local state = redis.call('HMGET', key, 'tokens', 'ts')
  local tokens, ts = tonumber(state[1]), tonumber(state[2])
  if tokens == nil or ts == nil then return cap end
  return math.min(cap, tokens + math.max(0, now - ts) / 1000 * rate)
end

local function wait(tokens, rate, cap, need)
  if tokens == nil then return 0 end
  local want = math.min(need, cap)
  if tokens >= want then return 0 end
  return math.max(1, math.ceil((want - tokens) / rate))
end

local rTokens = level(KEYS[1], rRate, rCap)
local bTokens = level(KEYS[2], bRate, bCap)
local rWait = wait(rTokens, rRate, rCap, records)
local bWait = wait(bTokens, bRate, bCap, bytes)
local used = tonumber(redis.call('HGET', KEYS[3], 'bytes') or '0')

local code, retry = '', 0
if quota > 0 and used + bytes > quota then
  code, retry = 'ingest_quota_exceeded', untilMidnight
elseif rWait > 0 or bWait > 0 then
  code, retry = 'ingest_rate_limited', math.max(rWait, bWait)
end

if code ~= '' and enforce then
  redis.call('HINCRBY', KEYS[3], 'refused:' .. code .. ':' .. signal, 1)
  redis.call('EXPIRE', KEYS[3], ttl)
  return {0, code, retry}
end

local function spend(key, tokens, rate, cap, need)
  if tokens == nil then return end
  redis.call('HSET', key, 'tokens', tostring(math.max(-cap, tokens - need)), 'ts', tostring(now))
  redis.call('PEXPIRE', key, math.ceil(cap / rate * 2000) + 60000)
end
spend(KEYS[1], rTokens, rRate, rCap, records)
spend(KEYS[2], bTokens, bRate, bCap, bytes)

redis.call('HINCRBY', KEYS[3], signal .. ':bytes', bytes)
redis.call('HINCRBY', KEYS[3], signal .. ':records', records)
redis.call('HINCRBY', KEYS[3], 'bytes', bytes)
if code ~= '' then
  redis.call('HINCRBY', KEYS[3], 'would_refuse:' .. code .. ':' .. signal, 1)
end
redis.call('EXPIRE', KEYS[3], ttl)
return {1, code, retry}
`

// ---- admission ---------------------------------------------------------------------------

/**
 * The last refusal per workspace+signal, so a shipper hammering a closed door is refused
 * BEFORE its body is decoded. Held for at most 5s: an operator raising a quota should not
 * wait out a cached "no" for hours.
 */
const recentRefusals = new Map<string, { until: number; code: GuardCode; retryAfterSeconds: number; message: string }>()

export function refusedRecently(workspaceId: string, signal: TelemetrySignal, now = Date.now()): GuardDecision | null {
  if (!config.TELEMETRY_ENFORCE_LIMITS) return null
  const key = `${workspaceId}:${signal}`
  const hit = recentRefusals.get(key)
  if (!hit) return null
  if (hit.until <= now) {
    recentRefusals.delete(key)
    return null
  }
  return {
    allowed: false,
    code: hit.code,
    retryAfterSeconds: Math.max(1, Math.min(hit.retryAfterSeconds, Math.ceil((hit.until - now) / 1000) || 1)),
    message: hit.message,
  }
}

function refusalMessage(code: GuardCode, signal: TelemetrySignal, retryAfterSeconds: number): string {
  return code === 'ingest_quota_exceeded'
    ? 'Daily telemetry quota for this workspace is used up — it resets at 00:00 UTC'
    : `Ingest rate limit for ${signal} reached — retry in ${retryAfterSeconds}s`
}

export async function admitTelemetry(input: {
  workspaceId: string
  signal: TelemetrySignal
  bytes: number
  records: number
  limits: TelemetryLimits
  now?: number
}): Promise<GuardDecision> {
  const now = input.now ?? Date.now()
  const { limits } = input
  const burst = config.TELEMETRY_RATE_BURST_SECONDS
  const rRate = limits.recordsPerSecond.value ?? 0
  const bRate = limits.bytesPerSecond.value ?? 0
  const bucket = `tel:rl:${input.workspaceId}:${input.signal}`
  try {
    const [admitted, code, retry] = await client().telemetryGuard(
      `${bucket}:records`,
      `${bucket}:bytes`,
      usageKey(input.workspaceId, utcDay(now)),
      now,
      input.records,
      input.bytes,
      rRate,
      rRate * burst,
      bRate,
      bRate * burst,
      limits.bytesPerDay.value ?? 0,
      config.TELEMETRY_ENFORCE_LIMITS ? '1' : '0',
      input.signal,
      USAGE_TTL_SECONDS,
      secondsUntilUtcMidnight(now),
    )
    const guardCode = (code || null) as GuardCode | null
    if (admitted === 1 || !guardCode) return { allowed: true, wouldRefuse: guardCode }
    const retryAfterSeconds = Math.max(1, Number(retry))
    const message = refusalMessage(guardCode, input.signal, retryAfterSeconds)
    recentRefusals.set(`${input.workspaceId}:${input.signal}`, {
      until: now + Math.min(retryAfterSeconds, 5) * 1000,
      code: guardCode,
      retryAfterSeconds,
      message,
    })
    return { allowed: false, code: guardCode, retryAfterSeconds, message }
  } catch (err) {
    log.warn({ err: (err as Error).message, workspaceId: input.workspaceId }, 'ingest guard unavailable — admitting')
    return { allowed: true, wouldRefuse: null }
  }
}

// ---- usage read --------------------------------------------------------------------------

type SignalCounts = Record<TelemetrySignal, { bytes: number; records: number }>
type RefusalCounts = Partial<Record<GuardCode, Partial<Record<TelemetrySignal, number>>>>

export interface UsageDay {
  /** YYYY-MM-DD, UTC */
  day: string
  bytes: number
  signals: SignalCounts
  refused: RefusalCounts
  wouldRefuse: RefusalCounts
}

export async function readUsage(workspaceId: string, days: number, now = Date.now()): Promise<UsageDay[]> {
  const stamps = Array.from({ length: days }, (_, i) => now - i * 86_400_000)
  const pipeline = client().pipeline()
  for (const stamp of stamps) pipeline.hgetall(usageKey(workspaceId, utcDay(stamp)))
  const results = (await pipeline.exec()) ?? []
  return stamps.map((stamp, i) => {
    const hash = (results[i]?.[1] ?? {}) as Record<string, string>
    const iso = new Date(stamp).toISOString().slice(0, 10)
    const day: UsageDay = {
      day: iso,
      bytes: 0,
      signals: { logs: { bytes: 0, records: 0 }, traces: { bytes: 0, records: 0 }, metrics: { bytes: 0, records: 0 } },
      refused: {},
      wouldRefuse: {},
    }
    for (const [field, raw] of Object.entries(hash)) {
      const n = Number(raw)
      const parts = field.split(':')
      if (field === 'bytes') day.bytes = n
      else if (parts.length === 3 && (parts[0] === 'refused' || parts[0] === 'would_refuse')) {
        const target = parts[0] === 'refused' ? day.refused : day.wouldRefuse
        const code = parts[1] as GuardCode
        ;(target[code] ??= {})[parts[2] as TelemetrySignal] = n
      } else if (parts.length === 2 && parts[0]! in day.signals && (parts[1] === 'bytes' || parts[1] === 'records')) {
        day.signals[parts[0] as TelemetrySignal][parts[1]] = n
      }
    }
    return day
  })
}

// ---- drop rules --------------------------------------------------------------------------

export interface CompiledDropRule extends DropLabelRule {
  matcher: RegExp
}

/** `*` any run of characters, `?` exactly one; everything else literal. */
export function globToRegExp(glob: string): RegExp {
  const body = glob
    .split('')
    .map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.+^${}()|[\]\\/-]/g, '\\$&')))
    .join('')
  return new RegExp(`^${body}$`)
}

export const compileDropRules = (rules: DropLabelRule[]): CompiledDropRule[] =>
  rules.map((rule) => ({ ...rule, matcher: globToRegExp(rule.metric) }))

const dropCache = new Map<string, { expires: number; rules: CompiledDropRule[] }>()

export async function listDropRules(workspaceId: string): Promise<DropLabelRule[]> {
  const rows = await db
    .select({ metric: telemetryDropLabels.metricPattern, label: telemetryDropLabels.labelKey })
    .from(telemetryDropLabels)
    .where(eq(telemetryDropLabels.workspaceId, workspaceId))
    .orderBy(asc(telemetryDropLabels.metricPattern), asc(telemetryDropLabels.labelKey))
  return rows
}

export async function dropRulesFor(workspaceId: string): Promise<CompiledDropRule[]> {
  const hit = dropCache.get(workspaceId)
  if (hit && hit.expires > Date.now()) return hit.rules
  const rules = compileDropRules(await listDropRules(workspaceId))
  dropCache.set(workspaceId, { expires: Date.now() + config.TELEMETRY_LIMITS_CACHE_MS, rules })
  return rules
}

export function invalidateDropRules(workspaceId?: string): void {
  if (workspaceId) dropCache.delete(workspaceId)
  else dropCache.clear()
}

/** Strips matching labels in place, before the point is counted or queued. Returns labels removed. */
export function applyDropLabels(docs: MetricDocument[], rules: CompiledDropRule[]): number {
  if (!rules.length) return 0
  let removed = 0
  const perMetric = new Map<string, string[]>()
  for (const doc of docs) {
    let keys = perMetric.get(doc.metric)
    if (!keys) {
      keys = rules.filter((r) => r.matcher.test(doc.metric)).map((r) => r.label)
      perMetric.set(doc.metric, keys)
    }
    if (!keys.length || !doc.labels) continue
    const labels = doc.labels as Record<string, unknown>
    for (const key of keys) {
      if (key in labels) {
        delete labels[key]
        removed++
      }
    }
  }
  return removed
}

// ---- cardinality -------------------------------------------------------------------------

const OVERFLOW = '__overflow__'
const SAMPLE_PER_BATCH = 3
const SAMPLE_KEEP = 10
const MAX_VALUE_CHARS = 256

const labelValue = (value: unknown): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
  return text.length > MAX_VALUE_CHARS ? text.slice(0, MAX_VALUE_CHARS) : text
}

/** One series = one metric name + one exact label set, order-independent. */
export function seriesId(metric: string, labels: Record<string, unknown> | undefined): string {
  const hash = createHash('sha1').update(metric).update(' ')
  for (const key of Object.keys(labels ?? {}).sort()) hash.update(key).update('=').update(labelValue(labels![key])).update('')
  return hash.digest('hex').slice(0, 16)
}

const cardBase = (workspaceId: string, day: string) => `tel:card:${workspaceId}:${day}`
const lastSoftCheck = new Map<string, number>()

/**
 * HyperLogLogs per workspace per UTC day: one over every series, one per metric, one per
 * metric+label over that label's values, plus a few sampled values per label so a
 * reviewer can see WHAT the values look like. Metric names past
 * TELEMETRY_CARDINALITY_MAX_METRICS share one `__overflow__` estimate, so a workspace
 * minting a metric name per request cannot mint Redis keys without bound either.
 */
export async function recordCardinality(
  workspaceId: string,
  docs: MetricDocument[],
  limits: TelemetryLimits,
  now = Date.now(),
): Promise<void> {
  if (!docs.length) return
  const day = utcDay(now)
  const base = cardBase(workspaceId, day)

  interface Entry {
    series: Set<string>
    labels: Map<string, { values: Set<string>; sample: string[] }>
  }
  const byMetric = new Map<string, Entry>()
  const allSeries = new Set<string>()
  for (const doc of docs) {
    const labels = (doc.labels ?? {}) as Record<string, unknown>
    const id = seriesId(doc.metric, labels)
    allSeries.add(id)
    let entry = byMetric.get(doc.metric)
    if (!entry) byMetric.set(doc.metric, (entry = { series: new Set(), labels: new Map() }))
    entry.series.add(id)
    for (const [key, raw] of Object.entries(labels)) {
      let label = entry.labels.get(key)
      if (!label) entry.labels.set(key, (label = { values: new Set(), sample: [] }))
      const value = labelValue(raw)
      if (!label.values.has(value) && label.sample.length < SAMPLE_PER_BATCH) label.sample.push(value)
      label.values.add(value)
    }
  }

  try {
    const r = client()
    const names = [...byMetric.keys()]
    const probe = await r.pipeline().smismember(`${base}:metrics`, ...names).scard(`${base}:metrics`).exec()
    const known = (probe?.[0]?.[1] ?? []) as number[]
    let tracked = Number(probe?.[1]?.[1] ?? 0)

    const writes = r.pipeline()
    const overflowSeries = new Set<string>()
    for (const [i, name] of names.entries()) {
      const entry = byMetric.get(name)!
      if (!known[i]) {
        if (tracked >= config.TELEMETRY_CARDINALITY_MAX_METRICS) {
          for (const id of entry.series) overflowSeries.add(id)
          continue
        }
        tracked++
      }
      writes.sadd(`${base}:metrics`, name)
      writes.pfadd(`${base}:m:${name}`, ...entry.series).expire(`${base}:m:${name}`, CARDINALITY_TTL_SECONDS)
      if (entry.labels.size) {
        writes.sadd(`${base}:l:${name}`, ...entry.labels.keys()).expire(`${base}:l:${name}`, CARDINALITY_TTL_SECONDS)
      }
      for (const [key, label] of entry.labels) {
        const valuesKey = `${base}:v:${name}:${key}`
        writes.pfadd(valuesKey, ...label.values).expire(valuesKey, CARDINALITY_TTL_SECONDS)
        if (label.sample.length) {
          const sampleKey = `${base}:s:${name}:${key}`
          writes.lpush(sampleKey, ...label.sample).ltrim(sampleKey, 0, SAMPLE_KEEP - 1).expire(sampleKey, CARDINALITY_TTL_SECONDS)
        }
      }
    }
    if (overflowSeries.size) {
      writes.sadd(`${base}:metrics`, OVERFLOW)
      writes.pfadd(`${base}:m:${OVERFLOW}`, ...overflowSeries).expire(`${base}:m:${OVERFLOW}`, CARDINALITY_TTL_SECONDS)
    }
    writes.expire(`${base}:metrics`, CARDINALITY_TTL_SECONDS)
    writes.pfadd(`${base}:all`, ...allSeries).expire(`${base}:all`, CARDINALITY_TTL_SECONDS)
    await writes.exec()

    // soft limit: warn once per workspace per day, checked at most once a minute
    const limit = limits.metricSeriesPerDay.value
    if (!limit || now - (lastSoftCheck.get(workspaceId) ?? 0) < 60_000) return
    lastSoftCheck.set(workspaceId, now)
    const estimate = await r.pfcount(`${base}:all`)
    if (estimate <= limit) return
    const first = await r.set(`${base}:exceeded`, String(estimate), 'EX', CARDINALITY_TTL_SECONDS, 'NX')
    if (first === 'OK') {
      emitEvent({
        workspaceId,
        kind: 'telemetry.cardinality_exceeded',
        resourceType: 'workspace',
        resourceId: workspaceId,
        payload: { day, estimate, limit },
      })
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, workspaceId }, 'cardinality tracking unavailable')
  }
}

export interface CardinalityLabel {
  key: string
  /** estimated distinct values today */
  values: number
  sample: string[]
  /** proposed for dropping: many values AND an id-shaped name or id-shaped values */
  suspect: boolean
  reason: 'name' | 'values' | null
  /** an existing drop rule already strips it */
  dropped: boolean
}

export interface CardinalityMetric {
  metric: string
  series: number
  labels: CardinalityLabel[]
}

export interface CardinalityReport {
  day: string
  estimate: number
  limit: number | null
  exceeded: boolean
  trackedMetrics: number
  /** metric names past the tracking cap were folded into one estimate */
  overflow: boolean
  metrics: CardinalityMetric[]
}

const ID_NAME = /(^|[._-])(user|request|session|trace|span|correlation|transaction)[._-]?id$/i
const ID_VALUE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|\d{10,})$/i

export function suspectLabel(key: string, values: number, sample: string[]): Pick<CardinalityLabel, 'suspect' | 'reason'> {
  if (values < config.TELEMETRY_CARDINALITY_SUSPECT_MIN) return { suspect: false, reason: null }
  if (ID_NAME.test(key)) return { suspect: true, reason: 'name' }
  const idLike = sample.filter((v) => ID_VALUE.test(v)).length
  if (sample.length && idLike * 2 >= sample.length) return { suspect: true, reason: 'values' }
  return { suspect: false, reason: null }
}

export async function readCardinality(
  workspaceId: string,
  opts: { limit: number; seriesLimit: number | null; rules: DropLabelRule[]; now?: number },
): Promise<CardinalityReport> {
  const now = opts.now ?? Date.now()
  const base = cardBase(workspaceId, utcDay(now))
  const r = client()
  const names = await r.smembers(`${base}:metrics`)
  const counts = names.length ? ((await names.reduce((p, n) => p.pfcount(`${base}:m:${n}`), r.pipeline()).exec()) ?? []) : []
  const estimate = await r.pfcount(`${base}:all`)

  const ranked = names
    .map((metric, i) => ({ metric, series: Number(counts[i]?.[1] ?? 0) }))
    .sort((a, b) => b.series - a.series || a.metric.localeCompare(b.metric))
    .slice(0, opts.limit)

  const labelKeys = ranked.length
    ? ((await ranked.reduce((p, m) => p.smembers(`${base}:l:${m.metric}`), r.pipeline()).exec()) ?? [])
    : []
  const compiled = compileDropRules(opts.rules)

  const detail = r.pipeline()
  const slots: Array<{ metric: string; key: string }> = []
  ranked.forEach((m, i) => {
    for (const key of ((labelKeys[i]?.[1] ?? []) as string[]).sort()) {
      slots.push({ metric: m.metric, key })
      detail.pfcount(`${base}:v:${m.metric}:${key}`).lrange(`${base}:s:${m.metric}:${key}`, 0, SAMPLE_KEEP - 1)
    }
  })
  const detailed = slots.length ? ((await detail.exec()) ?? []) : []

  const labelsByMetric = new Map<string, CardinalityLabel[]>()
  slots.forEach((slot, i) => {
    const values = Number(detailed[i * 2]?.[1] ?? 0)
    const sample = [...new Set((detailed[i * 2 + 1]?.[1] ?? []) as string[])]
    const label: CardinalityLabel = {
      key: slot.key,
      values,
      sample: sample.slice(0, 5),
      ...suspectLabel(slot.key, values, sample),
      dropped: compiled.some((rule) => rule.label === slot.key && rule.matcher.test(slot.metric)),
    }
    const list = labelsByMetric.get(slot.metric) ?? []
    list.push(label)
    labelsByMetric.set(slot.metric, list)
  })

  return {
    day: new Date(now).toISOString().slice(0, 10),
    estimate,
    limit: opts.seriesLimit,
    exceeded: opts.seriesLimit !== null && estimate > opts.seriesLimit,
    trackedMetrics: names.filter((n) => n !== OVERFLOW).length,
    overflow: names.includes(OVERFLOW),
    metrics: ranked.map((m) => ({
      ...m,
      labels: (labelsByMetric.get(m.metric) ?? []).sort((a, b) => b.values - a.values || a.key.localeCompare(b.key)),
    })),
  }
}
