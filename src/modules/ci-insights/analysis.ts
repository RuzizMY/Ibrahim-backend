/**
 * docs/CI.md — CI health, computed from the run rows the pipeline runner
 * already writes. Pure functions only: the route loads rows, this file decides
 * what they mean, and `test/ci-insights-analysis.test.ts` pins the decisions.
 *
 * Two rules shape every number here:
 *
 * - **An execution is a job inside a run**, not a run. "Is CI slow" is a
 *   question about the job that is slow; a run's duration is the critical path
 *   and hides which job sits on it.
 * - **Flaky is evidence, not a guess.** A job is called flaky only from two
 *   observations the run rows record: a step that passed on a retry, and the
 *   same job failing and passing on the SAME commit. One observation reads as a
 *   *possible* flake; it takes two before the word is used without a hedge. A
 *   job that fails on every commit is broken, never flaky.
 */

export type ExecStatus = 'success' | 'error' | 'canceled'

export interface StepLike {
  name: string
  status: string
  startedAt?: string
  finishedAt?: string
  attempts?: number
  tolerated?: boolean
  tests?: { total: number; passed: number; failed: number; skipped: number; durationMs: number }
  scan?: { kind: string; critical: number; high: number; medium: number; low: number; unknown: number }
}

export interface RunnerLike {
  /** the Docker host the job container ran on — the machine */
  host: string
  /** the `runsOn` label the job asked for */
  label: string
  image?: string
  worker?: string
}

export interface JobLike {
  id: string
  name: string
  status: string
  startedAt?: string
  finishedAt?: string
  runner?: RunnerLike
  steps: StepLike[]
}

export interface CommitLike {
  sha?: string
  shortSha?: string
  branch?: string | null
  message?: string
  author?: string
}

export interface RunLike {
  id: string
  projectId: string
  number: number
  trigger: string
  status: string
  commit: CommitLike | null
  jobs: JobLike[]
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
}

/** why an execution counts as flaky evidence */
export type FlakySignal = 'passed_on_retry' | 'failed_then_passed'

export interface Execution {
  runId: string
  runNumber: number
  projectId: string
  jobId: string
  jobName: string
  status: ExecStatus
  sha: string | null
  shortSha: string | null
  branch: string | null
  trigger: string
  createdAt: string
  startedAt: string
  finishedAt: string
  durationMs: number
  /** how long the RUN waited for a runner slot before any job started */
  queueMs: number | null
  runner: RunnerLike | null
  /** steps that took more than one attempt */
  retriedSteps: number
  tests: { total: number; passed: number; failed: number; skipped: number } | null
  flaky: FlakySignal | null
}

const TERMINAL: ReadonlySet<string> = new Set(['success', 'error', 'canceled'])

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

/**
 * Every job that ran to an end, as one row each. A skipped job never ran and a
 * queued one has not finished, so neither is an execution — counting skips
 * would make a job downstream of a broken one look reliable.
 */
export function flattenExecutions(runs: RunLike[]): Execution[] {
  const out: Execution[] = []
  for (const run of runs) {
    const runCreated = ms(run.createdAt)
    const runStarted = ms(run.startedAt)
    const queueMs = runCreated !== null && runStarted !== null ? Math.max(0, runStarted - runCreated) : null
    for (const job of Array.isArray(run.jobs) ? run.jobs : []) {
      if (!TERMINAL.has(job.status)) continue
      const s = ms(job.startedAt)
      const f = ms(job.finishedAt)
      if (s === null || f === null) continue
      let tests: Execution['tests'] = null
      for (const step of job.steps ?? []) {
        if (!step.tests) continue
        tests ??= { total: 0, passed: 0, failed: 0, skipped: 0 }
        tests.total += step.tests.total
        tests.passed += step.tests.passed
        tests.failed += step.tests.failed
        tests.skipped += step.tests.skipped
      }
      out.push({
        runId: run.id,
        runNumber: run.number,
        projectId: run.projectId,
        jobId: job.id,
        jobName: job.name || job.id,
        status: job.status as ExecStatus,
        sha: run.commit?.sha ?? null,
        shortSha: run.commit?.shortSha ?? run.commit?.sha?.slice(0, 7) ?? null,
        branch: run.commit?.branch ?? null,
        trigger: run.trigger,
        createdAt: run.createdAt,
        startedAt: job.startedAt!,
        finishedAt: job.finishedAt!,
        durationMs: Math.max(0, f - s),
        queueMs,
        runner: job.runner ?? null,
        retriedSteps: (job.steps ?? []).filter((st) => (st.attempts ?? 1) > 1).length,
        tests,
        flaky: null,
      })
    }
  }
  markFlaky(out)
  return out
}

