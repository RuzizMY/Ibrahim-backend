import type { Redis } from 'ioredis'
import { AppError } from '../../lib/errors.js'

/**
 * Fixed 1s window in redis, shared by the two public runtimes (§15.2, §22.8).
 * Redis down fails open: availability over throttling.
 */
export async function enforceFixedWindow(redis: Redis, key: string, limitRps: number, message: string): Promise<void> {
  const windowKey = `${key}:${Math.floor(Date.now() / 1000)}`
  let count: number
  try {
    count = await redis.incr(windowKey)
    if (count === 1) await redis.expire(windowKey, 2)
  } catch {
    return
  }
  if (count > limitRps) throw new AppError('rate_limited', message, 429)
}
