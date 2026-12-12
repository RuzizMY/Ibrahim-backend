import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { vault } from '../../lib/vault.js'
import { removePipelineSchedules } from './scheduling.js'
import { driverForProject, type ProjectRow } from './service.js'

/**
 * Deletes a pipeline (CI project): its provider webhook (best-effort), schedules,
 * vaulted build secrets, build history and the row itself. The one implementation
 * behind `DELETE /projects/:id` and `DELETE /applications/:id`.
 */
export async function deleteProject(project: ProjectRow): Promise<void> {
  if (project.providerWebhookId) {
    try {
      const driver = await driverForProject(project)
      await driver.deleteWebhook(project.repo, project.providerWebhookId)
    } catch {
      // provider unreachable — orphaned hook is harmless (token dies with the project)
    }
  }
  await removePipelineSchedules(project.id).catch(() => {})
  await vault.removeAll('pipeline', project.id)
  await db.delete(pipelineRuns).where(eq(pipelineRuns.projectId, project.id))
  await db.delete(projects).where(and(eq(projects.id, project.id), eq(projects.workspaceId, project.workspaceId)))
}
