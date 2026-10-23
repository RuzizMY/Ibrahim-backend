import { config } from '../config.js'

/**
 * P1 — exponential backoff with a ceiling, as a BullMQ custom backoff type.
 *
 * Plain `exponential` from 2s doubles past an hour by attempt 12, so "many attempts"
 * would really mean "a few attempts and then a very long wait"; capped near a minute,
 * 200 attempts ride out ~3h of downtime while still probing every minute.
 *
 * `createWorker` registers this as every worker's `settings.backoffStrategy` (BullMQ only
 * consults it for non-built-in types), so any worker on any queue can retry a job that
 * carries `{ type: 'cappedExponential', delay, maxDelay }`. The Go telemetry worker
 * implements the same type by name (`ibrahim-ingest-go/internal/bullmq/worker.go`).
 */
export const CAPPED_EXPONENTIAL = 'cappedExponential'

export function cappedExponentialDelay(attemptsMade: number, base: number, cap: number, jitter = Math.random()): number {
  const raw = Math.pow(2, Math.max(0, attemptsMade - 1)) * base
  const capped = Math.min(raw, cap)
  // 80–100% of the ceiling: thousands of delayed jobs must not all wake on the same tick
  return Math.round(capped * (0.8 + 0.2 * jitter))
}

/** BullMQ `BackoffStrategy`. Base and cap come off the job, so a job carries its own. */
export function cappedExponentialStrategy(
  attemptsMade: number,
  type?: string,
  _err?: Error,
  job?: { opts?: { backoff?: unknown } },
): number {
  const backoff = (job?.opts?.backoff ?? {}) as { delay?: number; maxDelay?: number }
  const base = Number(backoff.delay) || config.TELEMETRY_JOB_BACKOFF_MS
  const cap = Number(backoff.maxDelay) || config.TELEMETRY_JOB_BACKOFF_MAX_MS
  // an unknown custom type: retry after the base delay rather than throwing inside BullMQ
  if (type !== CAPPED_EXPONENTIAL) return base
  return cappedExponentialDelay(attemptsMade, base, cap)
}
