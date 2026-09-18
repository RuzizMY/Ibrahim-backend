import { and, desc, eq, inArray, isNull, sql as raw } from 'drizzle-orm'
import { db } from '../../db/index.js'
import {
  pageDatabaseCells,
  pageDatabaseProperties,
  pageDatabaseRows,
  pageDatabaseViews,
  pageDatabases,
  pageTemplateVersions,
  pageTemplates,
  pages,
} from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { byPosition } from '../../lib/fracindex.js'
import type { PropertyConfig } from '../page-databases/schemas.js'
import { type DocBlock, buildTree, liveBlocks, loadPage, rowsOf } from './service.js'
import {
  PAGE_TEMPLATES,
  type PageTemplate,
  type TemplateBlock,
  type TemplateDatabase,
  type TemplatePage,
  type TemplateVariable,
  countBlocks,
  countPages,
  getTemplate,
  remapViewConfig,
} from './templates.js'

/**
 * Milestone 3 — workspace-authored templates.
 *
 * Saving a page as a template captures its subtree into the same
 * `TemplatePage` shape the built-in fixtures use, so one renderer and one
 * instantiation path serve both. Every save appends an immutable version;
 * instantiation defaults to the latest and may pin an older one.
 */

export type TemplateRow = typeof pageTemplates.$inferSelect
export type TemplateVersionRow = typeof pageTemplateVersions.$inferSelect

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const MAX_CAPTURE_PAGES = 500
export const MAX_WORKSPACE_TEMPLATES = 500

export const isWorkspaceTemplateId = (id: string): boolean => UUID_RE.test(id)

// ── resolution ──────────────────────────────────────────────────────────────

/** Built-in by slug, or a live workspace template by uuid (optionally a pinned version). */
export async function resolveTemplate(workspaceId: string, id: string, version?: number): Promise<PageTemplate> {
  if (!isWorkspaceTemplateId(id)) {
    const t = getTemplate(id)
    if (version !== undefined && version !== t.version) throw errors.notFound('page template version', `${id}@${version}`)
    return t
  }
  const template = await loadTemplate(workspaceId, id)
  const [v] = await db
    .select()
    .from(pageTemplateVersions)
    .where(
      and(
        eq(pageTemplateVersions.templateId, id),
        eq(pageTemplateVersions.version, version ?? template.latestVersion),
      ),
    )
  if (!v) throw errors.notFound('page template version', `${id}@${version ?? template.latestVersion}`)
  return toPageTemplate(template, v)
}

export async function loadTemplate(workspaceId: string, id: string): Promise<TemplateRow> {
  if (!isWorkspaceTemplateId(id)) throw errors.notFound('page template', id)
  const [row] = await db
    .select()
    .from(pageTemplates)
    .where(and(eq(pageTemplates.id, id), eq(pageTemplates.workspaceId, workspaceId), isNull(pageTemplates.archivedAt)))
  if (!row) throw errors.notFound('page template', id)
  return row
}

function toPageTemplate(t: TemplateRow, v: TemplateVersionRow): PageTemplate {
  return {
    id: t.id,
    version: v.version,
    name: t.name,
    category: t.category,
    description: t.description,
    icon: t.icon ?? undefined,
    tags: (t.tags as string[]) ?? [],
    variables: (v.variables as TemplateVariable[]) ?? [],
    root: v.definition as TemplatePage,
    source: 'workspace',
    createdBy: t.createdBy,
    updatedAt: t.updatedAt,
  }
}

/** Built-ins plus this workspace's live templates, each at its latest version. */
export async function listTemplates(workspaceId: string): Promise<PageTemplate[]> {
  const rows = await db
    .select()
    .from(pageTemplates)
    .where(and(eq(pageTemplates.workspaceId, workspaceId), isNull(pageTemplates.archivedAt)))
    .orderBy(desc(pageTemplates.updatedAt))
    .limit(MAX_WORKSPACE_TEMPLATES)
  if (rows.length === 0) return [...PAGE_TEMPLATES]
  const versions = await db
    .select()
    .from(pageTemplateVersions)
    .where(
      inArray(
        pageTemplateVersions.id,
        raw`(SELECT v.id FROM ibrahim.page_template_versions v JOIN ibrahim.page_templates t
              ON t.id = v.template_id AND v.version = t.latest_version
              WHERE t.workspace_id = ${workspaceId} AND t.archived_at IS NULL)`,
      ),
    )
  const byTemplate = new Map(versions.map((v) => [v.templateId, v]))
  const custom = rows.flatMap((t) => {
    const v = byTemplate.get(t.id)
    return v ? [toPageTemplate(t, v)] : []
  })
  return [...PAGE_TEMPLATES, ...custom]
}

