import { type SQL, sql as raw } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { errors } from '../../lib/errors.js'
import { rowsOf } from '../pages/service.js'
import { dateToTimestamp } from './cells.js'
import type { FilterCondition, FilterNode, PropertyConfig, RollupFunction, Sort } from './schemas.js'

/**
 * Database queries: a view's filter tree and sorts compiled to one SQL
 * statement over rows ⋈ pages, with cell predicates as correlated EXISTS
 * subqueries against the typed projection columns (see cells.ts).
 *
 * Semantics follow Notion: a negative operator (notEquals, notContains,
 * notIn) also matches rows with no value, and an unchecked checkbox equals a
 * row that never set it.
 *
 * Rollups are computed after the page of rows is loaded and are display-only:
 * filtering or sorting on one is a 400 rather than a silent full scan.
 */

export interface QueryProperty {
  id: string
  name: string
  type: string
  config: PropertyConfig
}

export const PSEUDO_PROPERTIES = ['title', 'createdAt', 'updatedAt'] as const
const MAX_CONDITIONS = 50
const MAX_DEPTH = 4

function badFilter(message: string, details?: Record<string, unknown>): never {
  throw errors.badRequest('invalid_filter', message, details)
}

interface CompileCtx {
  props: Map<string, QueryProperty>
  actorId: string
  count: number
}

/** `p` = the row's page, `r` = page_database_rows. */
const cellExists = (propertyId: string, pred: SQL): SQL =>
  raw`EXISTS (SELECT 1 FROM ibrahim.page_database_cells c WHERE c.row_id = r.page_id AND c.property_id = ${propertyId} AND ${pred})`
