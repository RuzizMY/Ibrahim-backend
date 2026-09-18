import { and, eq } from 'drizzle-orm'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { pageDatabaseAutomations, pageDatabases } from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { convertLegacyPage } from './convert.js'
import { checkAutomation, runAction, runAutomations, serializeAutomation } from './actions.js'
import {
  automationInputSchema,
  createDatabaseSchema,
  createRowSchema,
  patchAutomationSchema,
  patchDatabaseSchema,
  patchPropertySchema,
  patchRowSchema,
  patchViewSchema,
  propertyInputSchema,
  queryDatabaseSchema,
  runActionSchema,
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
  loadProperties,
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

const MAX_AUTOMATIONS = 50

const dbParam = z.object({ id: z.string().uuid() })
const propertyParam = dbParam.extend({ propertyId: z.string().uuid() })
const viewParam = dbParam.extend({ viewId: z.string().uuid() })
const rowParam = dbParam.extend({ rowId: z.string().uuid() })
const automationParam = dbParam.extend({ automationId: z.string().uuid() })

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

  /** Upgrade a page read by legacy (M1) view blocks into a real database, in place. */
  app.post('/page-databases/convert', { preHandler: write }, async (req, reply) => {
    const { pageId } = z.object({ pageId: z.string().uuid() }).parse(req.body)
    const out = await convertLegacyPage({ workspaceId: req.workspaceId!, actorId: req.auth!.userId, pageId })
    await audit(req, 'page_database.convert', out.databaseId, {
      pageId,
      rows: out.rows,
      properties: out.properties,
      views: out.views.length,
    })
    // editors with a rewritten page open reload it, as after a version restore
    for (const p of out.rewrittenPages) {
      await publishRealtimeEvent(app.redis, `page:${p.id}`, { version: p.version }, 'page.restored').catch(() => {})
    }
    await changed(pageId, out.databaseId, 'schema')
    return reply.status(201).send({ ...out, database: await databaseBundle(req.workspaceId!, out.databaseId) })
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
      afterWrite: (tx, ev) =>
        runAutomations(tx, { workspaceId: req.workspaceId!, databaseId: id, actorId: req.auth!.userId }, [ev]),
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
      afterWrite: (tx, ev) =>
        runAutomations(tx, { workspaceId: req.workspaceId!, databaseId: id, actorId: req.auth!.userId }, [ev]),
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

  // ── actions (bulk bar, quick actions, button blocks) ───────────────────

  app.post('/page-databases/:id/actions', { preHandler: write }, async (req, reply) => {
    const { id } = dbParam.parse(req.params)
    const { action, timezone } = runActionSchema.parse(req.body)
    const { database } = await loadDatabase(req.workspaceId!, id)
    const result = await runAction(
      { workspaceId: req.workspaceId!, databaseId: id, actorId: req.auth!.userId, timezone, hostPageId: database.pageId },
      action,
    )

    const touched =
      result.type === 'updateRows' || result.type === 'archiveRows'
        ? result.rowIds
        : result.type === 'createRow'
          ? [result.rowId]
          : result.created
    await audit(req, `page_database.action.${action.type}`, id, { rows: touched.length })
    if (touched.length) await changed(database.pageId, id, 'rows', touched)
    if (result.type !== 'updateRows') {
      await publishRealtimeEvent(
        app.redis,
        `page-tree:${req.workspaceId!}`,
        { action: result.type === 'archiveRows' ? 'deleted' : 'created', pageId: touched[0] ?? null, parentId: database.pageId, pageIds: touched },
        'tree.changed',
      ).catch(() => {})
    }

    if (result.type === 'createRow') {
      return reply.status(201).send({ type: 'createRow', row: await getRow(req.workspaceId!, id, result.rowId) })
    }
    return reply.status(result.type === 'duplicateRows' ? 201 : 200).send(result)
  })

  // ── automations ────────────────────────────────────────────────────────

  const loadAutomation = async (databaseId: string, automationId: string) => {
    const [row] = await db
      .select()
      .from(pageDatabaseAutomations)
      .where(and(eq(pageDatabaseAutomations.id, automationId), eq(pageDatabaseAutomations.databaseId, databaseId)))
    if (!row) throw errors.notFound('automation', automationId)
    return row
  }

  app.get('/page-databases/:id/automations', { preHandler: read }, async (req) => {
    const { id } = dbParam.parse(req.params)
    await loadDatabase(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(pageDatabaseAutomations)
      .where(eq(pageDatabaseAutomations.databaseId, id))
      .orderBy(pageDatabaseAutomations.createdAt)
    return { items: rows.map(serializeAutomation) }
  })

  app.post('/page-databases/:id/automations', { preHandler: write }, async (req, reply) => {
    const { id } = dbParam.parse(req.params)
    const body = automationInputSchema.parse(req.body)
    await loadDatabase(req.workspaceId!, id)
    checkAutomation(await loadProperties(db, id), body, req.auth!.userId)
    const existing = await db.select({ id: pageDatabaseAutomations.id }).from(pageDatabaseAutomations).where(eq(pageDatabaseAutomations.databaseId, id))
    if (existing.length >= MAX_AUTOMATIONS) {
      throw errors.conflict('too_many_automations', `Databases have at most ${MAX_AUTOMATIONS} automations`)
    }
    const [row] = await db
      .insert(pageDatabaseAutomations)
      .values({
        workspaceId: req.workspaceId!,
        databaseId: id,
        name: body.name,
        enabled: body.enabled,
        trigger: body.trigger,
        condition: body.condition,
        actions: body.actions,
        timezone: body.timezone ?? null,
        createdBy: req.auth!.userId,
      })
      .returning()
    await audit(req, 'page_database.automation.create', id, { automationId: row!.id, trigger: body.trigger.type })
    return reply.status(201).send(serializeAutomation(row!))
  })

  app.patch('/page-databases/:id/automations/:automationId', { preHandler: write }, async (req) => {
    const { id, automationId } = automationParam.parse(req.params)
    const body = patchAutomationSchema.parse(req.body)
    await loadDatabase(req.workspaceId!, id)
    const current = await loadAutomation(id, automationId)
    const next = {
      trigger: body.trigger ?? (current.trigger as Parameters<typeof checkAutomation>[1]['trigger']),
      condition: body.condition !== undefined ? body.condition : (current.condition as Parameters<typeof checkAutomation>[1]['condition']),
      actions: body.actions ?? (current.actions as Parameters<typeof checkAutomation>[1]['actions']),
      timezone: body.timezone !== undefined ? body.timezone : current.timezone,
    }
    checkAutomation(await loadProperties(db, id), next, req.auth!.userId)
    const [row] = await db
      .update(pageDatabaseAutomations)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...next,
        // an edited rule starts clean
        lastError: null,
      })
      .where(eq(pageDatabaseAutomations.id, automationId))
      .returning()
    await audit(req, 'page_database.automation.update', id, { automationId, fields: Object.keys(body) })
    return serializeAutomation(row!)
  })

  app.delete('/page-databases/:id/automations/:automationId', { preHandler: write }, async (req, reply) => {
    const { id, automationId } = automationParam.parse(req.params)
    await loadDatabase(req.workspaceId!, id)
    await loadAutomation(id, automationId)
    await db.delete(pageDatabaseAutomations).where(eq(pageDatabaseAutomations.id, automationId))
    await audit(req, 'page_database.automation.delete', id, { automationId })
    return reply.status(204).send()
  })
}
