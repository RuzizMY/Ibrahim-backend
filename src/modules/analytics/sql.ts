import { errors } from '../../lib/errors.js'
import { bindSqlVariables, normalizeVariables, type VariableValue } from '../datasets/interpolate.js'
import { qualifyExpression, validateExpression } from './expr.js'
import type { PlannedFilter, QueryPlan, ResolvedField } from './plan.js'
import type { Granularity, SemanticAgg } from './schemas.js'

/**
 * PLAN_12 D0 — the SQL dialect adapters (§7).
 *
 * A plan becomes one parameterized statement. Every value the caller supplied —
 * filter values, time bounds, dataset variables — is a bound parameter; every
 * identifier is quoted by us and comes from a validated field key or a validated
 * expression. Nothing the caller typed is concatenated into the text.
 *
 * The dataset's own query becomes a subquery (`FROM (<dataset query>) AS _ds`),
 * so the author keeps full control of what rows exist while the planner owns
 * everything outside it. `query-proxy` then executes the result in a read-only
 * transaction, LIMIT-wrapped and statement-timed — this file adds no new way to
 * reach a customer database.
 */

export type SqlDialect = 'postgresql' | 'mysql'

export interface CompiledSql {
  text: string
  params: unknown[]
}

export const DATASET_ALIAS = '_ds'

export const quotePg = (identifier: string): string => `"${identifier.replace(/"/g, '""')}"`
const quoteMysql = (identifier: string): string => `\`${identifier.replace(/`/g, '``')}\``

const quoteFor = (dialect: SqlDialect) => (dialect === 'postgresql' ? quotePg : quoteMysql)

// ── time tokens ─────────────────────────────────────────────────────────────

const RELATIVE_RE = /^now(?:\s*-\s*(\d{1,6})([smhdwMy]))?$/

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
}

/**
 * `now`, `now-15m`, `now-7d`, `now-3M`, or an ISO instant. Months and years step
 * the calendar rather than assuming a fixed length, so "last 3 months" means
 * what a person means by it.
 */
export function resolveTimeToken(token: string, now = new Date()): Date {
  const trimmed = token.trim()
  const match = RELATIVE_RE.exec(trimmed)
  if (match) {
    if (!match[1]) return now
    const amount = Number(match[1])
    const unit = match[2]!
    const out = new Date(now.getTime())
    if (unit === 'M') out.setUTCMonth(out.getUTCMonth() - amount)
    else if (unit === 'y') out.setUTCFullYear(out.getUTCFullYear() - amount)
    else out.setTime(out.getTime() - amount * UNIT_MS[unit]!)
    return out
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) {
    throw errors.badRequest('invalid_time', `"${token}" is not an ISO instant or a relative token like now-7d`)
  }
  return parsed
}

// ── expression rendering ────────────────────────────────────────────────────

function baseExpression(field: ResolvedField, dialect: SqlDialect): string {
  const quote = quoteFor(dialect)
  if (field.derived) return `${DATASET_ALIAS}.${quote(field.key)}`
  return qualifyExpression(field.expression, { table: DATASET_ALIAS, quote })
}

function truncate(expr: string, granularity: Granularity, dialect: SqlDialect): string {
  if (dialect === 'postgresql') return `date_trunc('${granularity}', ${expr})`
  switch (granularity) {
    case 'hour':
      return `DATE_FORMAT(${expr}, '%Y-%m-%d %H:00:00')`
    case 'day':
      return `DATE(${expr})`
    case 'week':
      return `DATE_SUB(DATE(${expr}), INTERVAL WEEKDAY(${expr}) DAY)`
    case 'month':
      return `DATE_FORMAT(${expr}, '%Y-%m-01')`
    case 'quarter':
      return `MAKEDATE(YEAR(${expr}), 1) + INTERVAL QUARTER(${expr}) - 1 QUARTER`
    case 'year':
      return `DATE_FORMAT(${expr}, '%Y-01-01')`
  }
}

