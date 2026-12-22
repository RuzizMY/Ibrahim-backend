import { and, desc, eq, gte, inArray, lt } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { deployments } from '../../db/schema/deployments.js'
import { loadTestRuns, loadTests } from '../../db/schema/loadtests.js'
import { monitoredServices, slos } from '../../db/schema/observe.js'
import { pipelineRuns, releases, scanRuns, testRuns } from '../../db/schema/pipelines.js'
import { supportCases } from '../../db/schema/support.js'
import { appRelationSet } from '../applications/relations.js'
import { listEnvironments, type ApplicationRow } from '../applications/service.js'
import { getSummary, type MonitoredServiceRow } from '../observe/service.js'
import { getSloStatus, type BudgetStatus } from '../slos/service.js'
import { OPEN_STATUSES } from '../support/schemas.js'
import { flattenExecutions, testReport, type RunLike, type TestRunLike } from './analysis.js'

/**
 * docs/CI_GAPS.md B2 — "is this safe to ship?" as one verdict on a build.
 *
 * A green build only says the code compiled and the tests it ran passed. What a
 * person deciding to ship also asks is on other screens: was that red job a
 * known flake, did the scan gate hold, did the last release slow down under
 * load, is the service already in an incident, is there error budget left. This
 * reads each of those from the row that owns it — nothing is stored, so the
 * verdict cannot drift from its evidence — and folds them into one word.
 *
 * - **A check that cannot be answered is `unknown`, never `pass`.** It does not
 *   move the verdict, and it is named in `unchecked`, so "ship" never quietly
 *   means "ship, we didn't look".
 * - **A known flake does not block.** A failed job that has failed-then-passed on
 *   one commit at least twice recently, and a failing case that has passed on
 *   the same commit elsewhere, are flaky by direct observation (the `/ci`
 *   evidence), and turn a red into a `warn` — "retry it" — not a hold.
 * - **Incidents and budget are about the destination**, the production
 *   environment's monitored services, not the build: shipping during a P1 is a
 *   decision somebody should make on purpose.
 */

export type CheckState = 'pass' | 'warn' | 'fail' | 'running' | 'unknown'
export type ShipCheckId = 'build' | 'tests' | 'scan' | 'load_test' | 'incidents' | 'error_budget'
export type Verdict = 'ship' | 'caution' | 'hold' | 'pending'

export type ShipLink =
  | { to: 'build'; runId: string }
  | { to: 'release'; releaseId: string }
  | { to: 'load_test_run'; runId: string }
  | { to: 'case'; caseId: string }
  | { to: 'observe_service'; serviceId: string }

export interface ShipCheck {
  id: ShipCheckId
  label: string
  state: CheckState
  /** one sentence */
  detail: string
  link: ShipLink | null
}

export interface ShipVerdict {
  runId: string
  runNumber: number
  verdict: Verdict
  headline: string
  checks: ShipCheck[]
  /** labels of the checks that could not be answered */
  unchecked: string[]
  applicationId: string | null
  environment: { id: string; name: string } | null
  generatedAt: string
}

const LABEL: Record<ShipCheckId, string> = {
  build: 'Build',
  tests: 'Tests',
  scan: 'Security gate',
  load_test: 'Load test',
  incidents: 'Incidents',
  error_budget: 'Error budget',
}

const TERMINAL = new Set(['ready', 'error', 'canceled'])
/** same bar `runSummary` uses before it calls a failure "may be a flake" */
export const FLAKY_JOB_MIN = 2
/** p95 this much above the previous release's is a regression worth a second look */
export const LOAD_REGRESSION_PCT = 20
const SEVERITY_RANK: Record<string, number> = { none: 99, low: 1, medium: 2, high: 3, critical: 4 }
const HISTORY_DAYS = 30
const DAY = 86_400_000
/** a page somebody is waiting on: a slow metrics store becomes `unknown`, not a spinner */
const READ_TIMEOUT_MS = 4000

const check = (id: ShipCheckId, state: CheckState, detail: string, link: ShipLink | null = null): ShipCheck => ({
  id,
  label: LABEL[id],
  state,
  detail,
  link,
})

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ---- pure judgements -------------------------------------------------------------------

