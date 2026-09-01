import { errors } from '../../lib/errors.js'
import { interpolateEs, normalizeVariables, type VariableValue } from '../datasets/interpolate.js'
import type { EsSearchRequest } from '../query-proxy/es.js'
import { isPlainColumn } from './expr.js'
import type { PlannedFilter, QueryPlan, ResolvedField } from './plan.js'
import { resolveTimeToken } from './sql.js'

/**
 * PLAN_12 D0 — the Elasticsearch adapter (§7).
 *
 * The same plan, compiled to an aggregation tree instead of SQL. Where ES cannot
 * express what the plan asks for, this adapter **refuses** rather than
 * approximating: an answer that quietly means something else is worse than an
 * error saying so. Refused here: joins (ES has none), OFFSET, calculated
 * expressions (there is no scalar expression language to compile into), and
 * more than three grouping levels.
 */

const MAX_ES_DIMENSIONS = 3
const TERMS_SIZE_MULTIPLIER = 4

const refuse = (message: string): never => {
  throw errors.badRequest('unsupported_on_elasticsearch', message)
}

/** ES dataset queries are stored as `{ index, query? }` — the same shape a dataset run parses. */
function parseEsDataset(query: string): { index: string; query?: unknown } {
  let parsed: unknown
  try {
    parsed = JSON.parse(query)
  } catch {
    throw errors.badRequest('invalid_query', 'query must be a JSON object { index, query? } for elasticsearch sources')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw errors.badRequest('invalid_query', 'query must be a JSON object for elasticsearch sources')
  }
  const obj = parsed as { index?: unknown; query?: unknown }
  if (typeof obj.index !== 'string') {
    throw errors.badRequest('invalid_query', 'query must carry a string "index" for elasticsearch sources')
  }
  return { index: obj.index, query: obj.query }
}

/** A field is addressable in ES only as a document field path. */
function esField(field: ResolvedField): string {
  if (!field.derived && !isPlainColumn(field.expression)) {
    refuse(
      `"${field.key}" is a calculated field; Elasticsearch has no expression to compile it into. Move the calculation into the dataset query or use a SQL source.`,
    )
  }
  return field.derived ? field.key : field.expression.trim()
}

function esFilter(filter: PlannedFilter): Record<string, unknown> {
  const field = esField(filter.field)
  const value = filter.value

  switch (filter.operator) {
    case 'equals':
      return { term: { [field]: value } }
    case 'not_equals':
      return { bool: { must_not: [{ term: { [field]: value } }] } }
    case 'in':
      return { terms: { [field]: value as unknown[] } }
    case 'not_in':
      return { bool: { must_not: [{ terms: { [field]: value as unknown[] } }] } }
    case 'contains':
      return { wildcard: { [field]: { value: `*${String(value)}*`, case_insensitive: true } } }
    case 'starts_with':
      return { prefix: { [field]: { value: String(value), case_insensitive: true } } }
    case 'gt':
      return { range: { [field]: { gt: value } } }
    case 'gte':
      return { range: { [field]: { gte: value } } }
    case 'lt':
      return { range: { [field]: { lt: value } } }
    case 'lte':
      return { range: { [field]: { lte: value } } }
    case 'between': {
      const [low, high] = value as [unknown, unknown]
      return { range: { [field]: { gte: low, lte: high } } }
    }
    case 'is_null':
      return { bool: { must_not: [{ exists: { field } }] } }
    case 'is_not_null':
      return { exists: { field } }
    case 'relative_date':
      return { range: { [field]: { gte: resolveTimeToken(String(value)).toISOString() } } }
  }
}

const CALENDAR_INTERVAL: Record<string, string> = {
  hour: 'hour',
  day: 'day',
  week: 'week',
  month: 'month',
  quarter: 'quarter',
  year: 'year',
}

function metricAgg(plan: QueryPlan): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const metric of plan.metrics) {
    const field = esField(metric.field)
    switch (metric.agg) {
      case 'sum':
        out[metric.alias] = { sum: { field } }
        break
      case 'avg':
        out[metric.alias] = { avg: { field } }
        break
      case 'min':
        out[metric.alias] = { min: { field } }
        break
      case 'max':
        out[metric.alias] = { max: { field } }
        break
      case 'count':
        out[metric.alias] = { value_count: { field } }
        break
      case 'count_distinct':
        out[metric.alias] = { cardinality: { field } }
        break
      case 'median':
        out[metric.alias] = { percentiles: { field, percents: [50] } }
        break
      case 'percentile':
        out[metric.alias] = { percentiles: { field, percents: [(metric.percentile ?? 0.5) * 100] } }
        break
    }
  }
  return out
}

export interface CompiledEs {
  request: EsSearchRequest
  /** alias order the row flattener walks, outermost first */
  dimensionAliases: string[]
}

