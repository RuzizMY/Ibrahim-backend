import { and, desc, eq, inArray, lt, ne } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { ciAutoRetries } from '../../db/schema/ci-insights.js'
import { deployments } from '../../db/schema/deployments.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { pipelineRuns, releases, testRuns } from '../../db/schema/pipelines.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import type { DiffFile } from '../pipelines/providers.js'
import { driverForProject, loadProject, type CommitRef } from '../pipelines/service.js'
import { isTestPath } from '../pipelines/test-impact.js'
import { firstSymptomAt } from '../support/correlation.js'
import type { CaseRow } from '../support/service.js'
import { flattenExecutions, type JobLike, type RunLike } from './analysis.js'

/**
 * docs/CI_GAPS.md B3 — from an incident back to the build that shipped.
 *
 * An incident case links (or can be correlated with) a deployment. A deployment
 * carries a release, a release names the build, and the build knows what it did
 * NOT do: tests it skipped, steps that only passed on a retry, a failure it was
 * told to tolerate, a flaky job that went green on the second build of the same
 * commit, a test file the change deleted. "This release skipped
 * `checkout.test.ts`" is often the answer, and until now it sat three screens
 * away from the incident.
 *
 * Nothing is stored. Every finding is read from the row that owns it (the run's
 * job states, `test_runs`, `ci_auto_retries`, the provider's compare between
 * this release and the one it replaced), so it cannot drift from its evidence —
 * and none of it is a cause. The case page says "what shipped", never "why".
 */

/** a deployment this long before the first symptom can still be the one that shipped */
const LOOKBACK_MINUTES = 180
const MAX_DEPLOYMENTS = 3
const DIFF_TIMEOUT_MS = 8000

export type FindingKind =
  | 'skipped_tests'
  | 'skipped_test_step'
  | 'passed_on_retry'
  | 'tolerated_failure'
  | 'flaky_job'
  | 'auto_retried'
  | 'tests_removed'
  | 'untested_change'
  | 'failing_tests'

export interface ShippedFinding {
  kind: FindingKind
  tone: 'warn' | 'info'
  text: string
}

export interface ShippedRelease {
  deploymentId: string
  /** linked on the case by a person, or the deployment that landed before the first symptom */
  linked: boolean
  environment: string
  version: string
  deployedAt: string
  /** minutes between the deploy finishing and the first symptom; null when after */
  minutesBeforeSymptom: number | null
  release: { id: string; number: number } | null
  build: { runId: string; number: number; projectId: string; applicationId: string | null; commit: { sha: string; shortSha: string; message: string } | null } | null
  previous: { deploymentId: string; version: string; sha: string | null } | null
  diff: {
    files: number
    truncated: boolean
    url: string | null
    sourceFiles: string[]
    testFiles: Array<{ path: string; status: DiffFile['status'] }>
  } | null
  /** why there is no diff, when there is none */
  diffNote: string | null
  tests: { total: number; passed: number; failed: number; skipped: number } | null
  skippedCases: Array<{ name: string; file: string | null }>
  findings: ShippedFinding[]
}

export interface WhatShipped {
  caseId: string
  firstSymptomAt: string
  releases: ShippedRelease[]
  /** why nothing was found, when nothing was */
  note: string | null
}

// ---- pure judgements ---------------------------------------------------------------------

const TEST_STEP = new Set(['test', 'test-report', 'test-split'])
const looksLikeTests = (step: { name: string; uses?: string }) => (step.uses ? TEST_STEP.has(step.uses) : false) || /\btest/i.test(step.name)

const quote = (s: string) => `\`${s}\``

/**
 * What the build did not do, in sentences. Pure: everything it reads is passed in,
 * which is what `test/ci-what-shipped.test.ts` pins.
 */
