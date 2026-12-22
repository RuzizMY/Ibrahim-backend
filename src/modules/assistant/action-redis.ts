import type { Redis } from 'ioredis'
import { createRedis } from '../../redis.js'

let redis: Redis | null = null

/** Lazily opened: most turns never execute an approved write, and a connection per boot is waste. */
export const actionRedis = (): Redis => (redis ??= createRedis('assistant-actions'))

export const closeAssistantActions = (): void => {
  redis?.disconnect()
  redis = null
}
