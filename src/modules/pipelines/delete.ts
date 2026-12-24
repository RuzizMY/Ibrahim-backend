import { and, eq, inArray } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { secrets } from '../../db/schema/data-sources.js'
import { pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { pipelineCancelKey, removePipelineSchedules } from './scheduling.js'
import { driverForProject, type ProjectRow } from './service.js'

const log = pino({ name: 'pipeline-delete', level: config.LOG_LEVEL })

/**
 * Stops every build of the project that has not finished. A queued run is
 * closed here (the runner skips a run that is no longer `queued`, and answers a
 * missing project with "project deleted"). A building run gets the person-cancel
 * flag — not `superseded`, so it is honoured even after a deploy step started:
 * a build of a pipeline being deleted must not ship. Its worker kills the job
 * containers and gives the concurrency slot back on its way out.
 * Returns how many runs were asked to stop.
 */
export async function cancelActiveRuns(redis: Redis, projectId: string): Promise<number> {
  const active = await db
    .select({ id: pipelineRuns.id, status: pipelineRuns.status })
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.projectId, projectId), inArray(pipelineRuns.status, ['queued', 'building'])))
  if (active.length === 0) return 0
  for (const run of active) {
    await redis.set(pipelineCancelKey(run.id), '1', 'EX', 3600)
  }
  await db
    .update(pipelineRuns)
    .set({ status: 'canceled', error: 'canceled — pipeline deleted', finishedAt: new Date().toISOString() })
    .where(and(eq(pipelineRuns.projectId, projectId), eq(pipelineRuns.status, 'queued')))
  return active.length
}

/**
 * Deletes a pipeline (CI project): stops its unfinished builds, then removes its
 * build secrets, build history and the row itself in ONE transaction, so a
 * failure leaves the whole pipeline in place to retry instead of half of it.
 * The provider webhook and the cron schedules are best-effort and run after the
 * rows are gone: an orphaned hook is harmless (its token dies with the project)
 * and the scheduler reconcile drops schedules of projects that no longer exist.
 * The one implementation behind `DELETE /projects/:id` and `DELETE /applications/:id`.
 */
export async function deleteProject(project: ProjectRow, redis: Redis): Promise<void> {
  await cancelActiveRuns(redis, project.id)

  await db.transaction(async (tx) => {
    await tx.delete(secrets).where(and(eq(secrets.ownerType, 'pipeline'), eq(secrets.ownerId, project.id)))
    await tx.delete(pipelineRuns).where(eq(pipelineRuns.projectId, project.id))
    await tx
      .delete(projects)
      .where(and(eq(projects.id, project.id), eq(projects.workspaceId, project.workspaceId)))
  })

  if (project.providerWebhookId) {
    try {
      const driver = await driverForProject(project)
      await driver.deleteWebhook(project.repo, project.providerWebhookId)
    } catch (err) {
      log.warn({ projectId: project.id, err: (err as Error).message }, 'provider webhook not removed')
    }
  }
  await removePipelineSchedules(project.id).catch((err) =>
    log.warn({ projectId: project.id, err: (err as Error).message }, 'pipeline schedules not removed'),
  )
}
