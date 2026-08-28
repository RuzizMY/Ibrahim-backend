import { Queue, Worker, type Processor } from 'bullmq'
import type { Redis } from 'ioredis'
import { createRedis } from '../redis.js'
import type { QueueName, QueuePayloads } from './types.js'

let connection: Redis | null = null
const queues = new Map<QueueName, Queue>()

function getConnection(): Redis {
  if (!connection) connection = createRedis('bullmq')
  return connection
}

export function getQueue<N extends QueueName>(name: N): Queue<QueuePayloads[N]> {
  let q = queues.get(name)
  if (!q) {
    q = new Queue(name, { connection: getConnection() })
    queues.set(name, q)
  }
  return q as Queue<QueuePayloads[N]>
}

export function createWorker<N extends QueueName>(
  name: N,
  processor: Processor<QueuePayloads[N]>,
  opts: { concurrency?: number } = {},
): Worker<QueuePayloads[N]> {
  return new Worker(name, processor, {
    connection: createRedis(`worker:${name}`),
    concurrency: opts.concurrency ?? 5,
  })
}

export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()))
  queues.clear()
  if (connection) {
    connection.disconnect()
    connection = null
  }
}