/**
 * Stamps the two flaky signals in place.
 *
 * `failed_then_passed` is order-free on purpose: the same commit passing and
 * then failing is the same evidence as failing and then passing — the code did
 * not change between the two, so something other than the code decided.
 */
export function markFlaky(execs: Execution[]): void {
  const bySha = new Map<string, Execution[]>()
  for (const e of execs) {
    if (e.status === 'success' && e.retriedSteps > 0) e.flaky = 'passed_on_retry'
    if (!e.sha) continue
    const key = `${e.projectId}\u0000${e.jobId}\u0000${e.sha}`
    const list = bySha.get(key)
    if (list) list.push(e)
    else bySha.set(key, [e])
  }
  for (const list of bySha.values()) {
    if (!list.some((e) => e.status === 'success')) continue
    for (const e of list) if (e.status === 'error') e.flaky = 'failed_then_passed'
  }
}

// ---- statistics ------------------------------------------------------------------

/** linear-interpolated quantile over an UNSORTED list; null for none */
export function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return Math.round(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo))
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0)

const ratio = (num: number, den: number): number | null => (den > 0 ? num / den : null)

const costOf = (durationMs: number, costPerMinute: number): number | null =>
  costPerMinute > 0 ? Math.round((durationMs / 60_000) * costPerMinute * 100) / 100 : null

// ---- KPIs + series ---------------------------------------------------------------

export interface Kpis {
  executions: number
  runs: number
  failures: number
  successRate: number | null
  medianDurationMs: number | null
  p95DurationMs: number | null
  totalDurationMs: number
  medianQueueMs: number | null
  p95QueueMs: number | null
  flakyExecutions: number
  flakyJobs: number
  /** time spent on executions that failed and then passed on the same commit */
  flakyWasteMs: number
  estimatedCost: number | null
}

export function kpis(execs: Execution[], costPerMinute: number): Kpis {
  const conclusive = execs.filter((e) => e.status !== 'canceled')
  const failures = conclusive.filter((e) => e.status === 'error').length
  const durations = conclusive.map((e) => e.durationMs)
  // queue time belongs to the run — count each run once, not once per job
  const runQueue = new Map<string, number>()
  for (const e of execs) if (e.queueMs !== null) runQueue.set(e.runId, e.queueMs)
  const queue = [...runQueue.values()]
  const flaky = execs.filter((e) => e.flaky !== null)
  const totalDurationMs = sum(execs.map((e) => e.durationMs))
  return {
    executions: conclusive.length,
    runs: new Set(execs.map((e) => e.runId)).size,
    failures,
    successRate: ratio(conclusive.length - failures, conclusive.length),
    medianDurationMs: quantile(durations, 0.5),
    p95DurationMs: quantile(durations, 0.95),
    totalDurationMs,
    medianQueueMs: quantile(queue, 0.5),
    p95QueueMs: quantile(queue, 0.95),
    flakyExecutions: flaky.length,
    flakyJobs: new Set(flaky.map((e) => `${e.projectId}\u0000${e.jobId}`)).size,
    flakyWasteMs: sum(flaky.filter((e) => e.flaky === 'failed_then_passed').map((e) => e.durationMs)),
    estimatedCost: costOf(totalDurationMs, costPerMinute),
  }
}

