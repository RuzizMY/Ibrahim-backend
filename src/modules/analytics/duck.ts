import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DuckDBConnection,
  DuckDBDateValue,
  DuckDBDecimalValue,
  DuckDBInstance,
  DuckDBTimestampTZValue,
  DuckDBTimestampValue,
} from '@duckdb/node-api'
import { config } from '../../config.js'
import { AppError, errors } from '../../lib/errors.js'
import { isPlainColumn, qualifyExpression, validateExpression } from './expr.js'
import type { PlannedFilter, QueryPlan, ResolvedField } from './plan.js'
import { quotePg, resolveTimeToken } from './sql.js'
import type { Granularity, SemanticAgg } from './schemas.js'

/**
 * FEDERATED_QUERY Tier B — the fourth compiler: a plan executed by DuckDB, in
 * this process, over tables the platform fetched itself.
 *
 * It replaces `rows.ts`, whose honest refusals (joins, calculated expressions)
 * were the ceiling on every dataset that is not a connection. DuckDB's dialect
 * is PostgreSQL-shaped, so the semantics `rows.ts` hand-matched — three-valued
 * NULL logic, `date_trunc` buckets with Monday weeks, `percentile_cont`
 * interpolation, case-sensitive `LIKE`, `SUM` of nothing is `NULL` — stop being
 * re-implemented and start being inherited.
 *
 * What it is NOT: a path to a customer database. Connection-backed sides are
 * read through `query-proxy` by `federate.ts` and arrive here as rows; there is
 * no `postgres_scanner`, no `httpfs`, and `enable_external_access` is switched
 * off and the configuration LOCKED before the first query, so nothing that
 * reaches this engine can name a path or a URL. The SQL is compiled from the
 * plan exactly as `sql.ts` compiles it — every caller value is a bound
 * parameter, every identifier is quoted by us.
 *
 * Bounds: one instance per process with `memory_limit` and `threads`, a
 * concurrency gate in front of it, and a per-query interrupt on timeout. A
 * dashboard panel must not be able to take the API down.
 */

export interface DuckSide {
  /** `_ds` for the primary dataset, `_jN` for a join target */
  alias: string
  rows: Array<Record<string, unknown>>
}

export interface DuckResult {
  rows: Array<Record<string, unknown>>
  rowCount: number
  truncated: boolean
  /** the compiled statement — returned when the caller asks to explain */
  sql: string
}

export interface DuckOptions {
  now?: Date
}

// ── the instance ────────────────────────────────────────────────────────────

let instancePromise: Promise<DuckDBInstance> | null = null

async function createInstance(): Promise<DuckDBInstance> {
  const tempDir = config.ANALYTICS_DUCKDB_TEMP_DIR ?? path.join(os.tmpdir(), 'ibrahim-duckdb')
  mkdirSync(tempDir, { recursive: true })
  const instance = await DuckDBInstance.create(':memory:', {
    memory_limit: `${config.ANALYTICS_DUCKDB_MEMORY_MB}MB`,
    threads: String(config.ANALYTICS_DUCKDB_THREADS),
    temp_directory: tempDir,
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
  })
  // Both are GLOBAL options, so setting them on one connection sets them for
  // the instance. `temp_directory` cannot be combined with external access off
  // at create time (DuckDB refuses the pair), which is why the lockdown is two
  // statements here rather than two create options. The lock is what makes the
  // first statement mean something: after it, no connection can turn access
  // back on.
  const bootstrap = await instance.connect()
  try {
    await bootstrap.run('SET enable_external_access = false')
    await bootstrap.run('SET lock_configuration = true')
  } finally {
    bootstrap.closeSync()
  }
  return instance
}

function getInstance(): Promise<DuckDBInstance> {
  if (!instancePromise) {
    instancePromise = createInstance().catch((err) => {
      instancePromise = null
      throw err
    })
  }
  return instancePromise
}

/** Test seam: drop the instance so the next query builds a fresh one. */
export function resetDuck(): void {
  const pending = instancePromise
  instancePromise = null
  void pending?.then((instance) => instance.closeSync()).catch(() => {})
}

// ── the gate ────────────────────────────────────────────────────────────────

let running = 0
const waiting: Array<() => void> = []

async function acquire(): Promise<() => void> {
  if (running < config.ANALYTICS_DUCKDB_CONCURRENCY) {
    running += 1
  } else {
    await new Promise<void>((resolve) => waiting.push(resolve))
    running += 1
  }
  let released = false
  return () => {
    if (released) return
    released = true
    running -= 1
    waiting.shift()?.()
  }
}

// ── loading a side ──────────────────────────────────────────────────────────

