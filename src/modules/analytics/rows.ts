import { errors } from '../../lib/errors.js'
import type { PlannedFilter, QueryPlan, ResolvedField } from './plan.js'
import { resolveTimeToken } from './sql.js'
import type { Granularity, SemanticAgg } from './schemas.js'

/**
 * PLAN_12 D0.2 — the third compiler: a plan executed over rows in this process.
 *
 * The SQL and ES compilers push a plan DOWN to something that already knows how
 * to aggregate. A file dataset has nothing underneath it, so the aggregation
 * happens here — which is why the file readers cap rows and REFUSE past the
 * cap: this is the one execution path whose cost is our memory.
 *
 * It is a compiler, not a shortcut: the plan reaching it has been through the
 * same planner, the same policy pass and the same field resolution as a plan
 * headed for Postgres, and anything it cannot express honestly — a join, a
 * calculated expression — is refused with the reason, exactly as `es.ts`
 * refuses what Elasticsearch cannot express.
 */

export interface RowsResult {
  rows: Array<Record<string, unknown>>
  rowCount: number
  truncated: boolean
}

const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/**
 * The column a field reads. A derived field IS its key; a curated one may be a
 * calculated expression, and evaluating SQL over JavaScript objects would mean
 * writing a second expression engine whose answers differ from the database's.
 * Refused instead.
 */
function columnOf(field: ResolvedField): string {
  if (field.derived) return field.key
  const expression = field.expression.trim()
  if (IDENTIFIER_RE.test(expression)) return expression
  throw errors.badRequest(
    'calculated_field_unsupported',
    `"${field.key}" is a calculated field; a file or object-storage dataset can only read plain columns`,
  )
}

// ── value comparison ────────────────────────────────────────────────────────

const NUMERIC_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/

const asNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' && NUMERIC_RE.test(value.trim())) return Number(value.trim())
  return null
}

const asTime = (value: unknown): number | null => {
  if (value instanceof Date) return value.getTime()
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : parsed
}

/**
 * SQL's three-valued logic in one helper: a comparison against NULL is unknown,
 * and an unknown row is not returned. Returning `null` here is that unknown.
 */
function compare(left: unknown, right: unknown): number | null {
  if (left === null || left === undefined || right === null || right === undefined) return null
  const leftNumber = asNumber(left)
  const rightNumber = asNumber(right)
  if (leftNumber !== null && rightNumber !== null) {
    return leftNumber === rightNumber ? 0 : leftNumber < rightNumber ? -1 : 1
  }
  const leftTime = asTime(left)
  const rightTime = asTime(right)
  if (leftTime !== null && rightTime !== null) {
    return leftTime === rightTime ? 0 : leftTime < rightTime ? -1 : 1
  }
  const a = String(left)
  const b = String(right)
  return a === b ? 0 : a < b ? -1 : 1
}

const equal = (left: unknown, right: unknown): boolean => compare(left, right) === 0

function matches(filter: PlannedFilter, row: Record<string, unknown>, column: string, now?: Date): boolean {
  const value = row[column] ?? null
  const target = filter.value

  switch (filter.operator) {
    case 'is_null':
      return value === null || value === undefined
    case 'is_not_null':
      return value !== null && value !== undefined
  }
  if (value === null || value === undefined) return false

  switch (filter.operator) {
    case 'equals':
      return equal(value, target)
    case 'not_equals':
      return !equal(value, target)
    case 'in':
      return (target as unknown[]).some((candidate) => equal(value, candidate))
    case 'not_in':
      return !(target as unknown[]).some((candidate) => equal(value, candidate))
    // LIKE in PostgreSQL is case-sensitive, and the file path must not answer a
    // different question from the database path for the same saved chart.
    case 'contains':
      return String(value).includes(String(target))
    case 'starts_with':
      return String(value).startsWith(String(target))
    case 'gt':
      return (compare(value, target) ?? -1) > 0
    case 'gte':
      return (compare(value, target) ?? -1) >= 0
    case 'lt': {
      const result = compare(value, target)
      return result !== null && result < 0
    }
    case 'lte': {
      const result = compare(value, target)
      return result !== null && result <= 0
    }
    case 'between': {
      const [low, high] = target as [unknown, unknown]
      const lower = compare(value, low)
      const upper = compare(value, high)
      return lower !== null && upper !== null && lower >= 0 && upper <= 0
    }
    case 'relative_date': {
      const bound = resolveTimeToken(String(target), now).getTime()
      const time = asTime(value)
      return time !== null && time >= bound
    }
  }
}

// ── grouping ────────────────────────────────────────────────────────────────

/** Same buckets `date_trunc` produces, in UTC — including a week that starts on Monday. */
export function truncateTo(value: unknown, granularity: Granularity): string | null {
  const time = asTime(value) ?? (typeof value === 'number' ? value : null)
  if (time === null) return null
  const date = new Date(time)
  switch (granularity) {
    case 'hour':
      date.setUTCMinutes(0, 0, 0)
      break
    case 'day':
      date.setUTCHours(0, 0, 0, 0)
      break
    case 'week': {
      date.setUTCHours(0, 0, 0, 0)
      const weekday = (date.getUTCDay() + 6) % 7 // Monday = 0
      date.setUTCDate(date.getUTCDate() - weekday)
      break
    }
    case 'month':
      date.setUTCHours(0, 0, 0, 0)
      date.setUTCDate(1)
      break
    case 'quarter':
      date.setUTCHours(0, 0, 0, 0)
      date.setUTCDate(1)
      date.setUTCMonth(Math.floor(date.getUTCMonth() / 3) * 3)
      break
    case 'year':
      date.setUTCHours(0, 0, 0, 0)
      date.setUTCDate(1)
      date.setUTCMonth(0)
      break
  }
  return date.toISOString()
}

