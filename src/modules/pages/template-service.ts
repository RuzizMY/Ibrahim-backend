import { and, eq, isNull } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { blocks, pageDatabaseRows, pages } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { insertPlannedCells, insertPlannedDatabase } from '../page-databases/service.js'
import { PAGE_MAX_DEPTH, type PageRow, depthOf, positionForSibling } from './service.js'
import { type PageTemplate, type PlannedPage, renderTemplate, resolveVariables, templateDepth } from './templates.js'

/**
 * Materialize a rendered template into real pages and blocks — one
 * transaction, so a failure never leaves a half-built tree in the sidebar.
 */

export interface InstantiateArgs {
  workspaceId: string
  actorId: string
  template: PageTemplate
  parentId: string | null
  title?: string
  variables: Record<string, string>
}

export interface InstantiateResult {
  root: PageRow
  pages: PageRow[]
  blockCount: number
  databaseCount: number
}

export async function instantiateTemplate(args: InstantiateArgs): Promise<InstantiateResult> {
  const { workspaceId, actorId, template, parentId } = args

  if (parentId) {
    // loadPage semantics (workspace-scoped, not archived) — a parent from
    // another workspace is indistinguishable from one that does not exist
    const [parent] = await db
      .select({ id: pages.id })
      .from(pages)
      .where(and(eq(pages.id, parentId), eq(pages.workspaceId, workspaceId), isNull(pages.archivedAt)))
    if (!parent) throw errors.notFound('page', parentId)
    const depth = await depthOf(workspaceId, parentId)
    if (depth + templateDepth(template.root) > PAGE_MAX_DEPTH) {
      throw errors.conflict('page_max_depth', `Pages nest at most ${PAGE_MAX_DEPTH} deep`)
    }
  }

  const variables = resolveVariables(template, args.variables)
  const plan = renderTemplate(template, { variables, title: args.title })
  for (const page of plan) {
    if (page.blocks.length > config.PAGE_MAX_BLOCKS) {
      throw errors.conflict('page_too_large', `Pages are capped at ${config.PAGE_MAX_BLOCKS} blocks`, {
        blockCount: page.blocks.length,
        max: config.PAGE_MAX_BLOCKS,
      })
    }
  }

  // appended after the parent's last sibling, like POST /pages with no anchor
  const rootPosition = await positionForSibling(workspaceId, parentId, {})

  const created = await db.transaction(async (tx) => {
    const rows: PageRow[] = []
    // plan is parent-first, so every parent_id already exists when its child lands
    for (const page of plan) {
      const [row] = await tx
        .insert(pages)
        .values(pageValues(page, { workspaceId, actorId, parentId, rootPosition }))
        .returning()
      if (!row) throw errors.internal('page insert failed')
      rows.push(row)

      if (page.blocks.length > 0) {
        await tx.insert(blocks).values(
          page.blocks.map((b) => ({
            id: b.id,
            workspaceId,
            pageId: page.id,
            parentId: b.parentId,
            type: b.type,
            props: b.props,
            content: b.content,
            position: b.position,
            text: b.text,
            createdBy: actorId,
            updatedBy: actorId,
          })),
        )
      }
    }

    // databases after every page exists: a host's rows are its children, and
    // relation cells may point at rows declared later in the plan
    for (const page of plan) {
      if (page.database) {
        await insertPlannedDatabase(tx, { workspaceId, actorId, hostPageId: page.id, plan: page.database })
      }
    }
    const rowPages = plan.filter((p) => p.rowOf)
    if (rowPages.length) {
      await tx
        .insert(pageDatabaseRows)
        .values(rowPages.map((p) => ({ pageId: p.id, workspaceId, databaseId: p.rowOf! })))
    }
    const databases = new Map(plan.flatMap((p) => (p.database ? [[p.database.id, p.database] as const] : [])))
    const liveRowIds = new Set(rowPages.map((p) => p.id))
    for (const row of rowPages) {
      await insertPlannedCells(tx, {
        workspaceId,
        databaseId: row.rowOf!,
        rowId: row.id,
        properties: databases.get(row.rowOf!)!.properties,
        values: row.cells ?? {},
        liveRowIds,
      })
    }
    return rows
  })

  return {
    root: created[0]!,
    pages: created,
    blockCount: plan.reduce((n, p) => n + p.blocks.length, 0),
    databaseCount: plan.filter((p) => p.database).length,
  }
}

function pageValues(
  page: PlannedPage,
  ctx: { workspaceId: string; actorId: string; parentId: string | null; rootPosition: string },
): typeof pages.$inferInsert {
  const isRoot = page.depth === 1
  return {
    id: page.id,
    workspaceId: ctx.workspaceId,
    parentId: isRoot ? ctx.parentId : page.parentId,
    position: isRoot ? ctx.rootPosition : page.position!,
    title: page.title,
    icon: page.icon ?? null,
    properties: page.properties,
    // doc_version = version: the cached document is current from the first read
    version: 1,
    doc: page.doc,
    docVersion: 1,
    plainText: page.plainText,
    blockCount: page.blocks.length,
    createdBy: ctx.actorId,
    lastEditedBy: ctx.actorId,
  }
}
