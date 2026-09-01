import { and, asc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { datasetJoins, semanticFields } from '../../db/schema/dashboards.js'
import { errors } from '../../lib/errors.js'
import type { DatasetField } from '../datasets/schemas.js'
import { loadDataset, type DatasetRow } from '../datasets/service.js'
import { validateExpression } from './expr.js'
import { loadPolicyEffect, EMPTY_EFFECT, type PolicyEffect, type SecurityContext } from './policy.js'
import {
  NO_VALUE_OPERATORS,
  type AnalyticsFilter,
  type AnalyticsQuery,
  type FilterOperator,
  type Granularity,
  type SemanticAgg,
  type SemanticType,
} from './schemas.js'

/**
 * PLAN_12 D0 — the planner (§7).
 *
 * Turns a query model into a resolved plan, or refuses it. Every name in the
 * request must resolve against the dataset's semantic layer; nothing reaches a
 * compiler unresolved, and no compiler ever sees a string the caller wrote.
 *
 * A dataset with no `semantic_fields` rows still plans: its derived
 * `datasets.fields` are used, so every dataset that works today keeps working
 * and gains the query model for free.
 */

export type SemanticFieldRow = typeof semanticFields.$inferSelect
export type DatasetJoinRow = typeof datasetJoins.$inferSelect

export interface ResolvedField {
  key: string
  label: string
  kind: 'dimension' | 'metric'
  /** column reference or calculated expression, already validated */
  expression: string
  agg: SemanticAgg | null
  percentile: number | null
  semanticType: SemanticType
  format: Record<string, unknown> | null
  sensitive: boolean
  hidden: boolean
  /** true when this came from `datasets.fields` rather than a curated row */
  derived: boolean
}

export interface PlannedDimension {
  alias: string
  field: ResolvedField
  granularity: Granularity | null
}

export interface PlannedMetric {
  alias: string
  field: ResolvedField
  agg: SemanticAgg
  percentile: number | null
}

export interface PlannedFilter {
  field: ResolvedField
  operator: FilterOperator
  value: unknown
}

export interface PlannedTimeRange {
  field: ResolvedField
  from?: string
  to?: string
}

export interface QueryPlan {
  dataset: DatasetRow
  joins: DatasetJoinRow[]
  dimensions: PlannedDimension[]
  metrics: PlannedMetric[]
  filters: PlannedFilter[]
  timeRange: PlannedTimeRange | null
  orderBy: Array<{ alias: string; direction: 'asc' | 'desc' }>
  limit: number
  offset: number
  variables: Record<string, unknown>
}

const DATE_TYPES: SemanticType[] = ['date', 'datetime']

/** Aggregation a derived (uncurated) metric gets when the query does not say. */
const DEFAULT_DERIVED_AGG: SemanticAgg = 'sum'

function toResolved(row: SemanticFieldRow): ResolvedField {
  return {
    key: row.key,
    label: row.label,
    kind: row.kind,
    expression: row.expression,
    agg: row.agg,
    percentile: row.percentile === null ? null : Number(row.percentile),
    semanticType: row.semanticType,
    format: (row.format as Record<string, unknown> | null) ?? null,
    sensitive: row.sensitive,
    hidden: row.hidden,
    derived: false,
  }
}

function fromDerived(field: DatasetField): ResolvedField {
  return {
    key: field.key,
    label: field.label,
    kind: field.kind,
    expression: field.key,
    agg: field.kind === 'metric' ? DEFAULT_DERIVED_AGG : null,
    percentile: null,
    semanticType: field.kind === 'metric' ? 'number' : 'text',
    format: null,
    sensitive: false,
    hidden: false,
    derived: true,
  }
}

export async function listSemanticFields(workspaceId: string, datasetId: string): Promise<SemanticFieldRow[]> {
  return db
    .select()
    .from(semanticFields)
    .where(and(eq(semanticFields.workspaceId, workspaceId), eq(semanticFields.datasetId, datasetId)))
    .orderBy(asc(semanticFields.kind), asc(semanticFields.key))
}

export async function listJoins(workspaceId: string, datasetId: string): Promise<DatasetJoinRow[]> {
  return db
    .select()
    .from(datasetJoins)
    .where(and(eq(datasetJoins.workspaceId, workspaceId), eq(datasetJoins.datasetId, datasetId)))
    .orderBy(asc(datasetJoins.alias))
}

/**
 * The dataset's addressable fields: curated rows, plus every derived field the
 * curated set does not already cover. Curated always wins — a re-derive must
 * never clobber a label somebody wrote.
 */
export function mergeFields(rows: SemanticFieldRow[], derived: DatasetField[]): Map<string, ResolvedField> {
  const out = new Map<string, ResolvedField>()
  for (const field of derived) out.set(field.key, fromDerived(field))
  for (const row of rows) out.set(row.key, toResolved(row))
  return out
}

export interface FieldCatalog {
  dataset: DatasetRow
  joins: DatasetJoinRow[]
  fields: Map<string, ResolvedField>
  /**
   * PLAN_12 D5 — field keys this caller may not read. They stay IN `fields`,
   * because a policy's own row filter may name one; what changes is that a
   * request naming one is refused.
   */
  masked: Set<string>
  /** PLAN_12 D5 — the row restriction, already claim-resolved */
  policy: PolicyEffect
}

/**
 * Which of a dataset's fields this caller may not read: whatever the policies
 * list by name, plus every `sensitive` field when a matching policy asked for
 * that. The `sensitive` flag is not itself a denial — it marks a field as
 * governed, and a policy decides. Otherwise flagging a column would silently
 * break every chart already built on it.
 */
export function maskedKeys(fields: Map<string, ResolvedField>, effect: PolicyEffect): Set<string> {
  const out = new Set(effect.masked)
  if (effect.maskSensitive) {
    for (const [key, field] of fields) if (field.sensitive) out.add(key)
  }
  return out
}

export async function loadCatalog(
  workspaceId: string,
  datasetId: string,
  security?: SecurityContext | null,
): Promise<FieldCatalog> {
  const dataset = await loadDataset(workspaceId, datasetId)
  const [rows, joins, policy] = await Promise.all([
    listSemanticFields(workspaceId, datasetId),
    listJoins(workspaceId, datasetId),
    loadPolicyEffect(workspaceId, datasetId, security ?? null),
  ])
  const fields = mergeFields(rows, (dataset.fields as DatasetField[]) ?? [])
  return { dataset, joins, fields, masked: maskedKeys(fields, policy), policy }
}

/** A catalog with no caller to restrict — the planner tests and the pure paths. */
export const unrestricted = (
  base: Omit<FieldCatalog, 'masked' | 'policy'> & Partial<Pick<FieldCatalog, 'masked' | 'policy'>>,
): FieldCatalog => ({ masked: new Set(), policy: EMPTY_EFFECT, ...base })

const unknownField = (key: string, catalog: FieldCatalog): never => {
  throw errors.badRequest('unknown_field', `"${key}" is not a field of this dataset`, {
    available: [...catalog.fields.keys()].slice(0, 50),
  })
}

/** Value arity per operator — a filter that means nothing is a bug, not a no-op. */
function checkFilterValue(filter: AnalyticsFilter): void {
  const { operator, value } = filter
  if (NO_VALUE_OPERATORS.includes(operator)) {
    if (value !== undefined) {
      throw errors.badRequest('invalid_filter', `${operator} takes no value`, { field: filter.field })
    }
    return
  }
  if (value === undefined) {
    throw errors.badRequest('invalid_filter', `${operator} requires a value`, { field: filter.field })
  }
  if (operator === 'in' || operator === 'not_in') {
    if (!Array.isArray(value) || value.length === 0) {
      throw errors.badRequest('invalid_filter', `${operator} requires a non-empty array`, { field: filter.field })
    }
    return
  }
  if (operator === 'between') {
    if (!Array.isArray(value) || value.length !== 2) {
      throw errors.badRequest('invalid_filter', 'between requires exactly two values', { field: filter.field })
    }
    return
  }
  if (Array.isArray(value)) {
    throw errors.badRequest('invalid_filter', `${operator} takes a single value`, { field: filter.field })
  }
}

/**
 * Resolve a query model against a catalog. Pure — no IO — so the compilers and
 * the tests can plan without a database.
 */
export function planQuery(query: AnalyticsQuery, catalog: FieldCatalog): QueryPlan {
  const aliasesInUse = new Set<string>()
  const allowedAliases = catalog.joins.map((j) => j.alias)

  const claimAlias = (alias: string): string => {
    if (aliasesInUse.has(alias)) {
      throw errors.badRequest('duplicate_alias', `"${alias}" is selected twice — give one of them an alias`)
    }
    aliasesInUse.add(alias)
    return alias
  }

  const resolve = (key: string, opts: { policy?: boolean } = {}): ResolvedField => {
    const field = catalog.fields.get(key)
    if (!field) unknownField(key, catalog)
    // PLAN_12 D5 — refused, never dropped: a chart that quietly reads nothing
    // is worse than one that says it cannot be built. A POLICY's own filter is
    // exempt, because restricting by a column the caller may not see is the
    // normal case, not an edge one.
    if (!opts.policy && catalog.masked.has(key)) {
      throw errors.badRequest('field_masked', `"${key}" is not available to you on this dataset`)
    }
    // A calculated expression is re-validated at plan time, not only at write
    // time: a join can be deleted after a field referencing its alias was saved.
    if (!field!.derived) validateExpression(field!.expression, { allowedAliases })
    return field!
  }

  const dimensions: PlannedDimension[] = query.dimensions.map((d) => {
    const field = resolve(d.field)
    if (field.kind === 'metric') {
      throw errors.badRequest('field_is_metric', `"${d.field}" is a metric and cannot group rows`)
    }
    if (d.granularity && !DATE_TYPES.includes(field.semanticType)) {
      throw errors.badRequest(
        'invalid_granularity',
        `"${d.field}" is ${field.semanticType}; a granularity needs a date or datetime field`,
      )
    }
    return { alias: claimAlias(d.alias ?? d.field), field, granularity: d.granularity ?? null }
  })

  const metrics: PlannedMetric[] = query.metrics.map((m) => {
    const field = resolve(m.field)
    const agg = m.agg ?? field.agg
    if (!agg) {
      throw errors.badRequest(
        'missing_aggregation',
        `"${m.field}" is a dimension — say how to aggregate it (for example count_distinct)`,
      )
    }
    const percentile = m.percentile ?? field.percentile
    if (agg === 'percentile' && percentile === null) {
      throw errors.badRequest('missing_percentile', `"${m.field}" uses agg=percentile but no percentile was given`)
    }
    return { alias: claimAlias(m.alias ?? m.field), field, agg, percentile }
  })

  const filters: PlannedFilter[] = query.filters.map((f): PlannedFilter => {
    const field = resolve(f.field)
    if (field.kind === 'metric') {
      // A metric filter is a HAVING clause over an aggregate. Refused rather
      // than silently applied to raw rows, which would be a different question.
      throw errors.badRequest(
        'metric_filter_unsupported',
        `"${f.field}" is a metric; filtering on an aggregated value is not supported yet`,
      )
    }
    checkFilterValue(f)
    return { field, operator: f.operator, value: f.value }
  })

  /**
   * PLAN_12 D5 — the row restriction, appended AFTER the request's own filters
   * and compiled in the same pass. It is not appendable from the client, it is
   * not echoed in the response, and because it lands here it is bound the same
   * way every other value is.
   */
  for (const restriction of catalog.policy.filters) {
    const field = resolve(restriction.field, { policy: true })
    if (field.kind === 'metric') {
      throw errors.internal(`policy filters "${restriction.field}", which is a metric`)
    }
    checkFilterValue(restriction)
    filters.push({ field, operator: restriction.operator, value: restriction.value })
  }

  let timeRange: PlannedTimeRange | null = null
  if (query.timeRange) {
    const field = resolve(query.timeRange.field)
    if (!DATE_TYPES.includes(field.semanticType) && !field.derived) {
      throw errors.badRequest(
        'invalid_time_field',
        `"${query.timeRange.field}" is ${field.semanticType}; a time range needs a date or datetime field`,
      )
    }
    timeRange = { field, from: query.timeRange.from, to: query.timeRange.to }
  }

  for (const order of query.orderBy) {
    if (!aliasesInUse.has(order.key)) {
      throw errors.badRequest('invalid_order', `"${order.key}" is not selected by this query`, {
        selected: [...aliasesInUse],
      })
    }
  }

  return {
    dataset: catalog.dataset,
    joins: catalog.joins,
    dimensions,
    metrics,
    filters,
    timeRange,
    orderBy: query.orderBy.map((order) => ({ alias: order.key, direction: order.direction })),
    limit: query.limit,
    offset: query.offset,
    variables: query.variables,
  }
}

/** The result's field list — what the chart needs to format and label columns. */
export function planFields(plan: QueryPlan): Array<DatasetField & { semanticType: SemanticType; format: Record<string, unknown> | null; agg?: SemanticAgg }> {
  return [
    ...plan.dimensions.map((d) => ({
      key: d.alias,
      label: d.field.label,
      kind: 'dimension' as const,
      semanticType: d.granularity ? ('datetime' as SemanticType) : d.field.semanticType,
      format: d.field.format,
    })),
    ...plan.metrics.map((m) => ({
      key: m.alias,
      label: m.field.label,
      kind: 'metric' as const,
      semanticType: m.field.semanticType,
      format: m.field.format,
      agg: m.agg,
    })),
  ]
}
