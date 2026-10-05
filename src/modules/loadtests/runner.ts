import type { Job } from 'bullmq'
import { eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { loadTestRuns } from '../../db/schema/loadtests.js'
import { emitEvent } from '../../events/index.js'
import { vault } from '../../lib/vault.js'
import type { QueuePayloads } from '../../queue/types.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { createRedis } from '../../redis.js'
import { loadTestRows, serializeRows } from './data.js'
import type {
  CompiledTest,
  EngineSnapshot,
  EngineWindow,
  GuardArgs,
  GuardProbeVerdict,
  PerformanceEngine,
  RunSummary,
  ThresholdResult,
} from './engine.js'
import type { ExecResult, GeneratorHost } from './hosts.js'
import { engineFor } from './k6.js'
import {
  addToHistogram,
  generatorResult,
  mergeSnapshots,
  mergeSummaries,
  mergeThresholds,
  sharesOf,
  splitProblem,
  type GeneratorRecord,
  type Histogram,
} from './merge.js'
import { allowOnlyFor, blockedCidrsFor, type HostPin } from './netguard.js'
import { resolveHost } from './runners.js'
import { declaredHosts, type RunLimits, type TestDefinition, type TestMode } from './schemas.js'
import { definitionOf, loadTestCancelKey, loadTestChannel, type LoadTestRunRow } from './service.js'

/**
 * K6_TESTING §16 — the load test worker.
 *
 * One queue job is one run, and the job holds its slot for the whole test. The
 * program never executes in this process: it runs in a container on the chosen
 * host, with a CPU and memory limit, no capabilities, and a list of address
 * ranges it must refuse to dial. This process only starts it, asks it every two
 * seconds how it is doing, and reads the report it leaves behind.
 *
 * L4: a run may have several generators. Each is given a slice of the virtual
 * users and of the request-rate cap, they start together, and their counters
 * and reports are merged (`merge.ts`). One generator is the same code path with
 * a list of one — and its result is the engine's own report, unmerged.
 *
 * Per-run isolation: the processor never throws. Every failure lands on the run
 * row as a status and a sentence.
 */

const log = pino({ name: 'loadtest-runner', level: config.LOG_LEVEL })

const POLL_MS = 2000
/** points kept on the row; a longer run is thinned, never truncated at the end */
const MAX_POINTS = 900
const MAX_LOG_LINES = 500
/** engine output kept per second; the rest is counted (see RunState.log) */
const LOG_LINES_PER_SECOND = 20
const MAX_SUMMARY_BYTES = 8 * 1024 * 1024
/** time the engine gets beyond its own declared duration to wind down and write its report */
const WIND_DOWN_SECONDS = 60
/** L4: what a host may spend pulling an image and scheduling before its own deadline starts to bite */
const HOST_STARTUP_SECONDS = 300
/** L5: shared memory given to a generator that runs a browser */
const BROWSER_SHM_MB = 1024

let runnerRedis: Redis | null = null
function redis(): Redis {
  if (!runnerRedis) runnerRedis = createRedis('loadtest-runner')
  return runnerRedis
}

export interface SeriesPoint {
  /** seconds since the run started */
  t: number
  vus: number
  /** requests per second over the last interval */
  rps: number
  /** mean latency over the last interval — exact, derived from the cumulative mean */
  avgMs: number | null
  /** p95 since the start of the run — the engine keeps no windowed percentile */
  p95Ms: number | null
  /** share of the last interval's requests that failed, 0..1 */
  errorRate: number
  /**
   * L2 — percentiles over THIS interval, from the windows the users reported.
   * Null when none arrived (script mode, or an interval with no report); read
   * from 10%-wide buckets, so high by at most that.
   */
  wP50Ms?: number | null
  wP95Ms?: number | null
  wP99Ms?: number | null
  /** responses in this interval by class: 2xx · 3xx · 4xx · 5xx · none (no response) */
  codes?: Record<string, number>
}

/** Window reports merged since the last point was cut. */
export class WindowAccumulator {
  private latency = new Map<number, number>()
  private interval: Record<string, number> = {}
  /** every status seen in the run, by exact code */
  readonly totals: Record<string, number> = {}
  /**
   * L4: every response time of the run, and of each step — never cut. These are
   * what a percentile across several generators is read from.
   */
  readonly overall: Histogram = new Map()
  readonly steps = new Map<string, Histogram>()

  add(window: EngineWindow): void {
    addToHistogram(this.overall, window.latency)
    for (const [key, buckets] of Object.entries(window.steps ?? {})) {
      let own = this.steps.get(key)
      if (!own) this.steps.set(key, (own = new Map()))
      addToHistogram(own, buckets)
    }
    for (const [upper, count] of window.latency) this.latency.set(upper, (this.latency.get(upper) ?? 0) + count)
    for (const [status, count] of Object.entries(window.statuses)) {
      this.totals[status] = (this.totals[status] ?? 0) + count
      const code = Number(status)
      const cls = code >= 200 && code < 600 ? `${Math.floor(code / 100)}xx` : 'none'
      this.interval[cls] = (this.interval[cls] ?? 0) + count
    }
  }

  /** What arrived since the last call, then start over. Null when nothing did. */
  cut(): Pick<SeriesPoint, 'wP50Ms' | 'wP95Ms' | 'wP99Ms' | 'codes'> | null {
    const buckets = [...this.latency.entries()].sort((a, b) => a[0] - b[0])
    const total = buckets.reduce((sum, [, count]) => sum + count, 0)
    const codes = this.interval
    this.latency = new Map()
    this.interval = {}
    if (total === 0 && Object.keys(codes).length === 0) return null
    // the upper bound of the bucket the q-th request falls in
    const at = (q: number): number | null => {
      if (total === 0) return null
      let cumulative = 0
      for (const [upper, count] of buckets) {
        cumulative += count
        if (cumulative >= q * total) return upper
      }
      return buckets.at(-1)![0]
    }
    return { wP50Ms: at(0.5), wP95Ms: at(0.95), wP99Ms: at(0.99), codes }
  }
}

interface LogLine {
  t: string
  stream: 'stdout' | 'stderr' | 'system'
  line: string
}

/**
 * Two cumulative snapshots → what happened between them. Requests, the mean and
 * the failure share are all exact differences; only p95 stays cumulative, and
 * the point says so by its name in the UI.
 */
export function windowPoint(prev: EngineSnapshot | null, next: EngineSnapshot, seconds: number, t: number): SeriesPoint {
  const before = prev ?? { vus: 0, requests: 0, failedRate: 0, avgMs: 0, p95Ms: null }
  const requests = Math.max(0, next.requests - before.requests)
  const failed = Math.max(0, next.failedRate * next.requests - before.failedRate * before.requests)
  const latencySum = next.avgMs * next.requests - before.avgMs * before.requests
  return {
    t,
    vus: next.vus,
    rps: seconds > 0 ? requests / seconds : 0,
    avgMs: requests > 0 ? Math.max(0, latencySum / requests) : null,
    p95Ms: next.p95Ms,
    errorRate: requests > 0 ? Math.min(1, failed / requests) : 0,
  }
}

/** Keep every other point once the list is full — a long run loses resolution evenly. */
export function thinSeries(points: SeriesPoint[]): SeriesPoint[] {
  if (points.length <= MAX_POINTS) return points
  return points.filter((_, i) => i % 2 === 0)
}

/** Replace every secret value with `***`. Short values are left alone: masking "1" would shred the log. */
function masker(secrets: string[]): (line: string) => string {
  const values = secrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length)
  if (values.length === 0) return (line) => line
  return (line) => values.reduce((acc, value) => acc.split(value).join('***'), line)
}

