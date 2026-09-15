import type { estypes } from '@elastic/elasticsearch'
import { pino } from 'pino'
import { config } from '../../config.js'
import { esClient } from '../../events/index.js'
import { arrivalIndex, buildQuery, searchOrInvalidQuery, shardFailures } from './search.js'
import { esTimeout, esTransport } from './query-guard.js'
import { TRACE_READ_INDEX } from './store.js'
import type { ServiceEdgeInput, TelemetryFilter, TraceSearchInput } from './schemas.js'

/**
 * PLAN_7 T3 — trace assembly, waterfall shape and the service-edge rollup.
 *
 * Ingest already writes spans (T0). Everything here is read-side: turning a pile
 * of independent span documents back into the two things a person wants — "which
 * requests were slow or broke" and "what does this one request actually do".
 *
 * A partial trace is normal, not an error. Spans arrive out of order, a parent may
 * still be in flight, and one service's collector may be behind another's — so an
 * orphan span is reparented to the root rather than dropped, and a trace with no
 * root at all gets a synthetic one.
 */

const log = pino({ name: 'telemetry-traces', level: config.LOG_LEVEL })

/** Traces per search page. A terms agg on `trace_id` is the cost driver here. */
const MAX_TRACES = 200
/** Spans in one assembled trace. Past this a waterfall is unreadable anyway. */
const MAX_SPANS = 2000

export interface SpanDoc {
  trace_id: string
  span_id: string
  parent_span_id: string | null
  name: string
  kind: string
  startTime: string
  endTime: string
  durationMs: number
  status: 'unset' | 'ok' | 'error'
  statusMessage?: string
  'service.name'?: string
  'service.version'?: string
  'host.name'?: string
  nodeId?: string | null
  events?: Array<Record<string, unknown>>
  attributes?: Record<string, unknown>
  '@timestamp': string
}

// ---- search ------------------------------------------------------------------------------

export interface TraceSummary {
  traceId: string
  rootService: string | null
  rootOperation: string | null
  startTime: string
  durationMs: number
  spanCount: number
  errorCount: number
  services: string[]
}

/**
 * Trace list. Built as a `terms` aggregation on `trace_id` with a `top_hits` for
 * the root span, because the alternative — fetching every span and grouping in
 * memory — is unbounded in exactly the situation you most want the list to work.
 *
 * `min duration` and `errors only` are applied as bucket selectors on the
 * aggregated trace, not on individual spans: a trace is slow or broken as a whole,
 * and filtering spans first would surface traces whose *root* is neither.
 */
