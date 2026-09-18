import { eq } from 'drizzle-orm'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { pageDatabases } from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import {
  createDatabaseSchema,
  createRowSchema,
  patchDatabaseSchema,
  patchPropertySchema,
  patchRowSchema,
  patchViewSchema,
  propertyInputSchema,
  queryDatabaseSchema,
  viewInputSchema,
} from './schemas.js'
import {
  addProperty,
  addView,
  createDatabase,
  createRow,
  databaseBundle,
  deleteProperty,
  deleteView,
  getRow,
  loadDatabase,
  lookupPage,
  patchProperty,
  patchRow,
  patchView,
  queryDatabase,
  serializeProperty,
  serializeView,
} from './service.js'

/**
 * NOTION_STYLE.md milestone 3 — page databases: typed properties, saved views,
 * rows (child pages) with cells, relations and rollups.
 *
 * Permissions are the page permissions: read:pages to browse and query,
 * write:pages (editor+) to change schema, views or cells.
 */

const dbParam = z.object({ id: z.string().uuid() })
const propertyParam = dbParam.extend({ propertyId: z.string().uuid() })
const viewParam = dbParam.extend({ viewId: z.string().uuid() })
const rowParam = dbParam.extend({ rowId: z.string().uuid() })

export async function pageDatabaseRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pages')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pages')]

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
      resourceType: 'page_database',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  /** Viewers of the host page refetch on this; the existing `page:` authorizer gates it. */
  const changed = (hostPageId: string, databaseId: string, kind: 'rows' | 'schema', rowIds?: string[]) =>
    publishRealtimeEvent(
      app.redis,
      `page:${hostPageId}`,
      { databaseId, kind, ...(rowIds ? { rowIds } : {}) },
      'database.changed',
    ).catch(() => {})

  const tree = (workspaceId: string, pageId: string, parentId: string | null) =>
    publishRealtimeEvent(
      app.redis,
      `page-tree:${workspaceId}`,
      { action: 'created', pageId, parentId },
      'tree.changed',
    ).catch(() => {})

  app.get('/page-databases/lookup', { preHandler: read }, async (req) => {
    const { pageId } = z.object({ pageId: z.string().uuid() }).parse(req.query)
    return lookupPage(req.workspaceId!, pageId)
  })

  app.post('/page-databases', { preHandler: write }, async (req, reply) => {
    const body = createDatabaseSchema.parse(req.body ?? {})
    const out = await createDatabase({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      ...body,
      properties: body.properties,
      views: body.views,
    })
    await audit(req, 'page_database.create', out.id, { pageId: out.pageId, inline: body.inline })
    if (out.createdPage) await tree(req.workspaceId!, out.createdPage.id, out.createdPage.parentId)
    return reply.status(201).send(await databaseBundle(req.workspaceId!, out.id))
  })

  app.get('/page-databases/:id', { preHandler: read }, async (req) => {
    const { id } = dbParam.parse(req.params)
    return databaseBundle(req.workspaceId!, id)
  })

  app.patch('/page-databases/:id', { preHandler: write }, async (req) => {
    const { id } = dbParam.parse(req.params)
    const body = patchDatabaseSchema.parse(req.body ?? {})
    const { database } = await loadDatabase(req.workspaceId!, id)
    if (body.inline !== undefined) {
      await db.update(pageDatabases).set({ inline: body.inline }).where(eq(pageDatabases.id, id))
    }
    await audit(req, 'page_database.update', id, { fields: Object.keys(body) })
    await changed(database.pageId, id, 'schema')
    return databaseBundle(req.workspaceId!, id)
  })

  // ── properties ─────────────────────────────────────────────────────────

  app.post('/page-databases/:id/properties', { preHandler: write }, async (req, reply) => {
    const { id } = dbParam.parse(req.params)
    const body = propertyInputSchema.parse(req.body)
    const { database } = await loadDatabase(req.workspaceId!, id)
    const row = await addProperty(req.workspaceId!, id, body)
    await audit(req, 'page_database.property.create', id, { propertyId: row.id, type: row.type })
    await changed(database.pageId, id, 'schema')
    return reply.status(201).send(serializeProperty(row))
  })

  app.patch('/page-databases/:id/properties/:propertyId', { preHandler: write }, async (req) => {
    const { id, propertyId } = propertyParam.parse(req.params)
    const body = patchPropertySchema.parse(req.body)
    const { database } = await loadDatabase(req.workspaceId!, id)
    const row = await patchProperty(req.workspaceId!, id, propertyId, body)
    await audit(req, 'page_database.property.update', id, { propertyId, fields: Object.keys(body) })
    await changed(database.pageId, id, 'schema')
    return serializeProperty(row)
  })

  app.delete('/page-databases/:id/properties/:propertyId', { preHandler: write }, async (req, reply) => {
    const { id, propertyId } = propertyParam.parse(req.params)
    const { database } = await loadDatabase(req.workspaceId!, id)
    await deleteProperty(id, propertyId)
    await audit(req, 'page_database.property.delete', id, { propertyId })
    await changed(database.pageId, id, 'schema')
    return reply.status(204).send()
  })

  // ── views ──────────────────────────────────────────────────────────────

  app.post('/page-databases/:id/views', { preHandler: write }, async (req, reply) => {
    const { id } = dbParam.parse(req.params)
    const body = viewInputSchema.parse(req.body)
    const { database } = await loadDatabase(req.workspaceId!, id)
    const row = await addView(req.workspaceId!, id, body)
    await audit(req, 'page_database.view.create', id, { viewId: row.id, type: row.type })
    await changed(database.pageId, id, 'schema')
    return reply.status(201).send(serializeView(row))
  })

  app.patch('/page-databases/:id/views/:viewId', { preHandler: write }, async (req) => {
    const { id, viewId } = viewParam.parse(req.params)
    const body = patchViewSchema.parse(req.body)
    const { database } = await loadDatabase(req.workspaceId!, id)
    const row = await patchView(id, viewId, body)
    await audit(req, 'page_database.view.update', id, { viewId, fields: Object.keys(body) })
    await changed(database.pageId, id, 'schema')
    return serializeView(row)
  })

  app.delete('/page-databases/:id/views/:viewId', { preHandler: write }, async (req, reply) => {
    const { id, viewId } = viewParam.parse(req.params)
    const { database } = await loadDatabase(req.workspaceId!, id)
    await deleteView(id, viewId)
    await audit(req, 'page_database.view.delete', id, { viewId })
    await changed(database.pageId, id, 'schema')
    return reply.status(204).send()
  })

  // ── rows ───────────────────────────────────────────────────────────────

  /**
   * POST rather than GET: the filter tree does not fit a query string. Read-only,
   * so it opts out of idempotency storage — the web client stamps a key on every
   * POST, and caching each result page in Redis for a day would be pure waste.
   */
  app.post('/page-databases/:id/query', { preHandler: read, config: { skipIdempotency: true } }, async (req) => {
    const { id } = dbParam.parse(req.params)
    const input = queryDatabaseSchema.parse(req.body ?? {})
    await loadDatabase(req.workspaceId!, id)
    return queryDatabase({ workspaceId: req.workspaceId!, databaseId: id, actorId: req.auth!.userId, input })
  })

  app.post('/page-databases/:id/rows', { preHandler: write }, async (req, reply) => {
    const { id } = dbParam.parse(req.params)
    const body = createRowSchema.parse(req.body ?? {})
    const { database } = await loadDatabase(req.workspaceId!, id)
    const page = await createRow({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      databaseId: id,
      hostPageId: database.pageId,
      title: body.title,
      icon: body.icon,
      values: body.properties,
      beforeId: body.beforeId,
      afterId: body.afterId,
    })
    // audited as a page creation too: the row IS a page
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'page.create',
      resourceType: 'page',
      resourceId: page.id,
      metadata: { title: page.title, parentId: page.parentId, databaseId: id },
      ip: req.ip,
    })
    await changed(database.pageId, id, 'rows', [page.id])
    await tree(req.workspaceId!, page.id, page.parentId)
    return reply.status(201).send(await getRow(req.workspaceId!, id, page.id))
  })

  app.get('/page-databases/:id/rows/:rowId', { preHandler: read }, async (req) => {
    const { id, rowId } = rowParam.parse(req.params)
    await loadDatabase(req.workspaceId!, id)
    return getRow(req.workspaceId!, id, rowId)
  })

  app.patch('/page-databases/:id/rows/:rowId', { preHandler: write }, async (req) => {
    const { id, rowId } = rowParam.parse(req.params)
    const body = patchRowSchema.parse(req.body)
    const { database } = await loadDatabase(req.workspaceId!, id)
    const page = await patchRow({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      databaseId: id,
      rowId,
      title: body.title,
      icon: body.icon,
      values: body.properties,
    })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'page.update',
      resourceType: 'page',
      resourceId: rowId,
      metadata: { databaseId: id, properties: Object.keys(body.properties ?? {}), title: body.title !== undefined },
      ip: req.ip,
    })
    await changed(database.pageId, id, 'rows', [rowId])
    if (body.title !== undefined || body.icon !== undefined) {
      await publishRealtimeEvent(
        app.redis,
        `page:${rowId}`,
        { version: page.version, title: page.title, icon: page.icon, cover: page.cover },
        'page.meta',
      ).catch(() => {})
      await publishRealtimeEvent(
        app.redis,
        `page-tree:${req.workspaceId!}`,
        { action: 'updated', pageId: page.id, parentId: page.parentId },
        'tree.changed',
      ).catch(() => {})
    }
    return getRow(req.workspaceId!, id, rowId)
  })
}
