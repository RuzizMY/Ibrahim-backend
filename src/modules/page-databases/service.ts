import { randomBytes } from 'node:crypto'
import { and, eq, inArray, isNull, sql as raw } from 'drizzle-orm'
import { db } from '../../db/index.js'
import {
  pageDatabaseAutomations,
  pageDatabaseCells,
  pageDatabaseProperties,
  pageDatabaseRows,
  pageDatabaseViews,
  pageDatabases,
  pages,
} from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { byPosition, generateKeyBetween } from '../../lib/fracindex.js'
import { PAGE_MAX_DEPTH, type PageRow, type Tx, depthOf, loadPage, positionForSibling } from '../pages/service.js'
import type { PlannedDatabase } from '../pages/templates.js'
import { COMPUTED_TYPES, type CellProjection, convertCell, normalizeCell, pruneOptions } from './cells.js'
import {
  type QueryProperty,
  type RowRecord,
  compileFilter,
  compileRange,
  compileSorts,
  computeRollup,
  decodeOffset,
  encodeOffset,
  selectRows,
} from './query.js'
import type {
  FilterNode,
  PropertyConfig,
  PropertyType,
  QueryInput,
  RollupFunction,
  SelectOption,
  Sort,
  ViewConfig,
} from './schemas.js'

/**
 * NOTION_STYLE.md milestone 3 — page databases.
 *
 * A database is hosted by a page and every row is a child page of the host,
 * so the page tree, search, archive/restore and permissions all apply to rows
 * unchanged. This module owns only what pages cannot express: the typed
 * schema, saved views, and cell values.
 */

export type DatabaseRow = typeof pageDatabases.$inferSelect
export type PropertyRow = typeof pageDatabaseProperties.$inferSelect
export type ViewRow = typeof pageDatabaseViews.$inferSelect

export const MAX_PROPERTIES = 100
export const MAX_VIEWS = 50

// ── loaders & serializers ───────────────────────────────────────────────────

export async function loadDatabase(workspaceId: string, id: string): Promise<{ database: DatabaseRow; page: PageRow }> {
  const [database] = await db
    .select()
    .from(pageDatabases)
    .where(and(eq(pageDatabases.id, id), eq(pageDatabases.workspaceId, workspaceId)))
  if (!database) throw errors.notFound('database', id)
  // an archived host page takes its database to the trash with it
  const page = await loadPage(workspaceId, database.pageId).catch(() => {
    throw errors.notFound('database', id)
  })
  return { database, page }
}

export async function loadProperties(tx: Tx, databaseId: string): Promise<PropertyRow[]> {
  const rows = await tx.select().from(pageDatabaseProperties).where(eq(pageDatabaseProperties.databaseId, databaseId))
  return rows.sort(byPosition)
}

async function loadViews(databaseId: string): Promise<ViewRow[]> {
  const rows = await db.select().from(pageDatabaseViews).where(eq(pageDatabaseViews.databaseId, databaseId))
  return rows.sort(byPosition)
}

export const serializeProperty = (p: PropertyRow) => ({
  id: p.id,
  name: p.name,
  type: p.type,
  config: p.config,
  position: p.position,
})

export const serializeView = (v: ViewRow) => ({
  id: v.id,
  name: v.name,
  type: v.type,
  config: v.config,
  position: v.position,
})

export async function databaseBundle(workspaceId: string, id: string) {
  const { database, page } = await loadDatabase(workspaceId, id)
  const [properties, views, counted] = await Promise.all([
    loadProperties(db, id),
    loadViews(id),
    db.execute(raw`
      SELECT count(*)::int AS n FROM ibrahim.page_database_rows r
      JOIN ibrahim.pages p ON p.id = r.page_id
      WHERE r.database_id = ${id} AND p.archived_at IS NULL
    `),
  ])
  const n = (Array.isArray(counted) ? counted : ((counted as { rows?: unknown[] }).rows ?? [])) as Array<{ n: number }>
  return {
    id: database.id,
    pageId: database.pageId,
    inline: database.inline,
    title: page.title,
    icon: page.icon,
    parentId: page.parentId,
    properties: properties.map(serializeProperty),
    views: views.map(serializeView),
    rowCount: n[0]?.n ?? 0,
  }
}

