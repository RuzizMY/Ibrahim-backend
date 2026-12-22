import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appPreviews, applications } from '../../db/schema/applications.js'
import { projects } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { loadTarget } from '../deployments/service.js'
import { normalizePipelineDef, type PipelineSource } from '../pipelines/schemas.js'
import {
  previewSettingsOf,
  previewSettingsSchema,
  previewTargetFor,
  requestRemoval,
  targetRefusal,
  type PreviewSettings,
} from './previews.js'
import { loadApplication, type ApplicationRow } from './service.js'

/**
 * docs/CI_GAPS.md B6 — the Previews card on an application's settings. Reads
 * ride `read:deployments`, writes `write:deployments`: a preview is a deploy,
 * and a new scope would lock every issued token out of it.
 */

/** does the stored pipeline build pull requests at all? `null` = it lives in the repo, read at run time */
async function runsOnPullRequests(app: ApplicationRow): Promise<boolean | null> {
  if (!app.projectId) return false
  const [project] = await db.select({ source: projects.pipelineSource }).from(projects).where(eq(projects.id, app.projectId)).limit(1)
  const source = project?.source as PipelineSource | undefined
  if (!source) return false
  if (source.type !== 'visual') return null
  try {
    return !!normalizePipelineDef(source.definition).triggers.pullRequest
  } catch {
    return false
  }
}

async function targetState(app: ApplicationRow, settings: PreviewSettings) {
  try {
    const target = await previewTargetFor(app, settings)
    return {
      target: target ? { id: target.id, name: target.name, type: target.type } : null,
      refusal: targetRefusal(target),
    }
  } catch (err) {
    return { target: null, refusal: (err as Error).message }
  }
}

export async function previewRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:deployments')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:deployments')]

  app.get('/applications/:id/previews', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadApplication(req.workspaceId!, id)
    const settings = previewSettingsOf(row)
    const previews = await db
      .select()
      .from(appPreviews)
      .where(and(eq(appPreviews.workspaceId, row.workspaceId), eq(appPreviews.appId, row.id)))
      .orderBy(desc(appPreviews.updatedAt))
      .limit(50)
    return {
      settings,
      ...(await targetState(row, settings)),
      pipelineRunsOnPullRequests: await runsOnPullRequests(row),
      previews,
    }
  })

  app.put('/applications/:id/previews/settings', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadApplication(req.workspaceId!, id)
    const settings = previewSettingsSchema.parse(req.body ?? {})
    if (settings.targetId) {
      const target = await loadTarget(req.workspaceId!, settings.targetId) // 404 across workspaces
      const refusal = targetRefusal(target)
      if (refusal) throw errors.badRequest('preview_target_unsupported', refusal)
    }
    if (settings.enabled) {
      const state = await targetState(row, settings)
      if (state.refusal) throw errors.badRequest('preview_target_unsupported', state.refusal)
    }
    const config = { ...((row.config as Record<string, unknown> | null) ?? {}), previews: settings }
    await db
      .update(applications)
      .set({ config, updatedAt: new Date().toISOString() })
      .where(and(eq(applications.id, row.id), eq(applications.workspaceId, row.workspaceId)))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'application.previews_update',
      resourceType: 'application',
      resourceId: row.id,
      metadata: { ...settings },
      ip: req.ip,
    })
    return { settings, ...(await targetState(row, settings)), pipelineRunsOnPullRequests: await runsOnPullRequests(row) }
  })

  app.delete('/applications/:id/previews/:previewId', { preHandler: write }, async (req, reply) => {
    const { id, previewId } = req.params as { id: string; previewId: string }
    const row = await loadApplication(req.workspaceId!, id)
    const [preview] = await db
      .select()
      .from(appPreviews)
      .where(and(eq(appPreviews.id, previewId), eq(appPreviews.appId, row.id), eq(appPreviews.workspaceId, row.workspaceId)))
      .limit(1)
    if (!preview) throw errors.notFound('preview', previewId)
    if (preview.status === 'removed') return reply.status(200).send({ status: 'removed' })
    await requestRemoval(preview, 'by hand')
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'application.preview_remove',
      resourceType: 'application',
      resourceId: row.id,
      metadata: { previewId, prNumber: preview.prNumber },
      ip: req.ip,
    })
    return reply.status(202).send({ status: 'removing' })
  })
}