class RunState {
  readonly logs: LogLine[] = []
  readonly windows = new WindowAccumulator()
  series: SeriesPoint[] = []
  constructor(
    private readonly runId: string,
    private readonly mask: (line: string) => string,
  ) {}

  private second = 0
  private inSecond = 0
  private dropped = 0

  /**
   * A run whose every request fails prints a warning per request — thousands a
   * second, observed on the first live check. Only the tail is kept anyway, so
   * past a budget per second the lines are counted, not stored or published:
   * the first ones say what is wrong, and the count says how often.
   */
  log(stream: LogLine['stream'], raw: string): void {
    if (!raw.trim()) return
    const now = Math.floor(Date.now() / 1000)
    if (now !== this.second) {
      const dropped = this.dropped
      this.second = now
      this.inSecond = 0
      this.dropped = 0
      if (dropped > 0) this.keep('system', `${dropped} more lines like these were not kept`)
    }
    if (stream !== 'system' && ++this.inSecond > LOG_LINES_PER_SECOND) {
      this.dropped += 1
      return
    }
    this.keep(stream, raw)
  }

  private keep(stream: LogLine['stream'], raw: string): void {
    const entry: LogLine = { t: new Date().toISOString(), stream, line: this.mask(raw).slice(0, 2000) }
    this.logs.push(entry)
    // keep the END of the output: the last lines are where the failure is
    if (this.logs.length > MAX_LOG_LINES) this.logs.shift()
    void publishRealtimeEvent(redis(), loadTestChannel(this.runId), entry, 'log').catch(() => {})
  }

