import { randomBytes } from 'node:crypto'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'

export interface SessionData {
  userId: string
  ip?: string
  userAgent?: string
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

/** Sliding expiry (§4.1): every successful read extends the TTL. */
export async function getSession(redis: Redis, id: string): Promise<SessionData | null> {
  const raw = await redis.get(PREFIX + id)
  if (!raw) return null
  await redis.expire(PREFIX + id, ttlSeconds())
  return JSON.parse(raw)
}

export async function destroySession(redis: Redis, id: string): Promise<void> {
  await redis.del(PREFIX + id)
}