function aggregate(expr: string, agg: SemanticAgg, percentile: number | null, dialect: SqlDialect): string {
  switch (agg) {
    case 'sum':
      return `SUM(${expr})`
    case 'count':
      return `COUNT(${expr})`
    case 'count_distinct':
      return `COUNT(DISTINCT ${expr})`
    case 'avg':
      return `AVG(${expr})`
    case 'min':
      return `MIN(${expr})`
    case 'max':
      return `MAX(${expr})`
    case 'median':
    case 'percentile': {
      // MySQL has no ordered-set aggregate before 8.0 window functions, and an
      // approximation dressed up as a percentile is worse than a refusal.
      if (dialect !== 'postgresql') {
        throw errors.badRequest(
          'unsupported_aggregation',
          `${agg} is not supported on MySQL — use avg, or move the calculation into the dataset query`,
        )
      }
      const p = agg === 'median' ? 0.5 : percentile
      if (p === null || !(p > 0 && p < 1)) {
        throw errors.badRequest('missing_percentile', 'percentile must be between 0 and 1')
      }
      return `percentile_cont(${p}) WITHIN GROUP (ORDER BY ${expr})`
    }
  }
}

/** `%` and `_` in a user's value are data, not wildcards. */
const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (m) => `\\${m}`)

// ── compiler ────────────────────────────────────────────────────────────────

export interface CompileOptions {
  /** alias → the joined dataset's own query text, loaded by the caller */
  joinQueries?: Map<string, string>
  now?: Date
}

export function compileSql(plan: QueryPlan, dialect: SqlDialect, opts: CompileOptions = {}): CompiledSql {
  const quote = quoteFor(dialect)
  const params: unknown[] = []
  const bind = (value: unknown): string => {
    params.push(value)
    return dialect === 'postgresql' ? `$${params.length}` : '?'
  }
  const variables = normalizeVariables(plan.variables as Record<string, VariableValue>)
  const inline = (query: string): string => bindSqlVariables(query, variables, (value) => bind(value))

  // FROM — the dataset, then its declared joins, in alias order
  const fromParts = [`FROM (${inline(plan.dataset.query)}) AS ${DATASET_ALIAS}`]
  for (const join of plan.joins) {
    const targetQuery = opts.joinQueries?.get(join.alias)
    if (!targetQuery) {
      throw errors.internal(`join ${join.alias} was planned without its target query`)
    }
    const on = (join.on as Array<{ left: string; right: string }>)
      .map((pair) => `${DATASET_ALIAS}.${quote(pair.left)} = ${join.alias}.${quote(pair.right)}`)
      .join(' AND ')
    // `needsBroker` sends every full join to DuckDB — MySQL cannot write one.
    if (join.kind === 'full') throw errors.internal(`full join ${join.alias} escaped the broker dispatch`)
    const kind = join.kind === 'inner' ? 'INNER JOIN' : 'LEFT JOIN'
    fromParts.push(`${kind} (${inline(targetQuery)}) AS ${join.alias} ON ${on}`)
  }

  // SELECT
  const select: string[] = []
  const groupBy: string[] = []
  plan.dimensions.forEach((dimension, index) => {
    const base = baseExpression(dimension.field, dialect)
    const expr = dimension.granularity ? truncate(base, dimension.granularity, dialect) : base
    select.push(`${expr} AS ${quote(dimension.alias)}`)
    groupBy.push(String(index + 1))
  })
  for (const metric of plan.metrics) {
    const expr = aggregate(baseExpression(metric.field, dialect), metric.agg, metric.percentile, dialect)
    select.push(`${expr} AS ${quote(metric.alias)}`)
  }

  // WHERE
  const where: string[] = []
  for (const filter of plan.filters) {
    where.push(compileFilter(filter, dialect, bind, opts.now))
  }
  if (plan.timeRange) {
    const expr = baseExpression(plan.timeRange.field, dialect)
    if (plan.timeRange.from) {
      where.push(`${expr} >= ${bind(resolveTimeToken(plan.timeRange.from, opts.now).toISOString())}`)
    }
    if (plan.timeRange.to) {
      where.push(`${expr} <= ${bind(resolveTimeToken(plan.timeRange.to, opts.now).toISOString())}`)
    }
  }

  // ORDER BY — explicit, else the first metric descending, else the first
  // dimension ascending, so a result is never in whatever order the source felt
  // like returning.
  const order = plan.orderBy.length
    ? plan.orderBy
    : plan.metrics.length
      ? [{ alias: plan.metrics[0]!.alias, direction: 'desc' as const }]
      : [{ alias: plan.dimensions[0]!.alias, direction: 'asc' as const }]

  const text = [
    `SELECT ${select.join(', ')}`,
    fromParts.join(' '),
    where.length ? `WHERE ${where.join(' AND ')}` : '',
    groupBy.length ? `GROUP BY ${groupBy.join(', ')}` : '',
    `ORDER BY ${order.map((o) => `${quote(o.alias)} ${o.direction.toUpperCase()}`).join(', ')}`,
    `LIMIT ${plan.limit}`,
    plan.offset > 0 ? `OFFSET ${plan.offset}` : '',
  ]
    .filter(Boolean)
    .join(' ')

  return { text, params }
}