export function judgeBuild(run: RunLike, flakyJobs: Map<string, number>): ShipCheck {
  const link: ShipLink = { to: 'build', runId: run.id }
  if (!TERMINAL.has(run.status)) return check('build', 'running', `Build #${run.number} is ${run.status}`, link)
  if (run.status === 'ready') return check('build', 'pass', `Build #${run.number} passed`, link)
  if (run.status === 'canceled') return check('build', 'fail', `Build #${run.number} was canceled — there is nothing to ship`, link)
  const failed = (Array.isArray(run.jobs) ? run.jobs : []).filter((j) => j.status === 'error')
  const names = failed.map((j) => j.name || j.id)
  if (failed.length && failed.every((j) => (flakyJobs.get(j.id) ?? 0) >= FLAKY_JOB_MIN)) {
    return check(
      'build',
      'warn',
      `Build #${run.number} failed only in ${names.join(', ')}, which ${failed.length === 1 ? 'has' : 'have'} failed and then passed on the same commit before — retry it before shipping`,
      link,
    )
  }
  return check('build', 'fail', `Build #${run.number} failed${names.length ? ` in ${names.join(', ')}` : ''}`, link)
}

export interface FailingCase {
  name: string
  flaky: boolean
}

export function judgeTests(run: RunLike, failing: FailingCase[]): ShipCheck {
  const link: ShipLink = { to: 'build', runId: run.id }
  const totals = { total: 0, failed: 0, any: false }
  for (const job of Array.isArray(run.jobs) ? run.jobs : []) {
    for (const step of job.steps ?? []) {
      if (!step.tests) continue
      totals.any = true
      totals.total += step.tests.total
      totals.failed += step.tests.failed
    }
  }
  if (!totals.any && !failing.length) {
    return check('tests', !TERMINAL.has(run.status) ? 'running' : 'unknown', 'This build published no test report', null)
  }
  const failedCount = Math.max(totals.failed, failing.length)
  if (failedCount === 0) return check('tests', 'pass', `${plural(totals.total, 'test')} passed`, link)
  const real = failing.filter((f) => !f.flaky)
  // a count without case names (a summary-only report) cannot be excused as a flake
  if (failing.length && real.length === 0 && totals.failed <= failing.length) {
    return check(
      'tests',
      'warn',
      `${plural(failing.length, 'failing test')}, all known flakes (${failing.slice(0, 3).map((f) => f.name).join(', ')}${failing.length > 3 ? ', …' : ''})`,
      link,
    )
  }
  const shown = (real.length ? real : failing).slice(0, 3).map((f) => f.name)
  return check(
    'tests',
    'fail',
    `${failedCount} of ${totals.total || failedCount} tests failed${shown.length ? ` — ${shown.join(', ')}${failedCount > shown.length ? ', …' : ''}` : ''}${
      real.length && real.length < failing.length ? ` (${failing.length - real.length} more are known flakes)` : ''
    }`,
    link,
  )
}

export interface ScanLike {
  kind: string
  failOn: string
  critical: number
  high: number
  medium: number
  low: number
}

/** the highest severity a scan found, by the same rank the runner gates on */
function worst(s: ScanLike): number {
  if (s.critical > 0) return 4
  if (s.high > 0) return 3
  if (s.medium > 0) return 2
  if (s.low > 0) return 1
  return 0
}

export function judgeScan(run: RunLike, scans: ScanLike[]): ShipCheck {
  const link: ShipLink = { to: 'build', runId: run.id }
  if (!scans.length) return check('scan', !TERMINAL.has(run.status) ? 'running' : 'unknown', 'This build ran no security scan', null)
  const critical = scans.reduce((n, s) => n + s.critical, 0)
  const high = scans.reduce((n, s) => n + s.high, 0)
  const tripped = scans.filter((s) => worst(s) >= (SEVERITY_RANK[s.failOn] ?? 99))
  const counts = `${critical} critical · ${high} high across ${plural(scans.length, 'scan')}`
  if (tripped.length) return check('scan', 'fail', `The ${tripped.map((s) => s.kind).join(', ')} scan gate tripped — ${counts}`, link)
  if (critical + high > 0) return check('scan', 'warn', `${counts}, in a scan that only reports (no gate)`, link)
  return check('scan', 'pass', `No high or critical issues across ${plural(scans.length, 'scan')}`, link)
}

export interface LoadRunLike {
  id: string
  testName: string
  status: string
  thresholds: unknown
  p95: number | null
}

