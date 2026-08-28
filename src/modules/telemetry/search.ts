import type { estypes } from '@elastic/elasticsearch'
import { esClient } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { LOG_INDEX, TRACE_INDEX } from './store.js'
import type { LogSearchInput, TelemetryFilter } from './schemas.js'

/**
 * PLAN_7 T2 — the read side of the telemetry store.
 *
 * Two rules hold for everything in this file:
 *
 *   1. **`workspaceId` is added here, in the service layer, not by the caller.**
 *      No route accepts an index name and no route accepts a raw query body, so
 *      there is no shape a client can send that reaches another tenant's documents.
 *
 *   2. **The API is structured, not Elasticsearch DSL.** `{ q, filters, sorts, from,
 *      to }` is storage-agnostic on purpose (D1): a dedicated trace store could be
 *      swapped in behind these functions without the frontend noticing.
 */

/** The §4 fields every telemetry document carries, for the field list and the UI. */
const LOG_FIELDS = [
  '@timestamp',
  'severity',
  'body',
  'source',
  'sourceId',
  'sourcePath',
  'service.name',
  'service.version',
  'environment',
  'host.name',
  'container.name',
  'container.image',
  'k8s.cluster.name',
  'k8s.namespace.name',
  'k8s.pod.name',
  'k8s.container.name',
  'nodeId',
  'appId',
  'trace_id',
  'span_id',
  'late',
] as const

/** Facet axes — the questions an operator actually asks of a log stream. */
export const FACET_FIELDS = [
  'severity',
  // the configured log source (LogSourceEditor name) — the axis that splits a node
  // running several tails, where service.name may be shared or absent
  'sourceId',
  'service.name',
  'host.name',
  'container.name',
  'k8s.namespace.name',
  'nodeId',
] as const

const MAX_HITS = 500
const MAX_HISTOGRAM_BUCKETS = 400

/**
 * Turn an unparseable query bar entry into a 400 the UI can render next to the
 * input, rather than a 500. Everything else propagates — an ES outage is not a
 * client error and must not be reported as one.
 */
export async function searchOrInvalidQuery<T>(op: () => Promise<T>, q?: string): Promise<T> {
  try {
    return await op()
  } catch (err) {
    const message = (err as Error).message ?? ''
    if (/parse_exception|query_shard_exception|Failed to parse query/i.test(message)) {
      throw errors.badRequest('invalid_query', `Could not parse the query: ${q ?? ''}`.trim())
    }
    throw err
  }
}

// ---- query construction --------------------------------------------------------------

/**
 * `attributes` is a `flattened` field, so its leaves are queryable by path but do
 * not appear in the mapping. Sorting on one is not: flattened subfields have no
 * doc values of their own, and a sort on one fails the shard rather than the request.
 */
const isAttribute = (field: string): boolean => field === 'attributes' || field.startsWith('attributes.')

/** `body` is `match_only_text` — a `term` on it never matches, so equality means `match_phrase`. */
const isText = (field: string): boolean => field === 'body' || field === 'statusMessage'

function filterClause(f: TelemetryFilter): estypes.QueryDslQueryContainer | null {
  const { field, op } = f
  const value = f.value ?? ''
  switch (op) {
    case 'eq':
      return isText(field) ? { match_phrase: { [field]: value } } : { term: { [field]: value } }
    case 'neq': {
      const inner = isText(field) ? { match_phrase: { [field]: value } } : { term: { [field]: value } }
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
      return values.length ? { terms: { [field]: values } } : null
    }
    case 'like':
    case 'ilike':
      // the UI's "contains". `wildcard` on a keyword, `match_phrase` on text —
      // a wildcard against match_only_text is a shard-level error, not a miss
      return isText(field)
        ? { match_phrase: { [field]: value } }
        : { wildcard: { [field]: { value: `*${value}*`, case_insensitive: op === 'ilike' } } }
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
  q?: string
  filters?: TelemetryFilter[]
  from?: string
  to?: string
}

/**
 * The one place a telemetry query is assembled. `workspaceId` is the first filter
 * and is never derived from anything the caller sent.
 */
export function buildQuery(scope: QueryScope): estypes.QueryDslQueryContainer {
  const filter: estypes.QueryDslQueryContainer[] = [{ term: { workspaceId: scope.workspaceId } }]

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
    const clause = filterClause(f)
    if (clause) filter.push(clause)
  }

  const text = scope.q?.trim()
  if (text) {
    // `lenient` covers TYPE mismatches (searching a number field for a word). A
    // syntax error is a different thing and is surfaced as `invalid_query` below —
    // quietly returning zero hits for `severity:(((` would read as "no such logs".
    filter.push({ query_string: { query: text, default_field: 'body', lenient: true } })
  }

  return { bool: { filter } }
}

function sortClause(input: LogSearchInput): estypes.Sort {
  const sorts = (input.sorts ?? []).filter((s) => !isAttribute(s.field))
  if (sorts.length === 0) return [{ '@timestamp': { order: 'desc' } }]
  return sorts.map((s) => ({ [s.field]: { order: s.direction } }))
}

// ---- logs ---------------------------------------------------------------------------------

export interface LogHit {
  id: string
  source: Record<string, unknown>
}

export async function searchLogs(
  workspaceId: string,
  input: LogSearchInput,
): Promise<{ items: LogHit[]; total: number; took: number }> {
  const res = await searchOrInvalidQuery(() => esClient.search<Record<string, unknown>>({
    index: LOG_INDEX,
    from: input.offset,
    size: Math.min(input.limit, MAX_HITS),
    // an exact count past 10k costs a full scan for a number nobody reads
    // precisely; the UI shows "10,000+" from `total` clamped by ES itself
    track_total_hits: 10_000,
    query: buildQuery({ workspaceId, ...input }),
    sort: sortClause(input),
    ignore_unavailable: true,
  }), input.q)
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  return {
    items: res.hits.hits.map((h) => ({ id: h._id ?? '', source: h._source ?? {} })),
    total,
    took: res.took ?? 0,
  }
}