export async function searchTraces(
  workspaceId: string,
  input: TraceSearchInput,
): Promise<{ items: TraceSummary[]; total: number; timedOut: boolean; partial: boolean }> {
  const filters = [...(input.filters ?? [])]
  if (input.service) filters.push({ field: 'service.name', op: 'eq', value: input.service })
  if (input.operation) filters.push({ field: 'name', op: 'eq', value: input.operation })

  const query = buildQuery({ workspaceId, q: input.q, filters, from: input.from, to: input.to })

  const res = await searchOrInvalidQuery(() => esClient.search({
    index: TRACE_READ_INDEX,
    size: 0,
    query,
    timeout: esTimeout(),
    ignore_unavailable: true,
    aggregations: {
      traces: {
        terms: {
          field: 'trace_id',
          size: Math.min(input.limit + input.offset, MAX_TRACES),
          order: { start: 'desc' },
        },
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
  }, esTransport()), input.q)

  const buckets =
    (
      res.aggregations?.traces as {
        buckets?: Array<Record<string, unknown> & { key: string; doc_count: number }>
      }
    )?.buckets ?? []

  const items: TraceSummary[] = []
  for (const bucket of buckets) {
    const start = (bucket.start as { value_as_string?: string; value?: number })?.value_as_string
    const end = (bucket.end as { value_as_string?: string; value?: number })?.value_as_string
    const durationMs = start && end ? Math.max(0, Date.parse(end) - Date.parse(start)) : 0
    const errorCount = (bucket.errors as { doc_count?: number })?.doc_count ?? 0
    const rootHit = (
      bucket.root as { hits?: { hits?: Array<{ _source?: Record<string, unknown> }> } }
    )?.hits?.hits?.[0]?._source

    if (input.minDurationMs && durationMs < input.minDurationMs) continue
    if (input.errorsOnly && errorCount === 0) continue

    items.push({
      traceId: bucket.key,
      rootService: (rootHit?.['service.name'] as string) ?? null,
      rootOperation: (rootHit?.name as string) ?? null,
      startTime: start ?? new Date(0).toISOString(),
      durationMs,
      spanCount: bucket.doc_count,
      errorCount,
      services: (
        (bucket.services as { buckets?: Array<{ key: string }> })?.buckets ?? []
      ).map((b) => b.key),
    })
  }

  const total = (res.aggregations?.distinct as { value?: number })?.value ?? items.length
  return {
    items: items.slice(input.offset, input.offset + input.limit),
    total,
    timedOut: res.timed_out ?? false,
    partial: (res.timed_out ?? false) || shardFailures(res) > 0,
  }
}

// ---- one trace ---------------------------------------------------------------------------

export interface TraceSpanNode extends SpanDoc {
  depth: number
  /** ms from the trace's first span — the waterfall's x offset */
  offsetMs: number
  /** true when this span's parent never arrived and it was reparented to the root */
  orphan?: boolean
}

export interface AssembledTrace {
  traceId: string
  startTime: string
  endTime: string
  durationMs: number
  spanCount: number
  errorCount: number
  services: string[]
  /** flattened depth-first — the waterfall renders top to bottom in this order */
  spans: TraceSpanNode[]
  /** true when the span list hit MAX_SPANS and the tail was not read */
  truncated: boolean
}

export async function getTrace(workspaceId: string, traceId: string): Promise<AssembledTrace | null> {
  const res = await searchOrInvalidQuery(() => esClient.search<SpanDoc>({
    index: TRACE_READ_INDEX,
    size: MAX_SPANS,
    sort: [{ startTime: { order: 'asc' } }],
    query: { bool: { filter: [{ term: { workspaceId } }, { term: { trace_id: traceId } }] } },
    timeout: esTimeout(),
    ignore_unavailable: true,
  }, esTransport()))
  const spans = res.hits.hits.map((h) => h._source!).filter(Boolean)
  if (spans.length === 0) return null

  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? spans.length)
  return assembleTrace(traceId, spans, total > spans.length)
}

/**
 * Span list → depth-first tree, flattened for rendering.
 *
 * Exported because the assembly rules are the interesting part and deserve a test
 * without an Elasticsearch round trip.
 */
export function assembleTrace(traceId: string, spans: SpanDoc[], truncated = false): AssembledTrace {
  const byId = new Map(spans.map((s) => [s.span_id, s]))
  const children = new Map<string, SpanDoc[]>()
  const roots: SpanDoc[] = []
  const orphans = new Set<string>()

  for (const span of spans) {
    const parent = span.parent_span_id
    // no parent = a real root. A parent we never received = an orphan, which is
    // what a partial trace looks like — reparent it rather than lose the span.
    if (!parent || !byId.has(parent)) {
      if (parent) orphans.add(span.span_id)
      roots.push(span)
      continue
    }
    const list = children.get(parent)
    if (list) list.push(span)
    else children.set(parent, [span])
  }

  const startMs = Math.min(...spans.map((s) => Date.parse(s.startTime) || 0))
  const endMs = Math.max(...spans.map((s) => Date.parse(s.endTime) || 0))

  const out: TraceSpanNode[] = []
  const seen = new Set<string>()
  const walk = (span: SpanDoc, depth: number): void => {
    // a cyclic parent chain is impossible in a well-formed trace and fatal here,
    // so the guard is cheap insurance against a malformed exporter
    if (seen.has(span.span_id)) return
    seen.add(span.span_id)
    out.push({
      ...span,
      depth,
      offsetMs: Math.max(0, (Date.parse(span.startTime) || startMs) - startMs),
      ...(orphans.has(span.span_id) ? { orphan: true } : {}),
    })
    for (const child of children.get(span.span_id) ?? []) walk(child, depth + 1)
  }
  for (const root of roots.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime))) walk(root, 0)

  return {
    traceId,
    startTime: new Date(startMs).toISOString(),
    endTime: new Date(endMs).toISOString(),
    durationMs: Math.max(0, endMs - startMs),
    spanCount: spans.length,
    errorCount: spans.filter((s) => s.status === 'error').length,
    services: [...new Set(spans.map((s) => s['service.name']).filter(Boolean) as string[])],
    spans: out,
    truncated,
  }
}

// ---- service map ---------------------------------------------------------------------------

export interface ServiceEdge {
  source: string
  target: string
  count: number
  errorCount: number
  errorRate: number
  p95DurationMs: number
  avgDurationMs: number
}

export interface ServiceEdgeGraph {
  nodes: Array<{ name: string; spanCount: number; errorCount: number; p95DurationMs: number }>
  edges: ServiceEdge[]
  /** spans read to build this — see the note below on why it is capped */
  sampled: number
  truncated: boolean
}

/**
 * `parent.service.name → child.service.name` counts with error rate and p95.
 *
 * Elasticsearch cannot join a span to its parent, so this reads a bounded window of
 * recent spans and does the join in memory. That cap is the honest trade: a service
 * map over "everything ever" would need either a parent-service field stamped at
 * ingest (a schema change T3 does not need) or a second pass per span. The sample
 * size is returned so the UI can say what it is showing rather than implying it is
 * the whole picture.
 */