export interface SeriesPoint {
  /** bucket start, ISO */
  t: string
  executions: number
  failures: number
  successRate: number | null
  totalDurationMs: number
  medianDurationMs: number | null
  avgDurationMs: number | null
  medianQueueMs: number | null
  /** executions per hour across the bucket */
  throughput: number
}

/**
 * Buckets aligned to the window START, not to midnight: the previous period is
 * bucketed the same way from its own start, so point `i` of both series covers
 * the same offset and the dashed comparison line lines up.
 */
export function series(execs: Execution[], fromMs: number, toMs: number, bucketMs: number): SeriesPoint[] {
  const n = Math.max(1, Math.ceil((toMs - fromMs) / bucketMs))
  const buckets: Execution[][] = Array.from({ length: n }, () => [])
  for (const e of execs) {
    const t = ms(e.createdAt)
    if (t === null || t < fromMs || t >= toMs) continue
    buckets[Math.min(n - 1, Math.floor((t - fromMs) / bucketMs))]!.push(e)
  }
  return buckets.map((list, i) => {
    const conclusive = list.filter((e) => e.status !== 'canceled')
    const failures = conclusive.filter((e) => e.status === 'error').length
    const durations = conclusive.map((e) => e.durationMs)
    const queue = new Map<string, number>()
    for (const e of list) if (e.queueMs !== null) queue.set(e.runId, e.queueMs)
    return {
      t: new Date(fromMs + i * bucketMs).toISOString(),
      executions: conclusive.length,
      failures,
      successRate: ratio(conclusive.length - failures, conclusive.length),
      totalDurationMs: sum(list.map((e) => e.durationMs)),
      medianDurationMs: quantile(durations, 0.5),
      avgDurationMs: durations.length ? Math.round(sum(durations) / durations.length) : null,
      medianQueueMs: quantile([...queue.values()], 0.5),
      throughput: Math.round((conclusive.length / (bucketMs / 3_600_000)) * 100) / 100,
    }
  })
}

/** a bucket width that gives a chart 20–60 points for any window up to 90 days */
export function bucketFor(windowMs: number): number {
  const hour = 3_600_000
  if (windowMs <= 2 * 86_400_000) return hour
  if (windowMs <= 8 * 86_400_000) return 4 * hour
  return 24 * hour
}

// ---- job health --------------------------------------------------------------------

export type JobHealth = 'healthy' | 'possible_flake' | 'flaky' | 'degraded' | 'broken' | 'insufficient'
export type TrendMark = 'success' | 'error' | 'flaky' | 'canceled'

export interface JobHealthRow {
  projectId: string
  jobId: string
  jobName: string
  branches: string[]
  executions: number
  failures: number
  failureRate: number | null
  flakyEvents: number
  flakyRate: number | null
  passedOnRetry: number
  failedThenPassed: number
  medianDurationMs: number | null
  p95DurationMs: number | null
  totalDurationMs: number
  medianQueueMs: number | null
  previousMedianDurationMs: number | null
  /** current median against the previous period's, as a fraction; null without both */
  durationChange: number | null
  /** the duration moved enough to say so: ≥ 20% AND ≥ 30s */
  durationTrend: 'slower' | 'faster' | 'steady' | null
  health: JobHealth
  /** each sentence is one observation behind `health` */
  reasons: string[]
  /** the last 12 conclusions, oldest first */
  trend: TrendMark[]
  lastRunAt: string | null
  lastRunId: string | null
  lastStatus: ExecStatus | null
  estimatedCost: number | null
}

const MIN_EVIDENCE = 3