export function judgeLoad(
  current: LoadRunLike | null,
  baseline: LoadRunLike | null,
  context: { reason: string | null; version: string | null },
): ShipCheck {
  if (!current) return check('load_test', 'unknown', context.reason ?? 'Not load tested', null)
  const link: ShipLink = { to: 'load_test_run', runId: current.id }
  const thresholds = Array.isArray(current.thresholds) ? (current.thresholds as Array<{ ok?: boolean }>) : []
  if (['queued', 'starting', 'running'].includes(current.status)) return check('load_test', 'running', `"${current.testName}" is running`, link)
  if (['failed', 'error'].includes(current.status) || thresholds.some((t) => t.ok === false)) {
    return check('load_test', 'fail', `"${current.testName}" failed its thresholds against ${context.version ?? 'this release'}`, link)
  }
  if (current.status === 'canceled' || current.status === 'cancelled') return check('load_test', 'unknown', `"${current.testName}" was canceled`, link)
  const p95 = current.p95
  if (p95 != null && baseline?.p95 != null && baseline.p95 > 0) {
    const delta = Math.round(((p95 - baseline.p95) / baseline.p95) * 100)
    const text = `"${current.testName}" p95 ${Math.round(p95)} ms vs ${Math.round(baseline.p95)} ms on the previous release (${delta >= 0 ? '+' : ''}${delta}%)`
    return check('load_test', delta >= LOAD_REGRESSION_PCT ? 'warn' : 'pass', text, link)
  }
  return check('load_test', 'pass', `"${current.testName}" passed${p95 != null ? ` · p95 ${Math.round(p95)} ms` : ''} — no earlier run to compare with`, link)
}

export interface IncidentLike {
  id: string
  number: number
  title: string
  priority: string
  severity: string
}

export function judgeIncidents(cases: IncidentLike[] | null, envName: string | null): ShipCheck {
  if (cases === null) return check('incidents', 'unknown', `No monitored service watches ${envName ?? 'production'}`, null)
  if (!cases.length) return check('incidents', 'pass', `No open incident on ${envName ?? 'production'}`, null)
  const top = [...cases].sort((a, b) => a.priority.localeCompare(b.priority))[0]!
  const severe = cases.some((c) => c.priority === 'P1' || c.severity === 'critical')
  return check(
    'incidents',
    severe ? 'fail' : 'warn',
    `${cases.length === 1 ? 'An incident is' : `${cases.length} incidents are`} open on ${envName ?? 'production'} — SUP-${top.number} (${top.priority}) ${top.title}${
      severe ? '; ship only if this is the fix' : ''
    }`,
    { to: 'case', caseId: top.id },
  )
}

export interface BudgetLike {
  sloId: string
  /** the monitored service the SLO is on — the budget is read on its page */
  serviceId: string
  name: string
  status: BudgetStatus
  remainingPct: number | null
}

export function judgeBudget(
  budgets: BudgetLike[] | null,
  fallback: { serviceId: string; name: string; burning: boolean } | null,
): ShipCheck {
  if (budgets?.length) {
    const exhausted = budgets.filter((b) => b.status === 'exhausted')
    const atRisk = budgets.filter((b) => b.status === 'at-risk')
    const measured = budgets.filter((b) => b.status !== 'no-data')
    if (exhausted.length) {
      const b = exhausted[0]!
      return check('error_budget', 'fail', `"${b.name}" has spent its error budget (${b.remainingPct ?? 0}% left) — only fixes should ship`, { to: 'observe_service', serviceId: b.serviceId })
    }
    if (atRisk.length) {
      const b = atRisk[0]!
      return check('error_budget', 'warn', `"${b.name}" has ${b.remainingPct}% of its error budget left`, { to: 'observe_service', serviceId: b.serviceId })
    }
    if (measured.length) {
      const least = [...measured].sort((a, b) => (a.remainingPct ?? 100) - (b.remainingPct ?? 100))[0]!
      return check('error_budget', 'pass', `${least.remainingPct}% of the error budget left on "${least.name}"`, { to: 'observe_service', serviceId: least.serviceId })
    }
  }
  if (fallback) {
    const link: ShipLink = { to: 'observe_service', serviceId: fallback.serviceId }
    return fallback.burning
      ? check('error_budget', 'warn', `${fallback.name} has run above its error-rate target over the last 24h (no SLO set — judged from the service's target)`, link)
      : check('error_budget', 'pass', `${fallback.name} is within its error-rate target over the last 24h (no SLO set)`, link)
  }
  return check('error_budget', 'unknown', budgets?.length ? 'The SLOs have no data yet' : 'No SLO or monitored service to judge it by', null)
}