  point(point: SeriesPoint): void {
    this.series = thinSeries([...this.series, point])
    void publishRealtimeEvent(redis(), loadTestChannel(this.runId), point, 'point').catch(() => {})
  }

  async set(patch: Partial<typeof loadTestRuns.$inferInsert>): Promise<void> {
    await db.update(loadTestRuns).set(patch).where(eq(loadTestRuns.id, this.runId))
    if (patch.status) {
      void publishRealtimeEvent(
        redis(),
        loadTestChannel(this.runId),
        { status: patch.status, error: patch.error ?? null },
        'status',
      ).catch(() => {})
    }
  }
}

const cancelled = async (runId: string): Promise<boolean> => (await redis().exists(loadTestCancelKey(runId))) === 1

/** What the engine asked for against what this run may have. Null = within limits. */
export function limitBreach(req: { maxVus: number; durationSeconds: number; browserVus?: number }, limits: RunLimits): string | null {
  const browsers = req.browserVus ?? 0
  if (browsers > (limits.maxBrowserVus ?? 0)) {
    return `This test asks for ${browsers} browser${browsers === 1 ? '' : 's'}; the limit for its environment is ${limits.maxBrowserVus ?? 0}. Nothing was sent.`
  }
  if (req.maxVus > limits.maxVus) {
    return `This test asks for ${req.maxVus} virtual users; the limit for its environment is ${limits.maxVus}. Nothing was sent.`
  }
  if (req.durationSeconds > limits.maxDurationSeconds + 30) {
    return `This test would run for ${req.durationSeconds}s; the limit for its environment is ${limits.maxDurationSeconds}s. Nothing was sent.`
  }
  if (req.durationSeconds <= 0) {
    return 'This test declares no duration (a fixed number of iterations has no time bound). Give it stages or a duration.'
  }
  return null
}

/**
 * L2 — say on the watched resources' own timelines that load started or stopped.
 * These are ordinary platform events, so the charts that already draw events
 * (a node's, a monitored service's) draw these with no new read path, and
 * `/events` lists them. Fire-and-forget, like every event.
 */
