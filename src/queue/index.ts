import { Queue, Worker, type BackoffStrategy, type Processor } from 'bullmq'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../config.js'
import { createQueueRedis } from '../redis.js'
import { cappedExponentialStrategy } from './backoff.js'
import { policyJobOptions, queuePolicy } from './policies.js'
import { withProcessorTimeout } from './timeout.js'
import type { QueueName, QueuePayloads } from './types.js'

const workerLog = pino({ name: 'queue', level: config.LOG_LEVEL })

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
  if (!connection) connection = createQueueRedis('bullmq')
  return connection
}

export function getQueue<N extends QueueName>(name: N): Queue<QueuePayloads[N]> {
  let q = queues.get(name)
  if (!q) {
    // per-queue attempts + backoff (policies.ts); a job's own add() opts still win
    q = new Queue(name, {
      connection: getConnection(),
      defaultJobOptions: { ...FINISHED_JOB_RETENTION, ...policyJobOptions(name) },
    })
    queues.set(name, q)
  }
  return q as Queue<QueuePayloads[N]>
}

export function createWorker<N extends QueueName>(
  name: N,
  processor: Processor<QueuePayloads[N]>,
  opts: {
    concurrency?: number
    /** processor wall-clock cap; defaults to the queue policy's, 0 disables */
    timeoutMs?: number
    lockDuration?: number
    stalledInterval?: number
    maxStalledCount?: number
    /** custom backoff for non-built-in types; defaults to `cappedExponential` (backoff.ts) */
    backoffStrategy?: BackoffStrategy
  } = {},
): Worker<QueuePayloads[N]> {
  const timeoutMs = opts.timeoutMs ?? queuePolicy(name).timeoutMs
  const wrapped = withProcessorTimeout(name, processor, timeoutMs, (err, job) => {
    // the work itself is NOT cancelled — say so, so a slow job that later finishes (or
    // keeps holding a connection) is explainable from the logs
    workerLog.error(
      { queue: name, jobId: job.id, jobName: job.name, timeoutMs, attemptsMade: job.attemptsMade },
      `${err.message}; the job is failed but its work may still be running in this process`,
    )
  })
  return new Worker(name, wrapped, {
    connection: createQueueRedis(`worker:${name}`),
    concurrency: opts.concurrency ?? 5,
    lockDuration: opts.lockDuration ?? config.WORKER_LOCK_DURATION_MS,
    stalledInterval: opts.stalledInterval ?? config.WORKER_STALLED_INTERVAL_MS,
    maxStalledCount: opts.maxStalledCount ?? config.WORKER_MAX_STALLED_COUNT,
    // P1: every worker understands the capped-exponential type, so a job carrying it can
    // never hit BullMQ's "Unknown backoff strategy" on whichever worker picks it up
    settings: { backoffStrategy: opts.backoffStrategy ?? cappedExponentialStrategy },
  })
}

/**
 * Ping the queue Redis (QUEUE_REDIS_URL, or REDIS_URL when not set apart) — /readyz's
 * `queue` check. Uses the shared Queue connection rather than opening one per probe.
 */
export async function pingQueueRedis(): Promise<boolean> {
  return getConnection()
    .ping()
    .then(() => true)
    .catch(() => false)
}

export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()))
  queues.clear()
  if (connection) {
    connection.disconnect()
    connection = null
  }
}