/** Is this page a database host, a row, both, or neither? */
export async function lookupPage(workspaceId: string, pageId: string) {
  const [host] = await db
    .select({ id: pageDatabases.id })
    .from(pageDatabases)
    .where(and(eq(pageDatabases.pageId, pageId), eq(pageDatabases.workspaceId, workspaceId)))
  const [row] = await db
    .select({ databaseId: pageDatabaseRows.databaseId })
    .from(pageDatabaseRows)
    .where(and(eq(pageDatabaseRows.pageId, pageId), eq(pageDatabaseRows.workspaceId, workspaceId)))
  return { database: host ? { id: host.id } : null, row: row ? { databaseId: row.databaseId } : null }
}

// ── property config validation ──────────────────────────────────────────────

const mintOptionId = (): string => `opt_${randomBytes(5).toString('hex')}`

const DEFAULT_STATUS_OPTIONS: SelectOption[] = [
  { id: 'not-started', name: 'Not started', color: 'gray', group: 'todo' },
  { id: 'in-progress', name: 'In progress', color: 'blue', group: 'inProgress' },
  { id: 'done', name: 'Done', color: 'green', group: 'complete' },
]

/**
 * Normalize and validate a property's config against its type and the
 * workspace: option ids are minted, relation targets must be databases in this
 * workspace, rollups must point at a relation of this database and a property
 * of that relation's target.
 */
export async function checkPropertyConfig(
  workspaceId: string,
  type: PropertyType,
  input: PropertyConfig,
  siblings: PropertyRow[],
): Promise<PropertyConfig> {
  const config: PropertyConfig = {}

  if (type === 'select' || type === 'multiSelect' || type === 'status') {
    const source = input.options ?? (type === 'status' ? DEFAULT_STATUS_OPTIONS : [])
    const seen = new Set<string>()
    config.options = source.map((o) => {
      let id = o.id ?? mintOptionId()
      while (seen.has(id)) id = mintOptionId()
      seen.add(id)
      return { ...o, id, color: o.color ?? 'default' }
    })
  }
  if (type === 'number') {
    if (input.format) config.format = input.format
    if (input.currency) config.currency = input.currency
  }
  if (type === 'date' && input.includeTime !== undefined) config.includeTime = input.includeTime

  if (type === 'relation') {
    if (!input.databaseId) throw badConfig('relation properties need config.databaseId')
    const [target] = await db
      .select({ id: pageDatabases.id })
      .from(pageDatabases)
      .where(and(eq(pageDatabases.id, input.databaseId), eq(pageDatabases.workspaceId, workspaceId)))
    // another workspace's database is indistinguishable from a missing one
    if (!target) throw badConfig('relation target database not found')
    config.databaseId = input.databaseId
  }

  if (type === 'rollup') {
    const relation = siblings.find((p) => p.id === input.relationPropertyId)
    if (!relation || relation.type !== 'relation') {
      throw badConfig('rollup config.relationPropertyId must be a relation property of this database')
    }
    const targetDb = (relation.config as PropertyConfig).databaseId
    const [target] = input.targetPropertyId
      ? await db
          .select()
          .from(pageDatabaseProperties)
          .where(
            and(
              eq(pageDatabaseProperties.id, input.targetPropertyId),
              eq(pageDatabaseProperties.workspaceId, workspaceId),
            ),
          )
      : []
    if (!target || target.databaseId !== targetDb) {
      throw badConfig("rollup config.targetPropertyId must be a property of the relation's target database")
    }
    if (target.type === 'rollup') throw badConfig('a rollup cannot aggregate another rollup')
    config.relationPropertyId = relation.id
    config.targetPropertyId = target.id
    config.function = input.function ?? 'count'
  }

  return config
}

function badConfig(message: string) {
  return errors.badRequest('invalid_property_config', message)
}

// ── create ──────────────────────────────────────────────────────────────────

export interface PropertyInput {
  name: string
  type: PropertyType
  config: PropertyConfig
}

export interface ViewInput {
  name: string
  type: string
  config: ViewConfig
}

const DEFAULT_PROPERTIES: PropertyInput[] = [
  { name: 'Status', type: 'status', config: {} },
  { name: 'Tags', type: 'multiSelect', config: {} },
]

