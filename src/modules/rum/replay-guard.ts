import { pino } from 'pino'
import { config } from '../../config.js'
import { utcDay } from '../telemetry/guards.js'
import { rumRedis, rumUsageKey, type RumGuardCode } from './guards.js'

/**
 * docs/ANALYTICS.md R4 §7.9 — the replay quotas, per APPLICATION, decided BEFORE a segment's
 * body is read (from its Content-Length):
 *
 *   - sessions/day: a session's first segment opens it; past the limit new sessions are not
 *     recorded (events still flow — this guard never touches the event path);
 *   - bytes/day: compressed bytes stored for the app today;
 *   - one session: RUM_REPLAY_SESSION_MAX_BYTES in total (the SDK stops at the same line).
 *
 * Unlike the event guards these are ENFORCED regardless of TELEMETRY_ENFORCE_LIMITS: replay
 * is opt-in per app, so there is no existing traffic a rollout could break, and what it
 * costs is object storage. One Lua script, atomic.
 *
 * The session's DAY is fixed by its first segment and kept in Redis, so every segment of one
 * recording lands under one prefix (`rum-replay/<ws>/<app>/<day>/<session>/`) even when the
 * session crosses midnight — that prefix is what erasure and the sweep delete.
 *
 * Fails OPEN on a Redis error (today's day, admitted), like the other RUM guards: the hard
 * bounds that matter for safety — the per-segment body limit and the app switch — do not
 * depend on Redis.
 */

const log = pino({ name: 'rum-replay-guard', level: config.LOG_LEVEL })

const LUA = `
local bytes = tonumber(ARGV[1])
local limS, limB, sessMax = tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local today, ttl = ARGV[5], tonumber(ARGV[6])
local day = redis.call('HGET', KEYS[1], 'day')
local isNew = 0
if not day then
  local n = tonumber(redis.call('GET', KEYS[2]) or '0')
  if limS > 0 and n >= limS then
    redis.call('HINCRBY', KEYS[4], 'refused:rum_replay_sessions_exceeded', 1)
    return {0, 'rum_replay_sessions_exceeded', ''}
  end
  day = today
  isNew = 1
end
local sb = tonumber(redis.call('HGET', KEYS[1], 'bytes') or '0')
if sb + bytes > sessMax then
  redis.call('HINCRBY', KEYS[4], 'refused:rum_replay_session_full', 1)
  return {0, 'rum_replay_session_full', day}
end
local db = tonumber(redis.call('GET', KEYS[3]) or '0')
if limB > 0 and db + bytes > limB then
  redis.call('HINCRBY', KEYS[4], 'refused:rum_replay_bytes_exceeded', 1)
  return {0, 'rum_replay_bytes_exceeded', day}
end
if isNew == 1 then
  redis.call('HSET', KEYS[1], 'day', day)
  redis.call('INCR', KEYS[2])
  redis.call('EXPIRE', KEYS[2], ttl)
  redis.call('HINCRBY', KEYS[4], 'replay_sessions', 1)
end
redis.call('HINCRBY', KEYS[1], 'bytes', bytes)
redis.call('EXPIRE', KEYS[1], ttl)
redis.call('INCRBY', KEYS[3], bytes)
redis.call('EXPIRE', KEYS[3], ttl)
redis.call('HINCRBY', KEYS[4], 'replay_bytes', bytes)
redis.call('EXPIRE', KEYS[4], ${8 * 86_400})
return {1, '', day}
`

/** yyyy-mm-dd, UTC — the folder a recording lives in */
export const replayDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

export type ReplayDecision =
  | { allowed: true; day: string }
  | { allowed: false; code: Extract<RumGuardCode, `rum_replay_${string}`>; message: string; retryAfterSeconds: number }

const MESSAGES: Record<string, string> = {
  rum_replay_sessions_exceeded: 'This application recorded its replay sessions for today — new sessions are not recorded',
  rum_replay_bytes_exceeded: 'This application stored its replay bytes for today',
  rum_replay_session_full: 'This session reached its recording limit',
}

let defined = false

export async function admitReplay(input: {
  appId: string
  sessionId: string
  bytes: number
  sessionsPerDay: number | null
  bytesPerDay: number | null
  now?: number
}): Promise<ReplayDecision> {
  const now = input.now ?? Date.now()
  const today = replayDay(now)
  const r = rumRedis() as ReturnType<typeof rumRedis> & {
    rumReplayGuard?: (...args: Array<string | number>) => Promise<[number, string, string]>
  }
  try {
    if (!defined) {
      r.defineCommand('rumReplayGuard', { numberOfKeys: 4, lua: LUA })
      defined = true
    }
    const compact = utcDay(now)
    const [ok, code, day] = await r.rumReplayGuard!(
      `rum:replay:s:${input.appId}:${input.sessionId}`,
      `rum:replay:sessions:${input.appId}:${compact}`,
      `rum:replay:bytes:${input.appId}:${compact}`,
      rumUsageKey(input.appId, compact),
      input.bytes,
      input.sessionsPerDay ?? 0,
      input.bytesPerDay ?? 0,
      config.RUM_REPLAY_SESSION_MAX_BYTES,
      today,
      2 * 86_400,
    )
    if (ok === 1) return { allowed: true, day: day || today }
    const until = Math.ceil((Date.parse(`${today}T00:00:00.000Z`) + 86_400_000 - now) / 1000)
    return {
      allowed: false,
      code: code as Extract<RumGuardCode, `rum_replay_${string}`>,
      message: MESSAGES[code] ?? 'Replay refused',
      // a full session never comes back; a daily quota does at UTC midnight
      retryAfterSeconds: code === 'rum_replay_session_full' ? 86_400 : Math.max(1, until),
    }
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'replay guard unavailable — admitting')
    return { allowed: true, day: today }
  }
}

/** For tests: forget a session's day and bytes. */
export async function forgetReplaySession(appId: string, sessionId: string): Promise<void> {
  await rumRedis().del(`rum:replay:s:${appId}:${sessionId}`)
}
