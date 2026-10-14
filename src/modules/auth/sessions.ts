import { randomBytes } from 'node:crypto'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'

export interface SessionData {
  userId: string
  ip?: string
  userAgent?: string
  /** SSO sessions only: what the provider needs to end ITS session at sign-out. */
  idToken?: string
  createdAt: string
}

const PREFIX = 'sess:'
const ttlSeconds = () => config.SESSION_TTL_SECONDS

export async function createSession(redis: Redis, data: Omit<SessionData, 'createdAt'>): Promise<string> {
  const id = randomBytes(32).toString('base64url')
  await redis.set(
    PREFIX + id,
    JSON.stringify({ ...data, createdAt: new Date().toISOString() } satisfies SessionData),
    'EX',
    ttlSeconds(),
  )
  return id
}

const REVOKED_PREFIX = 'sess-revoked:'

/**
 * Sliding expiry (§4.1): every successful read extends the TTL.
 * A session created before its user's revocation cutoff is refused and deleted.
 */
export async function getSession(redis: Redis, id: string): Promise<SessionData | null> {
  const raw = await redis.get(PREFIX + id)
  if (!raw) return null
  const session = JSON.parse(raw) as SessionData
  const revokedAt = await redis.get(REVOKED_PREFIX + session.userId)
  if (revokedAt && Date.parse(session.createdAt) < Number(revokedAt)) {
    await redis.del(PREFIX + id)
    return null
  }
  await redis.expire(PREFIX + id, ttlSeconds())
  return session
}

/**
 * Signs a user out everywhere: every session created before now stops working.
 *
 * Sessions carry no per-user index and the keyspace is shared with far larger
 * data, so rather than scanning for them this stores a cutoff that `getSession`
 * checks. It only has to outlive one session TTL — a session unused for that long
 * has expired on its own.
 */
export async function revokeUserSessions(redis: Redis, userId: string): Promise<void> {
  await redis.set(REVOKED_PREFIX + userId, String(Date.now()), 'EX', ttlSeconds())
}

export async function destroySession(redis: Redis, id: string): Promise<void> {
  await redis.del(PREFIX + id)
}