function markRun(run: LoadTestRunRow, definition: TestDefinition, phase: 'started' | 'finished', message: string): void {
  const payload = { message, runId: run.id, testId: run.testId, testName: run.testName, number: run.number }
  const kind = `loadtest.run_${phase}`
  const base = { workspaceId: run.workspaceId, kind, actor: run.createdBy ?? undefined, payload }
  emitEvent({ ...base, resourceType: 'load_test', resourceId: run.testId })
  const { nodeId, serviceId } = definition.watch
  if (nodeId) emitEvent({ ...base, resourceType: 'node', resourceId: nodeId })
  if (serviceId) emitEvent({ ...base, resourceType: 'monitored_service', resourceId: serviceId })
}

interface Generator {
  host: GeneratorHost
  record: GeneratorRecord
  compiled: CompiledTest
  guard: GuardArgs
  /** the last counters it reported; cumulative, so a finished generator's still count */
  snapshot: EngineSnapshot | null
  finished: boolean
  result: ExecResult | null
  /** removed by us because another generator died — not a failure of its own */
  stopped: boolean
  parsed: { summary: RunSummary; thresholds: ThresholdResult[] } | null
}

/** Who carries this run. A row from before L4, or with one generator, is `runner_id` and nothing else. */
function generatorPlan(run: LoadTestRunRow): Array<{ runnerId: string | null; weight: number; label: string | null }> {
  const stored = (run.generators ?? []) as GeneratorRecord[]
  if (stored.length > 1) return stored.map((g) => ({ runnerId: g.runnerId, weight: g.weight, label: g.label }))
  return [{ runnerId: run.runnerId, weight: 1, label: null }]
}

