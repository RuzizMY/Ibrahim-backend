import { and, eq, inArray, sql as raw } from 'drizzle-orm'
import { db } from '../../db/index.js'
import {
  blocks,
  pageDatabaseAutomations,
  pageDatabaseCells,
  pageDatabaseRows,
  pageDatabaseViews,
  pages,
} from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { PAGE_MAX_DEPTH, type PageRow, type Tx, buildTree, depthOf, docPlainText, liveBlocks, positionForSibling, rowsOf } from '../pages/service.js'
import { COMPUTED_TYPES } from './cells.js'
import { type QueryProperty, compileFilter } from './query.js'
import {
  type AutomationTrigger,
  type DatabaseAction,
  type DynamicValue,
  type FilterNode,
  MAX_ACTION_ROWS,
  type Mutation,
  type PropertyConfig,
  type ViewConfig,
  dynamicValueSchema,
} from './schemas.js'
import { type PropertyRow, loadProperties, upsertCell, writeCells } from './service.js'

/**
 * Database actions and automations — one mutation engine behind the bulk
 * action bar, row quick actions, button blocks and automation rules.
 *
 * A mutation names a property and an op (set/clear/add/remove/toggle/
 * increment); its value may be dynamic (`me`, `creator`, `today±N`, `now`),
 * resolved per row at run time. Every write goes through `writeCells`, so the
 * same validation (options exist, relations stay in-workspace) applies no
 * matter which surface triggered it.
 */

export interface ActionContext {
  workspaceId: string
  databaseId: string
  actorId: string
  /** IANA zone for `today`; UTC when absent */
  timezone?: string | null
}

/** A row write the automation engine reacts to. */
export interface RowEvent {
  rowId: string
  created: boolean
  changed: string[]
}

function badMutation(propertyId: string, reason: string): never {
  throw errors.badRequest('invalid_mutation', `Invalid action for ${propertyId}: ${reason}`, { propertyId, reason })
}

// ── dynamic values ──────────────────────────────────────────────────────────

/** YYYY-MM-DD of "today + offset" in the given zone. */
export function todayIn(timezone: string | null | undefined, offsetDays = 0, now = new Date()): string {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now)
  } catch {
    throw errors.badRequest('invalid_timezone', `Unknown timezone "${timezone}"`)
  }
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value)
  // date arithmetic on the calendar date itself, so DST never shifts the day
  const d = new Date(Date.UTC(get('year'), get('month') - 1, get('day') + offsetDays))
  return d.toISOString().slice(0, 10)
}

const isDynamic = (v: unknown): v is DynamicValue => dynamicValueSchema.safeParse(v).success

interface RowFacts {
  createdBy: string | null
}

function resolveDynamic(prop: PropertyRow, v: DynamicValue, ctx: ActionContext, row: RowFacts): unknown {
  switch (v.$) {
    case 'me':
    case 'creator': {
      const who = v.$ === 'me' ? ctx.actorId : row.createdBy
      if (prop.type !== 'person') badMutation(prop.id, `"${v.$}" only applies to person properties`)
      return who ? [who] : null
    }
    case 'today':
      if (prop.type !== 'date') badMutation(prop.id, '"today" only applies to date properties')
      return { start: todayIn(ctx.timezone, v.offsetDays ?? 0) }
    case 'now':
      if (prop.type !== 'date') badMutation(prop.id, '"now" only applies to date properties')
      return { start: new Date(Date.now() + (v.offsetDays ?? 0) * 86_400_000).toISOString() }
  }
}

const LIST_TYPES = new Set(['multiSelect', 'person', 'relation'])

/** Ids for add/remove: one id, an array, or a dynamic person. */
function idsOf(prop: PropertyRow, value: unknown, ctx: ActionContext, row: RowFacts): string[] {
  if (isDynamic(value)) {
    const resolved = resolveDynamic(prop, value, ctx, row)
    return Array.isArray(resolved) ? (resolved as string[]) : []
  }
  if (typeof value === 'string') return [value]
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value as string[]
  return badMutation(prop.id, 'add/remove need an id, an id array or a dynamic person')
}

