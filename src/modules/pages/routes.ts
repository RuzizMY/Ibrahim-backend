import multipart from '@fastify/multipart'
import { and, desc, eq, inArray, isNull, lt, or, sql as raw } from 'drizzle-orm'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { blocks, pageAttachments, pageVersions, pages } from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { byPosition } from '../../lib/fracindex.js'
import { newId } from '../../lib/ids.js'
import { DEFAULT_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { deleteObject, putObject, s3Configured, sanitizeSegment, signedGetUrl } from '../../lib/storage.js'
import { getMemberRole } from '../../plugins/auth.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { purgeDatabaseData } from '../page-databases/service.js'
import { applyBlockBatch, publishBlockEvent, restoreVersion } from './blocks.js'
import {
  attachmentQuerySchema,
  blockBatchSchema,
  createPageSchema,
  createVersionSchema,
  downloadQuerySchema,
  duplicatePageSchema,
  listQuerySchema,
  movePageSchema,
  patchPageSchema,
  presenceSchema,
  searchQuerySchema,
  treeQuerySchema,
  versionListQuerySchema,
} from './schemas.js'
import {
  PAGE_MAX_DEPTH,
  PAGE_TREE_MAX,
  type PageRow,
  attachmentKey,
  breadcrumb,
  buildTree,
  checkAttachmentType,
  depthOf,
  docPlainText,
  forceDownload,
  insertSnapshot,
  isDescendantOf,
  liveBlocks,
  loadPage,
  materialize,
  positionForSibling,
  rowsOf,
  searchPages,
  serializeAttachment,
  serializeBlock,
  serializePage,
  serializeVersion,
  signAttachmentToken,
  verifyAttachmentToken,
} from './service.js'

/** plan 18 — Notion-like pages: tree, block editor, attachments, versions, search. */

const idParam = z.object({ id: z.string().uuid() })

export async function pageRoutes(app: FastifyInstance): Promise<void> {
  // content-type parsers are plugin-scoped: multipart applies to these routes only
  await app.register(multipart, {
    limits: { fileSize: config.PAGE_UPLOAD_MAX_BYTES, files: 1, fields: 20 },
  })

  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pages')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pages')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:pages')]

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
      resourceType: 'page',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ── realtime authorizers (§20: unknown prefixes are denied) ───────────────

  app.realtime.registerAuthorizer('page', async (channel, ctx) => {
    const pageId = channel.slice('page:'.length)
    if (!pageId) return false
    const [row] = await db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId))
    if (!row) return false
    return (await getMemberRole(row.workspaceId, ctx.userId)) !== null
  })

  app.realtime.registerAuthorizer('page-tree', async (channel, ctx) => {
    const workspaceId = channel.slice('page-tree:'.length)
    return workspaceId.length > 0 && (await getMemberRole(workspaceId, ctx.userId)) !== null
  })

  // ── pages CRUD ───────────────────────────────────────────────────────────

  app.get('/pages', { preHandler: read }, async (req) => {
    const q = listQuerySchema.parse(req.query)
    const cursor = q.cursor ? decodeCursor(q.cursor) : null
    const rows = await db
      .select()
      .from(pages)
      .where(
        and(
          eq(pages.workspaceId, req.workspaceId!),
          q.archived ? undefined : isNull(pages.archivedAt),
          q.parentId ? eq(pages.parentId, q.parentId) : q.scope === 'root' ? isNull(pages.parentId) : undefined,
          cursor
            ? or(
                lt(pages.createdAt, cursor.createdAt),
                and(eq(pages.createdAt, cursor.createdAt), lt(pages.id, cursor.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(pages.createdAt), desc(pages.id))
      .limit(q.limit + 1)
    const page = toPage(rows, q.limit)
    return { items: page.items.map(serializePage), nextCursor: page.nextCursor }
  })

  /**
   * Nav tree. Deliberately not cursor-paginated (precedent:
   * GET /models/:id/versions) — a sidebar renders the whole tree or nothing.
   * Bounded at PAGE_TREE_MAX; past that the client lazily expands with ?rootId=.
   */
  app.get('/pages/tree', { preHandler: read }, async (req) => {
    const q = treeQuerySchema.parse(req.query)
    const rows = await db
      .select()
      .from(pages)
      .where(and(eq(pages.workspaceId, req.workspaceId!), q.archived ? undefined : isNull(pages.archivedAt)))
      .limit(PAGE_TREE_MAX + 1)
    const truncated = rows.length > PAGE_TREE_MAX
    const capped = truncated ? rows.slice(0, PAGE_TREE_MAX) : rows

    interface Node extends ReturnType<typeof serializePage> {
      children: Node[]
      hasChildren: boolean
    }
    const byId = new Map<string, Node>()
    for (const r of capped) byId.set(r.id, { ...serializePage(r), children: [], hasChildren: false })

    const roots: Node[] = []
    for (const r of capped) {
      const node = byId.get(r.id)!
      // an orphan (parent archived or beyond the cap) surfaces at root rather than vanishing
      const parent = r.parentId ? byId.get(r.parentId) : undefined
      if (parent) {
        parent.children.push(node)
        parent.hasChildren = true
      } else {
        roots.push(node)
      }
    }

    const sortTree = (nodes: Node[], depth: number): Node[] => {
      nodes.sort(byPosition)
      for (const n of nodes) n.children = depth + 1 >= q.depth ? [] : sortTree(n.children, depth + 1)
      return nodes
    }

    const start = q.rootId ? (byId.get(q.rootId) ? [byId.get(q.rootId)!] : []) : roots
    return { items: sortTree(start, 0), truncated }
  })

  app.get('/pages/search', { preHandler: read }, async (req) => {
    const q = searchQuerySchema.parse(req.query)
    const items = await searchPages(req.workspaceId!, q)
    // documented deviation: rank ordering cannot be expressed by the
    // (createdAt, id) keyset cursor, and a quick switcher never paginates
    return { items, nextCursor: null }
  })

  app.post('/pages', { preHandler: write }, async (req, reply) => {
    const body = createPageSchema.parse(req.body)
    if (body.parentId) {
      await loadPage(req.workspaceId!, body.parentId)
      if ((await depthOf(req.workspaceId!, body.parentId)) >= PAGE_MAX_DEPTH) {
        throw errors.conflict('page_max_depth', `Pages nest at most ${PAGE_MAX_DEPTH} deep`)
      }
    }
    const position = await positionForSibling(req.workspaceId!, body.parentId ?? null, body)
    const [row] = await db
      .insert(pages)
      .values({
        workspaceId: req.workspaceId!,
        parentId: body.parentId ?? null,
        position,
        title: body.title ?? '',
        icon: body.icon ?? null,
        cover: body.cover ?? null,
        createdBy: req.auth!.userId,
        lastEditedBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('page insert failed')

    await audit(req, 'page.create', row.id, { title: row.title, parentId: row.parentId })
    await publishTree(app, req.workspaceId!, 'created', row)
    return reply.status(201).send({ ...serializePage(row), doc: [], breadcrumb: await breadcrumb(req.workspaceId!, row) })
  })

  app.get('/pages/:id', { preHandler: read }, async (req) => {
    const { id } = idParam.parse(req.params)
    const includeDoc = z.coerce.boolean().default(true).parse((req.query as { includeDoc?: string }).includeDoc ?? true)
    const row = await loadPage(req.workspaceId!, id, { archived: true })

    let doc: unknown = undefined
    if (includeDoc) {
      if (row.docVersion === row.version && row.doc !== null) {
        doc = row.doc
      } else {
        // blocks are the source of truth; `doc` is a cache keyed by version.
        // A mismatch means a migration, a manual edit or a bug — re-materialize
        // and self-heal rather than ever serving a stale document.
        const m = await materialize(db, id)
        doc = m.doc
        void db
          .update(pages)
          .set({ doc: m.doc, docVersion: row.version, plainText: m.plainText, blockCount: m.blockCount })
          .where(eq(pages.id, id))
          .catch(() => {})
      }
    }

    return { ...serializePage(row), doc, breadcrumb: await breadcrumb(req.workspaceId!, row) }
  })

  app.patch('/pages/:id', { preHandler: write }, async (req) => {
    const { id } = idParam.parse(req.params)
    const body = patchPageSchema.parse(req.body)
    await loadPage(req.workspaceId!, id)

    const [row] = await db
      .update(pages)
      .set({
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.icon !== undefined ? { icon: body.icon ?? null } : {}),
        ...(body.cover !== undefined ? { cover: body.cover ?? null } : {}),
        ...(body.properties !== undefined ? { properties: body.properties } : {}),
        version: raw`${pages.version} + 1`,
        lastEditedBy: req.auth!.userId,
      })
      .where(and(eq(pages.id, id), eq(pages.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.notFound('page', id)

    await audit(req, 'page.update', id, { fields: Object.keys(body) })
    await publishRealtimeEvent(
      app.redis,
      `page:${id}`,
      { version: row.version, title: row.title, icon: row.icon, cover: row.cover },
      'page.meta',
    ).catch(() => {})
    await publishTree(app, req.workspaceId!, 'updated', row)
    return serializePage(row)
  })

  app.post('/pages/:id/move', { preHandler: write }, async (req) => {
    const { id } = idParam.parse(req.params)
    const body = movePageSchema.parse(req.body)
    await loadPage(req.workspaceId!, id)

    if (body.parentId) {
      await loadPage(req.workspaceId!, body.parentId)
      if (await isDescendantOf(req.workspaceId!, id, body.parentId)) {
        throw errors.conflict('page_cycle', 'A page cannot be moved into itself or one of its descendants')
      }
      if ((await depthOf(req.workspaceId!, body.parentId)) >= PAGE_MAX_DEPTH) {
        throw errors.conflict('page_max_depth', `Pages nest at most ${PAGE_MAX_DEPTH} deep`)
      }
    }

    const position = await positionForSibling(req.workspaceId!, body.parentId, body)
    const [row] = await db
      .update(pages)
      .set({ parentId: body.parentId, position, lastEditedBy: req.auth!.userId })
      .where(and(eq(pages.id, id), eq(pages.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.notFound('page', id)

    await audit(req, 'page.move', id, { parentId: body.parentId })
    await publishTree(app, req.workspaceId!, 'moved', row)
    return serializePage(row)
  })

  app.post('/pages/:id/duplicate', { preHandler: write }, async (req, reply) => {
    const { id } = idParam.parse(req.params)
    const body = duplicatePageSchema.parse(req.body ?? {})
    const source = await loadPage(req.workspaceId!, id)
    const parentId = body.parentId === undefined ? source.parentId : (body.parentId ?? null)
    const created = await duplicatePage(req.workspaceId!, req.auth!.userId, source, parentId, body.includeChildren)

    await audit(req, 'page.duplicate', created.id, { sourceId: id })
    await publishTree(app, req.workspaceId!, 'created', created)
    return reply.status(201).send(serializePage(created))
  })

  app.delete('/pages/:id', { preHandler: write }, async (req, reply) => {
    const { id } = idParam.parse(req.params)
    const permanent = (req.query as { permanent?: string }).permanent === '1'

    // soft delete is an editor action; a hard delete destroys version history
    // and S3 objects irreversibly, so it needs admin+
    if (permanent && req.memberRole !== 'admin' && req.memberRole !== 'owner') {
      throw errors.forbidden('Permanent deletion requires the admin role')
    }

    await loadPage(req.workspaceId!, id, { archived: true })

    if (permanent) {
      const ids = await descendantIds(req.workspaceId!, id)
      const attachments = await db.select().from(pageAttachments).where(inIds(pageAttachments.pageId, ids))
      for (const a of attachments) {
        if (s3Configured()) await deleteObject(a.storageKey).catch(() => {})
      }
      await db.delete(pageAttachments).where(inIds(pageAttachments.pageId, ids))
      await db.delete(pageVersions).where(inIds(pageVersions.pageId, ids))
      await db.delete(blocks).where(inIds(blocks.pageId, ids))
      await purgeDatabaseData(db, ids)
      await db.delete(pages).where(inIds(pages.id, ids))
      await audit(req, 'page.delete', id, { permanent: true, pages: ids.length })
    } else {
      const ids = await descendantIds(req.workspaceId!, id)
      await db
        .update(pages)
        .set({ archivedAt: new Date().toISOString() })
        .where(inIds(pages.id, ids))
      await audit(req, 'page.delete', id, { permanent: false, pages: ids.length })
    }

    await publishTree(app, req.workspaceId!, 'deleted', { id, parentId: null } as PageRow)
    return reply.status(204).send()
  })

  app.post('/pages/:id/restore', { preHandler: write }, async (req) => {
    const { id } = idParam.parse(req.params)
    const row = await loadPage(req.workspaceId!, id, { archived: true })
    const ids = await descendantIds(req.workspaceId!, id)
    await db.update(pages).set({ archivedAt: null }).where(inIds(pages.id, ids))
    await audit(req, 'page.restore', id, { pages: ids.length })
    await publishTree(app, req.workspaceId!, 'created', row)
    return serializePage({ ...row, archivedAt: null })
  })

  // ── blocks ───────────────────────────────────────────────────────────────

  app.get('/pages/:id/blocks', { preHandler: read }, async (req) => {
    const { id } = idParam.parse(req.params)
    const page = await loadPage(req.workspaceId!, id, { archived: true })
    const rows = await liveBlocks(db, id)
    // flat, in (parentId, position) order: the client seeds its diff snapshot
    // from exactly the persisted shape — nesting it here would force a
    // re-flatten and risk a shape mismatch on every save
    return { version: page.version, items: rows.map(serializeBlock) }
  })

  app.patch('/pages/:id/blocks', { preHandler: write }, async (req) => {
    const { id } = idParam.parse(req.params)
    const batch = blockBatchSchema.parse(req.body)
    await loadPage(req.workspaceId!, id)

    const result = await applyBlockBatch({
      workspaceId: req.workspaceId!,
      pageId: id,
      actorId: req.auth!.userId,
      batch,
      ip: req.ip,
    })

    await publishBlockEvent(app.redis, id, {
      version: result.version,
      clientId: batch.clientId,
      changed: result.changed,
      deleted: result.deleted,
    })

    return { version: result.version, rebalanced: result.rebalanced, serverTime: result.serverTime }
  })

  // ── versions ─────────────────────────────────────────────────────────────

  app.get('/pages/:id/versions', { preHandler: read }, async (req) => {
    const { id } = idParam.parse(req.params)
    const q = versionListQuerySchema.parse(req.query)
    await loadPage(req.workspaceId!, id, { archived: true })
    const cursor = q.cursor ? decodeCursor(q.cursor) : null
    const rows = await db
      .select()
      .from(pageVersions)
      .where(
        and(
          eq(pageVersions.pageId, id),
          cursor
            ? or(
                lt(pageVersions.createdAt, cursor.createdAt),
                and(eq(pageVersions.createdAt, cursor.createdAt), lt(pageVersions.id, cursor.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(pageVersions.createdAt), desc(pageVersions.id))
      .limit(q.limit + 1)
    const page = toPage(rows, q.limit)
    return { items: page.items.map((v) => serializeVersion(v)), nextCursor: page.nextCursor }
  })

  app.get('/pages/:id/versions/:versionId', { preHandler: read }, async (req) => {
    const { id, versionId } = z.object({ id: z.string().uuid(), versionId: z.string().uuid() }).parse(req.params)
    await loadPage(req.workspaceId!, id, { archived: true })
    const [row] = await db
      .select()
      .from(pageVersions)
      .where(and(eq(pageVersions.id, versionId), eq(pageVersions.pageId, id)))
    if (!row) throw errors.notFound('page version', versionId)
    return serializeVersion(row, true)
  })

  app.post('/pages/:id/versions', { preHandler: write }, async (req, reply) => {
    const { id } = idParam.parse(req.params)
    const body = createVersionSchema.parse(req.body ?? {})
    const page = await loadPage(req.workspaceId!, id)
    const m = await materialize(db, id)

    // a manual snapshot always inserts — it is an explicit user checkpoint,
    // never subject to the coalescing policy
    const row = await insertSnapshot(db, {
      workspaceId: req.workspaceId!,
      pageId: id,
      version: page.version,
      kind: 'manual',
      label: body.label ?? null,
      title: page.title,
      icon: page.icon,
      cover: page.cover,
      doc: m.doc,
      plainText: m.plainText,
      blockCount: m.blockCount,
      actorId: req.auth!.userId,
    })

    await audit(req, 'page.version.create', id, { versionId: row.id, label: body.label })
    return reply.status(201).send(serializeVersion(row))
  })

  app.post('/pages/:id/versions/:versionId/restore', { preHandler: write }, async (req) => {
    const { id, versionId } = z.object({ id: z.string().uuid(), versionId: z.string().uuid() }).parse(req.params)
    await loadPage(req.workspaceId!, id)
    const out = await restoreVersion({
      workspaceId: req.workspaceId!,
      pageId: id,
      versionId,
      actorId: req.auth!.userId,
      ip: req.ip,
    })
    const row = await loadPage(req.workspaceId!, id)
    await publishRealtimeEvent(app.redis, `page:${id}`, { version: out.version }, 'page.restored').catch(() => {})
    return { ...serializePage(row), doc: out.doc, breadcrumb: await breadcrumb(req.workspaceId!, row) }
  })

  // ── attachments ──────────────────────────────────────────────────────────

  app.post('/pages/:id/attachments', { preHandler: write }, async (req, reply) => {
    const { id } = idParam.parse(req.params)
    await loadPage(req.workspaceId!, id)
    if (!req.isMultipart()) throw errors.badRequest('invalid_body', 'Expected a multipart file upload')
    const file = await req.file()
    if (!file) throw errors.badRequest('missing_file', 'Multipart body has no file part')

    const { kind } = checkAttachmentType(file.filename, file.mimetype)
    let body: Buffer
    try {
      body = await file.toBuffer()
    } catch {
      // fastify-multipart throws once the part exceeds limits.fileSize
      throw errors.badRequest('file_too_large', `Attachments are capped at ${config.PAGE_UPLOAD_MAX_BYTES} bytes`)
    }

    const attachmentId = newId()
    const key = attachmentKey(req.workspaceId!, id, attachmentId, sanitizeSegment(file.filename))
    await putObject(key, body, file.mimetype)

    const [row] = await db
      .insert(pageAttachments)
      .values({
        id: attachmentId,
        workspaceId: req.workspaceId!,
        pageId: id,
        filename: file.filename,
        contentType: file.mimetype,
        sizeBytes: body.length,
        storageKey: key,
        kind,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('attachment insert failed')

    await audit(req, 'page.attachment.create', id, { attachmentId, filename: file.filename, sizeBytes: body.length })
    return reply.status(201).send(serializeAttachment(row, downloadUrl(row.id, row.workspaceId)))
  })

  app.get('/pages/:id/attachments', { preHandler: read }, async (req) => {
    const { id } = idParam.parse(req.params)
    const q = attachmentQuerySchema.parse(req.query)
    await loadPage(req.workspaceId!, id, { archived: true })
    const cursor = q.cursor ? decodeCursor(q.cursor) : null
    const rows = await db
      .select()
      .from(pageAttachments)
      .where(
        and(
          eq(pageAttachments.pageId, id),
          eq(pageAttachments.workspaceId, req.workspaceId!),
          cursor
            ? or(
                lt(pageAttachments.createdAt, cursor.createdAt),
                and(eq(pageAttachments.createdAt, cursor.createdAt), lt(pageAttachments.id, cursor.id)),
              )
            : undefined,
        ),
      )
      .orderBy(desc(pageAttachments.createdAt), desc(pageAttachments.id))
      .limit(q.limit + 1)
    const page = toPage(rows, q.limit)
    return {
      items: page.items.map((a) => serializeAttachment(a, downloadUrl(a.id, a.workspaceId))),
      nextCursor: page.nextCursor,
    }
  })

  /**
   * The bytes route. Authenticates by session/token OR by the `?t=` HMAC that
   * the upload response bakes into the URL — the session cookie is
   * `sameSite: 'lax'`, so a cross-origin `<img src>` never carries it.
   *
   * 302s to a short-lived signed S3 URL rather than returning one directly:
   * this URL is persisted inside block props and must outlive any signature.
   */
  app.get('/attachments/:id/download', async (req, reply) => {
    const { id } = idParam.parse(req.params)
    const q = downloadQuerySchema.parse(req.query)

    let workspaceId: string | null = null
    if (q.t) {
      const claim = verifyAttachmentToken(q.t)
      if (!claim || claim.attachmentId !== id) throw errors.unauthorized('Invalid or expired attachment token')
      workspaceId = claim.workspaceId
    } else {
      if (!req.auth) throw errors.unauthorized()
      if (!req.workspaceId) throw errors.badRequest('workspace_required', 'X-Workspace-Id header is required')
      if (!(await getMemberRole(req.workspaceId, req.auth.userId))) throw errors.notFound('attachment', id)
      workspaceId = req.workspaceId
    }

    const [row] = await db
      .select()
      .from(pageAttachments)
      .where(and(eq(pageAttachments.id, id), eq(pageAttachments.workspaceId, workspaceId)))
    if (!row) throw errors.notFound('attachment', id)

    const inline = q.disposition ? q.disposition === 'inline' : !forceDownload(row.filename)
    const url = await signedGetUrl(row.storageKey, {
      filename: row.filename,
      inline,
      contentType: row.contentType,
      expiresIn: 15 * 60,
    })
    return reply.redirect(url, 302)
  })

  app.delete('/attachments/:id', { preHandler: write }, async (req, reply) => {
    const { id } = idParam.parse(req.params)
    const [row] = await db
      .select()
      .from(pageAttachments)
      .where(and(eq(pageAttachments.id, id), eq(pageAttachments.workspaceId, req.workspaceId!)))
    if (!row) throw errors.notFound('attachment', id)
    if (s3Configured()) await deleteObject(row.storageKey).catch(() => {})
    await db.delete(pageAttachments).where(eq(pageAttachments.id, id))
    await audit(req, 'page.attachment.delete', row.pageId, { attachmentId: id })
    return reply.status(204).send()
  })

  // ── presence ─────────────────────────────────────────────────────────────

  /**
   * Presence lives in a Redis hash per page with a TTL — no table, and no
   * SCAN per request. Entries older than PRESENCE_STALE_MS are dropped on read.
   */
  app.post('/pages/:id/presence', { preHandler: read }, async (req) => {
    const { id } = idParam.parse(req.params)
    const body = presenceSchema.parse(req.body ?? {})
    const key = presenceKey(id)
    await app.redis.hset(key, req.auth!.userId, JSON.stringify({ name: body.name ?? '', at: Date.now() }))
    await app.redis.expire(key, 300)
    await publishRealtimeEvent(
      app.redis,
      `page:${id}`,
      { userId: req.auth!.userId, name: body.name ?? '', at: Date.now() },
      'page.presence',
    ).catch(() => {})
    return { ok: true }
  })

  app.get('/pages/:id/presence', { preHandler: read }, async (req) => {
    const { id } = idParam.parse(req.params)
    const raws = await app.redis.hgetall(presenceKey(id))
    const now = Date.now()
    const items: Array<{ userId: string; name: string; at: number }> = []
    const stale: string[] = []
    for (const [userId, value] of Object.entries(raws)) {
      try {
        const parsed = JSON.parse(value) as { name?: string; at?: number }
        if (typeof parsed.at !== 'number' || now - parsed.at > PRESENCE_STALE_MS) stale.push(userId)
        else items.push({ userId, name: parsed.name ?? '', at: parsed.at })
      } catch {
        stale.push(userId)
      }
    }
    if (stale.length) await app.redis.hdel(presenceKey(id), ...stale)
    return { items }
  })

  // ── helpers bound to this plugin instance ────────────────────────────────

  async function duplicatePage(
    workspaceId: string,
    actorId: string,
    source: PageRow,
    parentId: string | null,
    includeChildren: boolean,
  ): Promise<PageRow> {
    const position = await positionForSibling(workspaceId, parentId, { afterId: source.id })
    const m = await materialize(db, source.id)
    const [created] = await db
      .insert(pages)
      .values({
        workspaceId,
        parentId,
        position,
        title: source.title ? `${source.title} (copy)` : '',
        icon: source.icon,
        cover: source.cover,
        properties: source.properties,
        doc: m.doc,
        docVersion: 1,
        plainText: m.plainText,
        blockCount: m.blockCount,
        createdBy: actorId,
        lastEditedBy: actorId,
      })
      .returning()
    if (!created) throw errors.internal('page duplicate failed')

    // fresh block ids: block ids are globally unique, so a copy cannot reuse them
    const sourceRows = await liveBlocks(db, source.id)
    const idMap = new Map(sourceRows.map((r) => [r.id, `${newId().replace(/-/g, '')}`]))
    for (const r of sourceRows) {
      await db.insert(blocks).values({
        id: idMap.get(r.id)!,
        workspaceId,
        pageId: created.id,
        parentId: r.parentId ? (idMap.get(r.parentId) ?? null) : null,
        type: r.type,
        props: r.props,
        content: r.content,
        position: r.position,
        text: r.text,
        createdBy: actorId,
        updatedBy: actorId,
      })
    }

    if (m.blockCount > 0) {
      const rows = await liveBlocks(db, created.id)
      const doc = buildTree(rows)
      await db
        .update(pages)
        .set({ doc, docVersion: created.version, plainText: docPlainText(doc), blockCount: rows.length })
        .where(eq(pages.id, created.id))
    }

    if (includeChildren) {
      const children = await db
        .select()
        .from(pages)
        .where(and(eq(pages.workspaceId, workspaceId), eq(pages.parentId, source.id), isNull(pages.archivedAt)))
      for (const child of children) await duplicatePage(workspaceId, actorId, child, created.id, true)
    }

    return created
  }

  async function publishTree(
    instance: FastifyInstance,
    workspaceId: string,
    action: string,
    page: Pick<PageRow, 'id' | 'parentId'>,
  ): Promise<void> {
    await publishRealtimeEvent(
      instance.redis,
      `page-tree:${workspaceId}`,
      { action, pageId: page.id, parentId: page.parentId },
      'tree.changed',
    ).catch(() => {})
  }
}

const PRESENCE_STALE_MS = 45_000
const presenceKey = (pageId: string): string => `pres:page:${pageId}`

const downloadUrl = (attachmentId: string, workspaceId: string): string =>
  `${config.PUBLIC_URL}/api/v1/attachments/${attachmentId}/download?t=${signAttachmentToken(attachmentId, workspaceId)}`

/** The page plus every descendant — used by archive, restore and hard delete. */
async function descendantIds(workspaceId: string, pageId: string): Promise<string[]> {
  const result = await db.execute(raw`
    WITH RECURSIVE sub AS (
      SELECT id FROM ibrahim.pages WHERE id = ${pageId} AND workspace_id = ${workspaceId}
      UNION ALL
      SELECT p.id FROM ibrahim.pages p JOIN sub ON p.parent_id = sub.id WHERE p.workspace_id = ${workspaceId}
    )
    SELECT id FROM sub
  `)
  return rowsOf<{ id: string }>(result).map((r) => r.id)
}

/**
 * `inArray` rather than `= ANY(${ids})`: drizzle's sql template flattens a JS
 * array into one parameter per element, so ANY() receives a scalar and Postgres
 * raises "malformed array literal".
 */
function inIds(column: Parameters<typeof inArray>[0], ids: string[]) {
  // an empty IN () is a syntax error, and matches nothing anyway
  return ids.length > 0 ? inArray(column, ids) : raw`FALSE`
}
