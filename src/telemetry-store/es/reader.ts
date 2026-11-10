import type { estypes } from '@elastic/elasticsearch'
import { errors } from '../../lib/errors.js'
import type { IqlSignal } from '../iql/index.js'
import { resolveRange } from '../time.js'
import type {
  AggregateQuery,
  AggregateResult,
  Bucket,
  Dimension,
  Field,
  Hit,
  Measure,
  MeasureValue,
  Row,
  Scope,
  SearchPage,
  SearchResult,
  Signal,
  TelemetryFilter,
  TelemetryReader,
  TraceGroup,
  ValueCount,
} from '../types.js'
import { esClient } from './client.js'
import { esTimeout, esTransport } from './guard.js'
import { READ_INDEX } from './indices.js'
import { compileQuery, filterClause, searchOrInvalidQuery, shardFailures, sortClause } from './query.js'

/**
 * docs/CLICKHOUSE.md C1 — `TelemetryReader` on Elasticsearch: today's queries, moved here from
 * the modules that used to build them. Every primitive keeps the DSL its callers sent before,
 * so C1 changes no answer; C4 puts the ClickHouse reader behind the same calls.
 */

type Q = estypes.QueryDslQueryContainer
type Aggs = Record<string, estypes.AggregationsAggregationContainer>

/** the query bar's lint-mode fallback fields, per signal (IQL reads its own) */
const TEXT_FIELDS: Partial<Record<Signal, string[]>> = {
  events: ['kind', 'resourceType', 'resourceId', 'actor'],
}

/** stores whose oldest index may predate its template (see `exactFilter`) */
const TOLERANT_BY_DEFAULT: Record<Signal, boolean> = { logs: false, traces: false, metrics: false, events: true }

// ---- legacy dynamic mappings ---------------------------------------------------------------

/**
 * `ibrahim-events` is older than its index template on some clusters: an index created by the
 * first `emitEvent` before `bootstrapEventStore()` ran got dynamic mappings — `text` with a
 * `.keyword` subfield — and keeps them for life. Fields a request aggregates or sorts on are
 * resolved to the spelling that has doc values. Field caps are cached briefly per field, since
 * a mapping does not change under a running index.
 */
const ALIAS_TTL_MS = 60_000
const aliasCache = new Map<string, { value: string; at: number }>()
const identity = (f: string): string => f

async function aliasFor(signal: Signal, fields: string[]): Promise<(field: string) => string> {
  if (signal !== 'events') return identity
  const index = READ_INDEX[signal]
  const now = Date.now()
  const unknown = [...new Set(fields)].filter((f) => {
    const hit = aliasCache.get(f)
    return f !== '@timestamp' && !(hit && now - hit.at < ALIAS_TTL_MS)
  })
  if (unknown.length > 0) {
    try {
      const res = await esClient.fieldCaps(
        { index, fields: unknown.flatMap((f) => [f, `${f}.keyword`]), ignore_unavailable: true },
        esTransport(),
      )
      for (const f of unknown) {
        const caps = res.fields[f] ?? {}
        const keyword = res.fields[`${f}.keyword`] ?? {}
        aliasCache.set(f, { value: 'text' in caps && 'keyword' in keyword ? `${f}.keyword` : f, at: now })
      }
    } catch {
      // unresolvable → the names as given; an aggregation on a text field then fails loudly
    }
  }
  return (field) => aliasCache.get(field)?.value ?? field
}

// ---- shared ----------------------------------------------------------------------------------

const tolerantOf = (s: Scope): boolean => s.tolerant ?? TOLERANT_BY_DEFAULT[s.signal]

function iqlSignal(s: Scope): IqlSignal {
  if (s.signal === 'metrics') {
    // metrics have no query bar; a `q` here is a caller bug, not a user's query
    if (s.q?.trim()) throw errors.badRequest('invalid_query', 'metrics take filters, not a query', { reason: 'syntax' })
    return 'logs'
  }
  return s.signal
}

function compile(s: Scope): { query: Q; warnings: string[] } {
  const scope = resolveRange(s)
  return compileQuery({
    workspaceId: scope.workspaceId,
    signal: iqlSignal(scope),
    q: scope.q,
    filters: scope.filters,
    anyOf: scope.anyOf,
    from: scope.from,
    to: scope.to,
    textFields: TEXT_FIELDS[scope.signal],
    tolerant: tolerantOf(scope),
  })
}