export async function createDatabase(args: {
  workspaceId: string
  actorId: string
  pageId?: string
  parentId?: string | null
  title?: string
  icon?: unknown
  inline: boolean
  properties?: PropertyInput[]
  views?: ViewInput[]
}): Promise<{ id: string; pageId: string; createdPage: PageRow | null }> {
  const { workspaceId, actorId } = args

  let hostPageId = args.pageId
  if (hostPageId) {
    await loadPage(workspaceId, hostPageId)
    const existing = await lookupPage(workspaceId, hostPageId)
    if (existing.database) throw errors.conflict('database_exists', 'This page already hosts a database')
  } else if (args.parentId) {
    await loadPage(workspaceId, args.parentId)
    if ((await depthOf(workspaceId, args.parentId)) >= PAGE_MAX_DEPTH) {
      throw errors.conflict('page_max_depth', `Pages nest at most ${PAGE_MAX_DEPTH} deep`)
    }
  }

  const propertyInputs = args.properties ?? DEFAULT_PROPERTIES
  // relation/rollup configs are validated after insert order is known; a new
  // database cannot be the target of its own rollups before its ids exist, so
  // rollups in the create payload are rejected — add them afterwards.
  if (propertyInputs.some((p) => p.type === 'rollup')) {
    throw badConfig('add rollup properties after the database exists')
  }
  const position = hostPageId ? null : await positionForSibling(workspaceId, args.parentId ?? null, {})

  const configs: PropertyConfig[] = []
  for (const p of propertyInputs) configs.push(await checkPropertyConfig(workspaceId, p.type, p.config, []))

  return db.transaction(async (tx) => {
    let createdPage: PageRow | null = null
    if (!hostPageId) {
      const [row] = await tx
        .insert(pages)
        .values({
          workspaceId,
          parentId: args.parentId ?? null,
          position: position!,
          title: args.title ?? '',
          icon: args.icon ?? null,
          createdBy: actorId,
          lastEditedBy: actorId,
        })
        .returning()
      if (!row) throw errors.internal('page insert failed')
      createdPage = row
      hostPageId = row.id
    }

    const [database] = await tx
      .insert(pageDatabases)
      .values({ workspaceId, pageId: hostPageId, inline: args.inline, createdBy: actorId })
      .returning()
    if (!database) throw errors.internal('database insert failed')

    let prev: string | null = null
    for (const [i, p] of propertyInputs.entries()) {
      prev = generateKeyBetween(prev, null)
      await tx.insert(pageDatabaseProperties).values({
        workspaceId,
        databaseId: database.id,
        name: p.name,
        type: p.type,
        config: configs[i]!,
        position: prev,
      })
    }

    const views = args.views?.length ? args.views : [{ name: 'Table', type: 'table', config: {} }]
    let vprev: string | null = null
    for (const v of views) {
      vprev = generateKeyBetween(vprev, null)
      await tx.insert(pageDatabaseViews).values({
        workspaceId,
        databaseId: database.id,
        name: v.name,
        type: v.type,
        config: v.config,
        position: vprev,
      })
    }

    return { id: database.id, pageId: hostPageId, createdPage }
  })
}

// ── properties ──────────────────────────────────────────────────────────────

async function siblingPosition(
  list: Array<{ id: string; position: string }>,
  anchor: { beforeId?: string; afterId?: string },
  self?: string,
): Promise<string> {
  const others = list.filter((x) => x.id !== self).sort(byPosition)
  const at = anchor.beforeId
    ? others.findIndex((s) => s.id === anchor.beforeId)
    : anchor.afterId
      ? others.findIndex((s) => s.id === anchor.afterId) + 1
      : others.length
  const index = at < 0 ? others.length : at
  return generateKeyBetween(
    index === 0 ? null : (others[index - 1]?.position ?? null),
    index >= others.length ? null : (others[index]?.position ?? null),
  )
}

export async function addProperty(workspaceId: string, databaseId: string, input: PropertyInput): Promise<PropertyRow> {
  const siblings = await loadProperties(db, databaseId)
  if (siblings.length >= MAX_PROPERTIES) {
    throw errors.conflict('too_many_properties', `Databases have at most ${MAX_PROPERTIES} properties`)
  }
  const config = await checkPropertyConfig(workspaceId, input.type, input.config, siblings)
  const [row] = await db
    .insert(pageDatabaseProperties)
    .values({
      workspaceId,
      databaseId,
      name: input.name,
      type: input.type,
      config,
      position: await siblingPosition(siblings, {}),
    })
    .returning()
  if (!row) throw errors.internal('property insert failed')
  return row
}