export function combine(run: { number: number }, checks: ShipCheck[]): Pick<ShipVerdict, 'verdict' | 'headline' | 'unchecked'> {
  const unchecked = checks.filter((c) => c.state === 'unknown').map((c) => c.label)
  const build = checks.find((c) => c.id === 'build')
  const fails = checks.filter((c) => c.state === 'fail')
  const warns = checks.filter((c) => c.state === 'warn')
  const tail = unchecked.length ? ` Not checked: ${unchecked.join(', ').toLowerCase()}.` : ''
  if (build?.state === 'running') return { verdict: 'pending', headline: `Build #${run.number} is still running — the verdict comes when it finishes.`, unchecked }
  if (fails.length) return { verdict: 'hold', headline: `Hold — ${fails.map((c) => lower(c.detail)).slice(0, 2).join('; ')}.${tail}`, unchecked }
  // green with no test report is "it compiled" — the one thing B2 exists not to call "ship"
  const tests = checks.find((c) => c.id === 'tests')
  if (!warns.length && tests?.state === 'unknown') {
    return { verdict: 'caution', headline: `Ship with care — the build passed but published no test report, so green only means it compiled.${tail}`, unchecked }
  }
  if (warns.length) return { verdict: 'caution', headline: `Ship with care — ${warns.map((c) => lower(c.detail)).slice(0, 2).join('; ')}.${tail}`, unchecked }
  const clean = checks.filter((c) => c.state === 'pass').map((c) => c.label.toLowerCase())
  return { verdict: 'ship', headline: `Safe to ship — ${clean.join(', ')} all clear.${tail}`, unchecked }
}

/** keep a quoted name or an id as written; only a plain first word drops its capital */
const lower = (s: string) => (/^[A-Z][a-z]/.test(s) && !/^[A-Z][a-z]+ #/.test(s) ? s[0]!.toLowerCase() + s.slice(1) : s)

// ---- the reads ---------------------------------------------------------------------------

type RunRow = typeof pipelineRuns.$inferSelect

function withTimeout<T>(p: Promise<T>, ms = READ_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(timer)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
  })
}

/** jobId → failed-then-passed count, and the set of known-flaky test cases, over the project's last 30 days */
async function flakyEvidence(run: RunRow): Promise<{ jobs: Map<string, number>; cases: Set<string> }> {
  const since = new Date(new Date(run.createdAt).getTime() - HISTORY_DAYS * DAY).toISOString()
  const history = await db
    .select()
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.projectId, run.projectId), gte(pipelineRuns.createdAt, since), lt(pipelineRuns.createdAt, run.createdAt)))
    .orderBy(desc(pipelineRuns.createdAt))
    .limit(300)
  const all = [...history, run] as unknown as RunLike[]
  const jobs = new Map<string, number>()
  for (const e of flattenExecutions(all)) {
    if (e.flaky === 'failed_then_passed') jobs.set(e.jobId, (jobs.get(e.jobId) ?? 0) + 1)
  }
  const shas = new Map(all.map((r) => [r.id, r.commit?.sha ?? null]))
  const reports = (await db
    .select({
      runId: testRuns.runId,
      projectId: testRuns.projectId,
      jobId: testRuns.jobId,
      stepName: testRuns.stepName,
      total: testRuns.total,
      failed: testRuns.failed,
      createdAt: testRuns.createdAt,
      failures: testRuns.failures,
    })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, run.projectId), inArray(testRuns.runId, [...shas.keys()])))
    .limit(2000)) as unknown as TestRunLike[]
  const cases = new Set(
    testReport(reports, (id) => shas.get(id) ?? null)
      .tests.filter((t) => t.flaky)
      .map((t) => caseKey(t)),
  )
  return { jobs, cases }
}

const caseKey = (f: { suite?: string | null; classname?: string | null; name?: string | null }) =>
  `${f.suite ?? ''}\u0000${f.classname ?? ''}\u0000${f.name ?? ''}`

async function failingCases(run: RunRow, flaky: Set<string>): Promise<FailingCase[]> {
  const rows = await db.select({ failures: testRuns.failures }).from(testRuns).where(eq(testRuns.runId, run.id))
  const seen = new Set<string>()
  const out: FailingCase[] = []
  for (const r of rows) {
    for (const f of (Array.isArray(r.failures) ? r.failures : []) as TestRunLike['failures']) {
      if (!f.name) continue
      const k = caseKey(f)
      if (seen.has(k)) continue
      seen.add(k)
      out.push({ name: f.name, flaky: flaky.has(k) })
    }
  }
  return out
}

const slotOf = (env: string) => (env === 'development' ? 'dev' : env)