/** Structural checks that need no row — run when an automation is saved, and before any write. */
export function checkMutations(properties: PropertyRow[], mutations: Mutation[]): void {
  const byId = new Map(properties.map((p) => [p.id, p]))
  for (const m of mutations) {
    if (m.propertyId === 'title') {
      if (m.op !== 'set' && m.op !== 'clear') badMutation('title', `op "${m.op}" does not apply to the title`)
      if (m.op === 'set' && typeof m.value !== 'string') badMutation('title', 'title needs a string')
      continue
    }
    const prop = byId.get(m.propertyId)
    if (!prop) badMutation(m.propertyId, 'unknown property')
    if (COMPUTED_TYPES.has(prop.type)) badMutation(prop.id, `${prop.type} properties are read-only`)
    if ((m.op === 'add' || m.op === 'remove') && !LIST_TYPES.has(prop.type)) {
      badMutation(prop.id, `"${m.op}" only applies to multi-select, person and relation properties`)
    }
    if (m.op === 'toggle' && prop.type !== 'checkbox') badMutation(prop.id, '"toggle" only applies to checkboxes')
    if (m.op === 'increment') {
      if (prop.type !== 'number') badMutation(prop.id, '"increment" only applies to numbers')
      if (m.value !== undefined && (typeof m.value !== 'number' || !Number.isFinite(m.value))) {
        badMutation(prop.id, 'increment step must be a number')
      }
    }
    if (m.op === 'set' && m.value === undefined) badMutation(prop.id, '"set" needs a value (use "clear" to empty)')
  }
}

/** The raw cell value one mutation produces for one row (null clears). */
function applyMutation(prop: PropertyRow, current: unknown, m: Mutation, ctx: ActionContext, row: RowFacts): unknown {
  switch (m.op) {
    case 'clear':
      return null
    case 'set':
      return isDynamic(m.value) ? resolveDynamic(prop, m.value, ctx, row) : m.value
    case 'add':
    case 'remove': {
      const have = Array.isArray(current) ? (current as string[]) : []
      const ids = idsOf(prop, m.value, ctx, row)
      return m.op === 'add' ? [...new Set([...have, ...ids])] : have.filter((x) => !ids.includes(x))
    }
    case 'toggle':
      return current !== true
    case 'increment': {
      const step = typeof m.value === 'number' ? m.value : 1
      return (typeof current === 'number' ? current : 0) + step
    }
    default:
      return badMutation(prop.id, `unknown op "${String(m.op)}"`)
  }
}

// ── the write path ──────────────────────────────────────────────────────────

/**
 * Apply mutations to rows. Returns one event per row with the properties that
 * really changed (title counts as `title`). Does not run automations — callers
 * decide, so automation writes cannot recurse.
 */