export function formatMs(value: number): string {
  const s = Math.round(value / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

const times = (n: number): string => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`)

export function durationTrend(current: number | null, previous: number | null): JobHealthRow['durationTrend'] {
  if (current === null || previous === null || previous <= 0) return null
  const delta = current - previous
  if (Math.abs(delta) < 30_000 || Math.abs(delta) / previous < 0.2) return 'steady'
  return delta > 0 ? 'slower' : 'faster'
}

export function jobHealth(execs: Execution[], previous: Execution[], costPerMinute: number): JobHealthRow[] {
  const groups = new Map<string, Execution[]>()
  for (const e of execs) {
    const key = `${e.projectId}\u0000${e.jobId}`
    const list = groups.get(key)
    if (list) list.push(e)
    else groups.set(key, [e])
  }
  const prevGroups = new Map<string, Execution[]>()
  for (const e of previous) {
    const key = `${e.projectId}\u0000${e.jobId}`
    const list = prevGroups.get(key)
    if (list) list.push(e)
    else prevGroups.set(key, [e])
  }

  const rows: JobHealthRow[] = []
  for (const [key, all] of groups) {
    const list = [...all].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const conclusive = list.filter((e) => e.status !== 'canceled')
    const failures = conclusive.filter((e) => e.status === 'error')
    const passedOnRetry = list.filter((e) => e.flaky === 'passed_on_retry').length
    const failedThenPassed = list.filter((e) => e.flaky === 'failed_then_passed').length
    const flakyEvents = passedOnRetry + failedThenPassed
    const hardFailures = failures.filter((e) => e.flaky === null).length
    const durations = conclusive.map((e) => e.durationMs)
    const median = quantile(durations, 0.5)
    const prevDurations = (prevGroups.get(key) ?? []).filter((e) => e.status !== 'canceled').map((e) => e.durationMs)
    const prevMedian = quantile(prevDurations, 0.5)
    const trendDir = durationTrend(median, prevMedian)
    const failureRate = ratio(failures.length, conclusive.length)
    const flakyRate = ratio(flakyEvents, conclusive.length)

    const reasons: string[] = []
    let health: JobHealth
    const last3 = conclusive.slice(-3)
    if (conclusive.length < MIN_EVIDENCE) {
      health = 'insufficient'
      reasons.push(`Only ${conclusive.length} finished execution${conclusive.length === 1 ? '' : 's'} in this window — not enough to judge`)
    } else if (last3.length === 3 && last3.every((e) => e.status === 'error' && e.flaky === null)) {
      health = 'broken'
      reasons.push('Failed its last 3 executions, and no re-run of those commits passed')
    } else if (ratio(hardFailures, conclusive.length)! >= 0.5) {
      health = 'broken'
      reasons.push(`${hardFailures} of ${conclusive.length} executions failed without passing on a re-run`)
    } else if (flakyEvents >= 2 && flakyRate! >= 0.05) {
      health = 'flaky'
    } else if (flakyEvents >= 1) {
      health = 'possible_flake'
    } else if (failureRate! >= 0.2 || trendDir === 'slower') {
      health = 'degraded'
    } else {
      health = 'healthy'
    }
    if (failedThenPassed > 0) reasons.push(`Failed and then passed on the same commit ${times(failedThenPassed)}`)
    if (passedOnRetry > 0) reasons.push(`Passed only after a step retry ${times(passedOnRetry)}`)
    if (health === 'degraded' && failureRate! >= 0.2) reasons.push(`${Math.round(failureRate! * 100)}% of executions failed`)
    if (trendDir === 'slower' && median !== null && prevMedian !== null) {
      reasons.push(`Median ${formatMs(median - prevMedian)} slower than the previous period (${formatMs(prevMedian)} → ${formatMs(median)})`)
    }
    if (health === 'healthy') reasons.push('Passing reliably at its usual speed')

    const last = list[list.length - 1]!
    const totalDurationMs = sum(list.map((e) => e.durationMs))
    const queue = new Map<string, number>()
    for (const e of list) if (e.queueMs !== null) queue.set(e.runId, e.queueMs)
    rows.push({
      projectId: last.projectId,
      jobId: last.jobId,
      jobName: last.jobName,
      branches: [...new Set(list.map((e) => e.branch).filter((b): b is string => !!b))].slice(0, 5),
      executions: conclusive.length,
      failures: failures.length,
      failureRate,
      flakyEvents,
      flakyRate,
      passedOnRetry,
      failedThenPassed,
      medianDurationMs: median,
      p95DurationMs: quantile(durations, 0.95),
      totalDurationMs,
      medianQueueMs: quantile([...queue.values()], 0.5),
      previousMedianDurationMs: prevMedian,
      durationChange: median !== null && prevMedian ? (median - prevMedian) / prevMedian : null,
      durationTrend: trendDir,
      health,
      reasons,
      trend: list.slice(-12).map((e) => (e.status === 'canceled' ? 'canceled' : e.flaky ? 'flaky' : e.status)),
      lastRunAt: last.createdAt,
      lastRunId: last.runId,
      lastStatus: last.status,
      estimatedCost: costOf(totalDurationMs, costPerMinute),
    })
  }
  const order: Record<JobHealth, number> = { broken: 0, flaky: 1, degraded: 2, possible_flake: 3, healthy: 4, insufficient: 5 }
  return rows.sort((a, b) => order[a.health] - order[b.health] || b.executions - a.executions)
}

// ---- runners ---------------------------------------------------------------------

export interface RunnerRow {
  host: string
  labels: string[]
  workers: string[]
  jobs: number
  failures: number
  successRate: number | null
  avgDurationMs: number | null
  medianDurationMs: number | null
  p95DurationMs: number | null
  p99DurationMs: number | null
  minDurationMs: number | null
  maxDurationMs: number | null
  medianQueueMs: number | null
  p95QueueMs: number | null
  p99QueueMs: number | null
  minQueueMs: number | null
  maxQueueMs: number | null
  jobsPerHour: number
  /** average duration against the fleet's, as a fraction: +0.2 = 20% slower than the group */
  vsFleet: number | null
  totalDurationMs: number
  estimatedCost: number | null
  health: 'healthy' | 'degraded' | 'insufficient'
  reasons: string[]
}

export interface RunnerReport {
  runners: RunnerRow[]
  /** executions from before the runner was recorded on the job — counted, never guessed */
  unattributed: number
  fleet: { jobs: number; successRate: number | null; avgDurationMs: number | null; p95QueueMs: number | null }
}

export function runnerReport(execs: Execution[], windowMs: number, costPerMinute: number): RunnerReport {
  const attributed = execs.filter((e) => e.runner)
  const conclusiveAll = attributed.filter((e) => e.status !== 'canceled')
  const fleetDurations = conclusiveAll.map((e) => e.durationMs)
  const fleetAvg = fleetDurations.length ? sum(fleetDurations) / fleetDurations.length : null
  const fleetFailures = conclusiveAll.filter((e) => e.status === 'error').length
  const fleetSuccess = ratio(conclusiveAll.length - fleetFailures, conclusiveAll.length)
  const fleetQueue = new Map<string, number>()
  for (const e of attributed) if (e.queueMs !== null) fleetQueue.set(e.runId, e.queueMs)
  const fleetP95Queue = quantile([...fleetQueue.values()], 0.95)

  const groups = new Map<string, Execution[]>()
  for (const e of attributed) {
    const list = groups.get(e.runner!.host)
    if (list) list.push(e)
    else groups.set(e.runner!.host, [e])
  }
  const hours = Math.max(windowMs / 3_600_000, 1 / 60)
  const runners: RunnerRow[] = []
  for (const [host, list] of groups) {
    const conclusive = list.filter((e) => e.status !== 'canceled')
    const failures = conclusive.filter((e) => e.status === 'error').length
    const durations = conclusive.map((e) => e.durationMs)
    const queueByRun = new Map<string, number>()
    for (const e of list) if (e.queueMs !== null) queueByRun.set(e.runId, e.queueMs)
    const queue = [...queueByRun.values()]
    const avg = durations.length ? Math.round(sum(durations) / durations.length) : null
    const successRate = ratio(conclusive.length - failures, conclusive.length)
    const p95Queue = quantile(queue, 0.95)
    const reasons: string[] = []
    let health: RunnerRow['health'] = 'healthy'
    if (conclusive.length < MIN_EVIDENCE) {
      health = 'insufficient'
      reasons.push('Fewer than 3 jobs in this window')
    } else {
      if (successRate !== null && fleetSuccess !== null && successRate < fleetSuccess - 0.1) {
        health = 'degraded'
        reasons.push(`Success rate ${Math.round(successRate * 100)}% against the fleet's ${Math.round(fleetSuccess * 100)}%`)
      }
      if (avg !== null && fleetAvg && groups.size > 1 && avg > fleetAvg * 1.5) {
        health = 'degraded'
        reasons.push(`Jobs take ${Math.round((avg / fleetAvg - 1) * 100)}% longer here than across the fleet`)
      }
      if (p95Queue !== null && p95Queue > 5 * 60_000) {
        health = 'degraded'
        reasons.push(`p95 wait for a slot is ${formatMs(p95Queue)}`)
      }
    }
    const totalDurationMs = sum(list.map((e) => e.durationMs))
    runners.push({
      host,
      labels: [...new Set(list.map((e) => e.runner!.label))].sort(),
      workers: [...new Set(list.map((e) => e.runner!.worker).filter((w): w is string => !!w))].sort(),
      jobs: conclusive.length,
      failures,
      successRate,
      avgDurationMs: avg,
      medianDurationMs: quantile(durations, 0.5),
      p95DurationMs: quantile(durations, 0.95),
      p99DurationMs: quantile(durations, 0.99),
      minDurationMs: durations.length ? Math.min(...durations) : null,
      maxDurationMs: durations.length ? Math.max(...durations) : null,
      medianQueueMs: quantile(queue, 0.5),
      p95QueueMs: p95Queue,
      p99QueueMs: quantile(queue, 0.99),
      minQueueMs: queue.length ? Math.min(...queue) : null,
      maxQueueMs: queue.length ? Math.max(...queue) : null,
      jobsPerHour: Math.round((conclusive.length / hours) * 100) / 100,
      vsFleet: avg !== null && fleetAvg ? avg / fleetAvg - 1 : null,
      totalDurationMs,
      estimatedCost: costOf(totalDurationMs, costPerMinute),
      health,
      reasons,
    })
  }
  runners.sort((a, b) => (a.health === b.health ? b.jobs - a.jobs : a.health === 'degraded' ? -1 : b.health === 'degraded' ? 1 : 0))
  return {
    runners,
    unattributed: execs.length - attributed.length,
    fleet: {
      jobs: conclusiveAll.length,
      successRate: fleetSuccess,
      avgDurationMs: fleetAvg === null ? null : Math.round(fleetAvg),
      p95QueueMs: fleetP95Queue,
    },
  }
}