export async function patchProperty(
  workspaceId: string,
  databaseId: string,
  propertyId: string,
  patch: {
    name?: string
    type?: PropertyType
    config?: PropertyConfig
    beforeId?: string
    afterId?: string
  },
): Promise<PropertyRow> {
  const siblings = await loadProperties(db, databaseId)
  const current = siblings.find((p) => p.id === propertyId)
  if (!current) throw errors.notFound('property', propertyId)

  const nextType = (patch.type ?? current.type) as PropertyType
  const typeChanged = nextType !== current.type
  // a type change without a config keeps what still applies (e.g. options
  // survive select → multiSelect)
  const configInput = patch.config ?? (current.config as PropertyConfig)
  const config =
    patch.config !== undefined || typeChanged
      ? await checkPropertyConfig(
          workspaceId,
          nextType,
          configInput,
          siblings.filter((p) => p.id !== propertyId),
        )
      : (current.config as PropertyConfig)

  const position =
    patch.beforeId || patch.afterId ? await siblingPosition(siblings, patch, propertyId) : current.position

  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(pageDatabaseProperties)
      .set({ name: patch.name ?? current.name, type: nextType, config, position })
      .where(and(eq(pageDatabaseProperties.id, propertyId), eq(pageDatabaseProperties.databaseId, databaseId)))
      .returning()
    if (!row) throw errors.notFound('property', propertyId)

    const next = { id: row.id, type: nextType, config }
    const prev = { id: current.id, type: current.type, config: current.config as PropertyConfig }

    if (typeChanged || patch.config !== undefined) {
      const cells = await tx.select().from(pageDatabaseCells).where(eq(pageDatabaseCells.propertyId, propertyId))
      for (const cell of cells) {
        let projected: CellProjection | null
        if (COMPUTED_TYPES.has(nextType)) projected = null
        else if (typeChanged) projected = convertCell(prev, next, cell.value)
        else {
          const pruned = pruneOptions(next, cell.value)
          if (!pruned.changed) continue
          projected = pruned.next
        }
        await upsertCell(tx, { workspaceId, databaseId, rowId: cell.rowId, propertyId }, projected)
      }
    }
    return row
  })
}

export async function deleteProperty(databaseId: string, propertyId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(pageDatabaseProperties)
      .where(and(eq(pageDatabaseProperties.id, propertyId), eq(pageDatabaseProperties.databaseId, databaseId)))
      .returning({ id: pageDatabaseProperties.id })
    if (deleted.length === 0) throw errors.notFound('property', propertyId)
    await tx.delete(pageDatabaseCells).where(eq(pageDatabaseCells.propertyId, propertyId))
  })
}

// ── views ───────────────────────────────────────────────────────────────────

export async function addView(workspaceId: string, databaseId: string, input: ViewInput): Promise<ViewRow> {
  const siblings = await loadViews(databaseId)
  if (siblings.length >= MAX_VIEWS) throw errors.conflict('too_many_views', `Databases have at most ${MAX_VIEWS} views`)
  const [row] = await db
    .insert(pageDatabaseViews)
    .values({
      workspaceId,
      databaseId,
      name: input.name,
      type: input.type,
      config: input.config,
      position: await siblingPosition(siblings, {}),
    })
    .returning()
  if (!row) throw errors.internal('view insert failed')
  return row
}

export async function patchView(
  databaseId: string,
  viewId: string,
  patch: { name?: string; type?: string; config?: ViewConfig; beforeId?: string; afterId?: string },
): Promise<ViewRow> {
  const siblings = await loadViews(databaseId)
  const current = siblings.find((v) => v.id === viewId)
  if (!current) throw errors.notFound('view', viewId)
  const position = patch.beforeId || patch.afterId ? await siblingPosition(siblings, patch, viewId) : current.position
  const [row] = await db
    .update(pageDatabaseViews)
    .set({
      name: patch.name ?? current.name,
      type: patch.type ?? current.type,
      config: patch.config ?? current.config,
      position,
    })
    .where(and(eq(pageDatabaseViews.id, viewId), eq(pageDatabaseViews.databaseId, databaseId)))
    .returning()
  if (!row) throw errors.notFound('view', viewId)
  return row
}

export async function deleteView(databaseId: string, viewId: string): Promise<void> {
  const siblings = await loadViews(databaseId)
  if (!siblings.some((v) => v.id === viewId)) throw errors.notFound('view', viewId)
  if (siblings.length === 1) throw errors.conflict('last_view', 'A database needs at least one view')
  await db.delete(pageDatabaseViews).where(and(eq(pageDatabaseViews.id, viewId), eq(pageDatabaseViews.databaseId, databaseId)))
}

// ── cells ───────────────────────────────────────────────────────────────────

