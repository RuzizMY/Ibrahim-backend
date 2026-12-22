import { and, count, desc, eq, gte } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { ciAutoRetries, ciJobPolicies, ciSettings } from '../../db/schema/ci-insights.js'
import { pipelineRuns } from '../../db/schema/pipelines.js'
import { emitForProject } from '../applications/timeline.js'
import { enqueuePipelineRun } from '../pipelines/scheduling.js'
import type { PipelineDef, PipelineJob } from '../pipelines/schemas.js'
import type { CommitRef, PipelineRunRow, ProjectRow } from '../pipelines/service.js'
import { flattenExecutions, type RunLike } from './analysis.js'

const log = pino({ name: 'ci-auto-retry', level: config.LOG_LEVEL })

/**
 * docs/CI.md §5 — a targeted, approved, capped retry of a run whose ONLY
 * failures are jobs somebody approved as flaky.
 *
 * A retry is a NEW numbered run for the same commit (the shipped `retry`
 * semantics), so it re-runs every job. That is why the rules are about the
 * whole run, not only the failed job:
 *
 * - a job holding one of `NEVER_AUTO_RETRY` is never approved and never retried
 *   — re-running a deploy, a push, a security gate or a load test is an action,
 *   not a check;
 * - a run in which anything SHIPPED (a deploy / push / publish step succeeded)
 *   is never retried, because the retry would ship it again;
 * - the cap is per commit across all retries, so a job that is in fact broken
 *   costs `maxRetries` extra runs and then stops.
 */
export const NEVER_AUTO_RETRY: ReadonlySet<string> = new Set([
  'deploy',
  'docker-push',
  'publish-static',
  'security-gate',
  'load-test',
  'http-test',
  'scan',
])

/** the step kinds in a job that forbid automatic retry, by name — empty when it may be approved */
export function forbiddenSteps(job: Pick<PipelineJob, 'steps'>): string[] {
  return [...new Set(job.steps.map((s) => s.uses).filter((u): u is NonNullable<typeof u> => !!u && NEVER_AUTO_RETRY.has(u)))]
}

const SHIPPING = new Set(['deploy', 'docker-push', 'publish-static'])

interface JobStateLike {
  id: string
  status: string
  steps: { status: string }[]
}

/** why this run may not be retried automatically, or null when it may */
export function autoRetryRefusal(
  def: PipelineDef,
  jobStates: JobStateLike[],
  approved: Map<string, { maxRetries: number }>,
  retriesSoFar: number,
): string | null {
  const failed = jobStates.filter((j) => j.status === 'error')
  if (failed.length === 0) return 'nothing failed'
  for (const job of jobStates) {
    const jobDef = def.jobs.find((d) => d.id === job.id)
    if (!jobDef) continue
    const shipped = jobDef.steps.some((s, i) => s.uses && SHIPPING.has(s.uses) && job.steps[i]?.status === 'success')
    if (shipped) return `${job.id} already shipped in this run`
  }
  for (const job of failed) {
    const policy = approved.get(job.id)
    if (!policy) return `${job.id} is not approved for automatic retry`
    const jobDef = def.jobs.find((d) => d.id === job.id)
    const forbidden = jobDef ? forbiddenSteps(jobDef) : []
    if (forbidden.length > 0) return `${job.id} runs ${forbidden.join(', ')}, which is never retried automatically`
  }
  const cap = Math.min(...failed.map((j) => approved.get(j.id)!.maxRetries))
  if (retriesSoFar >= cap) return `already retried ${retriesSoFar} time${retriesSoFar === 1 ? '' : 's'} on this commit`
  return null
}

/** "succeeded on a re-run in 7 of its last 9 failures", over the project's last 30 days */
async function evidenceFor(projectId: string, jobIds: string[]): Promise<string> {
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const rows = await db
    .select()
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.projectId, projectId), gte(pipelineRuns.createdAt, since)))
    .orderBy(desc(pipelineRuns.createdAt))
    .limit(500)
  const execs = flattenExecutions(rows as unknown as RunLike[])
  return jobIds
    .map((jobId) => {
      const failures = execs.filter((e) => e.jobId === jobId && e.status === 'error')
      const flaky = failures.filter((e) => e.flaky === 'failed_then_passed').length
      return `${jobId} has succeeded on a re-run in ${flaky} of its last ${failures.length} failures`
    })
    .join('; ')
}

/**
 * Called by the runner after a run finishes `error`. Never throws: a retry is
 * a convenience, and failing to make one must not change the failed run.
 */
export async function maybeAutoRetry(
  project: ProjectRow,
  run: PipelineRunRow,
  commit: CommitRef | null,
  def: PipelineDef,
  jobStates: JobStateLike[],
  onLog: (line: string) => void,
): Promise<void> {
  try {
    if (!commit?.sha) return
    const [settings] = await db.select().from(ciSettings).where(eq(ciSettings.workspaceId, project.workspaceId)).limit(1)
    if (!settings?.autoRetryEnabled) return
    const policies = await db
      .select()
      .from(ciJobPolicies)
      .where(and(eq(ciJobPolicies.projectId, project.id), eq(ciJobPolicies.autoRetry, true)))
    if (policies.length === 0) return
    const approved = new Map(policies.map((p) => [p.jobId, { maxRetries: p.maxRetries }]))
    const [{ n }] = (await db
      .select({ n: count() })
      .from(ciAutoRetries)
      .where(and(eq(ciAutoRetries.projectId, project.id), eq(ciAutoRetries.commitSha, commit.sha)))) as [{ n: number }]
    const refusal = autoRetryRefusal(def, jobStates, approved, Number(n))
    const failedIds = jobStates.filter((j) => j.status === 'error').map((j) => j.id)
    if (refusal) {
      // only worth a log line when an approval existed for something that failed
      if (failedIds.some((id) => approved.has(id))) onLog(`not retried automatically: ${refusal}`)
      return
    }
    const reason = `${await evidenceFor(project.id, failedIds)}.`
    const retried = await enqueuePipelineRun(project, run.trigger, commit, run.environment)
    await db.insert(ciAutoRetries).values({
      workspaceId: project.workspaceId,
      projectId: project.id,
      fromRunId: run.id,
      toRunId: retried.id,
      commitSha: commit.sha,
      jobIds: failedIds,
      reason,
    })
    onLog(`retried automatically as #${retried.number}: ${reason}`)
    await emitForProject(project.id, {
      runId: retried.id,
      type: 'BuildAutoRetried',
      phase: 'building',
      status: 'running',
      message: `Build #${run.number} retried automatically as #${retried.number}`,
      data: { fromRunId: run.id, fromNumber: run.number, runNumber: retried.number, jobIds: failedIds, reason },
    }).catch(() => {})
  } catch (err) {
    log.warn({ err: (err as Error).message, runId: run.id }, 'auto-retry failed')
  }
}
