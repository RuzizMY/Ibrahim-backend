import { config, isProd } from '../config.js'

/**
 * Process-wide shutdown state + the SIGTERM/SIGINT choreography every entrypoint
 * shares:
 *
 *   1. flip `shuttingDown` — every /readyz answers 503 from here on, so the load
 *      balancer / orchestrator stops routing new traffic to this instance;
 *   2. keep serving for SHUTDOWN_DRAIN_MS while that propagates;
 *   3. run the entrypoint's close sequence (app.close() etc.);
 *   4. exit — or, if any of that hangs, hard-exit at SHUTDOWN_TIMEOUT_MS.
 *
 * A second signal while shutting down is ignored (pm2 and k8s both re-send), so the
 * close sequence never runs twice against half-closed handles.
 */

interface Logger {
  info: (obj: object, msg?: string) => void
  warn: (obj: object, msg?: string) => void
  error: (obj: object, msg?: string) => void
  fatal?: (obj: object, msg?: string) => void
}

let shuttingDown = false

export function isShuttingDown(): boolean {
  return shuttingDown
}

/** Fail readiness now. Exported for tests and for code paths that begin a shutdown themselves. */
export function markShuttingDown(): void {
  shuttingDown = true
}

/** Test seam: a test that flips readiness puts it back afterwards. */
export function resetShutdownState(): void {
  shuttingDown = false
}

export function shutdownDrainMs(): number {
  return config.SHUTDOWN_DRAIN_MS ?? (isProd ? 5_000 : 0)
}

const finalizers: Array<() => Promise<void>> = []

/**
 * Work that must run after the entrypoint's close sequence and before exit — today the
 * OTel SDK flush, which has to outlive the requests it is tracing. Errors are swallowed:
 * a collector that is down must not turn a clean shutdown into exit 1.
 */
export function onShutdownFinal(fn: () => Promise<void>): void {
  finalizers.push(fn)
}

async function runFinalizers(): Promise<void> {
  await Promise.allSettled(finalizers.map((fn) => fn()))
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export interface GracefulShutdownOptions {
  log: Logger
  /** who is shutting down, for the log line */
  name: string
  /** the entrypoint's own teardown — closes servers, queues, pools */
  close: () => Promise<void>
  /** override SHUTDOWN_DRAIN_MS (the worker has no load balancer to drain from) */
  drainMs?: number
  timeoutMs?: number
  exit?: (code: number) => void
}

/**
 * Returns the handler (so tests can drive it without sending real signals) and
 * installs it on SIGINT/SIGTERM.
 */
export function installGracefulShutdown(opts: GracefulShutdownOptions): (signal: string) => Promise<void> {
  const exit = opts.exit ?? ((code: number) => process.exit(code))
  let started = false
  const handler = async (signal: string): Promise<void> => {
    if (started) {
      opts.log.warn({ signal }, `${opts.name}: already shutting down — signal ignored`)
      return
    }
    started = true
    markShuttingDown()
    const timeoutMs = opts.timeoutMs ?? config.SHUTDOWN_TIMEOUT_MS
    const hard = setTimeout(() => {
      opts.log.error({ signal, timeoutMs }, `${opts.name}: shutdown timed out — forcing exit`)
      exit(1)
    }, timeoutMs)
    hard.unref()

    const drainMs = opts.drainMs ?? shutdownDrainMs()
    opts.log.info({ signal, drainMs }, `${opts.name} shutting down`)
    if (drainMs > 0) await sleep(drainMs)
    try {
      await opts.close()
      await runFinalizers()
      clearTimeout(hard)
      exit(0)
    } catch (err) {
      opts.log.error({ err }, `${opts.name}: error during shutdown`)
      await runFinalizers()
      clearTimeout(hard)
      exit(1)
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, (s) => void handler(s))
  return handler
}

/**
 * Close a Fastify app, giving in-flight requests `graceMs` and then severing every
 * remaining socket. Long-lived responses — SSE streams, hijacked replies — never
 * finish on their own, so without the cut `app.close()` waits on them forever.
 */
export async function closeFastify(
  app: { close: () => Promise<unknown>; server: { closeAllConnections?: () => void } },
  graceMs: number = config.SHUTDOWN_CLOSE_GRACE_MS,
): Promise<void> {
  const cut = setTimeout(() => app.server.closeAllConnections?.(), graceMs)
  cut.unref()
  try {
    await app.close()
  } finally {
    clearTimeout(cut)
  }
}

let processHandlersInstalled = false

/**
 * A rejected promise nobody awaited is a bug, but not one worth taking the whole
 * process (and every other in-flight request) down for: log it loudly and carry on.
 * An uncaught exception leaves the process in an unknown state: log and exit 1, and
 * let pm2 / the orchestrator restart it.
 */
export function installProcessErrorHandlers(log: Logger, exit: (code: number) => void = (c) => process.exit(c)): void {
  if (processHandlersInstalled) return
  processHandlersInstalled = true
  process.on('unhandledRejection', (reason) => {
    log.error({ err: reason }, 'unhandled promise rejection')
  })
  process.on('uncaughtException', (err, origin) => {
    ;(log.fatal ?? log.error)({ err, origin }, 'uncaught exception — exiting')
    exit(1)
  })
}

/**
 * Fastify server options every HTTP entrypoint shares. `requestTimeout` bounds how
 * long a client may take to SEND its request (slowloris, a stalled upload) — Node
 * does not apply it to the response, so SSE and WebSocket upgrades are unaffected.
 * 'idle' closes keep-alive sockets on close; closeFastify() cuts the rest.
 */
export function httpServerOptions(): {
  requestTimeout: number
  connectionTimeout: number
  forceCloseConnections: 'idle'
  return503OnClosing: boolean
} {
  return {
    requestTimeout: config.SERVER_REQUEST_TIMEOUT_MS,
    connectionTimeout: config.SERVER_CONNECTION_TIMEOUT_MS,
    forceCloseConnections: 'idle',
    return503OnClosing: true,
  }
}
