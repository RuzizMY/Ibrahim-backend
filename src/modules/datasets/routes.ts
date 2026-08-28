import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { datasets, visualizations } from '../../db/schema/dashboards.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { loadSource } from '../data-sources/service.js'
import { createDatasetSchema, patchDatasetSchema, previewBodySchema, runBodySchema } from './schemas.js'
import { PREVIEW_MAX_ROWS, TABULAR_SOURCE_TYPES, loadDataset, runDataset, runTabularQuery, type DatasetRow } from './service.js'

/** Datasets CRUD + run/preview (§10.2). Reads Viewer+, writes Editor+. */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const serializeDataset = (row: DatasetRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  label: row.label,
  sourceId: row.sourceId,
  query: row.query,
  fields: row.fields,
  cache: row.cache,
  refreshedAt: row.refreshedAt,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Referential validation: the source must exist in the workspace and be a tabular kind. */
async function validateSourceRef(workspaceId: string, sourceId: string): Promise<void> {
  const source = await loadSource(workspaceId, sourceId)
  if (!TABULAR_SOURCE_TYPES.includes(source.type)) {
    throw errors.badRequest('wrong_source_type', `Datasets require a ${TABULAR_SOURCE_TYPES.join(' or ')} source`)
  }
}

export async function datasetRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:datasets')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:datasets')]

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
      resourceType: 'dataset',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  app.get('/datasets', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(datasets.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(or(lt(datasets.createdAt, c.createdAt), and(eq(datasets.createdAt, c.createdAt), lt(datasets.id, c.id)))!)
    }
    const rows = await db
      .select()
      .from(datasets)
      .where(and(...conds))
      .orderBy(desc(datasets.createdAt), desc(datasets.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeDataset), nextCursor: page.nextCursor }
  })

  app.post('/datasets', { preHandler: write }, async (req, reply) => {
    const body = createDatasetSchema.parse(req.body)
    await validateSourceRef(req.workspaceId!, body.sourceId)
    const [row] = await db
      .insert(datasets)
      .values({ ...body, workspaceId: req.workspaceId!, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('dataset insert failed')
    await audit(req, 'dataset.create', row.id, { label: row.label })
    return reply.status(201).send(serializeDataset(row))
  })

  // §10.2 builder live preview — no persistence, no cache, hard row cap
  app.post('/datasets/preview', { preHandler: read }, async (req) => {
    const body = previewBodySchema.parse(req.body)
    await validateSourceRef(req.workspaceId!, body.sourceId)
    const result = await runTabularQuery(req.workspaceId!, body.sourceId, body.query, body.variables, {
      maxRows: PREVIEW_MAX_ROWS,
    })
    return { ...result, fromCache: false }
  })

  app.get('/datasets/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeDataset(await loadDataset(req.workspaceId!, id))
  })

  app.patch('/datasets/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchDatasetSchema.parse(req.body)
    const existing = await loadDataset(req.workspaceId!, id)
    if (body.sourceId) await validateSourceRef(req.workspaceId!, body.sourceId)
    if (Object.keys(body).length === 0) return serializeDataset(existing)
    const [row] = await db
      .update(datasets)
      .set(body)
      .where(and(eq(datasets.id, id), eq(datasets.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'dataset.update', id, { fields: Object.keys(body) })
    return serializeDataset(row ?? existing)
  })

  app.delete('/datasets/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadDataset(req.workspaceId!, id)
    const dependents = await db
      .select({ id: visualizations.id, name: visualizations.name })
      .from(visualizations)
      .where(and(eq(visualizations.workspaceId, req.workspaceId!), eq(visualizations.datasetId, id)))
    if (dependents.length > 0) {
      throw errors.conflict('dataset_in_use', 'Dataset is referenced by visualizations', {
        dependents: dependents.map((d) => ({ type: 'visualization', id: d.id, name: d.name })),
      })
    }
    await db.delete(datasets).where(and(eq(datasets.id, id), eq(datasets.workspaceId, req.workspaceId!)))
    await audit(req, 'dataset.delete', id)
    return reply.status(204).send()
  })

  // §10.2: { variables? } → { fields, rows, elapsedMs, fromCache }
  app.post('/datasets/:id/run', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const body = runBodySchema.parse(req.body ?? {})
    const dataset = await loadDataset(req.workspaceId!, id)
    return runDataset(app.redis, req.workspaceId!, dataset, body.variables)
  })
}