export async function upsertCell(
  tx: Tx,
  key: { workspaceId: string; databaseId: string; rowId: string; propertyId: string },
  cell: CellProjection | null,
): Promise<void> {
  if (!cell) {
    await tx
      .delete(pageDatabaseCells)
      .where(and(eq(pageDatabaseCells.rowId, key.rowId), eq(pageDatabaseCells.propertyId, key.propertyId)))
    return
  }
  const values = {
    value: cell.value,
    textValue: cell.textValue,
    numberValue: cell.numberValue,
    dateValue: cell.dateValue,
    dateEndValue: cell.dateEndValue,
    boolValue: cell.boolValue,
  }
  await tx
    .insert(pageDatabaseCells)
    .values({ ...key, ...values })
    .onConflictDoUpdate({
      target: [pageDatabaseCells.rowId, pageDatabaseCells.propertyId],
      set: { ...values, updatedAt: new Date().toISOString() },
    })
}

/**
 * Validate a partial cell map for one row and write it. Unknown property ids
 * are a 400; relation ids must be live rows of the relation's target database
 * in this workspace (the workspace-isolation guarantee for relations).
 */
export async function writeCells(
  tx: Tx,
  args: {
    workspaceId: string
    databaseId: string
    rowId: string
    properties: PropertyRow[]
    values: Record<string, unknown>
  },
): Promise<string[]> {
  const byId = new Map(args.properties.map((p) => [p.id, p]))
  const keys = Object.keys(args.values)
  // previous values, so triggers fire on real changes only
  const before = keys.length
    ? new Map(
        (
          await tx
            .select({ propertyId: pageDatabaseCells.propertyId, value: pageDatabaseCells.value })
            .from(pageDatabaseCells)
            .where(and(eq(pageDatabaseCells.rowId, args.rowId), inArray(pageDatabaseCells.propertyId, keys.filter(isUuid))))
        ).map((c) => [c.propertyId, JSON.stringify(c.value)]),
      )
    : new Map<string, string>()
  const changed: string[] = []
  for (const [propertyId, raw] of Object.entries(args.values)) {
    const prop = byId.get(propertyId)
    if (!prop) {
      throw errors.badRequest('invalid_cell_value', `Unknown property ${propertyId}`, { propertyId, reason: 'unknown property' })
    }
    const cell = normalizeCell({ id: prop.id, type: prop.type, config: prop.config as PropertyConfig }, raw)
    if (cell && prop.type === 'relation') {
      const ids = cell.value as string[]
      const target = (prop.config as PropertyConfig).databaseId!
      const found = await tx
        .select({ id: pageDatabaseRows.pageId })
        .from(pageDatabaseRows)
        .where(
          and(
            eq(pageDatabaseRows.databaseId, target),
            eq(pageDatabaseRows.workspaceId, args.workspaceId),
            inArray(pageDatabaseRows.pageId, ids),
          ),
        )
      const ok = new Set(found.map((f) => f.id))
      const bad = ids.find((i) => !ok.has(i))
      if (bad) {
        throw errors.badRequest('invalid_cell_value', `Row ${bad} is not in the related database`, {
          propertyId,
          reason: 'unknown related row',
        })
      }
    }
    await upsertCell(tx, { workspaceId: args.workspaceId, databaseId: args.databaseId, rowId: args.rowId, propertyId }, cell)
    if ((cell ? JSON.stringify(cell.value) : undefined) !== before.get(propertyId)) changed.push(propertyId)
  }
  return changed
}

const isUuid = (s: string): boolean => /^[0-9a-f-]{36}$/i.test(s)

// ── rows ────────────────────────────────────────────────────────────────────

export interface HydratedRow extends RowRecord {
  properties: Record<string, unknown>
}

export interface RelatedPage {
  id: string
  title: string
  icon: unknown
}

/**
 * Attach cell values and computed rollups to a page of rows, and resolve the
 * titles of every related row they mention (relation cells and showOriginal
 * rollups over relations are rendered as page chips).
 */