const cellMissing = (propertyId: string, pred: SQL): SQL => raw`NOT ${cellExists(propertyId, pred)}`

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`)

function textPredicate(col: SQL, op: string, value: unknown): SQL {
  if (typeof value !== 'string') badFilter(`"${op}" needs a string value`)
  const v = escapeLike(value)
  switch (op) {
    case 'equals':
    case 'notEquals':
      return raw`lower(${col}) = lower(${value})`
    case 'contains':
    case 'notContains':
      return raw`${col} ILIKE ${`%${v}%`} ESCAPE '\\'`
    case 'startsWith':
      return raw`${col} ILIKE ${`${v}%`} ESCAPE '\\'`
    case 'endsWith':
      return raw`${col} ILIKE ${`%${v}`} ESCAPE '\\'`
    default:
      return badFilter(`operator "${op}" does not apply to text`)
  }
}

function dayStart(value: unknown, op: string): Date {
  if (typeof value !== 'string') badFilter(`"${op}" needs an ISO date value`)
  const ms = Date.parse(dateToTimestamp(value.slice(0, 10)))
  if (Number.isNaN(ms)) badFilter(`"${op}" needs an ISO date value`)
  return new Date(ms)
}

function datePredicate(col: SQL, op: string, value: unknown): SQL {
  const DAY = 86_400_000
  switch (op) {
    case 'equals': {
      const d = dayStart(value, op)
      return raw`(${col} >= ${d.toISOString()} AND ${col} < ${new Date(d.getTime() + DAY).toISOString()})`
    }
    case 'before':
      return raw`${col} < ${dayStart(value, op).toISOString()}`
    case 'onOrBefore':
      return raw`${col} < ${new Date(dayStart(value, op).getTime() + DAY).toISOString()}`
    case 'after':
      return raw`${col} >= ${new Date(dayStart(value, op).getTime() + DAY).toISOString()}`
    case 'onOrAfter':
      return raw`${col} >= ${dayStart(value, op).toISOString()}`
    case 'withinPastDays':
    case 'withinNextDays': {
      const n = Number(value)
      if (!Number.isFinite(n) || n < 0 || n > 36_500) badFilter(`"${op}" needs a day count`)
      return op === 'withinPastDays'
        ? raw`(${col} >= now() - make_interval(days => ${Math.floor(n)}) AND ${col} <= now())`
        : raw`(${col} >= now() AND ${col} <= now() + make_interval(days => ${Math.floor(n)}))`
    }
    default:
      return badFilter(`operator "${op}" does not apply to dates`)
  }
}

const NUMBER_OPS: Record<string, string> = {
  equals: '=',
  greaterThan: '>',
  greaterThanOrEqual: '>=',
  lessThan: '<',
  lessThanOrEqual: '<=',
}

function compileCondition(cond: FilterCondition, ctx: CompileCtx): SQL {
  const { property, operator: op, value } = cond

  // ── pseudo-properties on the page row itself ────────────────────────────
  if (property === 'title') {
    if (op === 'isEmpty') return raw`p.title = ''`
    if (op === 'isNotEmpty') return raw`p.title <> ''`
    const pred = textPredicate(raw`p.title`, op, value)
    return op === 'notEquals' || op === 'notContains' ? raw`NOT ${pred}` : pred
  }
  if (property === 'createdAt' || property === 'updatedAt') {
    const col = property === 'createdAt' ? raw`p.created_at` : raw`p.updated_at`
    if (op === 'isEmpty') return raw`FALSE`
    if (op === 'isNotEmpty') return raw`TRUE`
    return datePredicate(col, op, value)
  }

  const prop = ctx.props.get(property)
  if (!prop) badFilter(`unknown property "${property}"`, { property })
  if (prop.type === 'rollup') badFilter('rollup properties cannot be filtered', { property })

  if (op === 'isEmpty') return cellMissing(prop.id, raw`TRUE`)
  if (op === 'isNotEmpty') return cellExists(prop.id, raw`TRUE`)

  switch (prop.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone': {
      const pred = textPredicate(raw`c.text_value`, op, value)
      return op === 'notEquals' || op === 'notContains' ? cellMissing(prop.id, pred) : cellExists(prop.id, pred)
    }
    case 'number': {
      const n = Number(value)
      if (typeof value !== 'number' && (typeof value !== 'string' || !Number.isFinite(n))) {
        badFilter(`"${op}" needs a number`)
      }
      if (op === 'notEquals') return cellMissing(prop.id, raw`c.number_value = ${n}`)
      const sqlOp = NUMBER_OPS[op]
      if (!sqlOp) badFilter(`operator "${op}" does not apply to numbers`)
      return cellExists(prop.id, raw`c.number_value ${raw.raw(sqlOp)} ${n}`)
    }
    case 'select':
    case 'status': {
      if (op === 'in' || op === 'notIn') {
        if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string')) {
          badFilter(`"${op}" needs a non-empty array of option ids`)
        }
        const pred = raw`c.text_value IN (${raw.join(
          (value as string[]).map((v) => raw`${v}`),
          raw`, `,
        )})`
        return op === 'in' ? cellExists(prop.id, pred) : cellMissing(prop.id, pred)
      }
      if (typeof value !== 'string') badFilter(`"${op}" needs an option id`)
      if (op === 'equals') return cellExists(prop.id, raw`c.text_value = ${value}`)
      if (op === 'notEquals') return cellMissing(prop.id, raw`c.text_value = ${value}`)
      return badFilter(`operator "${op}" does not apply to ${prop.type}`)
    }
    case 'multiSelect':
    case 'person':
    case 'relation': {
      if (typeof value !== 'string') badFilter(`"${op}" needs an id`)
      const id = prop.type === 'person' && value === '@me' ? ctx.actorId : value
      const pred = raw`c.value @> ${JSON.stringify([id])}::jsonb`
      if (op === 'contains') return cellExists(prop.id, pred)
      if (op === 'notContains') return cellMissing(prop.id, pred)
      return badFilter(`operator "${op}" does not apply to ${prop.type}`)
    }
    case 'date':
      return cellExists(prop.id, datePredicate(raw`c.date_value`, op, value))
    case 'checkbox': {
      if (op !== 'equals' && op !== 'notEquals') badFilter(`operator "${op}" does not apply to checkboxes`)
      if (typeof value !== 'boolean') badFilter('checkbox filters need a boolean')
      const want = op === 'equals' ? value : !value
      return want ? cellExists(prop.id, raw`c.bool_value = TRUE`) : cellMissing(prop.id, raw`c.bool_value = TRUE`)
    }
    default:
      return badFilter(`properties of type "${prop.type}" cannot be filtered`)
  }
}

function compileNode(node: FilterNode, ctx: CompileCtx, depth: number): SQL {
  if (depth > MAX_DEPTH) badFilter(`filters nest at most ${MAX_DEPTH} deep`)
  if ('and' in node || 'or' in node) {
    const children = 'and' in node ? node.and : node.or
    if (children.length === 0) return raw`TRUE`
    const parts = children.map((c) => compileNode(c, ctx, depth + 1))
    return raw`(${raw.join(parts, 'and' in node ? raw` AND ` : raw` OR `)})`
  }
  ctx.count += 1
  if (ctx.count > MAX_CONDITIONS) badFilter(`at most ${MAX_CONDITIONS} filter conditions`)
  return compileCondition(node, ctx)
}

export function compileFilter(filter: FilterNode | null | undefined, props: QueryProperty[], actorId: string): SQL {
  if (!filter) return raw`TRUE`
  return compileNode(filter, { props: new Map(props.map((p) => [p.id, p])), actorId, count: 0 }, 1)
}

/** ORDER BY terms plus the LEFT JOINs they need. */
export function compileSorts(sorts: Sort[], props: QueryProperty[]): { joins: SQL[]; order: SQL[] } {
  const byId = new Map(props.map((p) => [p.id, p]))
  const joins: SQL[] = []
  const order: SQL[] = []
  for (const [i, s] of sorts.entries()) {
    const dir = s.direction === 'desc' ? raw`DESC` : raw`ASC`
    if (s.property === 'title') {
      order.push(raw`lower(p.title) ${dir}`)
      continue
    }
    if (s.property === 'createdAt' || s.property === 'updatedAt') {
      order.push(raw`${s.property === 'createdAt' ? raw`p.created_at` : raw`p.updated_at`} ${dir}`)
      continue
    }
    const prop = byId.get(s.property)
    if (!prop) badFilter(`unknown sort property "${s.property}"`, { property: s.property })
    if (prop.type === 'rollup') badFilter('rollup properties cannot be sorted', { property: s.property })

    const alias = raw.raw(`s${i}`)
    joins.push(
      raw`LEFT JOIN ibrahim.page_database_cells ${alias} ON ${alias}.row_id = r.page_id AND ${alias}.property_id = ${prop.id}`,
    )
    let expr: SQL
    switch (prop.type) {
      case 'number':
        expr = raw`${alias}.number_value`
        break
      case 'date':
        expr = raw`${alias}.date_value`
        break
      case 'checkbox':
        expr = raw`COALESCE(${alias}.bool_value, FALSE)`
        break
      case 'select':
      case 'status': {
        // option order, not alphabetical — "Todo, Doing, Done" must sort as declared
        const options = prop.config.options ?? []
        expr = options.length
          ? raw`CASE ${alias}.text_value ${raw.join(
              options.map((o, idx) => raw`WHEN ${o.id} THEN ${idx}::int`),
              raw` `,
            )} END`
          : raw`${alias}.text_value`
        break
      }
      default:
        expr = raw`lower(${alias}.text_value)`
    }
    order.push(raw`${expr} ${dir} NULLS LAST`)
  }
  return { joins, order }
}

export interface RangeWindow {
  propertyId: string
  endPropertyId?: string | null
  from: string
  to: string
}

/** Rows whose [start, end] overlaps the window — calendar and timeline fetches. */
export function compileRange(range: RangeWindow, props: QueryProperty[]): SQL {
  const byId = new Map(props.map((p) => [p.id, p]))
  const prop = byId.get(range.propertyId)
  if (!prop || prop.type !== 'date') badFilter('range needs a date property', { property: range.propertyId })
  const from = dateToTimestamp(range.from)
  // a date-only `to` includes that whole day
  const to = /^\d{4}-\d{2}-\d{2}$/.test(range.to)
    ? new Date(Date.parse(`${range.to}T00:00:00Z`) + 86_400_000 - 1).toISOString()
    : range.to
  let end: SQL = raw`c.date_end_value`
  if (range.endPropertyId) {
    const endProp = byId.get(range.endPropertyId)
    if (!endProp || endProp.type !== 'date') badFilter('range end needs a date property')
    end = raw`COALESCE((SELECT e.date_value FROM ibrahim.page_database_cells e WHERE e.row_id = c.row_id AND e.property_id = ${endProp.id}), c.date_end_value)`
  }
  return cellExists(prop.id, raw`c.date_value <= ${to} AND COALESCE(${end}, c.date_value) >= ${from}`)
}

export interface RowRecord {
  id: string
  title: string
  icon: unknown
  position: string
  createdAt: string
  updatedAt: string
  createdBy: string | null
  lastEditedBy: string | null
  [k: string]: unknown
}

export interface RowQuery {
  workspaceId: string
  databaseId: string
  where: SQL[]
  joins: SQL[]
  order: SQL[]
  limit: number
  offset: number
}

export async function selectRows(q: RowQuery): Promise<{ rows: RowRecord[]; total: number }> {
  const where = raw.join(
    [raw`r.database_id = ${q.databaseId}`, raw`p.workspace_id = ${q.workspaceId}`, raw`p.archived_at IS NULL`, ...q.where],
    raw` AND `,
  )
  const order = raw.join([...q.order, raw`p.position ASC`, raw`p.id ASC`], raw`, `)
  const joins = q.joins.length ? raw.join(q.joins, raw` `) : raw``

  const rows = rowsOf<RowRecord>(
    await db.execute(raw`
      SELECT p.id, p.title, p.icon, p.position,
             p.created_at AS "createdAt", p.updated_at AS "updatedAt",
             p.created_by AS "createdBy", p.last_edited_by AS "lastEditedBy"
      FROM ibrahim.page_database_rows r
      JOIN ibrahim.pages p ON p.id = r.page_id
      ${joins}
      WHERE ${where}
      ORDER BY ${order}
      LIMIT ${q.limit} OFFSET ${q.offset}
    `),
  )
  const counted = rowsOf<{ n: number }>(
    await db.execute(raw`
      SELECT count(*)::int AS n
      FROM ibrahim.page_database_rows r
      JOIN ibrahim.pages p ON p.id = r.page_id
      WHERE ${where}
    `),
  )
  return { rows: rows.map(normalizeTimestamps), total: counted[0]?.n ?? 0 }
}

/** postgres-js returns Date objects from raw selects; the API speaks ISO strings. */
function normalizeTimestamps(r: RowRecord): RowRecord {
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string))
  return { ...r, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt) }
}

export const encodeOffset = (offset: number): string => Buffer.from(JSON.stringify({ o: offset })).toString('base64url')

export function decodeOffset(cursor: string | undefined): number {
  if (!cursor) return 0
  try {
    const o = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).o
    return Number.isInteger(o) && o >= 0 ? o : 0
  } catch {
    throw errors.badRequest('invalid_cursor', 'Malformed cursor')
  }
}

// ── rollups ─────────────────────────────────────────────────────────────────

/**
 * Aggregate the target property's values across related rows. `values` holds
 * one entry per related row (undefined = that row has no value).
 */
export function computeRollup(fn: RollupFunction, targetType: string, values: unknown[]): unknown {
  const present = values.filter((v) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0))
  const nums = present.filter((v): v is number => typeof v === 'number')
  const dates = present
    .map((v) => (v && typeof v === 'object' && 'start' in v ? (v as { start: string }).start : null))
    .filter((v): v is string => typeof v === 'string')
    .sort((a, b) => Date.parse(dateToTimestamp(a)) - Date.parse(dateToTimestamp(b)))

  switch (fn) {
    case 'count':
      return values.length
    case 'countValues':
      return present.reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 1), 0)
    case 'countEmpty':
      return values.length - present.length
    case 'countNotEmpty':
      return present.length
    case 'sum':
      return nums.reduce((a, b) => a + b, 0)
    case 'average':
      return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null
    case 'min':
      return nums.length ? Math.min(...nums) : null
    case 'max':
      return nums.length ? Math.max(...nums) : null
    case 'earliest':
      return dates[0] ?? null
    case 'latest':
      return dates.at(-1) ?? null
    case 'percentChecked':
      if (targetType !== 'checkbox') return null
      return values.length ? values.filter((v) => v === true).length / values.length : null
    case 'showOriginal':
      return present.flatMap((v) => (Array.isArray(v) ? v : [v]))
    default:
      return null
  }
}