export async function mutateRows(
  tx: Tx,
  ctx: ActionContext,
  properties: PropertyRow[],
  rowIds: string[],
  mutations: Mutation[],
): Promise<RowEvent[]> {
  if (rowIds.length === 0 || mutations.length === 0) return []
  checkMutations(properties, mutations)
  const byId = new Map(properties.map((p) => [p.id, p]))
  const propIds = mutations.map((m) => m.propertyId).filter((id) => id !== 'title')

  const facts = new Map(
    (
      await tx
        .select({ id: pages.id, createdBy: pages.createdBy, title: pages.title })
        .from(pages)
        .where(and(inArray(pages.id, rowIds), eq(pages.workspaceId, ctx.workspaceId)))
    ).map((r) => [r.id, r]),
  )
  const current = new Map<string, Record<string, unknown>>(rowIds.map((id) => [id, {}]))
  if (propIds.length) {
    const cells = await tx
      .select({ rowId: pageDatabaseCells.rowId, propertyId: pageDatabaseCells.propertyId, value: pageDatabaseCells.value })
      .from(pageDatabaseCells)
      .where(and(inArray(pageDatabaseCells.rowId, rowIds), inArray(pageDatabaseCells.propertyId, propIds)))
    for (const c of cells) current.get(c.rowId)![c.propertyId] = c.value
  }

  const events: RowEvent[] = []
  for (const rowId of rowIds) {
    const row = facts.get(rowId)
    if (!row) continue
    const values: Record<string, unknown> = {}
    let title: string | undefined
    for (const m of mutations) {
      if (m.propertyId === 'title') {
        title = m.op === 'clear' ? '' : (m.value as string)
        continue
      }
      const prop = byId.get(m.propertyId)!
      // later mutations on the same property see earlier ones (add then remove)
      const before = m.propertyId in values ? values[m.propertyId] : current.get(rowId)![m.propertyId]
      values[m.propertyId] = applyMutation(prop, before, m, ctx, row)
    }
    const changed = await writeCells(tx, {
      workspaceId: ctx.workspaceId,
      databaseId: ctx.databaseId,
      rowId,
      properties,
      values,
    })
    const titleChanged = title !== undefined && title !== row.title
    if (titleChanged) changed.push('title')
    // a no-op (assign someone already assigned) must not bump "last edited"
    if (changed.length > 0) {
      await tx
        .update(pages)
        .set({
          ...(titleChanged ? { title, version: raw`${pages.version} + 1` } : {}),
          lastEditedBy: ctx.actorId,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(pages.id, rowId))
    }
    events.push({ rowId, created: false, changed })
  }
  return events
}

// ── automations ─────────────────────────────────────────────────────────────

export type AutomationRow = typeof pageDatabaseAutomations.$inferSelect

export const serializeAutomation = (a: AutomationRow) => ({
  id: a.id,
  name: a.name,
  enabled: a.enabled,
  trigger: a.trigger,
  condition: a.condition ?? null,
  actions: a.actions,
  timezone: a.timezone,
  runCount: a.runCount,
  lastRunAt: a.lastRunAt,
  lastError: a.lastError,
  createdBy: a.createdBy,
  createdAt: a.createdAt,
  updatedAt: a.updatedAt,
})

/** Save-time validation: the trigger, condition and actions must fit the schema. */
export function checkAutomation(
  properties: PropertyRow[],
  input: { trigger: AutomationTrigger; condition: FilterNode | null; actions: Mutation[]; timezone?: string | null },
  actorId: string,
): void {
  if (input.trigger.type === 'propertyChanged') {
    const id = input.trigger.propertyId
    if (id !== 'title' && !properties.some((p) => p.id === id)) {
      throw errors.badRequest('invalid_trigger', `Unknown trigger property ${id}`)
    }
  }
  // compiling is the validation — the same errors a query would raise
  compileFilter(input.condition, toQueryProps(properties), actorId)
  checkMutations(properties, input.actions)
  if (input.timezone) todayIn(input.timezone)
}

const toQueryProps = (properties: PropertyRow[]): QueryProperty[] =>
  properties.map((p) => ({ id: p.id, name: p.name, type: p.type, config: p.config as PropertyConfig }))

function triggerMatches(trigger: AutomationTrigger, event: RowEvent, value: unknown): boolean {
  if (trigger.type === 'rowCreated') return event.created
  if (!event.changed.includes(trigger.propertyId)) return false
  if (trigger.to === undefined) return true
  if (Array.isArray(value)) return value.includes(trigger.to as never)
  if (value && typeof value === 'object' && trigger.to && typeof trigger.to === 'object') {
    return JSON.stringify(value) === JSON.stringify(trigger.to)
  }
  return value === trigger.to
}

async function rowMatches(tx: Tx, rowId: string, condition: FilterNode | null, props: QueryProperty[], actorId: string) {
  if (!condition) return true
  const where = compileFilter(condition, props, actorId)
  const hit = rowsOf(
    await tx.execute(raw`
      SELECT 1 FROM ibrahim.page_database_rows r JOIN ibrahim.pages p ON p.id = r.page_id
      WHERE r.page_id = ${rowId} AND ${where} LIMIT 1
    `),
  )
  return hit.length > 0
}

/**
 * Run the database's enabled automations for these row events, inside the
 * caller's transaction. One pass only: the automations' own changes are not
 * fed back in, which is what makes loops impossible.
 *
 * A rule that fails validation at run time (an option deleted since it was
 * saved, say) records `lastError` and is skipped; it never fails the user's
 * edit. Database errors still propagate — the transaction is already dead.
 */
export async function runAutomations(tx: Tx, ctx: ActionContext, events: RowEvent[]): Promise<number> {
  if (events.length === 0) return 0
  const rules = await tx
    .select()
    .from(pageDatabaseAutomations)
    .where(and(eq(pageDatabaseAutomations.databaseId, ctx.databaseId), eq(pageDatabaseAutomations.enabled, true)))
  if (rules.length === 0) return 0

  const properties = await loadProperties(tx, ctx.databaseId)
  const qprops = toQueryProps(properties)
  const watched = [
    ...new Set(
      rules.flatMap((r) => {
        const t = r.trigger as AutomationTrigger
        return t.type === 'propertyChanged' && t.propertyId !== 'title' ? [t.propertyId] : []
      }),
    ),
  ]
  const values = new Map<string, unknown>()
  if (watched.length) {
    const cells = await tx
      .select({ rowId: pageDatabaseCells.rowId, propertyId: pageDatabaseCells.propertyId, value: pageDatabaseCells.value })
      .from(pageDatabaseCells)
      .where(and(inArray(pageDatabaseCells.rowId, events.map((e) => e.rowId)), inArray(pageDatabaseCells.propertyId, watched)))
    for (const c of cells) values.set(`${c.rowId}:${c.propertyId}`, c.value)
  }

  let runs = 0
  for (const rule of rules) {
    const trigger = rule.trigger as AutomationTrigger
    const ruleCtx: ActionContext = { ...ctx, timezone: rule.timezone ?? ctx.timezone }
    let fired = 0
    let error: string | null = null
    for (const event of events) {
      const value = trigger.type === 'propertyChanged' ? values.get(`${event.rowId}:${trigger.propertyId}`) : undefined
      if (!triggerMatches(trigger, event, value)) continue
      try {
        if (!(await rowMatches(tx, event.rowId, rule.condition as FilterNode | null, qprops, ctx.actorId))) continue
        await mutateRows(tx, ruleCtx, properties, [event.rowId], rule.actions as Mutation[])
        fired += 1
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode
        if (!status || status >= 500) throw e
        error = (e as Error).message
      }
    }
    if (fired > 0 || error) {
      await tx
        .update(pageDatabaseAutomations)
        .set({
          runCount: raw`${pageDatabaseAutomations.runCount} + ${fired}`,
          ...(fired > 0 ? { lastRunAt: new Date().toISOString() } : {}),
          lastError: error,
        })
        .where(eq(pageDatabaseAutomations.id, rule.id))
    }
    runs += fired
  }
  return runs
}

// ── targets ─────────────────────────────────────────────────────────────────

/** Resolve an action target to live row ids of this database, capped at MAX_ACTION_ROWS. */
export async function resolveTarget(
  ctx: ActionContext,
  properties: PropertyRow[],
  target: { rowIds?: string[]; filter?: FilterNode | null; viewId?: string },
): Promise<string[]> {
  const where = [raw`r.database_id = ${ctx.databaseId}`, raw`p.workspace_id = ${ctx.workspaceId}`, raw`p.archived_at IS NULL`]
  if (target.rowIds) {
    if (target.rowIds.length === 0) return []
    where.push(raw`r.page_id IN (${raw.join(target.rowIds.map((id) => raw`${id}`), raw`, `)})`)
  }
  const qprops = toQueryProps(properties)
  if (target.viewId) {
    const [view] = await db
      .select()
      .from(pageDatabaseViews)
      .where(and(eq(pageDatabaseViews.id, target.viewId), eq(pageDatabaseViews.databaseId, ctx.databaseId)))
    if (!view) throw errors.notFound('view', target.viewId)
    where.push(compileFilter((view.config as ViewConfig).filter, qprops, ctx.actorId))
  }
  if (target.filter !== undefined) where.push(compileFilter(target.filter, qprops, ctx.actorId))

  const ids = rowsOf<{ id: string }>(
    await db.execute(raw`
      SELECT r.page_id AS id FROM ibrahim.page_database_rows r JOIN ibrahim.pages p ON p.id = r.page_id
      WHERE ${raw.join(where, raw` AND `)}
      ORDER BY p.position, p.id
      LIMIT ${MAX_ACTION_ROWS + 1}
    `),
  ).map((r) => r.id)
  if (ids.length > MAX_ACTION_ROWS) {
    throw errors.conflict('too_many_rows', `Actions apply to at most ${MAX_ACTION_ROWS} rows at once`)
  }
  return ids
}

// ── duplicate / archive ─────────────────────────────────────────────────────

async function duplicateRow(tx: Tx, ctx: ActionContext, source: PageRow): Promise<string> {
  const position = await positionForSibling(ctx.workspaceId, source.parentId, { afterId: source.id })
  const sourceBlocks = await liveBlocks(tx, source.id)
  const idMap = new Map(sourceBlocks.map((b) => [b.id, newId().replace(/-/g, '')]))
  const copied = sourceBlocks.map((b) => ({
    ...b,
    id: idMap.get(b.id)!,
    parentId: b.parentId ? (idMap.get(b.parentId) ?? null) : null,
  }))
  const doc = buildTree(copied)

  const [page] = await tx
    .insert(pages)
    .values({
      workspaceId: ctx.workspaceId,
      parentId: source.parentId,
      position,
      title: source.title,
      icon: source.icon,
      cover: source.cover,
      properties: source.properties,
      doc,
      docVersion: 1,
      plainText: docPlainText(doc),
      blockCount: copied.length,
      createdBy: ctx.actorId,
      lastEditedBy: ctx.actorId,
    })
    .returning()
  if (!page) throw errors.internal('page duplicate failed')
  if (copied.length) {
    await tx.insert(blocks).values(
      copied.map((b) => ({
        id: b.id,
        workspaceId: ctx.workspaceId,
        pageId: page.id,
        parentId: b.parentId,
        type: b.type,
        props: b.props,
        content: b.content,
        position: b.position,
        text: b.text,
        createdBy: ctx.actorId,
        updatedBy: ctx.actorId,
      })),
    )
  }
  await tx.insert(pageDatabaseRows).values({ pageId: page.id, workspaceId: ctx.workspaceId, databaseId: ctx.databaseId })
  const cells = await tx.select().from(pageDatabaseCells).where(eq(pageDatabaseCells.rowId, source.id))
  for (const c of cells) {
    await upsertCell(
      tx,
      { workspaceId: ctx.workspaceId, databaseId: ctx.databaseId, rowId: page.id, propertyId: c.propertyId },
      c,
    )
  }
  return page.id
}

async function archiveRows(tx: Tx, ctx: ActionContext, rowIds: string[]): Promise<void> {
  if (rowIds.length === 0) return
  // rows and everything nested under them, like DELETE /pages/:id
  await tx.execute(raw`
    WITH RECURSIVE sub AS (
      SELECT id FROM ibrahim.pages
        WHERE id IN (${raw.join(rowIds.map((id) => raw`${id}`), raw`, `)}) AND workspace_id = ${ctx.workspaceId}
      UNION ALL
      SELECT p.id FROM ibrahim.pages p JOIN sub ON p.parent_id = sub.id WHERE p.workspace_id = ${ctx.workspaceId}
    )
    UPDATE ibrahim.pages SET archived_at = now() WHERE id IN (SELECT id FROM sub) AND archived_at IS NULL
  `)
}

// ── entry point ─────────────────────────────────────────────────────────────

export type ActionResult =
  | { type: 'updateRows'; updated: number; rowIds: string[] }
  | { type: 'createRow'; rowId: string }
  | { type: 'duplicateRows'; created: string[] }
  | { type: 'archiveRows'; archived: number; rowIds: string[] }

export async function runAction(
  ctx: ActionContext & { hostPageId: string },
  action: DatabaseAction,
): Promise<ActionResult> {
  const properties = await loadProperties(db, ctx.databaseId)

  switch (action.type) {
    case 'updateRows': {
      checkMutations(properties, action.set)
      const rowIds = await resolveTarget(ctx, properties, action.target)
      const events = await db.transaction(async (tx) => {
        const evs = await mutateRows(tx, ctx, properties, rowIds, action.set)
        await runAutomations(tx, ctx, evs.filter((e) => e.changed.length > 0))
        return evs
      })
      const updated = events.filter((e) => e.changed.length > 0).map((e) => e.rowId)
      return { type: 'updateRows', updated: updated.length, rowIds: updated }
    }

    case 'createRow': {
      checkMutations(properties, action.set)
      if ((await depthOf(ctx.workspaceId, ctx.hostPageId)) >= PAGE_MAX_DEPTH) {
        throw errors.conflict('page_max_depth', `Pages nest at most ${PAGE_MAX_DEPTH} deep`)
      }
      const position = await positionForSibling(ctx.workspaceId, ctx.hostPageId, {})
      const rowId = await db.transaction(async (tx) => {
        const [page] = await tx
          .insert(pages)
          .values({
            workspaceId: ctx.workspaceId,
            parentId: ctx.hostPageId,
            position,
            title: action.title ?? '',
            createdBy: ctx.actorId,
            lastEditedBy: ctx.actorId,
          })
          .returning()
        if (!page) throw errors.internal('page insert failed')
        await tx.insert(pageDatabaseRows).values({ pageId: page.id, workspaceId: ctx.workspaceId, databaseId: ctx.databaseId })
        const [ev] = await mutateRows(tx, ctx, properties, [page.id], action.set)
        await runAutomations(tx, ctx, [{ rowId: page.id, created: true, changed: ev?.changed ?? [] }])
        return page.id
      })
      return { type: 'createRow', rowId }
    }

    case 'duplicateRows': {
      const rowIds = await resolveTarget(ctx, properties, action.target)
      const sources = rowIds.length
        ? await db.select().from(pages).where(and(inArray(pages.id, rowIds), eq(pages.workspaceId, ctx.workspaceId)))
        : []
      const byId = new Map(sources.map((s) => [s.id, s]))
      const created = await db.transaction(async (tx) => {
        const out: string[] = []
        const events: RowEvent[] = []
        for (const id of rowIds) {
          const copy = await duplicateRow(tx, ctx, byId.get(id)!)
          out.push(copy)
          const props = await tx
            .select({ propertyId: pageDatabaseCells.propertyId })
            .from(pageDatabaseCells)
            .where(eq(pageDatabaseCells.rowId, copy))
          events.push({ rowId: copy, created: true, changed: props.map((p) => p.propertyId) })
        }
        await runAutomations(tx, ctx, events)
        return out
      })
      return { type: 'duplicateRows', created }
    }

    case 'archiveRows': {
      const rowIds = await resolveTarget(ctx, properties, action.target)
      await db.transaction((tx) => archiveRows(tx, ctx, rowIds))
      return { type: 'archiveRows', archived: rowIds.length, rowIds }
    }
  }
}