/**
 * Date histogram over the same query. Returned in the shipped ES-proxy shape
 * (`{ key, key_as_string, doc_count }`) so the Discover histogram parser is
 * literally the same code for both drivers.
 */
export async function logHistogram(
  workspaceId: string,
  input: LogSearchInput & { interval: string },
): Promise<{ items: Array<{ key: number; key_as_string?: string; doc_count: number }> }> {
  const res = await searchOrInvalidQuery(() => esClient.search({
    index: LOG_INDEX,
    size: 0,
    query: buildQuery({ workspaceId, ...input }),
    ignore_unavailable: true,
    aggregations: {
      series: {
        date_histogram: {
          field: '@timestamp',
          fixed_interval: input.interval,
          min_doc_count: 0,
          ...(input.from && input.to
            ? { extended_bounds: { min: input.from, max: input.to } }
            : {}),
        },
      },
    },
  }), input.q)
  const buckets =
    (res.aggregations?.series as { buckets?: Array<{ key: number; key_as_string?: string; doc_count: number }> })
      ?.buckets ?? []
  return { items: buckets.slice(0, MAX_HISTOGRAM_BUCKETS) }
}

/**
 * The field list, from the datastream MAPPING rather than sampled documents — a
 * field that exists but has no recent value should still be filterable.
 *
 * `attributes` is the one exception it cannot cover: it is `flattened`, so its
 * leaves are queryable but unmapped. Those are sampled from recent documents and
 * returned alongside, flagged so the caller knows the difference.
 */
export async function logFields(
  workspaceId: string,
): Promise<{ items: Array<{ name: string; type: string; sampled?: boolean }> }> {
  const mapped = LOG_FIELDS.map((name) => ({
    name,
    type: name === '@timestamp' ? 'date' : name === 'late' ? 'bool' : 'string',
  }))

  const attributeKeys = new Set<string>()
  try {
    const res = await esClient.search<{ attributes?: Record<string, unknown> }>({
      index: LOG_INDEX,
      size: 50,
      sort: [{ '@timestamp': { order: 'desc' } }],
      query: { bool: { filter: [{ term: { workspaceId } }, { exists: { field: 'attributes' } }] } },
      _source: ['attributes'],
      ignore_unavailable: true,
    })
    for (const hit of res.hits.hits) {
      for (const key of Object.keys(hit._source?.attributes ?? {})) attributeKeys.add(`attributes.${key}`)
    }
  } catch {
    // ES down or the datastream has no documents yet — the mapped list still stands
  }

  return {
    items: [
      ...mapped,
      ...[...attributeKeys].sort().map((name) => ({ name, type: 'string', sampled: true })),
    ],
  }
}

/** Top values per facet axis, honouring the active query. One request, one agg per axis. */
export async function logFacets(
  workspaceId: string,
  input: LogSearchInput,
  size = 10,
): Promise<{ items: Record<string, Array<{ value: string; count: number }>> }> {
  const aggregations = Object.fromEntries(
    FACET_FIELDS.map((field) => [field, { terms: { field, size, missing: '—' } }]),
  )
  const res = await searchOrInvalidQuery(() => esClient.search({
    index: LOG_INDEX,
    size: 0,
    query: buildQuery({ workspaceId, ...input }),
    ignore_unavailable: true,
    aggregations,
  }), input.q)
  const items: Record<string, Array<{ value: string; count: number }>> = {}
  for (const field of FACET_FIELDS) {
    const buckets =
      (res.aggregations?.[field] as { buckets?: Array<{ key: string; doc_count: number }> })?.buckets ?? []
    items[field] = buckets.map((b) => ({ value: String(b.key), count: b.doc_count }))
  }
  return { items }
}

/** Correlated logs for a trace (T3's reverse lookup, served from the log store). */
/**
 * One log document by its Elasticsearch id, tenant-checked.
 *
 * PLAN_10 Phase 6 links a case to a specific line the agent was looking at, and
 * the link has to be made against the document the *server* reads — a client is
 * never trusted to describe the line it is linking. Returns null when the id is
 * unknown or belongs to another workspace: the caller cannot tell those apart,
 * which is the point.
 */
export async function getLogById(workspaceId: string, id: string): Promise<LogHit | null> {
  const res = await esClient.search<Record<string, unknown>>({
    index: LOG_INDEX,
    size: 1,
    query: { bool: { filter: [{ term: { workspaceId } }, { ids: { values: [id] } }] } },
    ignore_unavailable: true,
  })
  const hit = res.hits.hits[0]
  if (!hit) return null
  return { id: hit._id ?? id, source: hit._source ?? {} }
}

export async function logsForTrace(
  workspaceId: string,
  traceId: string,
  spanId: string | undefined,
  limit: number,
): Promise<{ items: LogHit[]; total: number }> {
  const filter: estypes.QueryDslQueryContainer[] = [
    { term: { workspaceId } },
    { term: { trace_id: traceId } },
  ]
  if (spanId) filter.push({ term: { span_id: spanId } })
  const res = await esClient.search<Record<string, unknown>>({
    index: LOG_INDEX,
    size: Math.min(limit, MAX_HITS),
    sort: [{ '@timestamp': { order: 'asc' } }],
    query: { bool: { filter } },
    ignore_unavailable: true,
  })
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  return { items: res.hits.hits.map((h) => ({ id: h._id ?? '', source: h._source ?? {} })), total }
}

export { LOG_INDEX, TRACE_INDEX }
