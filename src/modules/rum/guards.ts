import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { createRedis } from '../../redis.js'
import { secondsUntilUtcMidnight, utcDay } from '../telemetry/guards.js'

/**
 * docs/ANALYTICS.md §5.2 / §7.9 — RUM ingest guards, per APPLICATION.
 *
 * The same three rules as the telemetry guards (O2), on a different key:
 *   - counters before enforcement: TELEMETRY_ENFORCE_LIMITS off ⇒ an over-limit batch is
 *     admitted and tallied as `would_refuse`;
 *   - one Lua script, one round trip, atomic;
 *   - fail OPEN on a Redis error — the queue the batch goes to is Redis too.
 *
 * Unlike telemetry, the per-IP bucket exists: the key is public, so one client hammering
 * an app must not spend that app's whole day. The IP is truncated and hashed into the key
 * and never written anywhere else.
 */

const log = pino({ name: 'rum-guards', level: config.LOG_LEVEL })

export type RumGuardCode =
  | 'rum_rate_limited'
  | 'rum_quota_exceeded'
  // R4 — session replay (replay-guard.ts); always enforced
  | 'rum_replay_sessions_exceeded'
  | 'rum_replay_bytes_exceeded'
  | 'rum_replay_session_full'

export type RumGuardDecision =
  | { allowed: true; wouldRefuse: RumGuardCode | null }
  | { allowed: false; code: RumGuardCode; retryAfterSeconds: number; message: string }

type GuardRedis = Redis & {
  rumGuard(bucket: string, ipKey: string, usage: string, ...args: Array<string | number>): Promise<[number, string, number]>
}

let redis: GuardRedis | null = null
function client(): GuardRedis {
  if (!redis) {
    const r = createRedis('rum-guards')
    r.defineCommand('rumGuard', { numberOfKeys: 3, lua: GUARD_LUA })
    redis = r as GuardRedis
  }
  return redis
}

/** the guards' connection, shared with the replay guard (`replay-guard.ts`) */
export const rumRedis = (): Redis => client()

export function closeRumGuards(): void {
  redis?.disconnect()
  redis = null
}

const USAGE_TTL_SECONDS = 8 * 86_400
export const rumUsageKey = (appId: string, day: string) => `rum:usage:${appId}:${day}`

/**
 * KEYS: events bucket, per-IP minute counter, usage hash.
 * ARGV: now, events, rate, burst, quota, enforce, ipLimit, ttl, untilMidnight.
 */
const GUARD_LUA = `
local now = tonumber(ARGV[1])
local events = tonumber(ARGV[2])
local rate, cap = tonumber(ARGV[3]), tonumber(ARGV[4])
local quota = tonumber(ARGV[5])
local enforce = ARGV[6] == '1'
local ipLimit = tonumber(ARGV[7])
local ttl = tonumber(ARGV[8])
local untilMidnight = tonumber(ARGV[9])

local tokens = nil
if rate > 0 then
  local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
  local t, ts = tonumber(state[1]), tonumber(state[2])
  if t == nil or ts == nil then tokens = cap else tokens = math.min(cap, t + math.max(0, now - ts) / 1000 * rate) end
end
local wait = 0
if tokens ~= nil then
  local want = math.min(events, cap)
  if tokens < want then wait = math.max(1, math.ceil((want - tokens) / rate)) end
end

local ipUsed = 0
if ipLimit > 0 then ipUsed = tonumber(redis.call('GET', KEYS[2]) or '0') end
local used = tonumber(redis.call('HGET', KEYS[3], 'events') or '0')

local code, retry = '', 0
if quota > 0 and used + events > quota then
  code, retry = 'rum_quota_exceeded', untilMidnight
elseif wait > 0 then
  code, retry = 'rum_rate_limited', wait
elseif ipLimit > 0 and ipUsed + events > ipLimit then
  code, retry = 'rum_rate_limited', 60
end

if code ~= '' and enforce then
  redis.call('HINCRBY', KEYS[3], 'refused:' .. code, 1)
  redis.call('EXPIRE', KEYS[3], ttl)
  return {0, code, retry}
end

if tokens ~= nil then
  redis.call('HSET', KEYS[1], 'tokens', tostring(math.max(-cap, tokens - events)), 'ts', tostring(now))
  redis.call('PEXPIRE', KEYS[1], math.ceil(cap / rate * 2000) + 60000)
end
if ipLimit > 0 then
  redis.call('INCRBY', KEYS[2], events)
  redis.call('EXPIRE', KEYS[2], 60)
end
redis.call('HINCRBY', KEYS[3], 'events', events)
if code ~= '' then redis.call('HINCRBY', KEYS[3], 'would_refuse:' .. code, 1) end
redis.call('EXPIRE', KEYS[3], ttl)
return {1, code, retry}
`

const ipBucket = (appId: string, truncatedIp: string, now: number): string =>
  `rum:ip:${appId}:${createHash('sha256').update(truncatedIp).digest('base64url').slice(0, 16)}:${Math.floor(now / 60_000)}`

