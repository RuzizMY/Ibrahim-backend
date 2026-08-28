import { Redis } from 'ioredis'
import { config } from './config.js'

export function createRedis(purpose: string): Redis {
  return new Redis(config.REDIS_URL, {
    connectionName: `ibrahim:${purpose}`,
    // BullMQ requires maxRetriesPerRequest: null on queue/worker connections
    maxRetriesPerRequest: purpose === 'bullmq' || purpose.startsWith('worker:') ? null : 2,
    lazyConnect: false,
  })
}
