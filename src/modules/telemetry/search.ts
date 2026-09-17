import type { estypes } from '@elastic/elasticsearch'
import { esClient, exactFilter } from '../../events/index.js'
import { AppError, errors } from '../../lib/errors.js'
import { esTimeout, esTransport } from './query-guard.js'
import { LOG_INDEX, LOG_READ_INDEX, TRACE_INDEX } from './store.js'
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
 *
 * DATADOG_IMPLT_2 O7: the search / histogram / facet runners are index-generic, so the
 * events explorer (`events.ts`) runs through the same filter builder, sort rules and
 * bucket shape as `/logs` rather than a copy of them. Every Elasticsearch call carries
 * the query-guard timeouts, and a partial answer is reported as `timedOut`.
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

/**
 * Facet axes — the questions an operator actually asks of a log stream. Order is display
 * order in the `/logs` "Filter by" panel: the app first, then where it ran, then how it
 * got here.
 */
export const FACET_FIELDS = [
  'service.name',
  'severity',
  'nodeId',
  // how the line arrived (file / journald / docker / kubernetes / otlp) — the only axis
  // that tells a Direct-OTLP app's lines apart, since those carry no sourceId
  'source',
  // the configured log source (LogSourceEditor name) — the axis that splits a node
  // running several tails, where service.name may be shared or absent
  'sourceId',
  'host.name',
  'container.name',
  'k8s.namespace.name',
] as const

export const MAX_HITS = 500
const MAX_HISTOGRAM_BUCKETS = 400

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
    if (PARSE_FAILURE.test(message)) {
      throw errors.badRequest('invalid_query', `Could not parse the query: ${q ?? ''}`.trim())
    }
    throw err
  }
  // O7: a time range is always present now, and a shard whose documents all fall outside it
  // rewrites the range to match_none and "succeeds" without parsing the query bar. The shards
  // that do run fail to parse, and ES answers 200 with those failures listed — which would
  // render `severity:(((` as "no logs". A parse failure on ANY shard is the caller's query.
  const failures = (result as { _shards?: ShardSummary })?._shards?.failures ?? []
  if (failures.some((f) => PARSE_FAILURE.test(`${f.reason?.type ?? ''} ${f.reason?.reason ?? ''}`))) {
    throw errors.badRequest('invalid_query', `Could not parse the query: ${q ?? ''}`.trim())
  }
  return result
}

// ---- query construction --------------------------------------------------------------

/**
 * `attributes` is a `flattened` field, so its leaves are queryable by path but do
 * not appear in the mapping. Sorting on one is not: flattened subfields have no
 * doc values of their own, and a sort on one fails the shard rather than the request.
 * An event's `payload` is dynamically mapped per kind, so its type is unknowable here —
 * it is refused as a sort key for the same reason.
 */
const isUnsortable = (field: string): boolean =>
  field === 'attributes' || field.startsWith('attributes.') || field === 'payload' || field.startsWith('payload.')

/** `body` is `match_only_text` — a `term` on it never matches, so equality means `match_phrase`. */
const isText = (field: string): boolean => field === 'body' || field === 'statusMessage'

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

function filterClause(f: TelemetryFilter, tolerant = false): estypes.QueryDslQueryContainer | null {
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
  q?: string
  filters?: TelemetryFilter[]
  from?: string
  to?: string
  /** fields the query bar searches when a term names none — `body` for logs */
  textFields?: string[]
  /** match identity fields as `field` OR `field.keyword` (a store with legacy dynamic mappings) */
  tolerant?: boolean
}

/**
 * The one place a telemetry query is assembled. `workspaceId` is the first filter
 * and is never derived from anything the caller sent.
 */
export function buildQuery(scope: QueryScope): estypes.QueryDslQueryContainer {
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
  }

  const text = scope.q?.trim()
  if (text) {
    // `lenient` covers TYPE mismatches (searching a number field for a word). A
    // syntax error is a different thing and is surfaced as `invalid_query` below —
    // quietly returning zero hits for `severity:(((` would read as "no such logs".
    filter.push({
      query_string: {
        query: text,
        ...(scope.textFields ? { fields: scope.textFields } : { default_field: 'body' }),
        lenient: true,
      },
    })
  }

  return { bool: { filter } }
}

function sortClause(input: LogSearchInput, alias: (field: string) => string = (f) => f): estypes.Sort {
  const sorts = (input.sorts ?? []).filter((s) => !isUnsortable(s.field))
  if (sorts.length === 0) return [{ '@timestamp': { order: 'desc' } }]
  return sorts.map((s) => ({ [alias(s.field)]: { order: s.direction } }))
}

