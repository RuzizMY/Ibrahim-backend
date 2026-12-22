import type { estypes } from '@elastic/elasticsearch'
import { config } from '../../config.js'
import { AppError, errors } from '../../lib/errors.js'
import { compileIqlToEs, compileCheck, IqlError, parseIql, type IqlSignal } from '../iql/index.js'
import type { Sort, TelemetryFilter } from '../types.js'
import { exactFilter } from './client.js'
import { recordIqlUnsupported } from './self-metrics.js'

/**
 * Query construction for the Elasticsearch backend — moved out of `telemetry/search.ts` in
 * docs/CLICKHOUSE.md C1 so that the store owns it. Everything here produces DSL; nothing above
 * `src/telemetry-store/` ever sees DSL again.
 */

/**
 * Turn an unparseable query bar entry into a 400 the UI can render next to the
 * input, rather than a 500, and a cluster that did not answer in time into a 504 that
 * says so. Everything else propagates — an ES outage is not a client error and must
 * not be reported as one.
 */
const PARSE_FAILURE = /parse_exception|query_shard_exception|Failed to parse query/i

interface ShardSummary {
  failed?: number
  failures?: Array<{ reason?: { type?: string; reason?: string } }>
}

/** Shards that could not answer, from a response ES still returned as 200. */
export const shardFailures = (res: unknown): number => (res as { _shards?: ShardSummary })?._shards?.failed ?? 0

export async function searchOrInvalidQuery<T>(op: () => Promise<T>, q?: string): Promise<T> {
  let result: T
  try {
    result = await op()
  } catch (err) {
    const message = (err as Error).message ?? ''
    if ((err as Error).name === 'TimeoutError') {
      throw new AppError('query_timeout', 'Elasticsearch did not answer in time — narrow the range or the query', 504)
    }
    if (PARSE_FAILURE.test(message)) throw invalidQuery(q)
    throw err
  }
  // O7: a time range is always present now, and a shard whose documents all fall outside it
  // rewrites the range to match_none and "succeeds" without parsing the query bar. The shards
  // that do run fail to parse, and ES answers 200 with those failures listed — which would
  // render `severity:(((` as "no logs". A parse failure on ANY shard is the caller's query.
  const failures = (result as { _shards?: ShardSummary })?._shards?.failures ?? []
  if (failures.some((f) => PARSE_FAILURE.test(`${f.reason?.type ?? ''} ${f.reason?.reason ?? ''}`))) {
    throw invalidQuery(q)
  }
  return result
}

/**
 * docs/CLICKHOUSE.md §5.4 — ES refused the query. In lint mode that is the `query_string`
 * fallback failing, so IQL's reading of the same text is what can say WHERE and WHY; when IQL
 * accepts it (the value was wrong for the field, e.g. a date that is not one) the ES message is
 * all there is.
 */
function invalidQuery(q?: string): AppError {
  const text = q?.trim() ?? ''
  if (text) {
    try {
      parseIql(text)
    } catch (err) {
      if (err instanceof IqlError) return errors.badRequest('invalid_query', err.message, err.details)
    }
  }
  return errors.badRequest('invalid_query', `Could not parse the query: ${text}`.trim(), { reason: 'syntax' })
}

// ---- query construction --------------------------------------------------------------

/**
 * `attributes` is a `flattened` field, so its leaves are queryable by path but do
 * not appear in the mapping. Sorting on one is not: flattened subfields have no
 * doc values of their own, and a sort on one fails the shard rather than the request.
 * An event's `payload` is dynamically mapped per kind, so its type is unknowable here —
 * it is refused as a sort key for the same reason.
 */
export const isUnsortable = (field: string): boolean =>
  field === 'attributes' || field.startsWith('attributes.') || field === 'payload' || field.startsWith('payload.')

/** `body` is `match_only_text` — a `term` on it never matches, so equality means `match_phrase`. */
export const isText = (field: string): boolean => field === 'body' || field === 'statusMessage'

/**
 * An exact clause over `field`. With `tolerant` it also tries `<field>.keyword` — the event
 * store may hold an index that predates its template, where identity fields were dynamically
 * mapped as `text` (see `exactFilter`); a `term` on the text half never matches.
 */
const exact = (
  field: string,
  build: (f: string) => estypes.QueryDslQueryContainer,
  tolerant: boolean,
): estypes.QueryDslQueryContainer =>
  tolerant ? { bool: { should: [build(field), build(`${field}.keyword`)], minimum_should_match: 1 } } : build(field)