export type DuckColumnType = 'DOUBLE' | 'BOOLEAN' | 'TIMESTAMP' | 'VARCHAR'

export interface DuckColumn {
  key: string
  type: DuckColumnType
}

const NUMERIC_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
const BOOLEAN_STRINGS = new Set(['true', 'false'])

const isBlank = (value: unknown): boolean => value === null || value === undefined || value === ''

/**
 * A column's type is decided by the whole column, never by a cell — the rule
 * `datasets/files` already applies when it parses a file, restated here for
 * rows that came out of a database driver (where PostgreSQL's `numeric`
 * arrives as a string) or an Elasticsearch hit. One non-numeric value makes
 * the column text, because a zip code is not a quantity.
 */
export function inferColumns(rows: Array<Record<string, unknown>>): DuckColumn[] {
  const keys: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key)
        keys.push(key)
      }
    }
  }
  return keys.map((key) => {
    let present = 0
    let numeric = 0
    let boolean = 0
    let dates = 0
    for (const row of rows) {
      const value = row[key]
      if (isBlank(value)) continue
      present += 1
      if (typeof value === 'number') {
        if (Number.isFinite(value)) numeric += 1
      } else if (typeof value === 'bigint') numeric += 1
      else if (typeof value === 'boolean') boolean += 1
      else if (value instanceof Date) dates += 1
      else if (typeof value === 'string') {
        const trimmed = value.trim()
        if (NUMERIC_RE.test(trimmed)) numeric += 1
        else if (BOOLEAN_STRINGS.has(trimmed.toLowerCase())) boolean += 1
      }
    }
    const type: DuckColumnType =
      present === 0
        ? 'VARCHAR'
        : numeric === present
          ? 'DOUBLE'
          : boolean === present
            ? 'BOOLEAN'
            : dates === present
              ? 'TIMESTAMP'
              : 'VARCHAR'
    return { key, type }
  })
}

const micros = (date: Date): DuckDBTimestampValue => new DuckDBTimestampValue(BigInt(date.getTime()) * 1000n)

async function loadSide(conn: DuckDBConnection, side: DuckSide): Promise<DuckColumn[]> {
  const columns = inferColumns(side.rows)
  const table = quotePg(side.alias)
  // A side with no columns at all (an empty file, a query that returned no
  // rows and no shape) still needs a table for the FROM clause to resolve.
  const ddl = columns.length
    ? columns.map((column) => `${quotePg(column.key)} ${column.type}`).join(', ')
    : '"_empty" BOOLEAN'
  await conn.run(`CREATE TEMP TABLE ${table} (${ddl})`)
  if (side.rows.length === 0 || columns.length === 0) return columns

  const appender = await conn.createAppender(side.alias)
  try {
    for (const row of side.rows) {
      for (const column of columns) {
        const value = row[column.key]
        if (isBlank(value)) {
          appender.appendNull()
          continue
        }
        switch (column.type) {
          case 'DOUBLE':
            appender.appendDouble(typeof value === 'number' ? value : Number(String(value).trim()))
            break
          case 'BOOLEAN':
            appender.appendBoolean(typeof value === 'boolean' ? value : String(value).trim().toLowerCase() === 'true')
            break
          case 'TIMESTAMP':
            appender.appendTimestamp(micros(value as Date))
            break
          case 'VARCHAR':
            appender.appendVarchar(
              value instanceof Date
                ? value.toISOString()
                : typeof value === 'object'
                  ? JSON.stringify(value)
                  : String(value),
            )
            break
        }
      }
      appender.endRow()
    }
    appender.flushSync()
  } finally {
    appender.closeSync()
  }
  return columns
}

// ── compiling the plan ──────────────────────────────────────────────────────

type Schema = Map<string, Map<string, DuckColumnType>>

const PRIMARY = '_ds'

/** The one table + column a field reads, when it is a plain column and not an expression. */
function plainColumn(field: ResolvedField): { table: string; column: string } | null {
  if (field.derived) return { table: PRIMARY, column: field.key }
  const expression = field.expression.trim()
  if (isPlainColumn(expression)) return { table: PRIMARY, column: expression }
  const qualified = /^(_j[0-9]{1,2})\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*)"?$/.exec(expression)
  if (qualified) return { table: qualified[1]!, column: qualified[2]! }
  return null
}

function columnType(field: ResolvedField, schema: Schema): DuckColumnType | null {
  const ref = plainColumn(field)
  if (!ref) return null
  return schema.get(ref.table)?.get(ref.column) ?? null
}