export function shippedFindings(input: {
  jobs: JobLike[]
  skippedCases: Array<{ name: string; file: string | null }>
  skippedCount: number
  failingCount: number
  /** jobs that failed on another build of the SAME commit */
  flakyJobs: string[]
  /** the build this one was an automatic retry of, when it was */
  autoRetriedFrom: { number: number; jobIds: string[] } | null
  testFiles: Array<{ path: string; status: DiffFile['status'] }> | null
  sourceFiles: string[] | null
}): ShippedFinding[] {
  const out: ShippedFinding[] = []
  if (input.skippedCount > 0) {
    const named = input.skippedCases.slice(0, 3).map((c) => quote(c.file ?? c.name))
    out.push({
      kind: 'skipped_tests',
      tone: 'warn',
      text: `This release skipped ${input.skippedCount} test${input.skippedCount === 1 ? '' : 's'}${named.length ? ` — ${[...new Set(named)].join(', ')}${input.skippedCount > named.length ? ', …' : ''}` : ''}`,
    })
  }
  for (const job of input.jobs) {
    const steps = job.steps ?? []
    if (job.status === 'skipped' && steps.some(looksLikeTests)) {
      out.push({ kind: 'skipped_test_step', tone: 'warn', text: `Job ${quote(job.name || job.id)} did not run (its condition was false), so its tests did not run either` })
    }
    for (const step of steps) {
      if (step.status === 'skipped' && job.status !== 'skipped' && looksLikeTests(step)) {
        out.push({ kind: 'skipped_test_step', tone: 'warn', text: `Step ${quote(step.name)} in ${quote(job.name || job.id)} was skipped` })
      }
      if ((step.attempts ?? 1) > 1 && step.status === 'success') {
        out.push({ kind: 'passed_on_retry', tone: 'warn', text: `Step ${quote(step.name)} in ${quote(job.name || job.id)} passed only on attempt ${step.attempts}` })
      }
      if (step.tolerated) {
        out.push({ kind: 'tolerated_failure', tone: 'warn', text: `Step ${quote(step.name)} in ${quote(job.name || job.id)} failed and was allowed to (continueOnError)` })
      }
    }
  }
  if (input.failingCount > 0) {
    out.push({ kind: 'failing_tests', tone: 'warn', text: `${input.failingCount} test${input.failingCount === 1 ? '' : 's'} failed in this build and it shipped anyway` })
  }
  if (input.autoRetriedFrom) {
    out.push({
      kind: 'auto_retried',
      tone: 'warn',
      text: `This build is an automatic retry of build #${input.autoRetriedFrom.number}, which failed in ${input.autoRetriedFrom.jobIds.map(quote).join(', ') || 'a job approved for retry'} (judged flaky)`,
    })
  } else if (input.flakyJobs.length) {
    out.push({
      kind: 'flaky_job',
      tone: 'warn',
      text: `${input.flakyJobs.map(quote).join(', ')} failed on another build of this same commit before passing here`,
    })
  }
  if (input.testFiles) {
    const removed = input.testFiles.filter((f) => f.status === 'removed')
    if (removed.length) {
      out.push({ kind: 'tests_removed', tone: 'warn', text: `The change deleted ${removed.length} test file${removed.length === 1 ? '' : 's'}: ${removed.slice(0, 3).map((f) => quote(f.path)).join(', ')}${removed.length > 3 ? ', …' : ''}` })
    }
    if (input.sourceFiles && input.sourceFiles.length > 0 && input.testFiles.length === 0) {
      out.push({ kind: 'untested_change', tone: 'info', text: `${input.sourceFiles.length} source file${input.sourceFiles.length === 1 ? '' : 's'} changed and no test file changed with ${input.sourceFiles.length === 1 ? 'it' : 'them'}` })
    }
  }
  return out
}

const NOT_SOURCE = /\.(md|mdx|txt|rst|png|jpe?g|gif|svg|ico|lock)$/i

// ---- reads ---------------------------------------------------------------------------------