export async function serviceEdges(
  workspaceId: string,
  input: ServiceEdgeInput,
): Promise<ServiceEdgeGraph> {
  const filter: estypes.QueryDslQueryContainer[] = [{ term: { workspaceId } }]
  if (input.from || input.to) {
    filter.push({
      range: { '@timestamp': { ...(input.from ? { gte: input.from } : {}), ...(input.to ? { lte: input.to } : {}) } },
    })
  }

  const res = await esClient.search<
    Pick<SpanDoc, 'span_id' | 'parent_span_id' | 'durationMs' | 'status'> & { 'service.name'?: string }
  >({
    index: TRACE_READ_INDEX,
    size: input.sampleSize,
    sort: [{ '@timestamp': { order: 'desc' } }],
    query: { bool: { filter } },
    _source: ['span_id', 'parent_span_id', 'service.name', 'durationMs', 'status'],
    timeout: esTimeout(),
    ignore_unavailable: true,
  }, esTransport())

  const spans = res.hits.hits.map((h) => h._source!).filter(Boolean)
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? spans.length)
  if (total > spans.length) {
    log.debug({ workspaceId, sampled: spans.length, total }, 'service map sampled a window, not the full range')
  }

  const serviceOf = new Map<string, string>()
  for (const s of spans) if (s['service.name']) serviceOf.set(s.span_id, s['service.name'])

  interface Acc {
    count: number
    errorCount: number
    durations: number[]
  }
  const edges = new Map<string, Acc>()
  const nodes = new Map<string, Acc>()

  const push = (map: Map<string, Acc>, key: string, span: (typeof spans)[number]): void => {
    let acc = map.get(key)
    if (!acc) {
      acc = { count: 0, errorCount: 0, durations: [] }
      map.set(key, acc)
    }
    acc.count += 1
    if (span.status === 'error') acc.errorCount += 1
    if (typeof span.durationMs === 'number') acc.durations.push(span.durationMs)
  }

  for (const span of spans) {
    const child = span['service.name']
    if (!child) continue
    push(nodes, child, span)
    const parentService = span.parent_span_id ? serviceOf.get(span.parent_span_id) : undefined
    // same-service parent is an internal call, not an edge on a SERVICE map — it
    // would draw every service with a self-loop and say nothing
    if (!parentService || parentService === child) continue
    push(edges, `${parentService} ${child}`, span)
  }

  return {
    nodes: [...nodes.entries()].map(([name, acc]) => ({
      name,
      spanCount: acc.count,
      errorCount: acc.errorCount,
      p95DurationMs: percentile(acc.durations, 95),
    })),
    edges: [...edges.entries()].map(([key, acc]) => {
      const [source, target] = key.split(' ') as [string, string]
      return {
        source,
        target,
        count: acc.count,
        errorCount: acc.errorCount,
        errorRate: acc.count ? round(acc.errorCount / acc.count, 4) : 0,
        p95DurationMs: percentile(acc.durations, 95),
        avgDurationMs: acc.durations.length
          ? round(acc.durations.reduce((a, b) => a + b, 0) / acc.durations.length, 2)
          : 0,
      }
    }),
    sampled: spans.length,
    truncated: total > spans.length,
  }
}

/** Distinct operations for a service — the trace list's operation picker. */
export async function traceOperations(
  workspaceId: string,
  service: string | undefined,
): Promise<{ services: string[]; operations: string[] }> {
  const filter: estypes.QueryDslQueryContainer[] = [{ term: { workspaceId } }]
  if (service) filter.push({ term: { 'service.name': service } })
  const res = await esClient.search({
    index: TRACE_READ_INDEX,
    size: 0,
    query: { bool: { filter } },
    timeout: esTimeout(),
    ignore_unavailable: true,
    aggregations: {
      services: { terms: { field: 'service.name', size: 100 } },
      operations: { terms: { field: 'name', size: 200 } },
    },
  }, esTransport())
  const keys = (agg: unknown): string[] =>
    ((agg as { buckets?: Array<{ key: string }> })?.buckets ?? []).map((b) => String(b.key))
  return {
    services: keys(res.aggregations?.services),
    operations: keys(res.aggregations?.operations),
  }
}

/** O7 — the onboarding probe for a signal with no nodeId (see `arrivalIndex`). */
export const traceArrival = (workspaceId: string, input: { filters?: TelemetryFilter[]; from: string }) =>
  arrivalIndex({ index: TRACE_READ_INDEX }, workspaceId, input)

// ---- helpers ---------------------------------------------------------------------------------

const round = (n: number, dp = 2): number => {
  const f = 10 ** dp
  return Math.round(n * f) / f
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return round(sorted[Math.max(0, idx)]!)
}