// ---- tests ---------------------------------------------------------------------------

export interface TestRunLike {
  runId: string
  projectId: string
  jobId: string
  stepName: string
  total: number
  failed: number
  createdAt: string
  failures: { suite?: string; name?: string; classname?: string; message?: string; type?: string }[]
}

export interface TestRow {
  key: string
  projectId: string
  suite: string | null
  classname: string | null
  name: string
  jobs: string[]
  failures: number
  runsFailed: number
  /** failed on a commit where the same report, on another run, did not list it */
  flakyFailures: number
  flaky: boolean
  lastFailedAt: string
  lastRunId: string
  lastMessage: string | null
}

const testKey = (f: TestRunLike['failures'][number]): string =>
  `${f.suite ?? ''}\u0000${f.classname ?? ''}\u0000${f.name ?? ''}`

/**
 * Passing cases are never stored (`test_runs` keeps failures only), so "passed
 * elsewhere" means: another report from the same job + step, on the same
 * commit, that had tests and did NOT list this one. That is still a direct
 * observation, not an inference.
 */
export function testReport(rows: TestRunLike[], shaOf: (runId: string) => string | null): { tests: TestRow[]; reports: number } {
  const reportsBySha = new Map<string, TestRunLike[]>()
  for (const r of rows) {
    const sha = shaOf(r.runId)
    if (!sha) continue
    const key = `${r.projectId}\u0000${r.jobId}\u0000${r.stepName}\u0000${sha}`
    const list = reportsBySha.get(key)
    if (list) list.push(r)
    else reportsBySha.set(key, [r])
  }

  const tests = new Map<string, TestRow>()
  for (const r of rows) {
    const sha = shaOf(r.runId)
    const siblings = sha ? (reportsBySha.get(`${r.projectId}\u0000${r.jobId}\u0000${r.stepName}\u0000${sha}`) ?? []) : []
    const seen = new Set<string>()
    for (const f of Array.isArray(r.failures) ? r.failures : []) {
      if (!f.name) continue
      const k = testKey(f)
      if (seen.has(k)) continue
      seen.add(k)
      const id = `${r.projectId}\u0000${k}`
      const passedElsewhere = siblings.some(
        (s) => s.runId !== r.runId && s.total > 0 && !(s.failures ?? []).some((sf) => testKey(sf) === k),
      )
      const row = tests.get(id) ?? {
        key: Buffer.from(id).toString('base64url'),
        projectId: r.projectId,
        suite: f.suite ?? null,
        classname: f.classname ?? null,
        name: f.name,
        jobs: [],
        failures: 0,
        runsFailed: 0,
        flakyFailures: 0,
        flaky: false,
        lastFailedAt: r.createdAt,
        lastRunId: r.runId,
        lastMessage: null,
      }
      row.failures += 1
      row.runsFailed += 1
      if (passedElsewhere) row.flakyFailures += 1
      if (!row.jobs.includes(r.jobId)) row.jobs.push(r.jobId)
      if (r.createdAt >= row.lastFailedAt) {
        row.lastFailedAt = r.createdAt
        row.lastRunId = r.runId
        row.lastMessage = f.message?.slice(0, 500) ?? null
      }
      row.flaky = row.flakyFailures > 0
      tests.set(id, row)
    }
  }
  return {
    tests: [...tests.values()].sort((a, b) => Number(b.flaky) - Number(a.flaky) || b.failures - a.failures),
    reports: rows.length,
  }
}