const totalOf = (res: { hits: { total?: estypes.SearchTotalHits | number } }): number => {
  const total = res.hits.total
  return typeof total === 'number' ? total : (total?.value ?? 0)
}

const guardOpts = (guarded: boolean | undefined) => (guarded ? { timeout: esTimeout() } : {})
const transportOpts = (guarded: boolean | undefined) => (guarded ? esTransport() : undefined)

/** the q-parse / timeout translation applies wherever a query bar or the guard is involved */
const run = <T>(s: Scope, guarded: boolean | undefined, op: () => Promise<T>): Promise<T> =>
  s.q?.trim() || guarded ? searchOrInvalidQuery(op, s.q) : op()

const withWarnings = (warnings: string[]): { warnings?: string[] } => (warnings.length ? { warnings } : {})

const status = (res: unknown) => {
  const timedOut = (res as { timed_out?: boolean }).timed_out ?? false
  return { timedOut, partial: timedOut || shardFailures(res) > 0 }
}

const whereQuery = (where: TelemetryFilter[], tolerant: boolean): Q => ({
  bool: { filter: where.map((f) => filterClause(f, tolerant)).filter((c): c is Q => !!c) },
})

// ---- aggregate compilation -------------------------------------------------------------------

interface CompiledMeasure {
  name: string
  agg?: estypes.AggregationsAggregationContainer
  read(bucket: Record<string, unknown>, count: number): MeasureValue
  /** the ES order path for a terms `order` on this measure */
  orderPath: string
}

