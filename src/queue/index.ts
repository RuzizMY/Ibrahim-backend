import { Queue, Worker, type Processor } from 'bullmq'
import type { Redis } from 'ioredis'
import { createRedis } from '../redis.js'
import type { QueueName, QueuePayloads } from './types.js'

let connection: Redis | null = null
const queues = new Map<QueueName, Queue>()

/**
 * How long a finished job stays in Redis. BullMQ's own default is FOREVER, for
 * completed and failed alike — and the schedulers here (scrapes, alert
 * evaluation, sweeps) finish a job every few seconds, so without a bound the
 * keyspace only ever grows until Redis refuses writes and every queue stalls.
 * Nothing reads a finished job back: run state lives in Postgres. A job that
 * passes its own `removeOn*` still wins over these.
 */
const FINISHED_JOB_RETENTION = {
  removeOnComplete: { age: 3600, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 3600, count: 1_000 },
}

function getConnection(): Redis {
  if (!connection) connection = createRedis('bullmq')
  return connection
}

export function getQueue<N extends QueueName>(name: N): Queue<QueuePayloads[N]> {
  let q = queues.get(name)
  if (!q) {
    q = new Queue(name, { connection: getConnection(), defaultJobOptions: FINISHED_JOB_RETENTION })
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