export async function hydrateRows(
  workspaceId: string,
  properties: PropertyRow[],
  rows: RowRecord[],
): Promise<{ items: HydratedRow[]; relatedPages: Record<string, RelatedPage> }> {
  if (rows.length === 0) return { items: [], relatedPages: {} }
  const ids = rows.map((r) => r.id)
  const cells = await db
    .select({ rowId: pageDatabaseCells.rowId, propertyId: pageDatabaseCells.propertyId, value: pageDatabaseCells.value })
    .from(pageDatabaseCells)
    .where(and(inArray(pageDatabaseCells.rowId, ids), eq(pageDatabaseCells.workspaceId, workspaceId)))

  const byRow = new Map<string, Record<string, unknown>>(ids.map((id) => [id, {}]))
  for (const c of cells) byRow.get(c.rowId)![c.propertyId] = c.value

  const related = new Set<string>()
  for (const p of properties) {
    if (p.type !== 'relation') continue
    for (const values of byRow.values()) {
      const v = values[p.id]
      if (Array.isArray(v)) v.forEach((x) => related.add(x as string))
    }
  }

  // rollups: one query per rollup property for the target values of every
  // related row on this page of results
  for (const p of properties) {
    if (p.type !== 'rollup') continue
    const cfg = p.config as PropertyConfig
    const relationId = cfg.relationPropertyId
    const targetId = cfg.targetPropertyId
    const fn = (cfg.function ?? 'count') as RollupFunction
    if (!relationId || !targetId) continue

    const targets = new Set<string>()
    for (const values of byRow.values()) {
      const v = values[relationId]
      if (Array.isArray(v)) v.forEach((x) => targets.add(x as string))
    }
    const [targetProp] = await db.select().from(pageDatabaseProperties).where(eq(pageDatabaseProperties.id, targetId))
    const targetCells = targets.size
      ? await db
          .select({ rowId: pageDatabaseCells.rowId, value: pageDatabaseCells.value })
          .from(pageDatabaseCells)
          .where(
            and(
              eq(pageDatabaseCells.propertyId, targetId),
              eq(pageDatabaseCells.workspaceId, workspaceId),
              inArray(pageDatabaseCells.rowId, [...targets]),
            ),
          )
      : []
    // archived related rows must not count
    const live = targets.size
      ? new Set(
          (
            await db
              .select({ id: pages.id })
              .from(pages)
              .where(and(inArray(pages.id, [...targets]), eq(pages.workspaceId, workspaceId), isNull(pages.archivedAt)))
          ).map((r) => r.id),
        )
      : new Set<string>()
    const valueOf = new Map(targetCells.map((c) => [c.rowId, c.value]))

    for (const values of byRow.values()) {
      const rel = Array.isArray(values[relationId]) ? (values[relationId] as string[]).filter((x) => live.has(x)) : []
      values[p.id] = targetProp ? computeRollup(fn, targetProp.type, rel.map((x) => valueOf.get(x))) : null
      if (targetProp?.type === 'relation' && fn === 'showOriginal') {
        for (const x of values[p.id] as string[]) related.add(x)
      }
    }
  }

  const relatedPages: Record<string, RelatedPage> = {}
  if (related.size) {
    const found = await db
      .select({ id: pages.id, title: pages.title, icon: pages.icon })
      .from(pages)
      .where(and(inArray(pages.id, [...related]), eq(pages.workspaceId, workspaceId), isNull(pages.archivedAt)))
    for (const f of found) relatedPages[f.id] = f
  }

  // a relation to an archived row reads as if the link were gone
  for (const p of properties) {
    if (p.type !== 'relation') continue
    for (const values of byRow.values()) {
      const v = values[p.id]
      if (Array.isArray(v)) {
        const kept = v.filter((x) => relatedPages[x as string])
        if (kept.length) values[p.id] = kept
        else delete values[p.id]
      }
    }
  }

  return { items: rows.map((r) => ({ ...r, properties: byRow.get(r.id)! })), relatedPages }
}

export async function queryDatabase(args: {
  workspaceId: string
  databaseId: string
  actorId: string
  input: QueryInput
}) {
  const { workspaceId, databaseId, input } = args
  const properties = await loadProperties(db, databaseId)
  const qprops: QueryProperty[] = properties.map((p) => ({
    id: p.id,
    name: p.name,
    type: p.type,
    config: p.config as PropertyConfig,
  }))

  let view: ViewRow | undefined
  if (input.viewId) {
    ;[view] = await db
      .select()
      .from(pageDatabaseViews)
      .where(and(eq(pageDatabaseViews.id, input.viewId), eq(pageDatabaseViews.databaseId, databaseId)))
    if (!view) throw errors.notFound('view', input.viewId)
  }
  const viewConfig = (view?.config ?? {}) as ViewConfig

  const filter: FilterNode | null | undefined = input.filter !== undefined ? input.filter : viewConfig.filter
  const sorts: Sort[] = input.sorts ?? viewConfig.sorts ?? []

  const where = [compileFilter(filter, qprops, args.actorId)]
  if (input.range) {
    const propertyId = input.range.propertyId ?? viewConfig.datePropertyId
    if (!propertyId) throw errors.badRequest('invalid_filter', 'range needs a date property')
    where.push(
      compileRange(
        {
          propertyId,
          endPropertyId: input.range.endPropertyId ?? viewConfig.endDatePropertyId ?? null,
          from: input.range.from,
          to: input.range.to,
        },
        qprops,
      ),
    )
  }
  if (input.search?.trim()) {
    const term = input.search.trim().replace(/[\\%_]/g, (m) => `\\${m}`)
    where.push(raw`p.title ILIKE ${`%${term}%`} ESCAPE '\\'`)
  }

  const { joins, order } = compileSorts(sorts, qprops)
  const offset = decodeOffset(input.cursor)
  const { rows, total } = await selectRows({
    workspaceId,
    databaseId,
    where,
    joins,
    order,
    limit: input.limit,
    offset,
  })
  const { items, relatedPages } = await hydrateRows(workspaceId, properties, rows)
  const nextOffset = offset + items.length
  return { items, nextCursor: nextOffset < total ? encodeOffset(nextOffset) : null, total, relatedPages }
}

