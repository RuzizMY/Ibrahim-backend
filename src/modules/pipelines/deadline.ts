/**
 * A job's timeout, with time spent waiting on something shared left out.
 *
 * `PIPELINE_JOB_TIMEOUT_MS` is a bound on the JOB's work. A `docker-build` that
 * queues behind another build for the Docker host (pipelines/buildlock.ts) is
 * not working, and counting that queue against it meant a build that waited ten
 * minutes for the host had five left to build and push — a busy host turned
 * into failed builds that would have passed on an idle one.
 *
 * `pause()` / `resume()` nest, so two waits that overlap count once. The work
 * bound still holds: only paused time is given back, never extra.
 */
export class JobDeadline {
  private remainingMs: number
  private startedAt: number
  private timer: ReturnType<typeof setTimeout> | null = null
  private pauses = 0
  private fired = false
  private done = false
  private waiters: (() => void)[] = []

  constructor(
    limitMs: number,
    private readonly onExpire: () => void,
    private readonly now: () => number = Date.now,
  ) {
    this.remainingMs = limitMs
    this.startedAt = this.now()
    this.arm()
  }

  private arm(): void {
    this.timer = setTimeout(() => {
      this.timer = null
      this.fired = true
      this.onExpire()
      for (const wake of this.waiters.splice(0)) wake()
    }, Math.max(0, this.remainingMs))
  }

  /**
   * Resolves when the deadline fires; never resolves once cleared. What lets a
   * step that does its work on the worker (scan, push, a BuildKit client) be
   * abandoned at the timeout instead of holding the job — and its build-host
   * slot — for as long as a starved host takes to answer.
   */
  whenExpired(): Promise<void> {
    if (this.fired) return Promise.resolve()
    if (this.done) return new Promise<void>(() => {})
    return new Promise<void>((resolve) => this.waiters.push(resolve))
  }

  /** stop the clock — the job is waiting on something it does not control */
  pause(): void {
    if (this.done || this.fired) return
    if (this.pauses++ > 0) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.remainingMs -= this.now() - this.startedAt
  }

  /** start it again with whatever was left when it paused */
  resume(): void {
    if (this.done || this.fired || this.pauses === 0) return
    if (--this.pauses > 0) return
    this.startedAt = this.now()
    this.arm()
  }

  /** ms of work time left; negative once past */
  remaining(): number {
    if (this.pauses > 0 || this.fired) return this.fired ? Math.min(0, this.remainingMs) : this.remainingMs
    return this.remainingMs - (this.now() - this.startedAt)
  }

  get expired(): boolean {
    return this.fired
  }

  clear(): void {
    this.done = true
    this.waiters = []
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}