export function filterClause(f: TelemetryFilter, tolerant = false): estypes.QueryDslQueryContainer | null {
  const { field, op } = f
  const value = f.value ?? ''
  switch (op) {
    case 'eq':
      return isText(field) ? { match_phrase: { [field]: value } } : exact(field, (x) => ({ term: { [x]: value } }), tolerant)
    case 'neq': {
      const inner = isText(field) ? { match_phrase: { [field]: value } } : exact(field, (x) => ({ term: { [x]: value } }), tolerant)
      return { bool: { must_not: [inner] } }
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return { range: { [field]: { [op]: coerce(value) } } }
    case 'in': {
      const values = String(value)
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
      return values.length ? exact(field, (x) => ({ terms: { [x]: values } }), tolerant) : null
    }
    case 'like':
    case 'ilike':
      // the UI's "contains". `wildcard` on a keyword, `match_phrase` on text —
      // a wildcard against match_only_text is a shard-level error, not a miss
      return isText(field)
        ? { match_phrase: { [field]: value } }
        : exact(field, (x) => ({ wildcard: { [x]: { value: `*${value}*`, case_insensitive: op === 'ilike' } } }), tolerant)
    case 'exists':
      return { exists: { field } }
    case 'missing':
      return { bool: { must_not: [{ exists: { field } }] } }
    default:
      return null
  }
}

const NUMERIC = /^-?\d+(\.\d+)?$/
const coerce = (v: string): string | number => (NUMERIC.test(v.trim()) ? Number(v) : v)

export interface QueryScope {
  workspaceId: string
  /** which field table the query bar is read against (§5.2); logs when unset */
  signal?: IqlSignal
  q?: string
  filters?: TelemetryFilter[]
  /** at least one group matches; each group ANDed (see `Scope.anyOf`) */
  anyOf?: TelemetryFilter[][]
  from?: string
  to?: string
  /** the lint-mode `query_string` fallback's fields when a term names none — `body` for logs */
  textFields?: string[]
  /** match identity fields as `field` OR `field.keyword` (a store with legacy dynamic mappings) */
  tolerant?: boolean
}

/**
 * The one place a telemetry query is assembled. `workspaceId` is the first filter
 * and is never derived from anything the caller sent.
 */
export function buildQuery(scope: QueryScope): estypes.QueryDslQueryContainer {
  return compileQuery(scope).query
}

/** `buildQuery`, plus the warnings a response carries (`contains_unindexed:*`, `iql_fallback:*`). */
export function compileQuery(scope: QueryScope): { query: estypes.QueryDslQueryContainer; warnings: string[] } {
  const warnings = new Set<string>()
  const filter: estypes.QueryDslQueryContainer[] = [
    scope.tolerant ? exactFilter('workspaceId', scope.workspaceId) : { term: { workspaceId: scope.workspaceId } },
  ]

  if (scope.from || scope.to) {
    filter.push({
      range: {
        '@timestamp': {
          ...(scope.from ? { gte: scope.from } : {}),
          ...(scope.to ? { lte: scope.to } : {}),
        },
      },
    })
  }

  for (const f of scope.filters ?? []) {
    const clause = filterClause(f, scope.tolerant)
    if (clause) filter.push(clause)
    // a chip's "contains" is the same scan as `*x*` in the bar, and says so the same way
    if ((f.op === 'like' || f.op === 'ilike') && !isText(f.field)) warnings.add(`contains_unindexed:${f.field}`)
  }

  const groups = (scope.anyOf ?? [])
    .map((group) => group.map((f) => filterClause(f, scope.tolerant)).filter((c): c is estypes.QueryDslQueryContainer => !!c))
    .filter((g) => g.length > 0)
  if (scope.anyOf && scope.anyOf.length > 0) {
    // every group empty would otherwise mean "no constraint" — it means nothing can match
    filter.push(
      groups.length > 0
        ? { bool: { should: groups.map((g) => (g.length === 1 ? g[0]! : { bool: { filter: g } })), minimum_should_match: 1 } }
        : { match_none: {} },
    )
  }

  const text = scope.q?.trim()
  if (text) filter.push(queryBarClause(scope, text, warnings))

  return { query: { bool: { filter } }, warnings: [...warnings] }
}

/**
 * docs/CLICKHOUSE.md §5 — the query bar. IQL decides what it means; ES no longer parses it.
 *
 * Lint mode (C2, the default): a query IQL refuses still runs exactly as before, through
 * `query_string`, and is counted (`telemetry.iql.unsupported{reason}`) and flagged on the
 * response (`iql_fallback:<reason>`) so it can be rewritten before strict mode turns the
 * fallback off. Strict: the refusal is the answer — a 400 naming the reason and the position,
 * never zero hits (O7's reasoning: an empty result for a broken query reads as "no such logs").
 */
function queryBarClause(scope: QueryScope, text: string, warnings: Set<string>): estypes.QueryDslQueryContainer {
  const signal = scope.signal ?? 'logs'
  try {
    const { node, warnings: found } = compileCheck(text, signal)
    for (const w of found) warnings.add(w)
    return compileIqlToEs(node, signal, { tolerant: scope.tolerant })
  } catch (err) {
    if (!(err instanceof IqlError)) throw err
    recordIqlUnsupported(scope.workspaceId, signal, err.reason, text)
    if (config.TELEMETRY_IQL_STRICT) throw errors.badRequest('invalid_query', err.message, err.details)
    warnings.add(`iql_fallback:${err.reason}`)
    // `lenient` covers TYPE mismatches (searching a number field for a word). A
    // syntax error is a different thing and is surfaced as `invalid_query` —
    // quietly returning zero hits for `severity:(((` would read as "no such logs".
    return {
      query_string: {
        query: text,
        ...(scope.textFields ? { fields: scope.textFields } : { default_field: 'body' }),
        lenient: true,
      },
    }
  }
}

export function sortClause(sorts_: Sort[] | undefined, alias: (field: string) => string = (f) => f): estypes.Sort {
  const sorts = (sorts_ ?? []).filter((s) => !isUnsortable(s.field))
  if (sorts.length === 0) return [{ '@timestamp': { order: 'desc' } }]
  return sorts.map((s) => ({ [alias(s.field)]: { order: s.direction } }))
}