// ---- index-generic runners ----------------------------------------------------------------

export interface LogHit {
  id: string
  source: Record<string, unknown>
}

export interface HistogramBucketOut {
  key: number
  key_as_string?: string
  doc_count: number
}

export interface ReadTarget {
  index: string
  textFields?: string[]
  /**
   * For a store whose mapping is not guaranteed by our template: equality filters try both
   * spellings, and the fields a request aggregates or sorts on are resolved to the one that
   * has doc values (`kind` → `kind.keyword` on a dynamically mapped index).
   */
  tolerant?: { resolve: (fields: string[]) => Promise<(field: string) => string> }
}

const identity = (f: string): string => f

const aliasFor = async (target: ReadTarget, fields: string[]): Promise<(field: string) => string> =>
  target.tolerant ? target.tolerant.resolve(fields) : identity

export async function searchIndex(
  target: ReadTarget,
  workspaceId: string,
  input: LogSearchInput,
): Promise<{ items: LogHit[]; total: number; took: number; timedOut: boolean; partial: boolean }> {
  const alias = await aliasFor(target, (input.sorts ?? []).map((s) => s.field))
  const res = await searchOrInvalidQuery(
    () =>
      esClient.search<Record<string, unknown>>(
        {
          index: target.index,
          from: input.offset,
          size: Math.min(input.limit, MAX_HITS),
          // an exact count past 10k costs a full scan for a number nobody reads
          // precisely; the UI shows "10,000+" from `total` clamped by ES itself
          track_total_hits: 10_000,
          query: buildQuery({ workspaceId, ...input, textFields: target.textFields, tolerant: !!target.tolerant }),
          sort: sortClause(input, alias),
          timeout: esTimeout(),
          ignore_unavailable: true,
        },
        esTransport(),
      ),
    input.q,
  )
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  return {
    items: res.hits.hits.map((h) => ({ id: h._id ?? '', source: h._source ?? {} })),
    total,
    took: res.took ?? 0,
    timedOut: res.timed_out ?? false,
    // some shards could not answer for a reason other than the query — the rest is still returned, flagged
    partial: (res.timed_out ?? false) || shardFailures(res) > 0,
  }
}

/**
 * Date histogram over the same query. Returned in the shipped ES-proxy shape
 * (`{ key, key_as_string, doc_count }`) so the Discover histogram parser is
 * literally the same code for every driver.
 */
export async function histogramIndex(
  target: ReadTarget,
  workspaceId: string,
  input: LogSearchInput & { interval: string },
): Promise<{ items: HistogramBucketOut[]; timedOut: boolean; partial: boolean }> {
  const res = await searchOrInvalidQuery(
    () =>
      esClient.search(
        {
          index: target.index,
          size: 0,
          query: buildQuery({ workspaceId, ...input, textFields: target.textFields, tolerant: !!target.tolerant }),
          timeout: esTimeout(),
          ignore_unavailable: true,
          aggregations: {
            series: {
              date_histogram: {
                field: '@timestamp',
                fixed_interval: input.interval,
                min_doc_count: 0,
                ...(input.from && input.to ? { extended_bounds: { min: input.from, max: input.to } } : {}),
              },
            },
          },
        },
        esTransport(),
      ),
    input.q,
  )
  const buckets = (res.aggregations?.series as { buckets?: HistogramBucketOut[] })?.buckets ?? []
  return {
    items: buckets.slice(0, MAX_HISTOGRAM_BUCKETS),
    timedOut: res.timed_out ?? false,
    partial: (res.timed_out ?? false) || shardFailures(res) > 0,
  }
}

/** Top values per facet axis, honouring the active query. One request, one agg per axis. */
export async function facetsIndex(
  target: ReadTarget,
  facetFields: readonly string[],
  workspaceId: string,
  input: LogSearchInput,
  size = 10,
): Promise<{ items: Record<string, Array<{ value: string; count: number }>>; timedOut: boolean; partial: boolean }> {
  const alias = await aliasFor(target, [...facetFields])
  // keyed by the name the caller asked for, whichever spelling actually has doc values
  const aggregations = Object.fromEntries(
    facetFields.map((field) => [field, { terms: { field: alias(field), size, missing: '—' } }]),
  )
  const res = await searchOrInvalidQuery(
    () =>
      esClient.search(
        {
          index: target.index,
          size: 0,
          query: buildQuery({ workspaceId, ...input, textFields: target.textFields, tolerant: !!target.tolerant }),
          timeout: esTimeout(),
          ignore_unavailable: true,
          aggregations,
        },
        esTransport(),
      ),
    input.q,
  )
  const items: Record<string, Array<{ value: string; count: number }>> = {}
  for (const field of facetFields) {
    const buckets = (res.aggregations?.[field] as { buckets?: Array<{ key: string; doc_count: number }> })?.buckets ?? []
    items[field] = buckets.map((b) => ({ value: String(b.key), count: b.doc_count }))
  }
  return { items, timedOut: res.timed_out ?? false, partial: (res.timed_out ?? false) || shardFailures(res) > 0 }
}