export async function listVersions(workspaceId: string, id: string): Promise<TemplateVersionRow[]> {
  await loadTemplate(workspaceId, id)
  return db
    .select()
    .from(pageTemplateVersions)
    .where(eq(pageTemplateVersions.templateId, id))
    .orderBy(desc(pageTemplateVersions.version))
}

export const serializeVersion = (v: TemplateVersionRow) => ({
  id: v.id,
  version: v.version,
  pageCount: v.pageCount,
  blockCount: v.blockCount,
  note: v.note,
  createdBy: v.createdBy,
  createdAt: v.createdAt,
})

// ── capture: page subtree → template definition ─────────────────────────────

interface CaptureOptions {
  includeChildren: boolean
  includeRows: boolean
}

interface SubtreePage {
  id: string
  parentId: string | null
  position: string
  title: string
  icon: unknown
  properties: unknown
}

const VAR_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g

/**
 * Capture `pageId` (and optionally its live subtree) as a template root.
 *
 * Ids never leave the workspace in a usable form: every reference to a page,
 * database or property *inside* the captured subtree becomes a template key.
 * References that point outside the subtree are kept as ids — templates are
 * workspace-scoped, so they still resolve (and a stale one reads as a missing
 * link, exactly like a deleted page).
 */
export async function captureTemplate(
  workspaceId: string,
  pageId: string,
  opts: CaptureOptions,
): Promise<{ root: TemplatePage; variables: TemplateVariable[]; pageCount: number; blockCount: number }> {
  const rootPage = await loadPage(workspaceId, pageId)

  let subtree: SubtreePage[] = [rootPage]
  if (opts.includeChildren) {
    subtree = rowsOf<SubtreePage>(
      await db.execute(raw`
        WITH RECURSIVE sub AS (
          SELECT id, parent_id, position, title, icon, properties, 0 AS depth FROM ibrahim.pages
            WHERE id = ${pageId} AND workspace_id = ${workspaceId} AND archived_at IS NULL
          UNION ALL
          SELECT p.id, p.parent_id, p.position, p.title, p.icon, p.properties, sub.depth + 1 FROM ibrahim.pages p
            JOIN sub ON p.parent_id = sub.id
            WHERE p.workspace_id = ${workspaceId} AND p.archived_at IS NULL AND sub.depth < 60
        )
        SELECT id, parent_id AS "parentId", position, title, icon, properties FROM sub
        LIMIT ${MAX_CAPTURE_PAGES + 1}
      `),
    )
    if (subtree.length > MAX_CAPTURE_PAGES) {
      throw errors.conflict('template_too_large', `Templates capture at most ${MAX_CAPTURE_PAGES} pages`)
    }
    // a recursive CTE promises no row order; the root must come first
    subtree.sort((a, b) => (a.id === pageId ? -1 : b.id === pageId ? 1 : 0))
  }
  const ids = subtree.map((p) => p.id)

  // databases hosted in the subtree, and which subtree pages are rows
  const hosted = await db
    .select()
    .from(pageDatabases)
    .where(and(inArray(pageDatabases.pageId, ids), eq(pageDatabases.workspaceId, workspaceId)))
  const dbByHost = new Map(hosted.map((d) => [d.pageId, d]))
  const hostedIds = new Set(hosted.map((d) => d.id))
  const rowLinks = await db
    .select()
    .from(pageDatabaseRows)
    .where(and(inArray(pageDatabaseRows.pageId, ids), eq(pageDatabaseRows.workspaceId, workspaceId)))
  const rowOf = new Map(rowLinks.map((r) => [r.pageId, r.databaseId]))

  // drop database rows (and their subtrees) when asked for the schema only
  let kept = subtree
  if (!opts.includeRows) {
    const dropped = new Set<string>()
    const children = groupChildren(subtree)
    const drop = (id: string): void => {
      dropped.add(id)
      for (const c of children.get(id) ?? []) drop(c.id)
    }
    for (const p of subtree) if (p.id !== pageId && hostedIds.has(rowOf.get(p.id) ?? '')) drop(p.id)
    kept = subtree.filter((p) => !dropped.has(p.id))
  }

  // keys: stable, readable, and unrelated to the ids they replace
  const pageKey = new Map(kept.map((p, i) => [p.id, i === 0 ? 'root' : `page-${i}`]))
  const dbPageKey = new Map<string, string>() // database id → host page key
  for (const d of hosted) if (pageKey.has(d.pageId)) dbPageKey.set(d.id, pageKey.get(d.pageId)!)

  const allProps = hostedIds.size
    ? await db.select().from(pageDatabaseProperties).where(inArray(pageDatabaseProperties.databaseId, [...hostedIds]))
    : []
  const propKey = new Map(allProps.map((p, i) => [p.id, `prop-${i + 1}`]))
  const allViews = hostedIds.size
    ? await db.select().from(pageDatabaseViews).where(inArray(pageDatabaseViews.databaseId, [...hostedIds]))
    : []
  const viewKey = new Map(allViews.map((v, i) => [v.id, `view-${i + 1}`]))
  const rowIds = kept.filter((p) => hostedIds.has(rowOf.get(p.id) ?? '')).map((p) => p.id)
  const cells = rowIds.length
    ? await db.select().from(pageDatabaseCells).where(inArray(pageDatabaseCells.rowId, rowIds))
    : []

  const toKey = (map: Map<string, string>) => (ref: string) => map.get(ref) ?? ref

  const captureDatabase = (databaseId: string): TemplateDatabase => {
    const d = hosted.find((x) => x.id === databaseId)!
    const properties = allProps
      .filter((p) => p.databaseId === databaseId)
      .sort(byPosition)
      .map((p) => {
        const { databaseId: target, relationPropertyId, targetPropertyId, ...rest } = p.config as PropertyConfig
        const config: Record<string, unknown> = { ...rest }
        if (target) {
          if (dbPageKey.has(target)) config.databasePageKey = dbPageKey.get(target)
          else config.databaseId = target
        }
        if (relationPropertyId) config.relationPropertyKey = propKey.get(relationPropertyId) ?? relationPropertyId
        if (targetPropertyId) {
          if (propKey.has(targetPropertyId) && dbPageKey.has(allProps.find((x) => x.id === targetPropertyId)!.databaseId)) {
            config.targetPropertyKey = propKey.get(targetPropertyId)
          } else config.targetPropertyId = targetPropertyId
        }
        return { key: propKey.get(p.id)!, name: p.name, type: p.type, config }
      })
    const views = allViews
      .filter((v) => v.databaseId === databaseId)
      .sort(byPosition)
      .map((v) => ({
        key: viewKey.get(v.id)!,
        name: v.name,
        type: v.type,
        config: remapViewConfig(v.config as Record<string, unknown>, toKey(propKey)),
      }))
    return { inline: d.inline, properties, views }
  }

  const captureCells = (rowId: string): Record<string, unknown> | undefined => {
    const own = cells.filter((c) => c.rowId === rowId)
    if (!own.length) return undefined
    const out: Record<string, unknown> = {}
    for (const c of own) {
      const key = propKey.get(c.propertyId)
      if (!key) continue
      const prop = allProps.find((p) => p.id === c.propertyId)!
      out[key] =
        prop.type === 'relation' && Array.isArray(c.value)
          ? (c.value as string[]).map((v) => pageKey.get(v) ?? v)
          : c.value
    }
    return out
  }

  const rewriteProps = (props: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(props)) {
      if (typeof v !== 'string') {
        out[k] = v
      } else if (k === 'databaseId' && dbPageKey.has(v)) {
        out.databasePageKey = dbPageKey.get(v)
      } else if (k === 'viewId' && viewKey.has(v) && typeof props.databaseId === 'string' && dbPageKey.has(props.databaseId)) {
        out.viewKey = viewKey.get(v)
      } else if (k === 'pageId' && pageKey.has(v)) {
        out.pageKey = pageKey.get(v)
      } else if (k.endsWith('PageId') && pageKey.has(v)) {
        out[`${k.slice(0, -'PageId'.length)}PageKey`] = pageKey.get(v)
      } else {
        out[k] = v
      }
    }
    return out
  }

  const toTemplateBlocks = (doc: DocBlock[]): TemplateBlock[] =>
    doc.map((b) => ({
      type: b.type,
      props: rewriteProps(b.props ?? {}),
      content: b.content,
      ...(b.children?.length ? { children: toTemplateBlocks(b.children) } : {}),
    }))

  const children = groupChildren(kept)
  const build = async (p: SubtreePage): Promise<TemplatePage> => {
    const doc = buildTree(await liveBlocks(db, p.id))
    const hostedDb = dbByHost.get(p.id)
    const hostRow = rowOf.get(p.id)
    const node: TemplatePage = {
      key: pageKey.get(p.id)!,
      title: p.title,
      ...(p.icon ? { icon: p.icon } : {}),
      ...(p.properties && Object.keys(p.properties as object).length ? { properties: p.properties as Record<string, unknown> } : {}),
      ...(doc.length ? { blocks: toTemplateBlocks(doc) } : {}),
      ...(hostedDb ? { database: captureDatabase(hostedDb.id) } : {}),
      ...(hostRow && hostedIds.has(hostRow) && p.id !== pageId ? { cells: captureCells(p.id) } : {}),
    }
    const kids = (children.get(p.id) ?? []).sort(byPosition)
    if (kids.length) node.children = await Promise.all(kids.map(build))
    return node
  }
  const root = await build(kept[0]!)

  // every {{placeholder}} the author wrote becomes a declared variable
  const found = new Set<string>()
  JSON.stringify(root).replace(VAR_RE, (_, key: string) => {
    found.add(key)
    return ''
  })
  const variables = [...found].map((key) => ({ key, label: key, defaultValue: `{{${key}}}` }))

  return { root, variables, pageCount: countPages(root), blockCount: countBlocks(root) }
}