/** The application a case is about: named on it, or the one whose monitored service it names (`app-<slug>-<slot>`). */
async function caseApplication(workspaceId: string, row: CaseRow) {
  if (row.applicationId) {
    const [app] = await db.select().from(applications).where(and(eq(applications.id, row.applicationId), eq(applications.workspaceId, workspaceId))).limit(1)
    if (app) return app
  }
  if (!row.serviceId) return null
  const [svc] = await db
    .select({ slug: monitoredServices.slug })
    .from(monitoredServices)
    .where(and(eq(monitoredServices.id, row.serviceId), eq(monitoredServices.workspaceId, workspaceId)))
    .limit(1)
  const m = svc?.slug ? /^app-(.+)-[a-z]+$/.exec(svc.slug) : null
  if (m) {
    const [app] = await db.select().from(applications).where(and(eq(applications.slug, m[1]!), eq(applications.workspaceId, workspaceId))).limit(1)
    if (app) return app
  }
  // a case may name the deploy service itself
  const [app] = await db.select().from(applications).where(and(eq(applications.serviceId, row.serviceId), eq(applications.workspaceId, workspaceId))).limit(1)
  return app ?? null
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms / 1000}s`)), ms))])
}

type DeploymentRow = typeof deployments.$inferSelect

async function describeDeployment(workspaceId: string, d: DeploymentRow, linked: boolean, symptomAt: string): Promise<ShippedRelease> {
  const deployedAt = d.finishedAt ?? d.startedAt ?? d.createdAt
  const gap = (Date.parse(symptomAt) - Date.parse(deployedAt)) / 60_000
  const base: ShippedRelease = {
    deploymentId: d.id,
    linked,
    environment: d.environment,
    version: d.version,
    deployedAt,
    minutesBeforeSymptom: Number.isFinite(gap) && gap >= 0 ? Math.round(gap) : null,
    release: null,
    build: null,
    previous: null,
    diff: null,
    diffNote: null,
    tests: null,
    skippedCases: [],
    findings: [],
  }

  const [release] = d.releaseId
    ? await db.select().from(releases).where(and(eq(releases.id, d.releaseId), eq(releases.workspaceId, workspaceId))).limit(1)
    : []
  if (!release) {
    base.diffNote = 'This deployment has no release behind it (a manual version), so there is no build to read'
    return base
  }
  base.release = { id: release.id, number: release.number }
  const [run] = await db.select().from(pipelineRuns).where(and(eq(pipelineRuns.id, release.runId), eq(pipelineRuns.workspaceId, workspaceId))).limit(1)
  if (!run) {
    base.diffNote = 'The build behind this release is gone'
    return base
  }
  const commit = run.commit as CommitRef | null
  const [app] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.projectId, run.projectId), eq(applications.workspaceId, workspaceId)))
    .limit(1)
  base.build = {
    runId: run.id,
    number: run.number,
    projectId: run.projectId,
    applicationId: app?.id ?? null,
    commit: commit ? { sha: commit.sha, shortSha: commit.shortSha, message: commit.message } : null,
  }

  // what it replaced: the previous healthy deploy of the service to this environment, of another commit
  const [prev] = await db
    .select()
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, d.serviceId),
        eq(deployments.environment, d.environment),
        eq(deployments.status, 'healthy'),
        lt(deployments.createdAt, d.createdAt),
        ne(deployments.commitSha, d.commitSha || release.commitSha),
      ),
    )
    .orderBy(desc(deployments.createdAt))
    .limit(1)
  base.previous = prev ? { deploymentId: prev.id, version: prev.version, sha: prev.commitSha || null } : null

  // tests, skipped cases, retries
  const reports = await db
    .select({ total: testRuns.total, passed: testRuns.passed, failed: testRuns.failed, skipped: testRuns.skipped, skippedCases: testRuns.skippedCases })
    .from(testRuns)
    .where(eq(testRuns.runId, run.id))
  if (reports.length) {
    base.tests = reports.reduce((t, r) => ({ total: t.total + r.total, passed: t.passed + r.passed, failed: t.failed + r.failed, skipped: t.skipped + r.skipped }), { total: 0, passed: 0, failed: 0, skipped: 0 })
    const seen = new Set<string>()
    for (const r of reports) {
      for (const c of (Array.isArray(r.skippedCases) ? r.skippedCases : []) as Array<{ name: string; file?: string }>) {
        const key = `${c.file ?? ''}\u0000${c.name}`
        if (seen.has(key) || base.skippedCases.length >= 50) continue
        seen.add(key)
        base.skippedCases.push({ name: c.name, file: c.file ?? null })
      }
    }
  }

  const [retry] = await db.select().from(ciAutoRetries).where(eq(ciAutoRetries.toRunId, run.id)).limit(1)
  const retriedFrom = retry
    ? await db.select({ number: pipelineRuns.number }).from(pipelineRuns).where(eq(pipelineRuns.id, retry.fromRunId)).limit(1)
    : []
  const sameCommit = commit?.sha
    ? await db
        .select()
        .from(pipelineRuns)
        .where(and(eq(pipelineRuns.projectId, run.projectId), lt(pipelineRuns.createdAt, run.createdAt)))
        .orderBy(desc(pipelineRuns.createdAt))
        .limit(50)
    : []
  const execs = flattenExecutions([...sameCommit.filter((r) => (r.commit as CommitRef | null)?.sha === commit?.sha), run] as unknown as RunLike[])
  const flakyJobs = [...new Set(execs.filter((e) => e.flaky === 'failed_then_passed').map((e) => e.jobName))]

  // the change itself, against the release it replaced
  let testFiles: Array<{ path: string; status: DiffFile['status'] }> | null = null
  let sourceFiles: string[] | null = null
  if (!commit?.sha) base.diffNote = 'The build recorded no commit'
  else if (!prev?.commitSha) base.diffNote = `Nothing to compare with — this is the first ${d.environment} release of this service`
  else {
    try {
      const project = await loadProject(workspaceId, run.projectId)
      const driver = await driverForProject(project)
      if (!driver.getCommitDiff) throw new Error('this git provider cannot compare commits')
      const diff = await withTimeout(driver.getCommitDiff(project.repo, commit.sha, prev.commitSha), DIFF_TIMEOUT_MS)
      testFiles = diff.files.filter((f) => isTestPath(f.path)).map((f) => ({ path: f.path, status: f.status }))
      sourceFiles = diff.files.filter((f) => !isTestPath(f.path) && !NOT_SOURCE.test(f.path)).map((f) => f.path)
      base.diff = { files: diff.files.length, truncated: diff.truncated, url: diff.url || null, sourceFiles: sourceFiles.slice(0, 50), testFiles: testFiles.slice(0, 50) }
      // a truncated list cannot say "no test changed"
      if (diff.truncated) sourceFiles = null
    } catch (err) {
      base.diffNote = `The change could not be read from the repository: ${(err as Error).message}`
    }
  }

  base.findings = shippedFindings({
    jobs: (Array.isArray(run.jobs) ? run.jobs : []) as unknown as JobLike[],
    skippedCases: base.skippedCases,
    skippedCount: base.tests?.skipped ?? 0,
    failingCount: run.status === 'ready' ? 0 : (base.tests?.failed ?? 0),
    flakyJobs,
    autoRetriedFrom: retry ? { number: retriedFrom[0]?.number ?? 0, jobIds: retry.jobIds } : null,
    testFiles,
    sourceFiles,
  })
  return base
}

/** Every deployment the case links, else the latest one that landed before the first symptom. */
export async function whatShipped(workspaceId: string, row: CaseRow): Promise<WhatShipped> {
  const symptomAt = await firstSymptomAt(workspaceId, row)
  const links = await db
    .select({ targetId: supportCaseLinks.targetId })
    .from(supportCaseLinks)
    .where(and(eq(supportCaseLinks.caseId, row.id), eq(supportCaseLinks.workspaceId, workspaceId), eq(supportCaseLinks.targetType, 'deployment')))
    .limit(MAX_DEPLOYMENTS)
  const linkedIds = links.map((l) => l.targetId).filter((id) => /^[0-9a-f-]{36}$/i.test(id))
  let rows: Array<{ d: DeploymentRow; linked: boolean }> = []
  if (linkedIds.length) {
    const found = await db.select().from(deployments).where(and(eq(deployments.workspaceId, workspaceId), inArray(deployments.id, linkedIds)))
    rows = found.map((d) => ({ d, linked: true }))
  } else {
    const app = await caseApplication(workspaceId, row)
    if (!app?.serviceId) {
      return { caseId: row.id, firstSymptomAt: symptomAt, releases: [], note: 'This case names no application or service that deploys, and no deployment is linked' }
    }
    const from = new Date(Date.parse(symptomAt) - LOOKBACK_MINUTES * 60_000).toISOString()
    const [latest] = await db
      .select()
      .from(deployments)
      .where(and(eq(deployments.workspaceId, workspaceId), eq(deployments.serviceId, app.serviceId), eq(deployments.status, 'healthy'), lt(deployments.createdAt, symptomAt)))
      .orderBy(desc(deployments.createdAt))
      .limit(1)
    if (!latest || (latest.finishedAt ?? latest.createdAt) < from) {
      return {
        caseId: row.id,
        firstSymptomAt: symptomAt,
        releases: [],
        note: `Nothing was deployed to ${app.name} in the ${LOOKBACK_MINUTES / 60} hours before the first symptom`,
      }
    }
    rows = [{ d: latest, linked: false }]
  }
  const described = await Promise.all(rows.map((r) => describeDeployment(workspaceId, r.d, r.linked, symptomAt)))
  described.sort((a, b) => (a.deployedAt < b.deployedAt ? 1 : -1))
  return { caseId: row.id, firstSymptomAt: symptomAt, releases: described, note: null }
}

/** The findings as plain lines, for the case AI context — evidence, labelled as such. */
export function whatShippedLines(w: WhatShipped): string[] {
  const out: string[] = []
  for (const r of w.releases) {
    out.push(
      `${r.linked ? 'Linked deployment' : 'Most recent deployment before the first symptom'}: ${r.version} to ${r.environment} at ${r.deployedAt}` +
        (r.minutesBeforeSymptom !== null ? ` (${r.minutesBeforeSymptom} min before the first symptom)` : '') +
        (r.build ? `, build #${r.build.number}` : ''),
    )
    for (const f of r.findings) out.push(`- ${f.text}`)
    if (r.diff) out.push(`- ${r.diff.files} file(s) changed since ${r.previous?.version ?? 'the previous release'}; test files changed: ${r.diff.testFiles.map((t) => `${t.path} (${t.status})`).join(', ') || 'none'}`)
  }
  return out
}