function compileFilter(
  filter: PlannedFilter,
  dialect: SqlDialect,
  bind: (value: unknown) => string,
  now?: Date,
): string {
  const expr = baseExpression(filter.field, dialect)
  const value = filter.value

  switch (filter.operator) {
    case 'equals':
      return `${expr} = ${bind(value)}`
    case 'not_equals':
      return `${expr} <> ${bind(value)}`
    case 'in':
      return `${expr} IN (${(value as unknown[]).map((v) => bind(v)).join(', ')})`
    case 'not_in':
      return `${expr} NOT IN (${(value as unknown[]).map((v) => bind(v)).join(', ')})`
    case 'contains':
      return `${expr} LIKE ${bind(`%${escapeLike(String(value))}%`)}`
    case 'starts_with':
      return `${expr} LIKE ${bind(`${escapeLike(String(value))}%`)}`
    case 'gt':
      return `${expr} > ${bind(value)}`
    case 'gte':
      return `${expr} >= ${bind(value)}`
    case 'lt':
      return `${expr} < ${bind(value)}`
    case 'lte':
      return `${expr} <= ${bind(value)}`
    case 'between': {
      const [low, high] = value as [unknown, unknown]
      return `${expr} BETWEEN ${bind(low)} AND ${bind(high)}`
    }
    case 'is_null':
      return `${expr} IS NULL`
    case 'is_not_null':
      return `${expr} IS NOT NULL`
    case 'relative_date':
      return `${expr} >= ${bind(resolveTimeToken(String(value), now).toISOString())}`
  }
}

// ── federation: the pushed-down half of a plan ──────────────────────────────

/**
 * FEDERATED_QUERY Tier B — what a connection-backed side sends DOWN when the
 * rest of the plan runs in the broker.
 *
 * A cross-source join cannot be one statement, so the primary dataset is read
 * out and joined in DuckDB. What must not happen is reading the WHOLE dataset
 * out: every filter and the time range that reference only this side travel
 * with it as a WHERE over the dataset's own subquery, bound exactly as the
 * single-source compiler binds them. Aggregation stays in the broker (the grain
 * after the join is not the grain before it), so this returns rows, not groups.
 *
 * A filter whose expression reaches into a join alias cannot be pushed — the
 * alias does not exist on this side — and is left for the broker.
 */
export function compileSideSql(plan: QueryPlan, dialect: SqlDialect, opts: { now?: Date } = {}): CompiledSql & { pushed: number } {
  const params: unknown[] = []
  const bind = (value: unknown): string => {
    params.push(value)
    return dialect === 'postgresql' ? `$${params.length}` : '?'
  }
  const variables = normalizeVariables(plan.variables as Record<string, VariableValue>)
  const inline = (query: string): string => bindSqlVariables(query, variables, (value) => bind(value))

  const allowedAliases = plan.joins.map((join) => join.alias)
  const local = (field: ResolvedField): boolean =>
    field.derived || validateExpression(field.expression, { allowedAliases }).aliases.length === 0

  const where: string[] = []
  for (const filter of plan.filters) {
    if (local(filter.field)) where.push(compileFilter(filter, dialect, bind, opts.now))
  }
  if (plan.timeRange && local(plan.timeRange.field)) {
    const expr = baseExpression(plan.timeRange.field, dialect)
    if (plan.timeRange.from) {
      where.push(`${expr} >= ${bind(resolveTimeToken(plan.timeRange.from, opts.now).toISOString())}`)
    }
    if (plan.timeRange.to) {
      where.push(`${expr} <= ${bind(resolveTimeToken(plan.timeRange.to, opts.now).toISOString())}`)
    }
  }

  const text = [
    `SELECT ${DATASET_ALIAS}.*`,
    `FROM (${inline(plan.dataset.query)}) AS ${DATASET_ALIAS}`,
    where.length ? `WHERE ${where.join(' AND ')}` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return { text, params, pushed: where.length }
}