function groupChildren(list: SubtreePage[]): Map<string, SubtreePage[]> {
  const out = new Map<string, SubtreePage[]>()
  for (const p of list) {
    if (!p.parentId) continue
    const arr = out.get(p.parentId)
    if (arr) arr.push(p)
    else out.set(p.parentId, [p])
  }
  return out
}

// ── mutations ───────────────────────────────────────────────────────────────

export async function createWorkspaceTemplate(args: {
  workspaceId: string
  actorId: string
  pageId: string
  name: string
  description: string
  category: string
  icon?: unknown
  tags: string[]
  includeChildren: boolean
  includeRows: boolean
  note?: string
}): Promise<PageTemplate> {
  const captured = await captureTemplate(args.workspaceId, args.pageId, args)
  const [{ n }] = rowsOf<{ n: number }>(
    await db.execute(raw`SELECT count(*)::int AS n FROM ibrahim.page_templates
                         WHERE workspace_id = ${args.workspaceId} AND archived_at IS NULL`),
  ) as [{ n: number }]
  if (n >= MAX_WORKSPACE_TEMPLATES) {
    throw errors.conflict('too_many_templates', `Workspaces have at most ${MAX_WORKSPACE_TEMPLATES} templates`)
  }

  return db.transaction(async (tx) => {
    const [t] = await tx
      .insert(pageTemplates)
      .values({
        workspaceId: args.workspaceId,
        name: args.name,
        description: args.description,
        category: args.category,
        icon: args.icon ?? captured.root.icon ?? null,
        tags: args.tags,
        sourcePageId: args.pageId,
        latestVersion: 1,
        createdBy: args.actorId,
      })
      .returning()
    if (!t) throw errors.internal('template insert failed')
    const [v] = await tx
      .insert(pageTemplateVersions)
      .values({
        workspaceId: args.workspaceId,
        templateId: t.id,
        version: 1,
        definition: captured.root,
        variables: captured.variables,
        pageCount: captured.pageCount,
        blockCount: captured.blockCount,
        note: args.note ?? null,
        createdBy: args.actorId,
      })
      .returning()
    return toPageTemplate(t, v!)
  })
}

