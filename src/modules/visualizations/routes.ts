import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { dashboards, visualizations } from '../../db/schema/dashboards.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { loadSource } from '../data-sources/service.js'
import { TABULAR_SOURCE_TYPES, loadDataset } from '../datasets/service.js'
import { createVizSchema, patchVizSchema, queryModeError, vizDataBodySchema } from './schemas.js'
import { loadViz, serializeVizData, vizData, type VisualizationRow } from './service.js'

/** Visualizations CRUD + data endpoint (§10.2). Reads Viewer+, writes Editor+. */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const serializeViz = (row: VisualizationRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  description: row.description,
  type: row.type,
  queryMode: row.queryMode,
  datasetId: row.datasetId,
  sourceId: row.sourceId,
  customQuery: row.customQuery,
  xKey: row.xKey,
  seriesKeys: row.seriesKeys,
  compare: row.compare,
  graph: row.graph,
  // PLAN_12 D2 — how it is drawn (§11) and what it asks (the D0 query model)
  config: row.config ?? {},
  query: row.query ?? null,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Referential validation: dataset must exist in-workspace, custom source must be tabular. */
async function validateRefs(
  workspaceId: string,
  viz: { queryMode: 'dataset' | 'custom' | 'static'; datasetId?: string | null; sourceId?: string | null },
): Promise<void> {
  if (viz.queryMode === 'dataset' && viz.datasetId) await loadDataset(workspaceId, viz.datasetId)
  if (viz.queryMode === 'custom' && viz.sourceId) {
    const source = await loadSource(workspaceId, viz.sourceId)
    if (!TABULAR_SOURCE_TYPES.includes(source.type)) {
      throw errors.badRequest('wrong_source_type', `Custom queries require a ${TABULAR_SOURCE_TYPES.join(' or ')} source`)
    }
  }
}

export async function visualizationRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:visualizations')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:visualizations')]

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
      resourceType: 'visualization',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  app.get('/visualizations', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(visualizations.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(visualizations.createdAt, c.createdAt), and(eq(visualizations.createdAt, c.createdAt), lt(visualizations.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(visualizations)
      .where(and(...conds))
      .orderBy(desc(visualizations.createdAt), desc(visualizations.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeViz), nextCursor: page.nextCursor }
  })

  app.post('/visualizations', { preHandler: write }, async (req, reply) => {
    const body = createVizSchema.parse(req.body)
    await validateRefs(req.workspaceId!, body)
    const [row] = await db
      .insert(visualizations)
      .values({ ...body, workspaceId: req.workspaceId!, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('visualization insert failed')
    await audit(req, 'visualization.create', row.id, { name: row.name, type: row.type })
    return reply.status(201).send(serializeViz(row))
  })

  app.get('/visualizations/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeViz(await loadViz(req.workspaceId!, id))
  })

  app.patch('/visualizations/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchVizSchema.parse(req.body)
    const existing = await loadViz(req.workspaceId!, id)
    // cross-field rule re-checked on the merged shape — a patch cannot leave
    // e.g. queryMode "custom" without a sourceId
    const merged = { ...existing, ...body }
    const modeErr = queryModeError(merged)
    if (modeErr) throw errors.badRequest('validation_error', modeErr)
    await validateRefs(req.workspaceId!, merged)
    if (Object.keys(body).length === 0) return serializeViz(existing)
    const [row] = await db
      .update(visualizations)
      .set(body)
      .where(and(eq(visualizations.id, id), eq(visualizations.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'visualization.update', id, { fields: Object.keys(body) })
    return serializeViz(row ?? existing)
  })

  app.delete('/visualizations/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadViz(req.workspaceId!, id)
    // panels jsonb: [{ vizId? }] — block delete while any dashboard panel references this viz
    const dependents = await db
      .select({ id: dashboards.id, name: dashboards.name })
      .from(dashboards)
      .where(
        and(
          eq(dashboards.workspaceId, req.workspaceId!),
          sql`${dashboards.panels} @> ${JSON.stringify([{ vizId: id }])}::jsonb`,
        ),
      )
    if (dependents.length > 0) {
      throw errors.conflict('visualization_in_use', 'Visualization is referenced by dashboard panels', {
        dependents: dependents.map((d) => ({ type: 'dashboard', id: d.id, name: d.name })),
      })
    }
    await db.delete(visualizations).where(and(eq(visualizations.id, id), eq(visualizations.workspaceId, req.workspaceId!)))
    await audit(req, 'visualization.delete', id)
    return reply.status(204).send()
  })

  // §10.2: { variables?, timeRange?, page? } → { fields, rows, … }
  app.post('/visualizations/:id/data', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const body = vizDataBodySchema.parse(req.body ?? {})
    const viz = await loadViz(req.workspaceId!, id)
    if (body.page && !viz.query) {
      throw errors.badRequest('not_pageable', 'This visualization has no query model to page through')
    }
    const result = await vizData(app.redis, req.workspaceId!, viz, body.variables, body.timeRange, {
      security: { userId: req.auth!.userId, role: (req.memberRole ?? null) as never },
      page: body.page,
      userId: req.auth!.userId,
    })
    return serializeVizData(result)
  })
}
