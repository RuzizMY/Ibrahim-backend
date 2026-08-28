/**
 * PLAN_10 — generic column filter + sort for `GET /support/cases`.
 *
 * The frontend's Discover pages (SQL / Mongo / ES) all drive one shared
 * `<FilterBar />` whose neutral condition shape is `{ column, op, value }`.
 * The case list now speaks the same shape, so support gets the same UX without
 * a fourth filter model.
 *
 * The safety is the allow-list below, not the caller: a column name that is not
 * a key of CASE_FILTER_FIELDS is refused, and every value goes through a drizzle
 * parameter — nothing is interpolated into SQL. `is` is restricted to the two
 * null forms, because none of these columns is boolean.
 */
import { and, eq, gt, gte, ilike, inArray, isNotNull, isNull, like, lt, lte, ne, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { supportCaseEvidence, supportCases, supportCustomers } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'

type FieldKind = 'string' | 'number' | 'date' | 'uuid'

interface FieldDef {
  column: AnyPgColumn
  kind: FieldKind
  /** offered as a sort key — a jsonb or free-text column need not be */
  sortable?: boolean
}

/** Every column a caller may filter or sort by. Nothing else is reachable. */
export const CASE_FILTER_FIELDS: Record<string, FieldDef> = {
  number: { column: supportCases.number, kind: 'number', sortable: true },
  title: { column: supportCases.title, kind: 'string', sortable: true },
  description: { column: supportCases.description, kind: 'string' },
  type: { column: supportCases.type, kind: 'string', sortable: true },
  status: { column: supportCases.status, kind: 'string', sortable: true },
  priority: { column: supportCases.priority, kind: 'string', sortable: true },
  severity: { column: supportCases.severity, kind: 'string', sortable: true },
  channel: { column: supportCases.channel, kind: 'string', sortable: true },
  customerId: { column: supportCases.customerId, kind: 'uuid' },
  contactId: { column: supportCases.contactId, kind: 'uuid' },
  applicationId: { column: supportCases.applicationId, kind: 'uuid' },
  serviceId: { column: supportCases.serviceId, kind: 'uuid' },
  assigneeId: { column: supportCases.assigneeId, kind: 'uuid' },
  slaPolicyId: { column: supportCases.slaPolicyId, kind: 'uuid' },
  createdBy: { column: supportCases.createdBy, kind: 'uuid' },
  resolutionSummary: { column: supportCases.resolutionSummary, kind: 'string' },
  firstResponseDueAt: { column: supportCases.firstResponseDueAt, kind: 'date', sortable: true },
  resolutionDueAt: { column: supportCases.resolutionDueAt, kind: 'date', sortable: true },
  firstResponseAt: { column: supportCases.firstResponseAt, kind: 'date', sortable: true },
  resolvedAt: { column: supportCases.resolvedAt, kind: 'date', sortable: true },
  closedAt: { column: supportCases.closedAt, kind: 'date', sortable: true },
  createdAt: { column: supportCases.createdAt, kind: 'date', sortable: true },
  updatedAt: { column: supportCases.updatedAt, kind: 'date', sortable: true },
}

export const CASE_SORT_FIELDS = Object.entries(CASE_FILTER_FIELDS)
  .filter(([, f]) => f.sortable)
  .map(([name]) => name)

export const caseFilterSchema = z.object({
  column: z.string().max(64),
  op: z.enum(['eq', 'neq', 'gt', 'lt', 'gte', 'lte', 'like', 'ilike', 'in', 'is']),
  value: z.string().max(500).default(''),
})

export type CaseFilter = z.infer<typeof caseFilterSchema>

/** `filters` arrives as a JSON array in the query string; anything else is a 400. */
export function parseCaseFilters(raw: string | undefined): CaseFilter[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw errors.badRequest('invalid_filters', 'filters must be a JSON array')
  }
  const result = z.array(caseFilterSchema).max(20).safeParse(parsed)
  if (!result.success) throw errors.badRequest('invalid_filters', 'filters must be a JSON array of {column, op, value}')
  return result.data
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Coerce the string the UI sends into the column's own type. A malformed value
 * is a 400 rather than a Postgres cast error 40 lines deeper: `number > abc`
 * should tell the caller what it got wrong.
 */
function coerce(field: FieldDef, column: string, raw: string): string | number {
  const v = raw.trim()
  if (field.kind === 'number') {
    const n = Number(v)
    if (!Number.isFinite(n)) throw errors.badRequest('invalid_filter_value', `${column} expects a number`)
    return n
  }
  if (field.kind === 'uuid') {
    if (!UUID_RE.test(v)) throw errors.badRequest('invalid_filter_value', `${column} expects a UUID`)
    return v
  }
  if (field.kind === 'date') {
    const t = Date.parse(v)
    if (Number.isNaN(t)) throw errors.badRequest('invalid_filter_value', `${column} expects a date`)
    return new Date(t).toISOString()
  }
  return v
}

function resolve(column: string): FieldDef {
  const field = CASE_FILTER_FIELDS[column]
  if (!field) throw errors.badRequest('unknown_filter_column', `Cannot filter on ${column}`)
  return field
}

/** Compile the neutral conditions into drizzle expressions. */
export function compileCaseFilters(filters: CaseFilter[]): SQL[] {
  const conds: SQL[] = []
  for (const f of filters) {
    const field = resolve(f.column)
    const col = field.column
    // `is` is the only op with no value to coerce
    if (f.op === 'is') {
      const want = f.value.trim().toUpperCase()
      if (want === 'NOT NULL') conds.push(isNotNull(col))
      else if (want === 'NULL') conds.push(isNull(col))
      else throw errors.badRequest('invalid_filter_value', `${f.column} is: expects NULL or NOT NULL`)
      continue
    }
    if (f.value.trim() === '') continue // an empty row in the UI is not a filter

    if (f.op === 'in') {
      const items = f.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => coerce(field, f.column, s))
      if (items.length === 0) continue
      conds.push(inArray(col, items))
      continue
    }

    // LIKE against a non-text column would need a cast; refuse instead of guessing
    if ((f.op === 'like' || f.op === 'ilike') && field.kind !== 'string') {
      throw errors.badRequest('invalid_filter_op', `${f.column} does not support ${f.op}`)
    }

    const value = coerce(field, f.column, f.value)
    switch (f.op) {
      case 'eq': conds.push(eq(col, value)); break
      case 'neq': conds.push(ne(col, value)); break
      case 'gt': conds.push(gt(col, value)); break
      case 'lt': conds.push(lt(col, value)); break
      case 'gte': conds.push(gte(col, value)); break
      case 'lte': conds.push(lte(col, value)); break
      case 'like': conds.push(like(col, String(value))); break
      case 'ilike': conds.push(ilike(col, String(value))); break
    }
  }
  return conds
}