// ── aggregation ─────────────────────────────────────────────────────────────

/** `percentile_cont`: interpolated between the two neighbouring values, as PostgreSQL does it. */
function percentileCont(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]!
  const position = p * (sorted.length - 1)
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]!
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (position - lower)
}

function aggregate(values: unknown[], agg: SemanticAgg, percentile: number | null): unknown {
  const present = values.filter((value) => value !== null && value !== undefined)
  switch (agg) {
    case 'count':
      return present.length
    case 'count_distinct': {
      const seen = new Set(present.map((value) => (typeof value === 'object' ? JSON.stringify(value) : String(value))))
      return seen.size
    }
    case 'sum':
    case 'avg': {
      const numbers = present.map(asNumber).filter((n): n is number => n !== null)
      // SUM and AVG of nothing are NULL in SQL, not 0 — "no rows" and "adds up
      // to zero" are different answers and a KPI must not conflate them.
      if (numbers.length === 0) return null
      const total = numbers.reduce((sum, n) => sum + n, 0)
      return agg === 'sum' ? total : total / numbers.length
    }
    case 'min':
    case 'max': {
      if (present.length === 0) return null
      return present.reduce((best, value) => {
        const result = compare(value, best)
        if (result === null) return best
        return agg === 'min' ? (result < 0 ? value : best) : result > 0 ? value : best
      })
    }
    case 'median':
    case 'percentile': {
      const numbers = present.map(asNumber).filter((n): n is number => n !== null).sort((a, b) => a - b)
      const p = agg === 'median' ? 0.5 : percentile
      if (p === null || !(p > 0 && p < 1)) {
        throw errors.badRequest('missing_percentile', 'percentile must be between 0 and 1')
      }
      return percentileCont(numbers, p)
    }
  }
}

// ── the compiler ────────────────────────────────────────────────────────────

export interface RowsOptions {
  now?: Date
}

export function executeOverRows(
  plan: QueryPlan,
  source: Array<Record<string, unknown>>,
  opts: RowsOptions = {},
): RowsResult {
  if (plan.joins.length > 0) {
    throw errors.badRequest(
      'join_unsupported',
      'a file or object-storage dataset cannot be joined — a join needs both sides to live in one database',
    )
  }

  const dimensionColumns = plan.dimensions.map((dimension) => columnOf(dimension.field))
  const metricColumns = plan.metrics.map((metric) => columnOf(metric.field))
  const filterColumns = plan.filters.map((filter) => columnOf(filter.field))
  const timeColumn = plan.timeRange ? columnOf(plan.timeRange.field) : null

  const from = plan.timeRange?.from ? resolveTimeToken(plan.timeRange.from, opts.now).getTime() : null
  const to = plan.timeRange?.to ? resolveTimeToken(plan.timeRange.to, opts.now).getTime() : null

  const kept = source.filter((row) => {
    for (let i = 0; i < plan.filters.length; i += 1) {
      if (!matches(plan.filters[i]!, row, filterColumns[i]!, opts.now)) return false
    }
    if (timeColumn !== null && (from !== null || to !== null)) {
      const time = asTime(row[timeColumn])
      if (time === null) return false
      if (from !== null && time < from) return false
      if (to !== null && time > to) return false
    }
    return true
  })

  // GROUP BY — one bucket per distinct dimension tuple, in first-seen order so
  // an unordered query is at least stable between runs.
  const groups = new Map<string, { keys: unknown[]; rows: Array<Record<string, unknown>> }>()
  for (const row of kept) {
    const keys = plan.dimensions.map((dimension, index) => {
      const value = row[dimensionColumns[index]!] ?? null
      return dimension.granularity ? truncateTo(value, dimension.granularity) : value
    })
    const key = JSON.stringify(keys)
    const bucket = groups.get(key)
    if (bucket) bucket.rows.push(row)
    else groups.set(key, { keys, rows: [row] })
  }
  // No dimensions is one row over everything — SELECT sum(x) with no GROUP BY —
  // and that row exists even when nothing matched.
  if (plan.dimensions.length === 0 && groups.size === 0) {
    groups.set('[]', { keys: [], rows: [] })
  }

  let out = [...groups.values()].map((group) => {
    const record: Record<string, unknown> = {}
    plan.dimensions.forEach((dimension, index) => {
      record[dimension.alias] = group.keys[index] ?? null
    })
    plan.metrics.forEach((metric, index) => {
      const column = metricColumns[index]!
      record[metric.alias] = aggregate(
        group.rows.map((row) => row[column] ?? null),
        metric.agg,
        metric.percentile,
      )
    })
    return record
  })

  const order = plan.orderBy.length
    ? plan.orderBy
    : plan.metrics.length
      ? [{ alias: plan.metrics[0]!.alias, direction: 'desc' as const }]
      : [{ alias: plan.dimensions[0]!.alias, direction: 'asc' as const }]

  out.sort((left, right) => {
    for (const { alias, direction } of order) {
      const a = left[alias] ?? null
      const b = right[alias] ?? null
      // Nulls last in both directions: a chart's leading rows should be the ones
      // that have a value, whichever way it was sorted.
      if (a === null && b === null) continue
      if (a === null) return 1
      if (b === null) return -1
      const result = compare(a, b) ?? 0
      if (result !== 0) return direction === 'asc' ? result : -result
    }
    return 0
  })

  const total = out.length
  out = out.slice(plan.offset, plan.offset + plan.limit)
  return { rows: out, rowCount: out.length, truncated: total > plan.offset + plan.limit }
}
