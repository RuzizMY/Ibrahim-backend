import { Gauge, register as defaultRegistry, type Registry } from 'prom-client'
import { getQueue } from './index.js'
import { QUEUE_NAMES, type QueueName } from './types.js'

const JOB_STATES = ['waiting', 'active', 'delayed', 'prioritized', 'waiting-children', 'paused', 'failed', 'completed'] as const

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms)
    timer.unref()
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

// BullMQ connections retry commands forever (maxRetriesPerRequest: null), so during a
// Redis outage every scrape would park more commands in the offline queue — ask only
// when the connection is up
async function defaultFetchCounts(name: string): Promise<Record<string, number>> {
  const queue = getQueue(name as QueueName)
  const client = await queue.client
  if (client.status !== 'ready') throw new Error(`redis ${client.status}`)
  return queue.getJobCounts(...JOB_STATES)
}

export interface QueueDepthOptions {
  /** how long a scrape waits on Redis before serving the previous snapshot */
  timeoutMs?: number
  /** a snapshot younger than this is served without asking Redis again */
  cacheMs?: number
  /** test seams */
  registry?: Registry
  fetchCounts?: (queue: string) => Promise<Record<string, number>>
}

/**
 * `bullmq_queue_jobs{queue,state}`, read on scrape. Cached and time-boxed: a slow or
 * down Redis must cost /metrics a stale number, never a hung scrape. Idempotent — only
 * the first call in a process registers.
 */
export function registerQueueDepthMetrics(opts: QueueDepthOptions = {}): void {
  const registry = opts.registry ?? defaultRegistry
  if (registry.getSingleMetric('bullmq_queue_jobs')) return
  const timeoutMs = opts.timeoutMs ?? 1_000
  const cacheMs = opts.cacheMs ?? 10_000
  const fetchCounts = opts.fetchCounts ?? defaultFetchCounts

  // last good counts per queue: one queue timing out keeps its previous value rather
  // than vanishing from the scrape (a gap reads as "queue gone", a stale value doesn't)
  const last = new Map<string, Record<string, number>>()
  let takenAt = 0
  let inflight: Promise<void> | null = null

  const refresh = (): Promise<void> =>
    (inflight ??= Promise.allSettled(
      QUEUE_NAMES.map(async (queue) => last.set(queue, await within(fetchCounts(queue), timeoutMs))),
    )
      .then(() => {
        takenAt = Date.now()
      })
      .finally(() => {
        inflight = null
      }))

  new Gauge({
    name: 'bullmq_queue_jobs',
    help: 'BullMQ jobs per queue and state (sampled on scrape, cached)',
    labelNames: ['queue', 'state'],
    registers: [registry],
    async collect() {
      if (Date.now() - takenAt > cacheMs) {
        // every fetch is bounded by timeoutMs, so this wait is too
        await refresh()
      }
      this.reset()
      for (const [queue, counts] of last) {
        for (const [state, count] of Object.entries(counts)) this.set({ queue, state }, count)
      }
    },
  })
}