function baseExpression(field: ResolvedField, schema: Schema): string {
  const ref = plainColumn(field)
  if (ref) {
    // A column the side does not have compiles to NULL rather than to a binder
    // error: the SQL path would have failed the same way on an unknown column,
    // but a file's columns can change under a saved chart, and "this column is
    // empty now" is the truthful reading.
    if (!schema.get(ref.table)?.has(ref.column)) return 'NULL'
    return `${quotePg(ref.table)}.${quotePg(ref.column)}`
  }
  // Re-validated here as everywhere else: the plan already did, but this text
  // is about to be inlined and the check is cheap.
  validateExpression(field.expression, { allowedAliases: [...schema.keys()].filter((alias) => alias !== PRIMARY) })
  return qualifyExpression(field.expression, {
    table: PRIMARY,
    quote: quotePg,
    // the same rule as the plain column above, for a column inside an expression
    has: (table, column) => schema.get(table)?.has(column) ?? false,
  })
}

/** The expression read AS A TIME, whatever the column was stored as. */
function timeExpression(field: ResolvedField, schema: Schema): string {
  const base = baseExpression(field, schema)
  switch (columnType(field, schema)) {
    case 'TIMESTAMP':
      return base
    case 'DOUBLE':
      // an epoch in milliseconds — what a JSON export of a Date usually is
      return `epoch_ms(CAST(${base} AS BIGINT))`
    default:
      return `TRY_CAST(${base} AS TIMESTAMP)`
  }
}

/** The expression read AS A NUMBER, for the aggregates that need one. */
function numericExpression(field: ResolvedField, schema: Schema): string {
  const base = baseExpression(field, schema)
  const type = columnType(field, schema)
  if (type === 'DOUBLE' || type === null) return base
  return `TRY_CAST(${base} AS DOUBLE)`
}

function truncate(expr: string, granularity: Granularity): string {
  // `::TIMESTAMP` because DuckDB narrows a day/week/month truncation to DATE,
  // and the chart is owed the same ISO instant the SQL path returns.
  return `CAST(date_trunc('${granularity}', ${expr}) AS TIMESTAMP)`
}

function aggregate(field: ResolvedField, agg: SemanticAgg, percentile: number | null, schema: Schema): string {
  switch (agg) {
    case 'sum':
      return `SUM(${numericExpression(field, schema)})`
    case 'avg':
      return `AVG(${numericExpression(field, schema)})`
    case 'count':
      return `COUNT(${baseExpression(field, schema)})`
    case 'count_distinct':
      return `COUNT(DISTINCT ${baseExpression(field, schema)})`
    case 'min':
      return `MIN(${baseExpression(field, schema)})`
    case 'max':
      return `MAX(${baseExpression(field, schema)})`
    case 'median':
    case 'percentile': {
      const p = agg === 'median' ? 0.5 : percentile
      if (p === null || !(p > 0 && p < 1)) {
        throw errors.badRequest('missing_percentile', 'percentile must be between 0 and 1')
      }
      return `percentile_cont(${p}) WITHIN GROUP (ORDER BY ${numericExpression(field, schema)})`
    }
  }
}

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (m) => `\\${m}`)

/**
 * A filter value arrives as JSON and the column has a type; the value is bent
 * to the column, never the column to the value — a DOUBLE column compared to
 * "5" compares to 5, a VARCHAR column compared to 5 compares to "5". That is
 * the comparison `rows.ts` made, and it is what keeps DuckDB from raising a
 * conversion error over a value the SQL path would have accepted.
 */
function coerceValue(value: unknown, type: DuckColumnType | null): unknown {
  if (value === null || value === undefined) return null
  switch (type) {
    case 'DOUBLE': {
      if (typeof value === 'number') return value
      const text = String(value).trim()
      return NUMERIC_RE.test(text) ? Number(text) : value
    }
    case 'BOOLEAN':
      return typeof value === 'boolean' ? value : String(value).trim().toLowerCase() === 'true'
    case 'VARCHAR':
      return typeof value === 'string' ? value : String(value)
    default:
      return value
  }
}

