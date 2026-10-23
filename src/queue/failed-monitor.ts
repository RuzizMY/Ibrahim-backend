import type { Redis } from 'ioredis'
import type { Logger } from 'pino'
import { config } from '../config.js'
import { emitEvent, esClient } from '../events/index.js'
import { getQueue } from './index.js'
import { acquireLock } from './lock.js'
import { QUEUE_NAMES, type QueueName } from './types.js'

/** same stream as recordIngestMetrics / the scraper (observe/service.ts METRIC_INDEX) */
const METRIC_INDEX = 'ibrahim-metrics'
const TICK_LOCK_KEY = 'ibrahim:queue-failed-monitor:tick'
const LAST_COUNTS_KEY = 'ibrahim:queue-failed-monitor:last'

export interface FailedSetFinding {
  queue: QueueName
  failed: number
  previous: number | null
  reason: 'threshold' | 'growth'
}

/**
 * Compare this pass's failed counts against the previous pass and the threshold.
 * Pure, so the alert rule is testable without Redis.
 *  - `threshold`: the failed set is at/over the line and was below it last pass (or
 *    there was no last pass) — one event on crossing, not one per minute while high.
 *  - `growth`: already over the line and still growing — failures are ongoing.
 */
export function evaluateFailedCounts(
  current: Partial<Record<QueueName, number>>,
  previous: Partial<Record<QueueName, number>>,
  threshold: number,
): FailedSetFinding[] {
  const out: FailedSetFinding[] = []
  for (const [queue, failed] of Object.entries(current) as [QueueName, number][]) {
    const prev = previous[queue]
    if (failed < threshold) continue
    if (prev === undefined || prev < threshold) out.push({ queue, failed, previous: prev ?? null, reason: 'threshold' })
    else if (failed > prev) out.push({ queue, failed, previous: prev, reason: 'growth' })
  }
  return out
}

/**
 * One pass: read getFailedCount for every known queue, write a `queue.failed` self-metric
 * per queue, and log + emit an event for each finding. Returns the findings (tests).
 */
export async function runFailedSetCheck(
  redis: Redis,
  log: Logger,
  queues: readonly QueueName[] = QUEUE_NAMES,
  threshold = config.QUEUE_FAILED_ALERT_THRESHOLD,
): Promise<FailedSetFinding[]> {
  const counts = await Promise.all(queues.map(async (q) => [q, await getQueue(q).getFailedCount()] as const))
  const current = Object.fromEntries(counts) as Record<QueueName, number>

  const prevRaw = await redis.hgetall(LAST_COUNTS_KEY)
  const previous = Object.fromEntries(
    Object.entries(prevRaw).map(([k, v]) => [k, Number(v)]),
  ) as Partial<Record<QueueName, number>>
  await redis
    .multi()
    .hset(LAST_COUNTS_KEY, Object.fromEntries(counts.map(([q, n]) => [q, String(n)])))
    .pexpire(LAST_COUNTS_KEY, 24 * 3600_000)
    .exec()

  const ts = new Date().toISOString()
  void esClient
    .bulk({
      index: METRIC_INDEX,
      refresh: false,
      operations: counts.flatMap(([queue, value]) => [
        { create: {} },
        {
          '@timestamp': ts,
          workspaceId: 'system',
          serviceId: 'ibrahim-worker',
          metric: 'queue.failed',
          value,
          labels: { kind: 'queue', queue },
        },
      ]),
    })
    .catch((err: Error) => log.debug({ err: err.message }, 'queue failed-count metric dropped'))

  const findings = evaluateFailedCounts(current, previous, threshold)
  for (const f of findings) {
    log.warn({ ...f, threshold }, `queue "${f.queue}" failed set ${f.reason === 'growth' ? 'still growing' : 'over threshold'}`)
    emitEvent({
      workspaceId: 'system',
      kind: f.reason === 'growth' ? 'queue.failed.growing' : 'queue.failed.threshold',
      resourceType: 'queue',
      resourceId: f.queue,
      payload: { failed: f.failed, previous: f.previous, threshold },
    })
  }
  return findings
}

/**
 * Periodic failed-set monitor (IMPROVEMENT.md P1 "Nothing alerts on failed jobs"). Every
 * worker replica runs the timer; a SET NX lock that lives for ~one interval (never
 * released) makes exactly one replica do the pass per interval. `intervalMs <= 0`
 * disables it.
 */
export function startFailedSetMonitor(
  redis: Redis,
  log: Logger,
  intervalMs = config.QUEUE_FAILED_MONITOR_INTERVAL_MS,
): { stop: () => void } {
  if (intervalMs <= 0) return { stop: () => {} }
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      if (!(await acquireLock(redis, TICK_LOCK_KEY, Math.max(1_000, intervalMs - 1_000)))) return
      await runFailedSetCheck(redis, log)
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'queue failed-set check failed')
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void tick(), intervalMs)
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}