async function loadCheck(
  app: ApplicationRow | null,
  run: RunRow,
  loadTestIds: string[],
): Promise<ShipCheck> {
  if (!app) return judgeLoad(null, null, { reason: 'This pipeline belongs to no application, so no load test watches it', version: null })
  if (!loadTestIds.length) return judgeLoad(null, null, { reason: 'No load test watches this application', version: null })
  const [release] = await db.select().from(releases).where(eq(releases.runId, run.id)).limit(1)
  if (!release) {
    return judgeLoad(null, null, {
      reason: run.commit && (run.commit as { pr?: unknown }).pr
        ? 'A pull-request build makes no release, so nothing it built has been load tested'
        : 'This build made no release, so nothing it built has been load tested',
      version: null,
    })
  }
  const deploys = await db
    .select()
    .from(deployments)
    .where(and(eq(deployments.releaseId, release.id), eq(deployments.status, 'healthy')))
    .orderBy(deployments.createdAt)
    .limit(20)
  if (!deploys.length) {
    return judgeLoad(null, null, { reason: `${release.version} has not been deployed yet — a load test needs it running somewhere`, version: release.version })
  }
  const runs = await db
    .select({
      id: loadTestRuns.id,
      testId: loadTestRuns.testId,
      testName: loadTestRuns.testName,
      status: loadTestRuns.status,
      thresholds: loadTestRuns.thresholds,
      summary: loadTestRuns.summary,
      definition: loadTestRuns.definition,
      startedAt: loadTestRuns.startedAt,
      createdAt: loadTestRuns.createdAt,
    })
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.workspaceId, app.workspaceId), inArray(loadTestRuns.testId, loadTestIds)))
    .orderBy(desc(loadTestRuns.createdAt))
    .limit(200)
  const p95Of = (s: unknown) => (s as { latency?: { p95?: number | null } } | null)?.latency?.p95 ?? null
  const envOf = (d: unknown) => {
    const e = (d as { environment?: unknown } | null)?.environment
    return typeof e === 'string' ? slotOf(e) : null
  }
  // a load run tested this release when it started while one of its deployments was live there:
  // after that deploy finished, and before the next deploy to that environment
  const nextDeploys = await db
    .select({ environment: deployments.environment, finishedAt: deployments.finishedAt, createdAt: deployments.createdAt, releaseId: deployments.releaseId })
    .from(deployments)
    .where(and(eq(deployments.serviceId, deploys[0]!.serviceId), eq(deployments.status, 'healthy'), gte(deployments.createdAt, deploys[0]!.createdAt)))
    .orderBy(deployments.createdAt)
    .limit(200)
  const liveWindow = (env: string, at: string): boolean =>
    deploys.some((d) => {
      if (d.environment !== env) return false
      const from = d.finishedAt ?? d.createdAt
      if (at < from) return false
      const next = nextDeploys.find((n) => n.environment === env && n.releaseId !== release.id && (n.finishedAt ?? n.createdAt) > from)
      return !next || at < (next.finishedAt ?? next.createdAt)
    })
  const current = runs.find((r) => {
    const env = envOf(r.definition)
    return env !== null && liveWindow(env, r.startedAt ?? r.createdAt)
  })
  if (!current) {
    const where = [...new Set(deploys.map((d) => d.environment))].join(', ')
    return judgeLoad(null, null, { reason: `${release.version} is live in ${where} but has not been load tested since`, version: release.version })
  }
  const firstLive = deploys.find((d) => d.environment === envOf(current.definition))
  const cutoff = firstLive ? (firstLive.finishedAt ?? firstLive.createdAt) : current.createdAt
  let baseline = runs.find(
    (r) => r.testId === current.testId && r.id !== current.id && envOf(r.definition) === envOf(current.definition) && (r.startedAt ?? r.createdAt) < cutoff && r.status === 'completed',
  )
  if (!baseline) {
    const [test] = await db.select({ baselineRunId: loadTests.baselineRunId }).from(loadTests).where(eq(loadTests.id, current.testId)).limit(1)
    baseline = test?.baselineRunId && test.baselineRunId !== current.id ? runs.find((r) => r.id === test.baselineRunId) : undefined
  }
  const shape = (r: (typeof runs)[number]): LoadRunLike => ({ id: r.id, testName: r.testName, status: r.status, thresholds: r.thresholds, p95: p95Of(r.summary) })
  return judgeLoad(shape(current), baseline ? shape(baseline) : null, { reason: null, version: release.version })
}