export async function admitRum(input: {
  appId: string
  events: number
  truncatedIp: string
  eventsPerDay: number | null
  eventsPerSecond: number | null
  now?: number
}): Promise<RumGuardDecision> {
  const now = input.now ?? Date.now()
  const rate = input.eventsPerSecond ?? 0
  try {
    const [admitted, code, retry] = await client().rumGuard(
      `rum:rl:${input.appId}`,
      ipBucket(input.appId, input.truncatedIp, now),
      rumUsageKey(input.appId, utcDay(now)),
      now,
      input.events,
      rate,
      rate > 0 ? Math.max(rate, config.RUM_RATE_BURST) : 0,
      input.eventsPerDay ?? 0,
      config.TELEMETRY_ENFORCE_LIMITS ? '1' : '0',
      config.RUM_IP_EVENTS_PER_MINUTE,
      USAGE_TTL_SECONDS,
      secondsUntilUtcMidnight(now),
    )
    const guardCode = (code || null) as RumGuardCode | null
    if (admitted === 1 || !guardCode) return { allowed: true, wouldRefuse: guardCode }
    const retryAfterSeconds = Math.max(1, Number(retry))
    return {
      allowed: false,
      code: guardCode,
      retryAfterSeconds,
      message:
        guardCode === 'rum_quota_exceeded'
          ? 'Daily real-user event quota for this application is used up — it resets at 00:00 UTC'
          : `Real-user event rate limit reached — retry in ${retryAfterSeconds}s`,
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, appId: input.appId }, 'rum guard unavailable — admitting')
    return { allowed: true, wouldRefuse: null }
  }
}

/** Counters that are not decisions: bots seen, events that failed validation, duplicates. */
export async function countRum(appId: string, counts: Record<string, number>, now = Date.now()): Promise<void> {
  const entries = Object.entries(counts).filter(([, n]) => n > 0)
  if (!entries.length) return
  try {
    const key = rumUsageKey(appId, utcDay(now))
    const p = client().pipeline()
    for (const [field, n] of entries) p.hincrby(key, field, n)
    p.expire(key, USAGE_TTL_SECONDS)
    await p.exec()
  } catch {
    // best-effort tally
  }
}

/**
 * §7.5 step 5 — dedup on the client event id for 24 h. Returns which ids are new. Fails
 * open (everything is new): the stored `_id` is derived from the same id, so a duplicate
 * that slips through here is still a 409 in the store, not a second row.
 */
export async function firstSeen(appId: string, eventIds: string[]): Promise<boolean[]> {
  if (!eventIds.length) return []
  try {
    const p = client().pipeline()
    for (const id of eventIds) p.set(`rum:seen:${appId}:${id}`, '1', 'EX', 86_400, 'NX')
    const res = (await p.exec()) ?? []
    return eventIds.map((_, i) => res[i]?.[1] === 'OK')
  } catch {
    return eventIds.map(() => true)
  }
}

/** A batch refused AFTER dedup must not have its retry read as a duplicate. */
export async function forgetSeen(appId: string, eventIds: string[]): Promise<void> {
  if (!eventIds.length) return
  try {
    await client().del(...eventIds.map((id) => `rum:seen:${appId}:${id}`))
  } catch {
    // the retry is then dropped as a duplicate within 24 h — logged by the caller's 429
  }
}

export interface RumUsageDay {
  day: string
  events: number
  bots: number
  invalid: number
  duplicates: number
  /** R4 — sessions that started recording, and compressed bytes stored */
  replaySessions: number
  replayBytes: number
  refused: Partial<Record<RumGuardCode, number>>
  wouldRefuse: Partial<Record<RumGuardCode, number>>
}

export async function readRumUsage(appId: string, days: number, now = Date.now()): Promise<RumUsageDay[]> {
  const stamps = Array.from({ length: days }, (_, i) => now - i * 86_400_000)
  const p = client().pipeline()
  for (const s of stamps) p.hgetall(rumUsageKey(appId, utcDay(s)))
  const res = (await p.exec()) ?? []
  return stamps.map((s, i) => {
    const h = (res[i]?.[1] ?? {}) as Record<string, string>
    const day: RumUsageDay = {
      day: new Date(s).toISOString().slice(0, 10),
      events: Number(h.events ?? 0),
      bots: Number(h.bots ?? 0),
      invalid: Number(h.invalid ?? 0),
      duplicates: Number(h.duplicates ?? 0),
      replaySessions: Number(h.replay_sessions ?? 0),
      replayBytes: Number(h.replay_bytes ?? 0),
      refused: {},
      wouldRefuse: {},
    }
    for (const [field, raw] of Object.entries(h)) {
      const [kind, code] = field.split(':')
      if (kind === 'refused' && code) day.refused[code as RumGuardCode] = Number(raw)
      if (kind === 'would_refuse' && code) day.wouldRefuse[code as RumGuardCode] = Number(raw)
    }
    return day
  })
}