function compileFilter(
  filter: PlannedFilter,
  schema: Schema,
  bind: (value: unknown) => string,
  now?: Date,
): string {
  const type = columnType(filter.field, schema)
  const isTime = type === 'TIMESTAMP'
  const expr = isTime ? timeExpression(filter.field, schema) : baseExpression(filter.field, schema)
  const param = (value: unknown): string =>
    isTime ? `TRY_CAST(${bind(String(value))} AS TIMESTAMP)` : bind(coerceValue(value, type))
  const text = type === 'VARCHAR' || type === null ? expr : `CAST(${expr} AS VARCHAR)`
  const value = filter.value

  switch (filter.operator) {
    case 'equals':
      return `${expr} = ${param(value)}`
    case 'not_equals':
      return `${expr} <> ${param(value)}`
    case 'in':
      return `${expr} IN (${(value as unknown[]).map((v) => param(v)).join(', ')})`
    case 'not_in':
      return `${expr} NOT IN (${(value as unknown[]).map((v) => param(v)).join(', ')})`
    case 'contains':
      return `${text} LIKE ${bind(`%${escapeLike(String(value))}%`)} ESCAPE '\\'`
    case 'starts_with':
      return `${text} LIKE ${bind(`${escapeLike(String(value))}%`)} ESCAPE '\\'`
    case 'gt':
      return `${expr} > ${param(value)}`
    case 'gte':
      return `${expr} >= ${param(value)}`
    case 'lt':
      return `${expr} < ${param(value)}`
    case 'lte':
      return `${expr} <= ${param(value)}`
    case 'between': {
      const [low, high] = value as [unknown, unknown]
      return `${expr} BETWEEN ${param(low)} AND ${param(high)}`
    }
    case 'is_null':
      return `${expr} IS NULL`
    case 'is_not_null':
      return `${expr} IS NOT NULL`
    case 'relative_date':
      return `${timeExpression(filter.field, schema)} >= TRY_CAST(${bind(resolveTimeToken(String(value), now).toISOString())} AS TIMESTAMP)`
  }
}

/** Both halves of a join key, cast so DuckDB compares them instead of refusing to. */
function joinKey(leftType: DuckColumnType | null, left: string, rightType: DuckColumnType | null, right: string): string {
  if (leftType === rightType || leftType === null || rightType === null) return `${left} = ${right}`
  if (leftType === 'DOUBLE' && rightType === 'VARCHAR') return `${left} = TRY_CAST(${right} AS DOUBLE)`
  if (leftType === 'VARCHAR' && rightType === 'DOUBLE') return `TRY_CAST(${left} AS DOUBLE) = ${right}`
  return `CAST(${left} AS VARCHAR) = CAST(${right} AS VARCHAR)`
}

export interface CompiledDuck {
  text: string
  params: unknown[]
}

/**
 * Plan → DuckDB SQL. Pure, given the sides' schemas; exported so the tests can
 * read the statement without an instance.
 */
export function compileDuck(plan: QueryPlan, schema: Schema, opts: DuckOptions = {}): CompiledDuck {
  const params: unknown[] = []
  const bind = (value: unknown): string => {
    params.push(value)
    return `$${params.length}`
  }

  const fromParts = [`FROM ${quotePg(PRIMARY)}`]
  for (const join of plan.joins) {
    const target = schema.get(join.alias)
    if (!target) throw errors.internal(`join ${join.alias} was planned without its side`)
    const on = (join.on as Array<{ left: string; right: string }>)
      .map((pair) => {
        const left = schema.get(PRIMARY)?.has(pair.left) ? `${quotePg(PRIMARY)}.${quotePg(pair.left)}` : 'NULL'
        const right = target.has(pair.right) ? `${quotePg(join.alias)}.${quotePg(pair.right)}` : 'NULL'
        return joinKey(schema.get(PRIMARY)?.get(pair.left) ?? null, left, target.get(pair.right) ?? null, right)
      })
      .join(' AND ')
    const kind = join.kind === 'inner' ? 'INNER JOIN' : join.kind === 'full' ? 'FULL JOIN' : 'LEFT JOIN'
    fromParts.push(`${kind} ${quotePg(join.alias)} ON ${on || 'FALSE'}`)
  }

  const select: string[] = []
  const groupBy: string[] = []
  plan.dimensions.forEach((dimension, index) => {
    const expr = dimension.granularity
      ? truncate(timeExpression(dimension.field, schema), dimension.granularity)
      : baseExpression(dimension.field, schema)
    select.push(`${expr} AS ${quotePg(dimension.alias)}`)
    groupBy.push(String(index + 1))
  })
  for (const metric of plan.metrics) {
    select.push(`${aggregate(metric.field, metric.agg, metric.percentile, schema)} AS ${quotePg(metric.alias)}`)
  }

  const where: string[] = plan.filters.map((filter) => compileFilter(filter, schema, bind, opts.now))
  if (plan.timeRange) {
    const expr = timeExpression(plan.timeRange.field, schema)
    if (plan.timeRange.from) {
      where.push(`${expr} >= TRY_CAST(${bind(resolveTimeToken(plan.timeRange.from, opts.now).toISOString())} AS TIMESTAMP)`)
    }
    if (plan.timeRange.to) {
      where.push(`${expr} <= TRY_CAST(${bind(resolveTimeToken(plan.timeRange.to, opts.now).toISOString())} AS TIMESTAMP)`)
    }
  }

  const order = plan.orderBy.length
    ? plan.orderBy
    : plan.metrics.length
      ? [{ alias: plan.metrics[0]!.alias, direction: 'desc' as const }]
      : [{ alias: plan.dimensions[0]!.alias, direction: 'asc' as const }]

  // One row past the limit is fetched so `truncated` is an observation, not a
  // second COUNT query.
  const text = [
    `SELECT ${select.join(', ')}`,
    fromParts.join(' '),
    where.length ? `WHERE ${where.join(' AND ')}` : '',
    groupBy.length ? `GROUP BY ${groupBy.join(', ')}` : '',
    // NULLS LAST in both directions: a chart's leading rows should be the ones
    // that have a value, whichever way it was sorted.
    `ORDER BY ${order.map((o) => `${quotePg(o.alias)} ${o.direction.toUpperCase()} NULLS LAST`).join(', ')}`,
    `LIMIT ${plan.limit + 1}`,
    plan.offset > 0 ? `OFFSET ${plan.offset}` : '',
  ]
    .filter(Boolean)
    .join(' ')

  return { text, params }
}

