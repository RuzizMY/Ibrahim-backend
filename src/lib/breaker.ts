import { isTest } from '../config.js'
import { AppError } from './errors.js'

/**
 * A minimal circuit breaker — closed / open / half-open — for calls to a dependency
 * that can go away (Elasticsearch, a git provider, an identity provider).
 *
 *   closed     calls pass; `failureThreshold` consecutive failures open it
 *   open       calls fail fast with BreakerOpenError for `cooldownMs`
 *   half-open  after the cooldown, `halfOpenMax` trial calls pass; a success closes
 *              it, a failure re-opens it for another cooldown
 *
 * Failing fast is the point: when a dependency is down, waiting out a 10s timeout per
 * request ties up the event loop's sockets and the caller's pool slots for nothing.
 * `isFailure` lets a caller say which errors count — a 404 from a provider is an
 * answer, not an outage.
 */

export type BreakerState = 'closed' | 'open' | 'half-open'

export interface BreakerOptions {
  /** consecutive failures that open the circuit (default 5) */
  failureThreshold?: number
  /** how long it stays open before a trial call is allowed (default 30s) */
  cooldownMs?: number
  /** trial calls allowed at once while half-open (default 1) */
  halfOpenMax?: number
  /** which errors count against the dependency (default: all) */
  isFailure?: (err: unknown) => boolean
  /** false = pass-through (breakerFor() turns breakers off under test) */
  enabled?: boolean
  /** injectable clock for tests */
  now?: () => number
  onStateChange?: (name: string, from: BreakerState, to: BreakerState) => void
}

/** An AppError, so the error handler answers 503 `dependency_unavailable` in the usual envelope. */
export class BreakerOpenError extends AppError {
  constructor(
    readonly breaker: string,
    readonly retryAfterMs: number,
  ) {
    super(
      'dependency_unavailable',
      `${breaker} is unavailable (circuit open) — retry in ${Math.ceil(retryAfterMs / 1000)}s`,
      503,
      { dependency: breaker, retryAfterMs },
    )
    this.name = 'BreakerOpenError'
  }
}

export class CircuitBreaker {
  private state: BreakerState = 'closed'
  private failures = 0
  private openedAt = 0
  private trials = 0
  private readonly threshold: number
  private readonly cooldownMs: number
  private readonly halfOpenMax: number
  private readonly isFailure: (err: unknown) => boolean
  private readonly now: () => number

  constructor(
    readonly name: string,
    private readonly opts: BreakerOptions = {},
  ) {
    this.threshold = Math.max(1, opts.failureThreshold ?? 5)
    this.cooldownMs = Math.max(0, opts.cooldownMs ?? 30_000)
    this.halfOpenMax = Math.max(1, opts.halfOpenMax ?? 1)
    this.isFailure = opts.isFailure ?? (() => true)
    this.now = opts.now ?? Date.now
  }

  get currentState(): BreakerState {
    // an expired open circuit reads as half-open even before the next call
    if (this.state === 'open' && this.now() - this.openedAt >= this.cooldownMs) return 'half-open'
    return this.state
  }

  async exec<T>(fn: () => Promise<T>): Promise<T> {
    if (this.opts.enabled === false) return fn()
    this.beforeCall()
    let ok = false
    try {
      const value = await fn()
      ok = true
      return value
    } catch (err) {
      if (this.isFailure(err)) this.onFailure()
      else ok = true // an answer from a live dependency, just not the one we wanted
      throw err
    } finally {
      if (ok) this.onSuccess()
    }
  }

  /** Back to closed — for tests and for an operator who knows better. */
  reset(): void {
    this.transition('closed')
    this.failures = 0
    this.trials = 0
  }

  private beforeCall(): void {
    if (this.state === 'open') {
      const waited = this.now() - this.openedAt
      if (waited < this.cooldownMs) throw new BreakerOpenError(this.name, this.cooldownMs - waited)
      this.transition('half-open')
      this.trials = 0
    }
    if (this.state === 'half-open') {
      if (this.trials >= this.halfOpenMax) throw new BreakerOpenError(this.name, this.cooldownMs)
      this.trials++
    }
  }

  private onSuccess(): void {
    this.failures = 0
    if (this.state === 'half-open') {
      this.trials = 0
      this.transition('closed')
    }
  }

  private onFailure(): void {
    if (this.state === 'half-open') {
      this.trials = 0
      this.open()
      return
    }
    this.failures++
    if (this.failures >= this.threshold) this.open()
  }

  private open(): void {
    this.openedAt = this.now()
    this.failures = 0
    this.transition('open')
  }

  private transition(to: BreakerState): void {
    if (to === this.state) return
    const from = this.state
    this.state = to
    this.opts.onStateChange?.(this.name, from, to)
  }
}

const registry = new Map<string, CircuitBreaker>()

/** One shared breaker per dependency name (per process). Options apply on first use. */
export function breakerFor(name: string, opts?: BreakerOptions): CircuitBreaker {
  let b = registry.get(name)
  if (!b) {
    // off under test: suites stub dependencies to fail on purpose, and a circuit one
    // test opened would fail the next test's unrelated call
    b = new CircuitBreaker(name, { enabled: !isTest, ...opts })
    registry.set(name, b)
  }
  return b
}

/** Snapshot for diagnostics / tests. */
export function breakerStates(): Record<string, BreakerState> {
  return Object.fromEntries([...registry].map(([k, b]) => [k, b.currentState]))
}

/**
 * Network-level failures and 5xx/429 count against a dependency; a 4xx is the
 * dependency answering. Matches fetch's TypeError/AbortError/TimeoutError and errors
 * carrying a `status` / `statusCode` / `meta.statusCode` (the ES client's shape).
 */
export function isDependencyFailure(err: unknown): boolean {
  if (err instanceof BreakerOpenError) return false
  const e = err as { name?: string; status?: number; statusCode?: number; meta?: { statusCode?: number } }
  const status = e?.status ?? e?.statusCode ?? e?.meta?.statusCode
  if (typeof status === 'number' && status > 0) return status >= 500 || status === 429
  return true
}

class UpstreamStatus extends Error {
  constructor(readonly res: Response) {
    super(`upstream answered ${res.status}`)
  }
}

/**
 * `fetch` with a timeout and the named breaker around it. A 5xx or 429 *response*
 * counts against the dependency but is still returned to the caller, which keeps
 * its own status handling; network errors and timeouts count and are re-thrown.
 * While the circuit is open this throws BreakerOpenError (503) without a request.
 * An explicit `init.signal` replaces the timeout.
 */
export async function breakerFetch(
  breakerName: string,
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = 15_000,
  opts?: BreakerOptions,
): Promise<Response> {
  const breaker = breakerFor(breakerName, opts)
  try {
    return await breaker.exec(async () => {
      const res = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) })
      if (res.status >= 500 || res.status === 429) throw new UpstreamStatus(res)
      return res
    })
  } catch (err) {
    if (err instanceof UpstreamStatus) return err.res
    throw err
  }
}

/** `host` of a URL for a per-host breaker name; never throws. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'invalid-url'
  }
}