export interface VerdictAccess {
  /** may this caller read support cases / observe? A token without the scope gets `unknown`, never a 403 */
  support: boolean
  observe: boolean
}

const FULL_ACCESS: VerdictAccess = { support: true, observe: true }

export async function buildShipVerdict(run: RunRow, access: VerdictAccess = FULL_ACCESS): Promise<ShipVerdict> {
  const generatedAt = new Date().toISOString()
  const runLike = run as unknown as RunLike

  const [app] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.projectId, run.projectId), eq(applications.workspaceId, run.workspaceId)))
    .limit(1)
  const envs = app ? await listEnvironments(app.workspaceId, app.id) : []
  const env = envs.find((e) => e.slot === 'production') ?? envs[0] ?? null

  const [evidence, scans, relationSet] = await Promise.all([
    flakyEvidence(run),
    db
      .select({ kind: scanRuns.kind, failOn: scanRuns.failOn, critical: scanRuns.critical, high: scanRuns.high, medium: scanRuns.medium, low: scanRuns.low })
      .from(scanRuns)
      .where(eq(scanRuns.runId, run.id)),
    app && env ? appRelationSet(app, envs, { environmentId: env.id, telemetry: false }).catch(() => null) : Promise.resolve(null),
  ])
  const failing = await failingCases(run, evidence.cases)

  const related = (type: string) => (relationSet?.relations ?? []).filter((r) => r.entity.type === type).map((r) => r.entity.id)
  const loadTestIds = [...new Set(related('load_test'))]
  const observeIds = [...new Set(related('observe_service'))]

  const checks: ShipCheck[] = [judgeBuild(runLike, evidence.jobs), judgeTests(runLike, failing), judgeScan(runLike, scans)]
  checks.push(await loadCheck(app ?? null, run, loadTestIds).catch(() => check('load_test', 'unknown', 'Load tests could not be read')))

  if (!access.support) checks.push(check('incidents', 'unknown', 'This token cannot read support cases (read:support)'))
  else if (!observeIds.length) checks.push(judgeIncidents(null, env?.name ?? null))
  else {
    const open = await db
      .select({ id: supportCases.id, number: supportCases.number, title: supportCases.title, priority: supportCases.priority, severity: supportCases.severity })
      .from(supportCases)
      .where(
        and(
          eq(supportCases.workspaceId, run.workspaceId),
          eq(supportCases.type, 'incident'),
          inArray(supportCases.status, OPEN_STATUSES),
          inArray(supportCases.serviceId, observeIds),
        ),
      )
      .orderBy(desc(supportCases.createdAt))
      .limit(20)
      .catch(() => null)
    checks.push(open ? judgeIncidents(open, env?.name ?? null) : check('incidents', 'unknown', 'Incidents could not be read'))
  }

  if (!access.observe) checks.push(check('error_budget', 'unknown', 'This token cannot read observe (read:observe)'))
  else if (!observeIds.length) checks.push(judgeBudget(null, null))
  else checks.push(await budgetCheck(run.workspaceId, observeIds).catch(() => check('error_budget', 'unknown', 'The error budget could not be read in time')))

  return {
    runId: run.id,
    runNumber: run.number,
    ...combine(run, checks),
    checks,
    applicationId: app?.id ?? null,
    environment: env ? { id: env.id, name: env.name } : null,
    generatedAt,
  }
}

async function budgetCheck(workspaceId: string, observeIds: string[]): Promise<ShipCheck> {
  const rows = await db
    .select()
    .from(slos)
    .where(and(eq(slos.workspaceId, workspaceId), inArray(slos.serviceId, observeIds)))
    .limit(5)
  if (rows.length) {
    const statuses = await withTimeout(Promise.all(rows.map((s) => getSloStatus(s))))
    const budgets: BudgetLike[] = statuses.map((s, i) => ({ sloId: s.sloId, serviceId: rows[i]!.serviceId, name: rows[i]!.name, status: s.budget.status, remainingPct: s.budget.remainingPct }))
    if (budgets.some((b) => b.status !== 'no-data')) return judgeBudget(budgets, null)
  }
  const [svc] = await db
    .select()
    .from(monitoredServices)
    .where(and(eq(monitoredServices.workspaceId, workspaceId), inArray(monitoredServices.id, observeIds)))
    .limit(1)
  if (!svc) return judgeBudget(null, null)
  const summary = await withTimeout(getSummary(svc as MonitoredServiceRow, '24h'))
  return judgeBudget(null, { serviceId: svc.id, name: svc.name, burning: summary.errorBudget === 'burning' })
}