async function execute(run: LoadTestRunRow, state: RunState, engine: PerformanceEngine, env: Record<string, string>): Promise<void> {
  const definition = definitionOf(run)
  const limits = run.limits as RunLimits
  const mode = run.mode as TestMode
  const plan = generatorPlan(run)
  const weights = plan.map((p) => p.weight)
  const shares = sharesOf(weights)
  const distributed = plan.length > 1
  // builder runs are recompiled from the snapshot (deterministic) so the step and
  // threshold maps exist; a script run executes the script exactly as stored
  const whole = engine.compile({ mode, definition, script: run.script })

  await state.set({ status: 'validating' })
  // Test data is read before a container exists: an upload that is gone or past
  // the ceiling fails here, as one sentence, with nothing started.
  const dataFiles: Array<{ name: string; content: string }> = []
  if (whole.dataFile && definition.data) {
    const data = await loadTestRows(run.workspaceId, definition.data)
    dataFiles.push({ name: whole.dataFile, content: serializeRows(data.rows) })
    state.log('system', `test data: ${data.rows.length} rows from ${definition.data.filename || 'the uploaded file'} (${data.columns.join(', ')})`)
  }

  // What the generators may dial. A script names any URL it likes, so in script
  // mode the list is the hosts the test declares and nothing else (L4); a
  // builder test cannot leave its target, and keeps the platform's egress policy.
  let blockedCidrs: string[]
  let pins: HostPin[] = []
  // A browser is held to the same list in either mode (L5): a page asks other
  // machines for things by itself — scripts, fonts, trackers — and those are
  // nobody's approved target.
  if (whole.browser || (mode === 'script' && config.LOADTEST_SCRIPT_HOST_ALLOWLIST)) {
    const hosts = declaredHosts(definition)
    if (hosts.length === 0) throw new Error('This test declares no host it calls, so the load generator could reach nothing. Nothing was sent.')
    const only = await allowOnlyFor(run.workspaceId, hosts)
    blockedCidrs = only.blockedCidrs
    pins = only.pins
    state.log('system', `this ${whole.browser ? 'test' : 'script'} may reach only: ${hosts.join(', ')}`)
  } else {
    blockedCidrs = await blockedCidrsFor(run.workspaceId)
  }

  const generators: Generator[] = []
  const records = (): GeneratorRecord[] => (distributed ? generators.map((g) => g.record) : [])
  const named = (g: Generator, text: string): string => (distributed ? `${g.record.label}: ${text}` : text)
  let marked = false
  try {
    for (const [index, choice] of plan.entries()) {
      const host = await resolveHost(run.workspaceId, choice.runnerId)
      const share = shares[index]!
      generators.push({
        host,
        record: {
          runnerId: choice.runnerId,
          label: choice.label ?? host.label,
          kind: host.kind,
          weight: choice.weight,
          share,
          status: 'pending',
          error: null,
          result: null,
        },
        // a slice is held to its part of anything that adds across generators
        compiled: distributed ? engine.compile({ mode, definition, script: run.script, share }) : whole,
        guard: {
          limits: distributed ? { ...limits, maxRps: Math.max(1, Math.floor(limits.maxRps * share)) } : limits,
          blockedCidrs,
          ...(distributed ? { shard: { index, weights } } : {}),
        },
        snapshot: null,
        finished: false,
        result: null,
        stopped: false,
        parsed: null,
      })
    }
    state.log(
      'system',
      distributed
        ? `load generators: ${generators.map((g) => `${g.record.label} (${Math.round(g.record.share * 100)}%)`).join(', ')}`
        : `load generator: ${generators[0]!.record.label}`,
    )

    if (whole.browser && distributed) {
      throw new Error('A test that drives a browser runs on one load generator. Nothing was sent.')
    }
    const image = engine.image(whole.browser)
    // a browser needs more memory than the engine alone, and room in shared memory
    const hostLimits = whole.browser ? { ...limits, memoryMb: limits.browserMemoryMb ?? Math.max(limits.memoryMb, 4096) } : limits
    const probeFiles = whole.browser ? [engine.guardProbe()] : []
    // allSettled, not all: a host still creating its container when another one
    // fails must be allowed to finish, or the cleanup below would miss it
    const started = await Promise.allSettled(
      generators.map((g, index) =>
        g.host.start({
          runId: run.id,
          workspaceId: run.workspaceId,
          index,
          image,
          env: g.host.addressGuardInEnv ? { ...env, ...engine.guardEnv(g.guard) } : env,
          dir: engine.workDir,
          files: [...g.compiled.files, ...dataFiles, ...probeFiles],
          limits: hostLimits,
          pins,
          shmMb: whole.browser ? BROWSER_SHM_MB : 0,
          deadlineSeconds: limits.maxDurationSeconds + WIND_DOWN_SECONDS + HOST_STARTUP_SECONDS,
        }),
      ),
    )
    for (const [index, outcome] of started.entries()) {
      if (outcome.status === 'rejected') throw new Error(named(generators[index]!, (outcome.reason as Error)?.message ?? String(outcome.reason)))
    }

    // Ask the engine what the program needs BEFORE it sends a request. In script
    // mode this is the only place the caps can be checked: the profile is
    // whatever the script computes. Every generator is asked — one that cannot
    // load the program must not be found out after the others have started.
    const inspections = await Promise.all(
      generators.map((g) =>
        g.host.exec(engine.inspectCommand(g.compiled.entry), {
          timeoutMs: 60_000,
          onLine: (stream, line) => {
            if (stream === 'stderr') state.log('stderr', named(g, line))
          },
        }),
      ),
    )
    const unloadable = inspections.findIndex((i) => i.timedOut || i.exitCode !== 0)
    if (unloadable !== -1) {
      await state.set({
        status: 'failed',
        error: named(generators[unloadable]!, 'The test could not be loaded — see the output below for the line the engine rejected.'),
        finishedAt: new Date().toISOString(),
        logs: state.logs,
      })
      return
    }
    // the requirements are the whole test's: a slice is taken at run time, not here
    const requirements = engine.parseRequirements(inspections[0]!.stdout)
    const breach =
      limitBreach(requirements, limits) ??
      splitProblem(requirements.maxVus, weights) ??
      // a script that reached a browser without saying so is in the image that has none
      (requirements.browserVus > 0 && !whole.browser ? 'This script starts a browser it did not import in the usual way, so it was not given one. Nothing was sent.' : null)
    if (breach) {
      await state.set({ status: 'failed', error: breach, finishedAt: new Date().toISOString(), logs: state.logs })
      return
    }
    if (await cancelled(run.id)) {
      await state.set({ status: 'cancelled', finishedAt: new Date().toISOString(), logs: state.logs })
      return
    }

    // L5: the engine's address guard covers the engine's own sockets. A browser
    // opens its own, so before any page is opened it is asked for an address
    // nothing may reach, under this run's guard, on this host. Anything but a
    // refusal by the engine ends the run here.
    if (whole.browser) {
      for (const g of generators) {
        let verdict: GuardProbeVerdict | null = null
        const probe = await g.host.exec(engine.guardProbeCommand(g.guard, { addressGuardInEnv: g.host.addressGuardInEnv }), {
          timeoutMs: 120_000,
          keepStdout: false,
          onLine: (_stream, line) => {
            verdict = engine.parseGuardProbe(line) ?? verdict
          },
        })
        if ((verdict as GuardProbeVerdict | null) !== 'blocked') {
          const why =
            verdict === 'open'
              ? 'the browser reached for an address it must never reach'
              : probe.timedOut
                ? 'the browser did not start within two minutes'
                : verdict === 'unknown'
                  ? 'the browser was stopped, but not in a way that shows the guard did it'
                  : `the check exited with code ${probe.exitCode} and gave no answer`
          await state.set({
            status: 'failed',
            error: named(g, `The browser's address guard could not be confirmed on this load generator: ${why}. Nothing was sent to the target.`),
            finishedAt: new Date().toISOString(),
            logs: state.logs,
          })
          return
        }
      }
      state.log('system', 'browser address guard confirmed')
      if (await cancelled(run.id)) {
        await state.set({ status: 'cancelled', finishedAt: new Date().toISOString(), logs: state.logs })
        return
      }
    }

    await state.set({ status: 'starting' })
    const startedAt = Date.now()
    for (const g of generators) g.record.status = 'running'
    await state.set({ status: 'running', startedAt: new Date(startedAt).toISOString(), generators: records() })
    markRun(run, definition, 'started', `Load test "${run.testName}" #${run.number} started — up to ${requirements.maxVus} users for ${requirements.durationSeconds}s`)
    marked = true
    state.log('system', `up to ${requirements.maxVus} virtual users for ${requirements.durationSeconds}s, capped at ${limits.maxRps} requests/s`)

    const deadlineMs = (requirements.durationSeconds + WIND_DOWN_SECONDS) * 1000
    let outcome: 'finished' | 'cancelled' | 'generator_failed' = 'finished'
    const running = generators.map((g) =>
      g.host
        .exec(engine.runCommand(g.compiled.entry, g.guard, { addressGuardInEnv: g.host.addressGuardInEnv }), {
          timeoutMs: deadlineMs,
          keepStdout: false,
          onLine: (stream, line) => {
            // a window report is data, not output: it never reaches the log
            const window = engine.parseWindow(line)
            if (window) state.windows.add(window)
            else state.log(stream, named(g, line))
          },
        })
        .catch((err: Error): ExecResult => {
          g.record.error = err.message
          return { exitCode: -1, stdout: '', timedOut: false }
        })
        .then((result) => {
          g.result = result
          g.finished = true
          // nothing is running there any more, whatever it last reported
          if (g.snapshot) g.snapshot = { ...g.snapshot, vus: 0 }
        }),
    )
    const allFinished = (): boolean => generators.every((g) => g.finished)

    // the poll loop: live counters, the cancel flag, and a periodic save so a
    // reload mid-run shows the chart so far
    let prev: EngineSnapshot | null = null
    let prevAt = startedAt
    let ticks = 0
    while (!allFinished()) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
      if (allFinished()) break
      if (await cancelled(run.id)) {
        outcome = 'cancelled'
        await state.set({ status: 'stopping' })
        await Promise.all(generators.map((g) => g.host.remove()))
        break
      }
      // A generator that died while the others carry on leaves a run that is no
      // longer the test that was asked for: part of the load is simply missing.
      // Stop the rest rather than report a number for a different test.
      const dead = generators.find((g) => g.finished && g.result && !g.result.timedOut && engine.classifyExit(g.result.exitCode) === 'failed')
      if (distributed && dead) {
        outcome = 'generator_failed'
        await state.set({ status: 'stopping' })
        await Promise.all(
          generators
            .filter((g) => !g.finished)
            .map((g) => {
              g.stopped = true
              return g.host.remove()
            }),
        )
        break
      }
      const live = generators.filter((g) => !g.finished)
      const polled = await Promise.all(
        live.map(async (g) => {
          const answer = await g.host.exec(engine.pollCommand(), { timeoutMs: 5000 }).catch(() => null)
          return answer && answer.exitCode === 0 ? engine.parsePoll(answer.stdout) : null
        }),
      )
      // a point is cut only when every running generator answered: a sum with
      // one of them missing would chart a dip that never happened
      if (polled.every((snapshot) => snapshot !== null)) {
        live.forEach((g, i) => {
          if (!g.finished) g.snapshot = polled[i]!
        })
        const merged = mergeSnapshots(generators.map((g) => g.snapshot))
        if (merged) {
          const now = Date.now()
          state.point({
            ...windowPoint(prev, merged, (now - prevAt) / 1000, Math.round((now - startedAt) / 1000)),
            ...(state.windows.cut() ?? {}),
          })
          prev = merged
          prevAt = now
        }
      }
      if (++ticks % 5 === 0) await state.set({ series: state.series }).catch(() => {})
    }
    await Promise.all(running)

    const finishedAt = new Date().toISOString()
    if (outcome === 'cancelled') {
      for (const g of generators) g.record.status = 'stopped'
      await state.set({ status: 'cancelled', finishedAt, series: state.series, logs: state.logs, generators: records() })
      return
    }
    if (generators.some((g) => g.result?.timedOut)) {
      for (const g of generators) g.record.status = g.result?.timedOut ? 'failed' : 'stopped'
      await state.set({
        status: 'timeout',
        error: `The load generator was still running ${WIND_DOWN_SECONDS}s past its declared duration and was stopped.`,
        finishedAt,
        series: state.series,
        logs: state.logs,
        generators: records(),
      })
      return
    }

    // Each generator's own report. One that left none, or ended badly, means the
    // run has no result — never a summary of the ones that did finish.
    let failure: string | null = null
    for (const g of generators) {
      if (g.stopped) {
        g.record.status = 'stopped'
        continue
      }
      const exitCode = g.result?.exitCode ?? -1
      const exit = engine.classifyExit(exitCode)
      const report = await g.host.readFile(engine.summaryPath, MAX_SUMMARY_BYTES).catch(() => null)
      g.parsed = report === null ? null : engine.parseSummary(report, g.compiled)
      if (g.parsed) g.record.result = generatorResult(g.parsed.summary)
      if (g.parsed && exit !== 'failed') {
        g.record.status = exit
        continue
      }
      g.record.status = 'failed'
      // no report means there is no result — never an empty summary that reads as a pass
      const how = g.parsed ? `exited with code ${exitCode}` : `exited with code ${exitCode} and left no report`
      g.record.error ??= how
      failure ??= distributed
        ? `${g.record.label} ${how}, so the run has no result.${outcome === 'generator_failed' ? ' The other load generators were stopped.' : ''}`
        : `The load generator ${how}.`
    }

    if (!distributed) {
      // one generator: the engine's own report is the result, untouched
      const only = generators[0]!
      if (!only.parsed) {
        await state.set({ status: 'failed', error: failure, finishedAt, series: state.series, logs: state.logs })
        return
      }
      const { thresholds } = only.parsed
      const summary: RunSummary =
        Object.keys(state.windows.totals).length > 0 ? { ...only.parsed.summary, statusCodes: state.windows.totals } : only.parsed.summary
      const exit = engine.classifyExit(only.result?.exitCode ?? -1)
      await state.set({
        status: exit === 'failed' ? 'failed' : exit === 'threshold_failed' || thresholds.some((t) => !t.ok) ? 'threshold_failed' : 'completed',
        error: exit === 'failed' ? failure : null,
        summary,
        thresholds,
        finishedAt,
        series: state.series,
        logs: state.logs,
      })
      return
    }

    const parts = generators.map((g) => (g.record.status === 'failed' || g.record.status === 'stopped' ? null : g.parsed))
    if (failure || parts.some((p) => p === null)) {
      await state.set({
        status: 'failed',
        error: failure ?? 'A load generator was stopped before it finished, so the run has no result.',
        finishedAt,
        series: state.series,
        logs: state.logs,
        generators: records(),
      })
      return
    }
    const results = parts as Array<{ summary: RunSummary; thresholds: ThresholdResult[] }>
    const merged = mergeSummaries(
      results.map((p) => p.summary),
      // the users' own histograms exist in builder mode only; without them the
      // percentiles are the largest any generator reported, and say so
      { overall: state.windows.overall, steps: whole.steps.map((step) => state.windows.steps.get(step.key) ?? null) },
    )
    const summary: RunSummary = Object.keys(state.windows.totals).length > 0 ? { ...merged, statusCodes: state.windows.totals } : merged
    const thresholds = mergeThresholds(results.map((p) => p.thresholds))
    await state.set({
      status: thresholds.some((t) => !t.ok) || generators.some((g) => g.record.status === 'threshold_failed') ? 'threshold_failed' : 'completed',
      error: null,
      summary,
      thresholds,
      finishedAt,
      series: state.series,
      logs: state.logs,
      generators: records(),
    })
  } finally {
    await Promise.all(generators.map((g) => g.host.remove()))
    // whichever way it ended — a chart that shows where load began must show where it stopped
    if (marked) markRun(run, definition, 'finished', `Load test "${run.testName}" #${run.number} ended`)
  }
}

