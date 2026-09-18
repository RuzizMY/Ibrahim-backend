import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { createTemplateSchema, newTemplateVersionSchema, patchTemplateSchema } from '../page-databases/schemas.js'
import {
  instantiateTemplateSchema,
  templateIdSchema,
  templateListQuerySchema,
  templatePreviewQuerySchema,
} from './schemas.js'
import { serializePage } from './service.js'
import {
  addTemplateVersion,
  archiveWorkspaceTemplate,
  createWorkspaceTemplate,
  listTemplates,
  listVersions,
  patchWorkspaceTemplate,
  resolveTemplate,
  serializeVersion,
} from './template-store.js'
import { instantiateTemplate } from './template-service.js'
import { matchesQuery, templatePreview, templateSummary } from './templates.js'

/**
 * NOTION_STYLE.md — template gallery, create-from-template (milestone 1) and
 * workspace-authored, versioned templates (milestone 3).
 */

const templateParam = z.object({ templateId: templateIdSchema })

export async function pageTemplateRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pages')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pages')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    resourceType: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType,
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  app.get('/page-templates', { preHandler: read }, async (req) => {
    const q = templateListQuerySchema.parse(req.query)
    const all = await listTemplates(req.workspaceId!)
    const items = all
      .filter((t) => (!q.category || t.category === q.category) && (!q.q || matchesQuery(t, q.q)))
      .map(templateSummary)
    const categories = [...new Set(all.map((t) => t.category))]
    return { items, categories }
  })

  app.get('/page-templates/:templateId', { preHandler: read }, async (req) => {
    const { templateId } = templateParam.parse(req.params)
    const { version } = templatePreviewQuerySchema.parse(req.query)
    return templatePreview(await resolveTemplate(req.workspaceId!, templateId, version))
  })

  /**
   * Retry-safe through the global Idempotency-Key plugin: a replay with the
   * same key and body returns the original 201 instead of a second tree.
   */
  app.post('/page-templates/:templateId/create', { preHandler: write }, async (req, reply) => {
    const { templateId } = templateParam.parse(req.params)
    const body = instantiateTemplateSchema.parse(req.body ?? {})
    const template = await resolveTemplate(req.workspaceId!, templateId, body.version)

    const out = await instantiateTemplate({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      template,
      parentId: body.parentId ?? null,
      title: body.title,
      variables: body.variables,
    })

    await audit(req, 'page_template.instantiate', 'page', out.root.id, {
      templateId: template.id,
      templateVersion: template.version,
      templateSource: template.source ?? 'builtin',
      rootPageId: out.root.id,
      pages: out.pages.length,
      blocks: out.blockCount,
      databases: out.databaseCount,
    })

    // one batched tree event rather than one per page: the sidebar refetches
    // once, and `pageIds` lets it expand the new subtree without a second call
    await publishRealtimeEvent(
      app.redis,
      `page-tree:${req.workspaceId!}`,
      {
        action: 'created',
        pageId: out.root.id,
        parentId: out.root.parentId,
        templateId: template.id,
        pageIds: out.pages.map((p) => p.id),
      },
      'tree.changed',
    ).catch(() => {})

    return reply.status(201).send({
      rootPage: serializePage(out.root),
      createdPages: out.pages.map((p) => ({ id: p.id, parentId: p.parentId, title: p.title, icon: p.icon })),
      blockCount: out.blockCount,
      databaseCount: out.databaseCount,
    })
  })

  // ── workspace templates (milestone 3) ──────────────────────────────────

  app.post('/page-templates', { preHandler: write }, async (req, reply) => {
    const body = createTemplateSchema.parse(req.body)
    const t = await createWorkspaceTemplate({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      ...body,
      icon: body.icon ?? undefined,
    })
    await audit(req, 'page_template.create', 'page_template', t.id, {
      sourcePageId: body.pageId,
      name: t.name,
      version: t.version,
    })
    return reply.status(201).send(templateSummary(t))
  })

  app.patch('/page-templates/:templateId', { preHandler: write }, async (req) => {
    const { templateId } = templateParam.parse(req.params)
    const body = patchTemplateSchema.parse(req.body)
    const t = await patchWorkspaceTemplate(req.workspaceId!, templateId, body)
    await audit(req, 'page_template.update', 'page_template', templateId, { fields: Object.keys(body) })
    return templateSummary(t)
  })

  app.delete('/page-templates/:templateId', { preHandler: write }, async (req, reply) => {
    const { templateId } = templateParam.parse(req.params)
    await archiveWorkspaceTemplate(req.workspaceId!, templateId)
    await audit(req, 'page_template.delete', 'page_template', templateId)
    return reply.status(204).send()
  })

  app.get('/page-templates/:templateId/versions', { preHandler: read }, async (req) => {
    const { templateId } = templateParam.parse(req.params)
    const rows = await listVersions(req.workspaceId!, templateId)
    return { items: rows.map(serializeVersion) }
  })

  app.post('/page-templates/:templateId/versions', { preHandler: write }, async (req, reply) => {
    const { templateId } = templateParam.parse(req.params)
    const body = newTemplateVersionSchema.parse(req.body ?? {})
    const v = await addTemplateVersion({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      templateId,
      ...body,
    })
    await audit(req, 'page_template.version', 'page_template', templateId, { version: v.version, pageId: body.pageId })
    return reply.status(201).send(serializeVersion(v))
  })
}