// ── reading the result back ─────────────────────────────────────────────────

/** DuckDB's typed values → the JSON a chart consumes, matching what the SQL path returns. */
export function toJs(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') {
    const asNumber = Number(value)
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString()
  }
  if (value instanceof DuckDBTimestampValue || value instanceof DuckDBTimestampTZValue) {
    return new Date(Number(value.micros / 1000n)).toISOString()
  }
  if (value instanceof DuckDBDateValue) {
    return new Date(value.days * 86_400_000).toISOString().slice(0, 10)
  }
  if (value instanceof DuckDBDecimalValue) return value.toDouble()
  if (typeof value === 'object' && 'toString' in value && value.constructor !== Object && !Array.isArray(value)) {
    return String(value)
  }
  return value
}

// ── the executor ────────────────────────────────────────────────────────────

/**
 * Run a plan over the given sides. `_ds` is required; every join the plan
 * declares must have a side of its own alias. Rows in, rows out — the sides
 * were bounded by whoever materialized them (`federate.ts`), and this adds
 * the engine's own bounds on top.
 */
export async function executeInDuck(plan: QueryPlan, sides: DuckSide[], opts: DuckOptions = {}): Promise<DuckResult> {
  if (!sides.some((side) => side.alias === PRIMARY)) throw errors.internal('executeInDuck: no primary side')
  for (const join of plan.joins) {
    if (!sides.some((side) => side.alias === join.alias)) {
      throw errors.internal(`executeInDuck: join ${join.alias} has no side`)
    }
  }

  const release = await acquire()
  let conn: DuckDBConnection | null = null
  let timer: NodeJS.Timeout | null = null
  let timedOut = false
  try {
    const instance = await getInstance()
    conn = await instance.connect()

    const schema: Schema = new Map()
    for (const side of sides) {
      const columns = await loadSide(conn, side)
      schema.set(side.alias, new Map(columns.map((column) => [column.key, column.type])))
    }

    const compiled = compileDuck(plan, schema, opts)
    const connection = conn
    timer = setTimeout(() => {
      timedOut = true
      connection.interrupt()
    }, config.ANALYTICS_DUCKDB_TIMEOUT_MS)

    const prepared = await conn.prepare(compiled.text)
    if (compiled.params.length) prepared.bind(compiled.params as never)
    const reader = await prepared.runAndReadAll()
    const names = reader.columnNames()
    const all = reader.getRows().map((row) => Object.fromEntries(names.map((name, i) => [name, toJs(row[i])])))
    const truncated = all.length > plan.limit
    const rows = truncated ? all.slice(0, plan.limit) : all
    return { rows, rowCount: rows.length, truncated, sql: compiled.text }
  } catch (err) {
    if (err instanceof AppError) throw err
    if (timedOut) {
      throw errors.badRequest(
        'broker_timeout',
        `the query did not finish within ${config.ANALYTICS_DUCKDB_TIMEOUT_MS}ms in the analytics broker`,
      )
    }
    // A DuckDB binder or conversion error is a statement over the caller's own
    // fields and values — theirs to fix, and said in the engine's words.
    throw errors.badRequest('broker_error', err instanceof Error ? err.message.split('\n')[0]! : String(err))
  } finally {
    if (timer) clearTimeout(timer)
    conn?.closeSync()
    release()
  }
}