// ---- one run, in sentences -----------------------------------------------------------

export interface SummaryLine {
  tone: 'ok' | 'info' | 'warn' | 'error'
  text: string
}

export interface RunSummaryInput {
  run: RunLike
  /** durations of the project's recent finished, successful runs before this one */
  usualDurationsMs: number[]
  /** this run's jobs that have a flaky history: jobId → failed-then-passed count */
  flakyHistory: Map<string, number>
  autoRetriedAs: { number: number; reason: string } | null
  autoRetryOf: { number: number } | null
}

/**
 * The PR-comment version of a run: what happened, in the order a reviewer asks.
 * Only states what the row records; "usual" needs at least 5 previous green
 * runs before it is said, because a median of two is an anecdote.
 */
export function runSummary(input: RunSummaryInput): SummaryLine[] {
  const { run } = input
  const lines: SummaryLine[] = []
  const jobs = Array.isArray(run.jobs) ? run.jobs : []
  const dur = run.durationMs
  const failed = jobs.filter((j) => j.status === 'error')
  if (run.status === 'ready') lines.push({ tone: 'ok', text: `Build passed${dur !== null ? ` in ${formatMs(dur)}` : ''}.` })
  else if (run.status === 'error') {
    lines.push({
      tone: 'error',
      text: `Build failed${dur !== null ? ` after ${formatMs(dur)}` : ''}${failed.length ? ` — ${failed.map((j) => j.name || j.id).join(', ')} failed` : ''}.`,
    })
  } else if (run.status === 'canceled') lines.push({ tone: 'info', text: 'Build was canceled.' })
  else lines.push({ tone: 'info', text: `Build is ${run.status}.` })

  const created = ms(run.createdAt)
  const started = ms(run.startedAt)
  if (created !== null && started !== null && started - created >= 30_000) {
    lines.push({ tone: 'warn', text: `Waited ${formatMs(started - created)} for a runner before starting.` })
  }

  for (const job of jobs) {
    for (const step of job.steps ?? []) {
      if ((step.attempts ?? 1) > 1 && step.status === 'success') {
        lines.push({ tone: 'warn', text: `${step.name} (${job.name || job.id}) retried ${times(step.attempts! - 1)} and passed.` })
      }
      if (step.tolerated) lines.push({ tone: 'warn', text: `${step.name} (${job.name || job.id}) failed but was allowed to continue.` })
    }
  }

  if (run.status === 'ready' && dur !== null && input.usualDurationsMs.length >= 5) {
    const usual = quantile(input.usualDurationsMs, 0.5)!
    const dir = durationTrend(dur, usual)
    if (dir === 'slower') lines.push({ tone: 'warn', text: `This build is ${formatMs(dur - usual)} slower than its usual ${formatMs(usual)}.` })
    if (dir === 'faster') lines.push({ tone: 'ok', text: `This build is ${formatMs(usual - dur)} faster than its usual ${formatMs(usual)}.` })
  }

  const tests = { total: 0, passed: 0, failed: 0, skipped: 0, any: false }
  const scan = { critical: 0, high: 0, medium: 0, low: 0, any: false }
  for (const job of jobs) {
    for (const step of job.steps ?? []) {
      if (step.tests) {
        tests.any = true
        tests.total += step.tests.total
        tests.passed += step.tests.passed
        tests.failed += step.tests.failed
        tests.skipped += step.tests.skipped
      }
      if (step.scan) {
        scan.any = true
        scan.critical += step.scan.critical
        scan.high += step.scan.high
        scan.medium += step.scan.medium
        scan.low += step.scan.low
      }
    }
  }
  if (tests.any) {
    lines.push({
      tone: tests.failed > 0 ? 'error' : 'ok',
      text: `${tests.total} tests: ${tests.passed} passed${tests.failed ? `, ${tests.failed} failed` : ''}${tests.skipped ? `, ${tests.skipped} skipped` : ''}.`,
    })
  }
  if (scan.any) {
    const serious = scan.critical + scan.high
    const parts = [
      scan.critical ? `${scan.critical} critical` : '',
      scan.high ? `${scan.high} high` : '',
      scan.medium ? `${scan.medium} medium` : '',
    ].filter(Boolean)
    lines.push({
      tone: serious > 0 ? 'error' : parts.length ? 'warn' : 'ok',
      text: parts.length ? `Security scan found ${parts.join(', ')}-severity issue${serious + scan.medium === 1 ? '' : 's'}.` : 'Security scan found nothing at medium or above.',
    })
  }

  for (const job of failed) {
    const n = input.flakyHistory.get(job.id) ?? 0
    if (n >= 2) {
      lines.push({ tone: 'warn', text: `${job.name || job.id} has failed and then passed on the same commit ${times(n)} recently — this failure may be a flake.` })
    }
  }
  if (input.autoRetryOf) lines.push({ tone: 'info', text: `This build is an automatic retry of #${input.autoRetryOf.number}.` })
  if (input.autoRetriedAs) lines.push({ tone: 'info', text: `Retried automatically as #${input.autoRetriedAs.number}: ${input.autoRetriedAs.reason}` })
  return lines
}
