import type { Job, Processor } from 'bullmq'

export class ProcessorTimeoutError extends Error {
  constructor(
    readonly queue: string,
    readonly timeoutMs: number,
    readonly jobId: string | undefined,
  ) {
    super(`processor for queue "${queue}" timed out after ${timeoutMs}ms (job ${jobId ?? '?'})`)
    this.name = 'ProcessorTimeoutError'
  }
}

/**
 * Wall-clock cap for one processor call (IMPROVEMENT.md P1). On expiry the returned
 * promise REJECTS with ProcessorTimeoutError — BullMQ then fails / retries the job and
 * frees the concurrency slot. It cannot kill the work: JS has no preemption, so the
 * original call keeps running in the background. Two mitigations:
 *  - the processor receives an AbortSignal (BullMQ's third `signal` argument, chained
 *    to any signal BullMQ itself passes) that aborts at the deadline, so code that
 *    threads it into fetch / driver calls does stop;
 *  - `onTimeout` is called so the caller can log loudly that work is still running.
 * `timeoutMs <= 0` returns the processor unchanged.
 */
export function withProcessorTimeout<T, R>(
  queue: string,
  processor: Processor<T, R>,
  timeoutMs: number,
  onTimeout?: (err: ProcessorTimeoutError, job: Job<T, R>) => void,
): Processor<T, R> {
  if (!timeoutMs || timeoutMs <= 0) return processor
  return (job, token, signal) => {
    const controller = new AbortController()
    const forward = () => controller.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) forward()
      else signal.addEventListener('abort', forward, { once: true })
    }
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new ProcessorTimeoutError(queue, timeoutMs, job.id)
        controller.abort(err)
        try {
          onTimeout?.(err, job)
        } catch {
          /* a logging hook must never mask the timeout */
        }
        reject(err)
      }, timeoutMs)
    })
    const work = Promise.resolve().then(() => processor(job, token, controller.signal))
    // the abandoned work may still reject later; never let that surface as unhandled
    work.catch(() => {})
    return Promise.race([work, deadline]).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forward)
    })
  }
}