/**
 * "Has anything matching arrived since `from`?" — the onboarding question (`/logs`, the Add
 * data wizard, Direct OTLP). `terminate_after: 1` stops every shard at its first match, so
 * the cost does not grow with the window; that is why this probe may look back further than
 * a search is allowed to.
 */
export async function arrivalIndex(
  target: ReadTarget,
  workspaceId: string,
  input: { filters?: TelemetryFilter[]; from: string },
): Promise<{ received: boolean }> {
  const res = await searchOrInvalidQuery(() =>
    esClient.search(
      {
        index: target.index,
        size: 0,
        terminate_after: 1,
        track_total_hits: 1,
        query: buildQuery({ workspaceId, filters: input.filters, from: input.from }),
        timeout: esTimeout(),
        ignore_unavailable: true,
      },
      esTransport(),
    ),
  )
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  return { received: total > 0 }
}

/** Keys seen under a flattened / dynamic object in recent documents, as `<prefix>.<key>`. */
export async function sampledKeys(index: string, workspaceId: string, field: string, tolerant = false): Promise<string[]> {
  const keys = new Set<string>()
  try {
    const res = await esClient.search<Record<string, Record<string, unknown> | undefined>>(
      {
        index,
        size: 50,
        sort: [{ '@timestamp': { order: 'desc' } }],
        query: {
          bool: {
            filter: [tolerant ? exactFilter('workspaceId', workspaceId) : { term: { workspaceId } }, { exists: { field } }],
          },
        },
        _source: [field],
        timeout: esTimeout(),
        ignore_unavailable: true,
      },
      esTransport(),
    )
    for (const hit of res.hits.hits) {
      for (const key of Object.keys(hit._source?.[field] ?? {})) keys.add(`${field}.${key}`)
    }
  } catch {
    // ES down or the datastream has no documents yet — the mapped list still stands
  }
  return [...keys].sort()
}

// ---- logs ---------------------------------------------------------------------------------

const LOGS: ReadTarget = { index: LOG_READ_INDEX }

export const searchLogs = (workspaceId: string, input: LogSearchInput) => searchIndex(LOGS, workspaceId, input)

export const logHistogram = (workspaceId: string, input: LogSearchInput & { interval: string }) =>
  histogramIndex(LOGS, workspaceId, input)

export const logFacets = (workspaceId: string, input: LogSearchInput, size = 10) =>
  facetsIndex(LOGS, FACET_FIELDS, workspaceId, input, size)

export const logArrival = (workspaceId: string, input: { filters?: TelemetryFilter[]; from: string }) =>
  arrivalIndex(LOGS, workspaceId, input)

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
  const attributeKeys = await sampledKeys(LOG_READ_INDEX, workspaceId, 'attributes')
  return {
    items: [...mapped, ...attributeKeys.map((name) => ({ name, type: 'string', sampled: true }))],
  }
}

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
  const res = await esClient.search<Record<string, unknown>>(
    {
      index: LOG_READ_INDEX,
      size: 1,
      query: { bool: { filter: [{ term: { workspaceId } }, { ids: { values: [id] } }] } },
      timeout: esTimeout(),
      ignore_unavailable: true,
    },
    esTransport(),
  )
  const hit = res.hits.hits[0]
  if (!hit) return null
  return { id: hit._id ?? id, source: hit._source ?? {} }
}

/** Correlated logs for a trace (T3's reverse lookup, served from the log store). */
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
  const res = await searchOrInvalidQuery(() =>
    esClient.search<Record<string, unknown>>(
      {
        index: LOG_READ_INDEX,
        size: Math.min(limit, MAX_HITS),
        sort: [{ '@timestamp': { order: 'asc' } }],
        query: { bool: { filter } },
        timeout: esTimeout(),
        ignore_unavailable: true,
      },
      esTransport(),
    ),
  )
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  return { items: res.hits.hits.map((h) => ({ id: h._id ?? '', source: h._source ?? {} })), total }
}

export { LOG_INDEX, TRACE_INDEX }
