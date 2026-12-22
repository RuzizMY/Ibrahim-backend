import type { RunLimits, TestDefinition, TestMode } from './schemas.js'

/**
 * K6_TESTING §17 — the seam between the product and whatever generates load.
 *
 * The runner (`runner.ts`) owns the container, the caps, the cancel flag and the
 * stream; an engine only says what program to run, how to ask it what it needs,
 * and how to read what it produced. Everything an engine returns is already in
 * OUR shape — no engine-specific field reaches the database or the browser.
 */

export interface CompileInput {
  mode: TestMode
  definition: TestDefinition
  /** script mode: the scenario as typed */
  script: string
  /**
   * L4: the fraction of the run this program carries, 0..1. Absent = all of it.
   * It changes only thresholds on quantities that ADD across generators
   * (requests/s): a generator carrying a third must hold a third of the figure.
   */
  share?: number
}

export interface ThresholdExpectation {
  /** how the reader wrote it: "p95 < 500ms" */
  label: string
  /** where the engine reports it */
  metric: string
  expression: string
}

export interface CompiledTest {
  mode: TestMode
  /** L5: the program starts a browser, so it needs the image that has one */
  browser: boolean
  /** L5: journey step tag → the step name it stands for; empty without a builder journey */
  journey: Array<{ key: string; name: string }>
  /** files placed in the working directory, entry included */
  files: Array<{ name: string; content: string }>
  entry: string
  /** the program a reader would recognise — the generated scenario, or their own script */
  source: string
  /** builder thresholds, in the order they were declared; empty in script mode */
  expectations: ThresholdExpectation[]
  /** engine tag value → the step name it stands for */
  steps: Array<{ key: string; name: string }>
  /**
   * L1: the program reads test data from this file in the working directory — a
   * JSON array of objects, one per row. The runner writes it; the engine never
   * sees where the rows came from. Null when the test uses no data.
   */
  dataFile: string | null
}

export interface ExecutionRequirements {
  maxVus: number
  durationSeconds: number
  /** L5: how many of those users are browsers */
  browserVus: number
}

/** L5 — one web vital over the run. `p75` is the figure the vital is judged at. */
export interface VitalStats {
  p75: number | null
  avg: number | null
  med: number | null
  p95: number | null
  max: number | null
}

export interface BrowserSummary {
  /** milliseconds, except `cls`, which is a score. Null = the browser never reported it. */
  vitals: { lcp: VitalStats | null; fcp: VitalStats | null; ttfb: VitalStats | null; inp: VitalStats | null; cls: VitalStats | null }
  /** what the pages themselves requested — documents, scripts, images, calls */
  requests: number
  /** 0..1 */
  failedRate: number | null
  /** how long each journey step took, in order */
  steps: Array<LatencyStats & { name: string }>
}

/** L5: did the browser refuse an address it must never reach? */
export type GuardProbeVerdict = 'blocked' | 'open' | 'unknown'

/** One live sample: cumulative counters as the engine reports them. */
export interface EngineSnapshot {
  vus: number
  requests: number
  failedRate: number
  avgMs: number
  p95Ms: number | null
}

/**
 * L2 — what one virtual user saw since it last reported: response times as a
 * histogram and responses by status code. Many of these merge into one window,
 * which is how a percentile can be "over the last interval" at all — the
 * engine's own counters only ever give one since the start of the run.
 */
export interface EngineWindow {
  /** `[upper bound in ms, count]`, any order */
  latency: Array<[number, number]>
  /** status code → count; `0` is a request that got no response */
  statuses: Record<string, number>
  /** L4: the same histogram per step key — what lets a per-step percentile exist across generators */
  steps?: Record<string, Array<[number, number]>>
}

export interface LatencyStats {
  avg: number | null
  min: number | null
  med: number | null
  max: number | null
  p90: number | null
  p95: number | null
  p99: number | null
}

export interface StepSummary extends LatencyStats {
  name: string
  requests: number
  /** 0..1, null when the engine did not report it for this step */
  failedRate: number | null
}

export interface CheckSummary {
  name: string
  passes: number
  fails: number
}

export interface RunSummary {
  durationMs: number
  requests: number
  rps: number
  /** 0..1 */
  failedRate: number
  latency: LatencyStats
  vusMax: number
  iterations: number
  /** `items` names each check — which assertion failed, not only how many did */
  checks: { passes: number; fails: number; items?: CheckSummary[] }
  dataReceivedBytes: number
  dataSentBytes: number
  steps: StepSummary[]
  /**
   * L2: responses by status code, tallied from the live windows. Absent in
   * script mode and on a run recorded before L2. Each user's last couple of
   * seconds never report, so this is a mix to read, not a count to reconcile.
   */
  statusCodes?: Record<string, number>
  /**
   * L4: present when this summary was merged from several load generators.
   * Counts, rates, the mean, min and max are exact. A percentile does not add,
   * so `percentiles` says where the ones here came from:
   *   `histogram`   — the users' own 10%-wide buckets, merged (high by at most 10%)
   *   `upper_bound` — the largest any one generator reported; the true figure is at or below it
   */
  merged?: { generators: number; percentiles: 'histogram' | 'upper_bound' }
  /** L5: present when the run drove a browser */
  browser?: BrowserSummary
}

export interface ThresholdResult {
  label: string
  ok: boolean
}

export interface GuardArgs {
  limits: RunLimits
  /** CIDRs the load generator must refuse to dial */
  blockedCidrs: string[]
  /**
   * L4: this generator's slice of a distributed run — its position among the
   * weights of all of them. The engine partitions virtual users (and, where it
   * numbers them, user and iteration ids) so the slices never overlap.
   */
  shard?: { index: number; weights: number[] }
}

export type ExitClass = 'completed' | 'threshold_failed' | 'failed'

export interface PerformanceEngine {
  readonly id: string
  /** container image, pinned; `browser` picks the one that carries a browser */
  image(browser?: boolean): string
  /** directory inside the container the files are written to */
  readonly workDir: string
  /** where the engine leaves its end-of-test report */
  readonly summaryPath: string
  compile(input: CompileInput): CompiledTest
  /** a command that prints what the program would need, WITHOUT generating load */
  inspectCommand(entry: string): string[]
  parseRequirements(stdout: string): ExecutionRequirements
  /**
   * `addressGuardInEnv`: the blocked ranges are already in the process
   * environment (`guardEnv`) and are left off the command line. For a host
   * whose exec carries the command in a URL, where a long list does not fit.
   */
  runCommand(entry: string, guard: GuardArgs, opts?: { addressGuardInEnv?: boolean }): string[]
  /** the address guard as environment the engine reads its own options from */
  guardEnv(guard: GuardArgs): Record<string, string>
  /** a command, run inside the container, that prints the live counters */
  pollCommand(): string[]
  parsePoll(stdout: string): EngineSnapshot | null
  /** one line of the engine's output → a window report, or null for any other line */
  parseWindow(line: string): EngineWindow | null
  parseSummary(text: string, compiled: CompiledTest): { summary: RunSummary; thresholds: ThresholdResult[] }
  classifyExit(code: number): ExitClass
  /**
   * L5 — a program that asks the BROWSER for an address the guard must refuse,
   * run under the same guard before any page is opened. The browser opens its
   * own sockets, so this is how "it honours the address guard" is observed on
   * the host that is about to run, instead of assumed.
   */
  guardProbe(): { name: string; content: string }
  guardProbeCommand(guard: GuardArgs, opts?: { addressGuardInEnv?: boolean }): string[]
  /** one line of the probe's output → its verdict, or null for any other line */
  parseGuardProbe(line: string): GuardProbeVerdict | null
}
