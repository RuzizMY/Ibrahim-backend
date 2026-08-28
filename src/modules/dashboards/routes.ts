import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { dashboards } from '../../db/schema/dashboards.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { loadViz } from '../visualizations/service.js'
import {
  annotationsQuerySchema,
  createDashboardSchema,
  exportBodySchema,
  panelDataBodySchema,
  patchDashboardSchema,
  type PanelDef,
} from './schemas.js'
import {
  createDashboard,
  listAnnotations,
  loadDashboard,
  newShareToken,
  panelData,
  validatePanelRefs,
  type DashboardRow,
} from './service.js'

/** Dashboards CRUD, per-panel data, annotations, share links, export stub (§10.2). */

const listQuerySchema = z.object({
  tag: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

export const serializeDashboard = (row: DashboardRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  description: row.description,
  tags: row.tags,
  variables: row.variables,
  panels: row.panels,
  refreshInterval: row.refreshInterval,
  timeRange: row.timeRange,
  shared: row.shareToken !== null,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Panels referencing a stored viz must point at one that exists in-workspace. */
export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:dashboards')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:dashboards')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'dashboard',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  app.get('/dashboards', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(dashboards.workspaceId, req.workspaceId!)]
    if (query.tag) conds.push(sql`${query.tag} = ANY(${dashboards.tags})`)
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(or(lt(dashboards.createdAt, c.createdAt), and(eq(dashboards.createdAt, c.createdAt), lt(dashboards.id, c.id)))!)
    }
    const rows = await db
      .select()
      .from(dashboards)
      .where(and(...conds))
      .orderBy(desc(dashboards.createdAt), desc(dashboards.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeDashboard), nextCursor: page.nextCursor }
  })

  app.post('/dashboards', { preHandler: write }, async (req, reply) => {
    const body = createDashboardSchema.parse(req.body)
    // creation lives in the service so the assistant's approved action (PLAN_9 N6)
    // runs exactly this code path, guards included
    const row = await createDashboard({ workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip }, body)
    return reply.status(201).send(serializeDashboard(row))
  })

  app.get('/dashboards/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeDashboard(await loadDashboard(req.workspaceId!, id))
  })

  app.patch('/dashboards/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchDashboardSchema.parse(req.body)
    const existing = await loadDashboard(req.workspaceId!, id)
    if (body.panels) await validatePanelRefs(req.workspaceId!, body.panels)
    if (Object.keys(body).length === 0) return serializeDashboard(existing)
    const [row] = await db
      .update(dashboards)
      .set(body)
      .where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'dashboard.update', id, { fields: Object.keys(body) })
    return serializeDashboard(row ?? existing)
  })

  app.delete('/dashboards/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadDashboard(req.workspaceId!, id)
    await db.delete(dashboards).where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, req.workspaceId!)))
    await audit(req, 'dashboard.delete', id)
    return reply.status(204).send()
  })

  // §10.2 per-panel data — the UI fetches every panel in parallel (NFR 7.1)
  app.post('/dashboards/:id/panels/:panelId/data', { preHandler: read }, async (req) => {
    const { id, panelId } = req.params as { id: string; panelId: string }
    const body = panelDataBodySchema.parse(req.body ?? {})
    const dashboard = await loadDashboard(req.workspaceId!, id)
    const result = await panelData(app.redis, req.workspaceId!, dashboard, panelId, body.variables, body.timeRange)
    return { fields: result.fields, rows: result.rows }
  })

  // §10.2 annotations: deployment + alert events in range (alerts-only until plan 10)
  app.get('/dashboards/:id/annotations', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = annotationsQuerySchema.parse(req.query)
    await loadDashboard(req.workspaceId!, id)
    return { items: await listAnnotations(req.workspaceId!, query.from, query.to) }
  })

  // §10.2 share link — regenerating rotates the token, revoking the old link
  app.post('/dashboards/:id/share', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    await loadDashboard(req.workspaceId!, id)
    const token = newShareToken()
    await db
      .update(dashboards)
      .set({ shareToken: token })
      .where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, req.workspaceId!)))
    await audit(req, 'dashboard.share', id)
    return { url: `${config.PUBLIC_URL}/shared/dashboards/${token}`, token }
  })

  // §10.2 PNG export — async render job ships with plan 17; scaffold answers 501
  app.post('/dashboards/:id/export', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = exportBodySchema.parse(req.body)
    await loadDashboard(req.workspaceId!, id)
    throw new AppError('not_implemented', 'Dashboard export is not implemented yet (plan 17)', 501, {
      format: body.format,
    })
  })
}
