import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { projects } from '../../db/schema/pipelines.js'
import { getQueue } from '../../queue/index.js'
import { normalizePipelineDef, type PipelineSource } from './schemas.js'
import { createRun, ensurePipelineRunPartitions, type CommitRef, type PipelineRunRow, type ProjectRow } from './service.js'

const log = pino({ name: 'pipeline-scheduler', level: config.LOG_LEVEL })

/** Cooperative cancel flag — checked between steps, kills the job container. */
export const pipelineCancelKey = (runId: string) => `pl:cancel:${runId}`
/**
 * docs/CI_GAPS.md G3 — the cancel flag's value when a NEWER run asked for it,
 * rather than a person. The runner honours it only until a `deploy` step
 * starts: superseding is about wasted minutes, and a half-finished release is
 * worse than a slow one. A person's cancel (any other value) always wins.
 */
export const PIPELINE_CANCEL_SUPERSEDED = 'superseded'
/**
 * "A worker is running this build right now" — refreshed while the run is in a
 * worker's hands and left to expire when it is not. A worker that was killed
 * mid-build leaves a `building` row behind that nothing will ever finish; this
 * is how cancel tells that row from a live one.
 */
export const pipelineAliveKey = (runId: string) => `pl:alive:${runId}`
/** Per-project running-run counter — the §12.3 concurrency semaphore. */
export const pipelineActiveKey = (projectId: string) => `pl:active:${projectId}`

export type PipelineTrigger = 'push' | 'pr' | 'tag' | 'manual' | 'schedule'

/** Create the numbered run row + enqueue the runner job. */
export async function enqueuePipelineRun(
  project: ProjectRow,
  trigger: PipelineTrigger,
  commit: CommitRef | null,
  environment: string | null = null,
): Promise<PipelineRunRow> {
  const run = await createRun(project, trigger, commit, environment)
  await getQueue('pipeline-jobs').add('pipeline-run', {
    meta: { workspaceId: project.workspaceId, enqueuedAt: new Date().toISOString() },
    runId: run.id,
    projectId: project.id,
  })
  return run
}

/** Re-enqueue a queued run that lost the concurrency race (§12.3). */
export async function requeuePipelineRun(run: Pick<PipelineRunRow, 'id' | 'projectId' | 'workspaceId'>): Promise<void> {
  await getQueue('pipeline-jobs').add(
    'pipeline-run',
    {
      meta: { workspaceId: run.workspaceId, enqueuedAt: new Date().toISOString() },
      runId: run.id,
      projectId: run.projectId,
    },
    { delay: 5000 },
  )
}

const schedulerId = (projectId: string, index: number) => `pipeline:${projectId}:${index}`

/**
 * Cron triggers (§12.1 triggers.schedule) — visual definitions only: a yaml
 * definition lives in the repo and would need a fetch per reconcile; scheduled
 * yaml pipelines are an accepted gap until a def cache exists.
 */
export async function syncPipelineSchedules(project: ProjectRow): Promise<void> {
  const queue = getQueue('pipeline-jobs')
  const source = project.pipelineSource as PipelineSource
  let crons: string[] = []
  if (source.type === 'visual') {
    try {
      crons = (normalizePipelineDef(source.definition).triggers.schedule ?? []).map((s) => s.cron)
    } catch {
      crons = [] // invalid stored def — runs will surface the error
    }
  }
  const prefix = `pipeline:${project.id}:`
  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key.startsWith(prefix) && Number(scheduler.key.slice(prefix.length)) >= crons.length) {
      await queue.removeJobScheduler(scheduler.key)
    }
  }
  for (const [index, cron] of crons.entries()) {
    await queue.upsertJobScheduler(schedulerId(project.id, index), { pattern: cron }, {
      name: 'pipeline-run',
      data: {
        meta: { workspaceId: project.workspaceId, enqueuedAt: new Date().toISOString() },
        // scheduler-produced jobs carry no runId — the runner creates the row
        runId: '',
        projectId: project.id,
      },
    })
  }
}

export async function removePipelineSchedules(projectId: string): Promise<void> {
  const queue = getQueue('pipeline-jobs')
  const prefix = `pipeline:${projectId}:`
  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key.startsWith(prefix)) await queue.removeJobScheduler(scheduler.key)
  }
}

/** Scheduler-leader reconcile: run partitions + cron triggers (worker.ts appends this). */
export async function reconcilePipelineSchedulers(): Promise<void> {
  await ensurePipelineRunPartitions().catch((err) =>
    log.warn({ err: (err as Error).message }, 'pipeline partition ensure failed'),
  )
  const rows = await db.select().from(projects)
  const wanted = new Set(rows.map((p) => `pipeline:${p.id}:`))
  const queue = getQueue('pipeline-jobs')
  for (const scheduler of await queue.getJobSchedulers()) {
    if (!scheduler.key.startsWith('pipeline:')) continue
    const projectPrefix = scheduler.key.slice(0, scheduler.key.lastIndexOf(':') + 1)
    if (!wanted.has(projectPrefix)) await queue.removeJobScheduler(scheduler.key)
  }
  for (const project of rows) await syncPipelineSchedules(project)
  log.info({ projects: rows.length }, 'pipeline schedulers reconciled')
}

/** Best-effort delete of a project's queued scheduler jobs on project delete. */
export async function projectExists(projectId: string): Promise<boolean> {
  const [row] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1)
  return Boolean(row)
}