export async function getRow(workspaceId: string, databaseId: string, rowId: string) {
  const { rows } = await selectRows({
    workspaceId,
    databaseId,
    where: [raw`r.page_id = ${rowId}`],
    joins: [],
    order: [],
    limit: 1,
    offset: 0,
  })
  if (rows.length === 0) throw errors.notFound('row', rowId)
  const properties = await loadProperties(db, databaseId)
  const { items, relatedPages } = await hydrateRows(workspaceId, properties, rows)
  return { ...items[0]!, relatedPages }
}

export async function createRow(args: {
  workspaceId: string
  actorId: string
  databaseId: string
  hostPageId: string
  title?: string
  icon?: unknown
  values: Record<string, unknown>
  beforeId?: string
  afterId?: string
  /** runs inside the transaction after the write — the automation hook */
  afterWrite?: (tx: Tx, event: { rowId: string; created: boolean; changed: string[] }) => Promise<unknown>
}): Promise<PageRow> {
  const { workspaceId, actorId, databaseId, hostPageId } = args
  if ((await depthOf(workspaceId, hostPageId)) >= PAGE_MAX_DEPTH) {
    throw errors.conflict('page_max_depth', `Pages nest at most ${PAGE_MAX_DEPTH} deep`)
  }
  const properties = await loadProperties(db, databaseId)
  const position = await positionForSibling(workspaceId, hostPageId, { beforeId: args.beforeId, afterId: args.afterId })

  return db.transaction(async (tx) => {
    const [page] = await tx
      .insert(pages)
      .values({
        workspaceId,
        parentId: hostPageId,
        position,
        title: args.title ?? '',
        icon: args.icon ?? null,
        createdBy: actorId,
        lastEditedBy: actorId,
      })
      .returning()
    if (!page) throw errors.internal('page insert failed')
    await tx.insert(pageDatabaseRows).values({ pageId: page.id, workspaceId, databaseId })
    const changed = await writeCells(tx, { workspaceId, databaseId, rowId: page.id, properties, values: args.values })
    await args.afterWrite?.(tx, { rowId: page.id, created: true, changed })
    return page
  })
}

export async function patchRow(args: {
  workspaceId: string
  actorId: string
  databaseId: string
  rowId: string
  title?: string
  icon?: unknown
  values?: Record<string, unknown>
  afterWrite?: (tx: Tx, event: { rowId: string; created: boolean; changed: string[] }) => Promise<unknown>
}): Promise<PageRow> {
  const { workspaceId, databaseId, rowId } = args
  const [member] = await db
    .select({ pageId: pageDatabaseRows.pageId })
    .from(pageDatabaseRows)
    .where(and(eq(pageDatabaseRows.pageId, rowId), eq(pageDatabaseRows.databaseId, databaseId)))
  if (!member) throw errors.notFound('row', rowId)
  await loadPage(workspaceId, rowId)
  const properties = await loadProperties(db, databaseId)

  return db.transaction(async (tx) => {
    const [prev] = await tx.select({ title: pages.title }).from(pages).where(eq(pages.id, rowId))
    const changed = args.values
      ? await writeCells(tx, { workspaceId, databaseId, rowId, properties, values: args.values })
      : []
    if (args.title !== undefined && args.title !== prev?.title) changed.push('title')
    // cell edits touch the row page too: updatedAt/lastEditedBy drive the
    // "last edited" filters and sorts
    const [page] = await tx
      .update(pages)
      .set({
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.icon !== undefined ? { icon: args.icon ?? null } : {}),
        ...(args.title !== undefined || args.icon !== undefined ? { version: raw`${pages.version} + 1` } : {}),
        lastEditedBy: args.actorId,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(pages.id, rowId), eq(pages.workspaceId, workspaceId)))
      .returning()
    if (!page) throw errors.notFound('row', rowId)
    if (changed.length) await args.afterWrite?.(tx, { rowId, created: false, changed })
    return page
  })
}