export function compileEs(plan: QueryPlan): CompiledEs {
  if (plan.joins.length > 0) refuse('Elasticsearch datasets cannot be joined')
  if (plan.offset > 0) refuse('Elasticsearch aggregations do not paginate with an offset')
  if (plan.dimensions.length > MAX_ES_DIMENSIONS) {
    refuse(`Elasticsearch grouping is limited to ${MAX_ES_DIMENSIONS} levels`)
  }

  const variables = normalizeVariables(plan.variables as Record<string, VariableValue>)
  const dataset = parseEsDataset(plan.dataset.query)
  const datasetQuery = dataset.query === undefined ? undefined : interpolateEs(dataset.query, variables)

  const filters: Record<string, unknown>[] = plan.filters.map(esFilter)
  if (plan.timeRange) {
    const field = esField(plan.timeRange.field)
    const range: Record<string, string> = {}
    if (plan.timeRange.from) range.gte = resolveTimeToken(plan.timeRange.from).toISOString()
    if (plan.timeRange.to) range.lte = resolveTimeToken(plan.timeRange.to).toISOString()
    if (Object.keys(range).length > 0) filters.push({ range: { [field]: range } })
  }

  const query =
    filters.length > 0
      ? { bool: { filter: [...(datasetQuery ? [datasetQuery] : []), ...filters] } }
      : datasetQuery

  const metrics = metricAgg(plan)

  // Build the nesting inside-out: the deepest bucket carries the metrics.
  let inner: Record<string, unknown> = metrics
  const dimensions = [...plan.dimensions].reverse()
  for (const [index, dimension] of dimensions.entries()) {
    const isOutermost = index === dimensions.length - 1
    const field = esField(dimension.field)
    const body: Record<string, unknown> = dimension.granularity
      ? {
          date_histogram: {
            field,
            calendar_interval: CALENDAR_INTERVAL[dimension.granularity],
            min_doc_count: 1,
          },
        }
      : {
          terms: {
            field,
            size: isOutermost ? plan.limit : Math.min(plan.limit * TERMS_SIZE_MULTIPLIER, 1000),
            ...termsOrder(plan, isOutermost),
          },
        }
    if (Object.keys(inner).length > 0) body.aggs = inner
    inner = { [dimension.alias]: body }
  }

  return {
    request: {
      index: dataset.index,
      query,
      size: 0,
      aggs: plan.dimensions.length > 0 ? inner : metrics,
    },
    dimensionAliases: plan.dimensions.map((d) => d.alias),
  }
}

/** Ordering applies to the outermost terms bucket; deeper levels keep doc order. */
function termsOrder(plan: QueryPlan, isOutermost: boolean): Record<string, unknown> {
  if (!isOutermost) return {}
  const first = plan.orderBy[0]
  if (!first) {
    return plan.metrics.length > 0 ? { order: { [plan.metrics[0]!.alias]: 'desc' } } : {}
  }
  const isMetric = plan.metrics.some((m) => m.alias === first.alias)
  return { order: isMetric ? { [first.alias]: first.direction } : { _key: first.direction } }
}

interface EsBucket {
  key: unknown
  key_as_string?: string
  doc_count: number
  [agg: string]: unknown
}

/** Flatten the bucket tree into rows, one row per deepest bucket. */
export function flattenEs(
  aggregations: Record<string, unknown> | undefined,
  plan: QueryPlan,
  dimensionAliases: string[],
): Array<Record<string, unknown>> {
  const metricAliases = plan.metrics.map((m) => m.alias)

  const readMetrics = (node: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const alias of metricAliases) {
      const value = node[alias] as { value?: unknown; values?: Record<string, unknown> } | undefined
      if (value === undefined) continue
      if (value.values) {
        // percentiles returns { values: { "50.0": n } }
        out[alias] = Object.values(value.values)[0] ?? null
      } else {
        out[alias] = value.value ?? null
      }
    }
    return out
  }

  if (!aggregations) return []
  if (dimensionAliases.length === 0) return [readMetrics(aggregations)]

  const rows: Array<Record<string, unknown>> = []
  const walk = (node: Record<string, unknown>, depth: number, carried: Record<string, unknown>): void => {
    const alias = dimensionAliases[depth]!
    const bucketed = node[alias] as { buckets?: EsBucket[] } | undefined
    for (const bucket of bucketed?.buckets ?? []) {
      const row = { ...carried, [alias]: bucket.key_as_string ?? bucket.key }
      if (depth === dimensionAliases.length - 1) rows.push({ ...row, ...readMetrics(bucket) })
      else walk(bucket, depth + 1, row)
    }
  }
  walk(aggregations, 0, {})
  return rows
}
