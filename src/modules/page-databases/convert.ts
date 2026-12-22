import { and, eq, inArray, isNull, sql as raw } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { blocks, pageDatabaseProperties, pageDatabaseRows, pageDatabaseViews, pageDatabases, pages } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { generateNKeysBetween } from '../../lib/fracindex.js'
import { newId } from '../../lib/ids.js'
import { loadPage, materialize, rowsOf } from '../pages/service.js'
import { normalizeCell } from './cells.js'
import { LEGACY_VIEW_TYPES, inferSchema, legacyCells, legacyViewKeys, legacyViewToDbView } from './legacy.js'
import type { PropertyConfig } from './schemas.js'
import { lookupPage, upsertCell } from './service.js'

/**
 * POST /page-databases/convert — upgrade a page whose children are read by
 * milestone-1 view blocks into a real database, in place:
 *
 *  - the page becomes the host; its live children become rows, their
 *    free-form `properties` turned into typed cells (legacy.ts infers the
 *    schema; the original `properties` are left untouched as a safety net)
 *  - every legacy view block reading this page becomes a database view; the
 *    block itself is removed from the host (which now renders the database
 *    full-page) or, on other pages, rewritten into a `database` block pinned
 *    to its view
 *
 * One transaction. Returns the pages whose documents changed so the caller
 * can tell open editors to reload.
 */

interface LegacyBlock {
  id: string
  pageId: string
  type: string
  props: Record<string, unknown>
}

const MAX_CONVERT_ROWS = 2000

export async function convertLegacyPage(args: { workspaceId: string; actorId: string; pageId: string }) {
  const { workspaceId, actorId, pageId } = args
  const host = await loadPage(workspaceId, pageId)
  if ((await lookupPage(workspaceId, pageId)).database) {
    throw errors.conflict('database_exists', 'This page already hosts a database')
  }

  const children = await db
    .select()
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), eq(pages.parentId, pageId), isNull(pages.archivedAt)))
    .limit(MAX_CONVERT_ROWS + 1)
  if (children.length > MAX_CONVERT_ROWS) {
    throw errors.conflict('too_many_rows', `Pages with more than ${MAX_CONVERT_ROWS} children cannot be converted`)
  }

  const readers = rowsOf<LegacyBlock>(
    await db.execute(raw`
      SELECT b.id, b.page_id AS "pageId", b.type, b.props
      FROM ibrahim.blocks b JOIN ibrahim.pages p ON p.id = b.page_id
      WHERE b.workspace_id = ${workspaceId} AND b.deleted_at IS NULL AND p.archived_at IS NULL
        AND b.type IN (${raw.join(LEGACY_VIEW_TYPES.map((t) => raw`${t}`), raw`, `)})
        AND (b.props->>'sourcePageId' = ${pageId}
             OR (b.page_id = ${pageId} AND (b.props->>'sourcePageId' IS NULL OR b.props->>'sourcePageId' = '')))
      ORDER BY b.page_id, b.position
    `),
  )

  const hint = ((host.properties as Record<string, unknown> | null)?.schema ?? {}) as Record<
    string,
    { type?: string; options?: string[] }
  >
  const schema = inferSchema(
    children.map((c) => (c.properties ?? {}) as Record<string, unknown>),
    hint,
    readers.flatMap((r) => legacyViewKeys(r.props)),
  )
  const propId = new Map(schema.map((p) => [p.legacy, newId()]))
  const ref = (legacy: string) => propId.get(legacy)!

  const views = readers.map((r) => ({ id: newId(), block: r, ...legacyViewToDbView(r.type, r.props, schema, ref) }))
  if (views.length === 0) {
    views.push({ id: newId(), block: null as never, name: 'Table', type: 'table', config: {} })
  }

  const databaseId = newId()
  const affectedPages = [...new Set(readers.map((r) => r.pageId))]

  await db.transaction(async (tx) => {
    await tx.insert(pageDatabases).values({ id: databaseId, workspaceId, pageId, inline: false, createdBy: actorId })

    const propPositions = generateNKeysBetween(null, null, schema.length)
    if (schema.length) {
      await tx.insert(pageDatabaseProperties).values(
        schema.map((p, i) => ({
          id: propId.get(p.legacy)!,
          workspaceId,
          databaseId,
          name: p.name,
          type: p.type,
          config: p.options ? { options: p.options } : {},
          position: propPositions[i]!,
        })),
      )
    }
    const viewPositions = generateNKeysBetween(null, null, views.length)
    await tx.insert(pageDatabaseViews).values(
      views.map((v, i) => ({
        id: v.id,
        workspaceId,
        databaseId,
        name: v.name,
        type: v.type,
        config: v.config,
        position: viewPositions[i]!,
      })),
    )

    if (children.length) {
      await tx.insert(pageDatabaseRows).values(children.map((c) => ({ pageId: c.id, workspaceId, databaseId })))
    }
    const byId = new Map(schema.map((p) => [ref(p.legacy), p]))
    for (const child of children) {
      const cells = legacyCells((child.properties ?? {}) as Record<string, unknown>, schema, ref)
      for (const [propertyId, value] of Object.entries(cells)) {
        const p = byId.get(propertyId)!
        let cell
        try {
          cell = normalizeCell({ id: propertyId, type: p.type, config: { options: p.options } as PropertyConfig }, value)
        } catch {
          continue // a value that does not fit is dropped; `properties` still holds it
        }
        await upsertCell(tx, { workspaceId, databaseId, rowId: child.id, propertyId }, cell)
      }
    }

    // rewrite the legacy blocks
    for (const v of views) {
      if (!v.block) continue
      if (v.block.pageId === pageId) {
        await tx.update(blocks).set({ deletedAt: new Date().toISOString(), updatedBy: actorId }).where(eq(blocks.id, v.block.id))
      } else {
        await tx
          .update(blocks)
          .set({ type: 'database', props: { databaseId, viewId: v.id }, content: [], text: '', updatedBy: actorId, updatedAt: new Date().toISOString() })
          .where(eq(blocks.id, v.block.id))
      }
    }

    // re-materialize every page whose blocks changed and bump its version, so
    // open editors see a new revision instead of saving over it
    for (const id of affectedPages) {
      const m = await materialize(tx, id)
      await tx
        .update(pages)
        .set({
          version: raw`${pages.version} + 1`,
          docVersion: raw`${pages.version} + 1`,
          doc: m.doc,
          plainText: m.plainText,
          blockCount: m.blockCount,
          lastEditedBy: actorId,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(pages.id, id))
    }
  })

  const versions = affectedPages.length
    ? await db.select({ id: pages.id, version: pages.version }).from(pages).where(inArray(pages.id, affectedPages))
    : []
  return {
    databaseId,
    pageId,
    rows: children.length,
    properties: schema.length,
    views: views.map((v) => ({ id: v.id, name: v.name, type: v.type })),
    rewrittenPages: versions,
  }
}