// ── template support ────────────────────────────────────────────────────────

/**
 * Write a planned database (from renderTemplate) inside the instantiation
 * transaction. Rollups are validated structurally by the renderer, which
 * resolved every reference against the same template.
 */
export async function insertPlannedDatabase(
  tx: Tx,
  args: { workspaceId: string; actorId: string; hostPageId: string; plan: PlannedDatabase },
): Promise<void> {
  const { workspaceId, plan } = args
  await tx.insert(pageDatabases).values({
    id: plan.id,
    workspaceId,
    pageId: args.hostPageId,
    inline: plan.inline,
    createdBy: args.actorId,
  })
  if (plan.properties.length) {
    await tx.insert(pageDatabaseProperties).values(
      plan.properties.map((p) => ({
        id: p.id,
        workspaceId,
        databaseId: plan.id,
        name: p.name,
        type: p.type,
        config: withOptionIds(p.type, p.config as PropertyConfig),
        position: p.position,
      })),
    )
  }
  await tx.insert(pageDatabaseViews).values(
    plan.views.map((v) => ({
      id: v.id,
      workspaceId,
      databaseId: plan.id,
      name: v.name,
      type: v.type,
      config: v.config,
      position: v.position,
    })),
  )
}

function withOptionIds(type: string, config: PropertyConfig): PropertyConfig {
  if (!['select', 'multiSelect', 'status'].includes(type)) return config
  const source = config.options ?? (type === 'status' ? DEFAULT_STATUS_OPTIONS : [])
  return { ...config, options: source.map((o) => ({ ...o, id: o.id ?? mintOptionId(), color: o.color ?? 'default' })) }
}

/**
 * Template row cells. Invalid values (an option removed from the template, a
 * relation to a row outside the template) are skipped, not fatal — a template
 * that half-applies its sample data is better than one that cannot be used.
 */
export async function insertPlannedCells(
  tx: Tx,
  args: {
    workspaceId: string
    databaseId: string
    rowId: string
    properties: PlannedDatabase['properties']
    values: Record<string, unknown>
    liveRowIds: Set<string>
  },
): Promise<void> {
  const byId = new Map(args.properties.map((p) => [p.id, p]))
  for (const [propertyId, raw] of Object.entries(args.values)) {
    const prop = byId.get(propertyId)
    if (!prop || COMPUTED_TYPES.has(prop.type)) continue
    let value = raw
    if (prop.type === 'relation' && Array.isArray(raw)) value = raw.filter((x) => args.liveRowIds.has(x as string))
    let cell: CellProjection | null
    try {
      cell = normalizeCell(
        { id: prop.id, type: prop.type, config: withOptionIds(prop.type, prop.config as PropertyConfig) },
        value,
      )
    } catch {
      continue
    }
    await upsertCell(tx, { workspaceId: args.workspaceId, databaseId: args.databaseId, rowId: args.rowId, propertyId }, cell)
  }
}

/** Hard delete of pages: drop database rows, cells and any databases they host. */
export async function purgeDatabaseData(tx: Tx, pageIds: string[]): Promise<void> {
  if (pageIds.length === 0) return
  const hosted = await tx
    .select({ id: pageDatabases.id })
    .from(pageDatabases)
    .where(inArray(pageDatabases.pageId, pageIds))
  const dbIds = hosted.map((h) => h.id)
  await tx.delete(pageDatabaseCells).where(inArray(pageDatabaseCells.rowId, pageIds))
  await tx.delete(pageDatabaseRows).where(inArray(pageDatabaseRows.pageId, pageIds))
  if (dbIds.length) {
    await tx.delete(pageDatabaseCells).where(inArray(pageDatabaseCells.databaseId, dbIds))
    await tx.delete(pageDatabaseRows).where(inArray(pageDatabaseRows.databaseId, dbIds))
    await tx.delete(pageDatabaseViews).where(inArray(pageDatabaseViews.databaseId, dbIds))
    await tx.delete(pageDatabaseAutomations).where(inArray(pageDatabaseAutomations.databaseId, dbIds))
    await tx.delete(pageDatabaseProperties).where(inArray(pageDatabaseProperties.databaseId, dbIds))
    await tx.delete(pageDatabases).where(inArray(pageDatabases.id, dbIds))
  }
}