function percentileValue(raw: unknown): number | null {
  const values = (raw as { values?: Record<string, number | null> } | undefined)?.values ?? {}
  const v = Object.values(values)[0]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function compileMeasure(name: string, m: Measure, index: number, tolerant: boolean, alias: (f: string) => string): CompiledMeasure {
  const id = `m${index}`
  const where = 'where' in m && m.where?.length ? m.where : undefined
  // a measure with a `where` is a filter bucket holding the metric as `v`
  const wrap = (inner: estypes.AggregationsAggregationContainer | undefined) =>
    where
      ? { filter: whereQuery(where, tolerant), ...(inner ? { aggregations: { v: inner } } : {}) }
      : inner
  const leaf = (bucket: Record<string, unknown>): unknown => {
    const node = bucket[id] as Record<string, unknown> | undefined
    return where ? node?.v : node
  }
  const path = (metric: string) => (where ? `${id}>v${metric}` : `${id}${metric}`)

  switch (m.fn) {
    case 'count':
      if (!where) return { name, read: (_b, count) => count, orderPath: '_count' }
      return {
        name,
        agg: wrap(undefined),
        read: (b) => ((b[id] as { doc_count?: number } | undefined)?.doc_count ?? 0),
        orderPath: `${id}>_count`,
      }
    case 'ratio':
      return {
        name,
        agg: wrap(undefined),
        read: (b, count) => (count > 0 ? ((b[id] as { doc_count?: number } | undefined)?.doc_count ?? 0) / count : null),
        orderPath: `${id}>_count`,
      }
    case 'sum':
    case 'avg':
    case 'min':
    case 'max':
    case 'uniq':
    case 'valueCount': {
      const esFn = m.fn === 'uniq' ? 'cardinality' : m.fn === 'valueCount' ? 'value_count' : m.fn
      return {
        name,
        agg: wrap({ [esFn]: { field: m.field } } as estypes.AggregationsAggregationContainer),
        read: (b) => {
          const v = (leaf(b) as { value?: number | null } | undefined)?.value
          return typeof v === 'number' && Number.isFinite(v) ? v : (v ?? null)
        },
        orderPath: path(''),
      }
    }
    case 'percentile':
      return {
        name,
        agg: wrap({ percentiles: { field: m.field, percents: [m.p] } }),
        read: (b) => percentileValue(leaf(b)),
        orderPath: path(`.${m.p}`),
      }
    case 'values':
      return {
        name,
        agg: wrap({ terms: { field: alias(m.field), size: m.size } }),
        read: (b) => ((leaf(b) as { buckets?: Array<{ key: unknown }> } | undefined)?.buckets ?? []).map((x) => String(x.key)),
        orderPath: path(''),
      }
    case 'docs':
      return {
        name,
        agg: wrap({
          top_hits: {
            size: m.size ?? 1,
            sort: m.sort?.length
              ? m.sort.map((s) => ({ [alias(s.field)]: { order: s.direction } }))
              : [{ '@timestamp': { order: 'desc' } }],
            _source: m.fields,
          },
        }),
        read: (b) =>
          ((leaf(b) as { hits?: { hits?: Array<{ _source?: Record<string, unknown> }> } } | undefined)?.hits?.hits ?? []).map(
            (h) => h._source ?? {},
          ),
        orderPath: path(''),
      }
  }
}

function dimensionAgg(
  d: Dimension,
  measures: CompiledMeasure[],
  alias: (f: string) => string,
): estypes.AggregationsAggregationContainer {
  if (d.kind === 'time') {
    return {
      date_histogram: {
        field: '@timestamp',
        fixed_interval: d.every,
        ...(d.offset ? { offset: d.offset } : {}),
        min_doc_count: d.minCount ?? (d.bounds ? 0 : 1),
        ...(d.bounds ? { extended_bounds: { min: d.bounds.min, max: d.bounds.max } as never } : {}),
      },
    }
  }
  const order = d.order
    ? {
        [d.order.by === 'count'
          ? '_count'
          : d.order.by === 'key'
            ? '_key'
            : (measures.find((m) => m.name === d.order!.by)?.orderPath ?? '_count')]: d.order.direction,
      }
    : undefined
  return {
    terms: {
      field: alias(d.field),
      size: d.size,
      ...(d.missing !== undefined ? { missing: d.missing } : {}),
      ...(order ? { order } : {}),
      ...(d.minCount !== undefined ? { min_doc_count: d.minCount } : {}),
    },
  }
}

function measureAggs(measures: CompiledMeasure[]): Aggs {
  const out: Aggs = {}
  measures.forEach((m, i) => {
    if (m.agg) out[`m${i}`] = m.agg
  })
  return out
}

/** dims[0] is outermost: each level holds the next, the last holds the measures */
function nestAggs(dims: Dimension[], measures: CompiledMeasure[], alias: (f: string) => string): Aggs {
  const leaf = measureAggs(measures)
  let inner: Aggs = leaf
  for (let i = dims.length - 1; i >= 0; i--) {
    const agg = dimensionAgg(dims[i]!, measures, alias)
    if (Object.keys(inner).length > 0) agg.aggregations = inner
    inner = { [`d${i}`]: agg }
  }
  return inner
}

function readValues(bucket: Record<string, unknown>, count: number, measures: CompiledMeasure[]): Record<string, MeasureValue> {
  return Object.fromEntries(measures.map((m) => [m.name, m.read(bucket, count)]))
}

function flatten(
  node: Record<string, unknown>,
  dims: Dimension[],
  level: number,
  measures: CompiledMeasure[],
  acc: Omit<Row, 'count' | 'values'>,
  out: Row[],
): void {
  const d = dims[level]!
  const buckets = (node[`d${level}`] as { buckets?: Array<Record<string, unknown>> } | undefined)?.buckets ?? []
  for (const b of buckets) {
    const next: Omit<Row, 'count' | 'values'> =
      d.kind === 'time'
        ? { ...acc, key: { ...acc.key }, bucket: Number(b.key), ...(b.key_as_string ? { bucketAsString: String(b.key_as_string) } : {}) }
        : { ...acc, key: { ...acc.key, [d.field]: String(b.key) } }
    if (level + 1 < dims.length) {
      flatten(b, dims, level + 1, measures, next, out)
    } else {
      const count = Number(b.doc_count ?? 0)
      out.push({ ...next, count, values: readValues(b, count, measures) })
    }
  }
}

// ---- the reader --------------------------------------------------------------------------------

export const esReader: TelemetryReader = {
  async search(s: Scope, page: SearchPage): Promise<SearchResult> {
    const alias = await aliasFor(s.signal, (page.sorts ?? []).map((x) => x.field))
    const compiled = compile(s)
    const res = await run(s, page.guarded, () =>
      esClient.search<Record<string, unknown>>(
        {
          index: READ_INDEX[s.signal],
          ...(page.offset ? { from: page.offset } : {}),
          size: page.limit,
          // an exact count past 10k costs a full scan for a number nobody reads precisely
          track_total_hits: page.countLimit ?? 10_000,
          query: compiled.query,
          sort: sortClause(page.sorts, alias),
          ...(page.fields ? { _source: page.fields } : {}),
          ...guardOpts(page.guarded),
          ignore_unavailable: true,
        },
        transportOpts(page.guarded),
      ),
    )
    return {
      items: res.hits.hits.map((h) => ({ id: h._id ?? '', source: h._source ?? {} })),
      total: totalOf(res),
      took: res.took ?? 0,
      ...status(res),
      ...withWarnings(compiled.warnings),
    }
  },

  /**
   * Returned in the shipped ES-proxy shape (`{ key, key_as_string, doc_count }`) so the Discover
   * histogram parser is literally the same code for every driver.
   */
  async histogram(s: Scope, opts: { interval: string }) {
    const scope = resolveRange(s)
    const compiled = compile(scope)
    const res = await run(scope, true, () =>
      esClient.search(
        {
          index: READ_INDEX[scope.signal],
          size: 0,
          query: compiled.query,
          timeout: esTimeout(),
          ignore_unavailable: true,
          aggregations: {
            series: {
              date_histogram: {
                field: '@timestamp',
                fixed_interval: opts.interval,
                min_doc_count: 0,
                ...(scope.from && scope.to ? { extended_bounds: { min: scope.from, max: scope.to } as never } : {}),
              },
            },
          },
        },
        esTransport(),
      ),
    )
    const buckets = (res.aggregations?.series as { buckets?: Bucket[] })?.buckets ?? []
    return { items: buckets, ...status(res), ...withWarnings(compiled.warnings) }
  },

  async topValues(s: Scope, fields: readonly Field[], size: number | Record<Field, number>, opts = {}) {
    const alias = await aliasFor(s.signal, [...fields])
    const compiled = compile(s)
    // keyed by the name the caller asked for, whichever spelling actually has doc values
    const aggregations = Object.fromEntries(
      fields.map((field) => [
        field,
        {
          terms: {
            field: alias(field),
            size: typeof size === 'number' ? size : (size[field] ?? 10),
            ...(opts.missing !== undefined ? { missing: opts.missing } : {}),
          },
        },
      ]),
    )
    const res = await run(s, opts.guarded, () =>
      esClient.search(
        {
          index: READ_INDEX[s.signal],
          size: 0,
          query: compiled.query,
          ...guardOpts(opts.guarded),
          ignore_unavailable: true,
          aggregations,
        },
        transportOpts(opts.guarded),
      ),
    )
    const items: Record<string, ValueCount[]> = {}
    for (const field of fields) {
      const buckets = (res.aggregations?.[field] as { buckets?: Array<{ key: string; doc_count: number }> })?.buckets ?? []
      items[field] = buckets.map((b) => ({ value: String(b.key), count: b.doc_count }))
    }
    return { items, ...status(res), ...withWarnings(compiled.warnings) }
  },

  async aggregate(s: Scope, q: AggregateQuery): Promise<AggregateResult> {
    const dims = q.by ?? []
    const aliasFields = [
      ...dims.flatMap((d) => (d.kind === 'terms' ? [d.field] : [])),
      ...Object.values(q.measures).flatMap((m) => (m.fn === 'values' ? [m.field] : [])),
    ]
    const alias = await aliasFor(s.signal, aliasFields)
    const tolerant = tolerantOf(s)
    const measures = Object.entries(q.measures).map(([name, m], i) => compileMeasure(name, m, i, tolerant, alias))
    const compiled = compile(s)
    const aggregations = dims.length > 0 ? nestAggs(dims, measures, alias) : measureAggs(measures)
    const res = await run(s, q.guarded, () =>
      esClient.search(
        {
          index: READ_INDEX[s.signal],
          size: 0,
          ...(dims.length === 0 ? { track_total_hits: q.countLimit ?? true } : {}),
          query: compiled.query,
          ...guardOpts(q.guarded),
          ignore_unavailable: true,
          ...(Object.keys(aggregations).length > 0 ? { aggregations } : {}),
        },
        transportOpts(q.guarded),
      ),
    )
    const rows: Row[] = []
    const root = (res.aggregations ?? {}) as Record<string, unknown>
    if (dims.length === 0) {
      const count = totalOf(res)
      rows.push({ key: {}, count, values: readValues(root, count, measures) })
    } else {
      flatten(root, dims, 0, measures, { key: {} }, rows)
    }
    return { rows, ...status(res), ...withWarnings(compiled.warnings) }
  },

  async sampledKeys(s: Scope, field: Field): Promise<string[]> {
    const keys = new Set<string>()
    try {
      const res = await esClient.search<Record<string, Record<string, unknown> | undefined>>(
        {
          index: READ_INDEX[s.signal],
          size: 50,
          sort: [{ '@timestamp': { order: 'desc' } }],
          query: {
            bool: {
              filter: [compile({ ...s, q: undefined, from: undefined, to: undefined }).query, { exists: { field } }],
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
  },

  async byId(signal: Signal, workspaceId: string, id: string): Promise<Hit | null> {
    const res = await esClient.search<Record<string, unknown>>(
      {
        index: READ_INDEX[signal],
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
  },

  async trace(workspaceId: string, traceId: string, limit: number) {
    const s: Scope = { signal: 'traces', workspaceId }
    const res = await run(s, true, () =>
      esClient.search<Record<string, unknown>>(
        {
          index: READ_INDEX.traces,
          size: limit,
          sort: [{ startTime: { order: 'asc' } }],
          query: { bool: { filter: [{ term: { workspaceId } }, { term: { trace_id: traceId } }] } },
          timeout: esTimeout(),
          ignore_unavailable: true,
        },
        esTransport(),
      ),
    )
    const spans = res.hits.hits.map((h) => h._source!).filter(Boolean)
    const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? spans.length)
    return { spans, total }
  },

  /**
   * A `terms` aggregation on `trace_id` with a `top_hits` for the root span: fetching every span
   * and grouping in memory is unbounded in exactly the situation you most want the list to work.
   */
  async traceGroups(s: Scope, limit: number) {
    const compiled = compile({ ...s, signal: 'traces' })
    const res = await run(s, true, () =>
      esClient.search(
        {
          index: READ_INDEX.traces,
          size: 0,
          query: compiled.query,
          timeout: esTimeout(),
          ignore_unavailable: true,
          aggregations: {
            traces: {
              terms: { field: 'trace_id', size: limit, order: { start: 'desc' } },
              aggregations: {
                start: { min: { field: 'startTime' } },
                end: { max: { field: 'endTime' } },
                errors: { filter: { term: { status: 'error' } } },
                services: { terms: { field: 'service.name', size: 10 } },
                // the root is the span with no parent; falling back to the earliest span
                // keeps a trace whose root has not landed yet from rendering blank
                root: {
                  top_hits: {
                    size: 1,
                    sort: [{ parent_span_id: { order: 'asc', missing: '_first' } }, { startTime: { order: 'asc' } }],
                    _source: ['service.name', 'name', 'startTime'],
                  },
                },
              },
            },
            distinct: { cardinality: { field: 'trace_id' } },
          },
        },
        esTransport(),
      ),
    )
    const buckets =
      (res.aggregations?.traces as { buckets?: Array<Record<string, unknown> & { key: string; doc_count: number }> })
        ?.buckets ?? []
    const items: TraceGroup[] = buckets.map((bucket) => ({
      traceId: bucket.key,
      spanCount: bucket.doc_count,
      start: (bucket.start as { value_as_string?: string })?.value_as_string,
      end: (bucket.end as { value_as_string?: string })?.value_as_string,
      errorCount: (bucket.errors as { doc_count?: number })?.doc_count ?? 0,
      services: ((bucket.services as { buckets?: Array<{ key: string }> })?.buckets ?? []).map((b) => b.key),
      root:
        (bucket.root as { hits?: { hits?: Array<{ _source?: Record<string, unknown> }> } })?.hits?.hits?.[0]?._source ??
        null,
    }))
    return {
      items,
      distinct: (res.aggregations?.distinct as { value?: number })?.value ?? items.length,
      ...status(res),
      ...withWarnings(compiled.warnings),
    }
  },

  /**
   * `terminate_after: 1` stops every shard at its first match, so the cost does not grow with
   * the window; that is why this probe may look back further than a search is allowed to.
   */
  async arrival(s: Scope): Promise<boolean> {
    const compiled = compile(s)
    const res = await run(s, true, () =>
      esClient.search(
        {
          index: READ_INDEX[s.signal],
          size: 0,
          terminate_after: 1,
          track_total_hits: 1,
          query: compiled.query,
          timeout: esTimeout(),
          ignore_unavailable: true,
        },
        esTransport(),
      ),
    )
    return totalOf(res) > 0
  },
}
