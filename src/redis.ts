import { Redis } from 'ioredis'
import { config } from './config.js'

/** True when a purpose names a BullMQ connection (Queue or Worker). */
const isQueuePurpose = (purpose: string): boolean => purpose === 'bullmq' || purpose.startsWith('worker:')

/** The queue Redis URL: QUEUE_REDIS_URL, else REDIS_URL. */
export function queueRedisUrl(): string {
  return config.QUEUE_REDIS_URL ?? config.REDIS_URL
}

/** Is the queue on a Redis of its own? (false = one Redis for everything) */
export function queueRedisIsSeparate(): boolean {
  return queueRedisUrl() !== config.REDIS_URL
}

/**
 * A connection to the general Redis (REDIS_URL): sessions, caches, locks, rate limits,
 * pub/sub. A BullMQ purpose (`bullmq`, `worker:*`) is routed to the queue Redis instead,
 * so a caller can never put a Queue/Worker on the cache instance by accident.
 */
export function createRedis(purpose: string): Redis {
  if (isQueuePurpose(purpose)) return createQueueRedis(purpose)
  return new Redis(config.REDIS_URL, {
    connectionName: `ibrahim:${purpose}`,
    maxRetriesPerRequest: 2,
    lazyConnect: false,
  })
}

/**
 * A connection to the queue Redis (QUEUE_REDIS_URL, falling back to REDIS_URL) — for
 * BullMQ itself and anything that must read beside it (depth, INFO memory, bull keys).
 * BullMQ requires maxRetriesPerRequest: null on queue/worker connections.
 */
export function createQueueRedis(purpose: string): Redis {
  return new Redis(queueRedisUrl(), {
    connectionName: `ibrahim:${purpose}`,
    maxRetriesPerRequest: null,
    lazyConnect: false,
  })
}