export async function processLoadTestRun(job: Job<QueuePayloads['loadtest-runs']>): Promise<void> {
  const { runId } = job.data
  const [run] = await db.select().from(loadTestRuns).where(eq(loadTestRuns.id, runId)).limit(1)
  // only a queued run starts: a redelivered job must never generate a second burst
  if (!run || run.status !== 'queued') return

  const secrets = await vault.getAll('load_test', run.testId).catch(() => ({}) as Record<string, string>)
  const state = new RunState(run.id, masker(Object.values(secrets)))
  try {
    if (await cancelled(run.id)) {
      await state.set({ status: 'cancelled', finishedAt: new Date().toISOString() })
      return
    }
    const definition = definitionOf(run)
    const env: Record<string, string> = {
      ...Object.fromEntries(definition.variables.map((v) => [v.key, v.value])),
      // a secret wins over a plain variable of the same name
      ...secrets,
      BASE_URL: definition.target.baseUrl,
      IBRAHIM_TEST_RUN_ID: run.id,
    }
    await execute(run, state, engineFor(run.engine), env)
  } catch (err) {
    const message = (err as Error).message ?? String(err)
    log.warn({ runId, err: message }, 'load test run failed')
    state.log('system', message)
    await state
      .set({ status: 'failed', error: message.slice(0, 1000), finishedAt: new Date().toISOString(), series: state.series, logs: state.logs })
      .catch(() => {})
  } finally {
    await redis().del(loadTestCancelKey(run.id)).catch(() => {})
  }
}
