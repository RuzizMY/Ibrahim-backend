import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { ciAutoRetries, ciSettings } from '../../db/schema/ci-insights.js'
import { pipelineRuns, projects, testRuns } from '../../db/schema/pipelines.js'
import { flattenExecutions, runSummary, type Execution, type RunLike, type SummaryLine, type TestRunLike } from './analysis.js'

/**
 * The reads behind CI health. Every answer is computed from `pipeline_runs`
 * over a bounded window, and a window that holds more runs than we will read
 * says so (`truncated`) instead of quietly drawing the newest N as if they were
 * all of them.
 */

export const MAX_RUNS = 5000
export const MAX_WINDOW_DAYS = 90

export interface Scope {
  workspaceId: string
  from: string
  to: string
  projectId?: string
  branch?: string
}

export interface LoadedWindow {
  runs: RunLike[]
  executions: Execution[]
  truncated: boolean
}

export async function loadRuns(scope: Scope): Promise<LoadedWindow> {
  const conds = [
    eq(pipelineRuns.workspaceId, scope.workspaceId),
    gte(pipelineRuns.createdAt, scope.from),
    lt(pipelineRuns.createdAt, scope.to),
  ]
  if (scope.projectId) conds.push(eq(pipelineRuns.projectId, scope.projectId))
  if (scope.branch) conds.push(sql`${pipelineRuns.commit}->>'branch' = ${scope.branch}`)
  const rows = await db
    .select({
      id: pipelineRuns.id,
      projectId: pipelineRuns.projectId,
      number: pipelineRuns.number,
      trigger: pipelineRuns.trigger,
      status: pipelineRuns.status,
      commit: pipelineRuns.commit,
      jobs: pipelineRuns.jobs,
      createdAt: pipelineRuns.createdAt,
      startedAt: pipelineRuns.startedAt,
      finishedAt: pipelineRuns.finishedAt,
      durationMs: pipelineRuns.durationMs,
    })
    .from(pipelineRuns)
    .where(and(...conds))
    .orderBy(desc(pipelineRuns.createdAt))
    .limit(MAX_RUNS + 1)
  const truncated = rows.length > MAX_RUNS
  const runs = (truncated ? rows.slice(0, MAX_RUNS) : rows) as unknown as RunLike[]
  return { runs, executions: flattenExecutions(runs), truncated }
}

export async function loadTestRuns(scope: Scope, runIds: string[]): Promise<TestRunLike[]> {
  if (runIds.length === 0) return []
  const conds = [
    eq(testRuns.workspaceId, scope.workspaceId),
    gte(testRuns.createdAt, scope.from),
    lt(testRuns.createdAt, scope.to),
  ]
  if (scope.projectId) conds.push(eq(testRuns.projectId, scope.projectId))
  const rows = await db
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
    .where(and(...conds))
    .orderBy(desc(testRuns.createdAt))
    .limit(MAX_RUNS)
  const inWindow = new Set(runIds)
  return (rows as unknown as TestRunLike[]).filter((r) => inWindow.has(r.runId))
}

export async function getSettings(workspaceId: string) {
  const [row] = await db.select().from(ciSettings).where(eq(ciSettings.workspaceId, workspaceId)).limit(1)
  return {
    costPerMinute: row?.costPerMinute ?? 0,
    currency: row?.currency ?? 'USD',
    autoRetryEnabled: row?.autoRetryEnabled ?? false,
    updatedAt: row?.updatedAt ?? null,
  }
}

/** project id → the name people know it by, and the application wrapping it (if any) */
export async function projectNames(
  workspaceId: string,
  projectIds: string[],
): Promise<Map<string, { name: string; repo: string; applicationId: string | null; applicationName: string | null }>> {
  const out = new Map<string, { name: string; repo: string; applicationId: string | null; applicationName: string | null }>()
  const ids = [...new Set(projectIds)]
  if (ids.length === 0) return out
  const rows = await db
    .select({ id: projects.id, name: projects.name, repo: projects.repo })
    .from(projects)
    .where(and(eq(projects.workspaceId, workspaceId), inArray(projects.id, ids)))
  const apps = await db
    .select({ id: applications.id, name: applications.name, projectId: applications.projectId })
    .from(applications)
    .where(and(eq(applications.workspaceId, workspaceId), inArray(applications.projectId, ids)))
  for (const r of rows) {
    const app = apps.find((a) => a.projectId === r.id)
    out.set(r.id, { name: r.name, repo: r.repo, applicationId: app?.id ?? null, applicationName: app?.name ?? null })
  }
  return out
}

const DAY = 86_400_000

export interface RunSummaryResult {
  runId: string
  lines: SummaryLine[]
  autoRetriedAs: { runId: string } | null
  autoRetryOf: { runId: string } | null
}

/**
 * One run in sentences, with the history the sentences need (the project's
 * last 30 days before it). Shared by `GET /ci/runs/:runId/summary` and the PR
 * comment, so what the build panel says and what the pull request says are one
 * answer.
 */
export async function buildRunSummary(run: typeof pipelineRuns.$inferSelect): Promise<RunSummaryResult> {
  const since = new Date(new Date(run.createdAt).getTime() - 30 * DAY).toISOString()
  const history = await db
    .select()
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.projectId, run.projectId), gte(pipelineRuns.createdAt, since), lt(pipelineRuns.createdAt, run.createdAt)))
    .orderBy(desc(pipelineRuns.createdAt))
    .limit(300)
  const usualDurationsMs = history
    .filter((r) => r.status === 'ready' && r.durationMs !== null)
    .slice(0, 20)
    .map((r) => r.durationMs!)
  const flakyHistory = new Map<string, number>()
  for (const e of flattenExecutions([...history, run] as unknown as RunLike[])) {
    if (e.flaky === 'failed_then_passed') flakyHistory.set(e.jobId, (flakyHistory.get(e.jobId) ?? 0) + 1)
  }
  const [as] = await db.select().from(ciAutoRetries).where(eq(ciAutoRetries.fromRunId, run.id)).limit(1)
  const [of] = await db.select().from(ciAutoRetries).where(eq(ciAutoRetries.toRunId, run.id)).limit(1)
  const numberOf = async (id: string) => {
    const [r] = await db.select({ number: pipelineRuns.number }).from(pipelineRuns).where(eq(pipelineRuns.id, id)).limit(1)
    return r?.number ?? 0
  }
  return {
    runId: run.id,
    lines: runSummary({
      run: run as unknown as RunLike,
      usualDurationsMs,
      flakyHistory,
      autoRetriedAs: as ? { number: await numberOf(as.toRunId), reason: as.reason } : null,
      autoRetryOf: of ? { number: await numberOf(of.fromRunId) } : null,
    }),
    autoRetriedAs: as ? { runId: as.toRunId } : null,
    autoRetryOf: of ? { runId: of.fromRunId } : null,
  }
}