export async function addTemplateVersion(args: {
  workspaceId: string
  actorId: string
  templateId: string
  pageId?: string
  includeChildren: boolean
  includeRows: boolean
  note?: string
}): Promise<TemplateVersionRow> {
  const template = await loadTemplate(args.workspaceId, args.templateId)
  const source = args.pageId ?? template.sourcePageId
  if (!source) throw errors.badRequest('source_page_required', 'This template has no source page; pass pageId')
  const captured = await captureTemplate(args.workspaceId, source, args)

  return db.transaction(async (tx) => {
    // FOR UPDATE serializes concurrent saves so version numbers never collide
    const locked = rowsOf<{ latest_version: number }>(
      await tx.execute(raw`SELECT latest_version FROM ibrahim.page_templates WHERE id = ${template.id} FOR UPDATE`),
    )
    const version = (locked[0]?.latest_version ?? template.latestVersion) + 1
    const [v] = await tx
      .insert(pageTemplateVersions)
      .values({
        workspaceId: args.workspaceId,
        templateId: template.id,
        version,
        definition: captured.root,
        variables: captured.variables,
        pageCount: captured.pageCount,
        blockCount: captured.blockCount,
        note: args.note ?? null,
        createdBy: args.actorId,
      })
      .returning()
    await tx
      .update(pageTemplates)
      .set({ latestVersion: version, sourcePageId: source, updatedAt: new Date().toISOString() })
      .where(eq(pageTemplates.id, template.id))
    return v!
  })
}

export async function patchWorkspaceTemplate(
  workspaceId: string,
  id: string,
  patch: { name?: string; description?: string; category?: string; icon?: unknown; tags?: string[] },
): Promise<PageTemplate> {
  await loadTemplate(workspaceId, id)
  await db
    .update(pageTemplates)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.category !== undefined ? { category: patch.category } : {}),
      ...(patch.icon !== undefined ? { icon: patch.icon ?? null } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    })
    .where(and(eq(pageTemplates.id, id), eq(pageTemplates.workspaceId, workspaceId)))
  return resolveTemplate(workspaceId, id)
}

export async function archiveWorkspaceTemplate(workspaceId: string, id: string): Promise<void> {
  await loadTemplate(workspaceId, id)
  await db
    .update(pageTemplates)
    .set({ archivedAt: new Date().toISOString() })
    .where(and(eq(pageTemplates.id, id), eq(pageTemplates.workspaceId, workspaceId)))
}