/** Resolve a sort key to its column, or throw. Returns null for the default. */
export function caseSortColumn(sort: string | undefined): AnyPgColumn | null {
  if (!sort) return null
  const field = CASE_FILTER_FIELDS[sort]
  if (!field?.sortable) throw errors.badRequest('unknown_sort_column', `Cannot sort by ${sort}`)
  return field.column
}

/**
 * "Who reported this" — the SDK's `user.id` is the embedder's own identifier, so
 * it lives in two places we do not control the shape of: the evidence row's
 * `reporter` blob, and (when the report carried an email) the customer's
 * `externalId`. Match either, scoped to the workspace in the subquery itself.
 */
export function reporterUserCond(workspaceId: string, userId: string): SQL {
  const byEvidence = db
    .select({ id: supportCaseEvidence.caseId })
    .from(supportCaseEvidence)
    .where(
      and(
        eq(supportCaseEvidence.workspaceId, workspaceId),
        sql`${supportCaseEvidence.reporter}->>'id' = ${userId}`,
      ),
    )
  const byCustomer = db
    .select({ id: supportCustomers.id })
    .from(supportCustomers)
    .where(and(eq(supportCustomers.workspaceId, workspaceId), eq(supportCustomers.externalId, userId)))
  return or(inArray(supportCases.id, byEvidence), inArray(supportCases.customerId, byCustomer))!
}
