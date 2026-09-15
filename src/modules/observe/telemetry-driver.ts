import type { estypes } from '@elastic/elasticsearch'
import { esClient } from '../../events/index.js'
import { SEVERITIES } from '../telemetry/schemas.js'
import { LOG_READ_INDEX, TRACE_READ_INDEX } from '../telemetry/store.js'
import { METRIC_INDEX } from './service.js'
import type { MetricPoint, ScrapeContext } from './drivers.js'
import type { MetricKey, TelemetryMetricDef } from './schemas.js'
import { parseTelemetryExpr, type ExprFunction, type ExprPredicate, type ParsedExpr, type PredicateOp, type TelemetrySource } from './telemetry-expr.js'

/**
 * PLAN_7 T4 — the `telemetry` scrape driver.
 *
 * Every other observe driver reaches OUT to something the customer runs. This one
 * reads the datastreams we already own (`ibrahim-logs`, `ibrahim-traces`,
 * `ibrahim-metrics`) and returns the same `MetricPoint[]` as the rest — which is the
 * whole point of doing service monitoring this way: the scraper worker, SLO
 * evaluation, `computedStatus`, the panel builder and dashboards then work over
 * telemetry with no further change.
 *
 * The expression language it reads lives in `telemetry-expr.ts`.
 */

// ---- query building ----------------------------------------------------------------------

const SEVERITY_ORDER = new Map<string, number>(SEVERITIES.map((s, i) => [s, i]))
const NUMERIC = /^-?\d+(\.\d+)?$/

const INDEX_FOR_SOURCE: Record<TelemetrySource, string> = {
  logs: LOG_READ_INDEX,
  traces: TRACE_READ_INDEX,
  metrics: METRIC_INDEX,
}

/**
 * `severity` is a keyword, so an ordered comparison has to become the set of levels
 * that satisfy it. `severity>=ERROR` meaning "ERROR or FATAL" is the single most
 * common thing anyone asks a log store, and a lexical range on a keyword would
 * quietly answer a different question.
 */
function severityClause(op: PredicateOp, value: string): estypes.QueryDslQueryContainer {
  const level = SEVERITY_ORDER.get(value.toUpperCase())
  if (level === undefined) return { term: { severity: value } }
  const keep = SEVERITIES.filter((s, i) => {
    switch (op) {
      case '>=': return i >= level
      case '>': return i > level
      case '<=': return i <= level
      case '<': return i < level
      case '!=': return i !== level
      default: return i === level
    }
  })
  return { terms: { severity: [...keep] } }
}

export function predicateClause(p: ExprPredicate): estypes.QueryDslQueryContainer {
  if (p.field === 'severity') return severityClause(p.op, p.value)
  const value: string | number = NUMERIC.test(p.value) ? Number(p.value) : p.value
  switch (p.op) {
    case '>=': return { range: { [p.field]: { gte: value } } }
    case '>': return { range: { [p.field]: { gt: value } } }
    case '<=': return { range: { [p.field]: { lte: value } } }
    case '<': return { range: { [p.field]: { lt: value } } }
    case '!=': return { bool: { must_not: [{ term: { [p.field]: value } }] } }
    default: return { term: { [p.field]: value } }
  }
}

/**
 * The scope every metric in one scrape shares: this tenant, this service, this
 * environment, this interval. `metrics` documents carry the service under
 * `labels.*` because they keep the SHIPPED metric shape (D2) rather than the §4
 * identity block — same question, different field name.
 */
export function sourceFilters(
  source: TelemetrySource,
  scope: { workspaceId: string; service: string; environment?: string; windowSeconds: number },
): estypes.QueryDslQueryContainer[] {
  const serviceField = source === 'metrics' ? 'labels.service' : 'service.name'
  const envField = source === 'metrics' ? 'labels.environment' : 'environment'
  return [
    { term: { workspaceId: scope.workspaceId } },
    { term: { [serviceField]: scope.service } },
    ...(scope.environment ? [{ term: { [envField]: scope.environment } } as estypes.QueryDslQueryContainer] : []),
    { range: { '@timestamp': { gte: `now-${scope.windowSeconds}s`, lte: 'now' } } },
  ]
}

/** The value aggregation for a statistical function over `field`. */
function valueAgg(fn: ExprFunction, field: string): estypes.AggregationsAggregationContainer {
  switch (fn) {
    case 'sum': return { sum: { field } }
    case 'min': return { min: { field } }
    case 'max': return { max: { field } }
    case 'last': return { top_hits: { size: 1, sort: [{ '@timestamp': { order: 'desc' } }], _source: [field] } }
    case 'p50': return { percentiles: { field, percents: [50] } }
    case 'p95': return { percentiles: { field, percents: [95] } }
    case 'p99': return { percentiles: { field, percents: [99] } }
    default: return { avg: { field } }
  }
}

const PERCENT_OF: Partial<Record<ExprFunction, string>> = { p50: '50.0', p95: '95.0', p99: '99.0' }

/**
 * One sub-aggregation per mapped metric, all under a single search per source. Every
 * metric is wrapped in a `filter` agg so `count()`, `rate(...)` and `avg(field)` can
 * share one round trip without their conditions leaking into each other.
 */
export function metricAggregation(source: TelemetrySource, parsed: ParsedExpr): estypes.AggregationsAggregationContainer {
  const inner = parsed.predicate ? predicateClause(parsed.predicate) : { match_all: {} }
  if (parsed.fn === 'count' || parsed.fn === 'rate') return { filter: inner }
  // on `metrics` the argument names a metric; on logs/traces it is a numeric field
  const field = source === 'metrics' ? 'value' : parsed.field!
  const scope: estypes.QueryDslQueryContainer =
    source === 'metrics' ? { term: { metric: parsed.field! } } : inner
  return { filter: scope, aggregations: { v: valueAgg(parsed.fn, field) } }
}

/** Read the number back out of whichever agg shape `metricAggregation` produced. */
export function readMetricAgg(parsed: ParsedExpr, raw: unknown, totalDocs: number): number | null {
  if (!raw || typeof raw !== 'object') return null
  const bucket = raw as { doc_count?: number; v?: unknown }
  if (parsed.fn === 'count') return bucket.doc_count ?? 0
  if (parsed.fn === 'rate') {
    // a window with no documents is not "0% errors" — it is nothing to measure, and
    // writing 0 would paint a service healthy on the strength of its own silence
    if (!totalDocs) return null
    return Math.min(100, ((bucket.doc_count ?? 0) / totalDocs) * 100)
  }
  const v = bucket.v
  if (!v || typeof v !== 'object') return null
  const percent = PERCENT_OF[parsed.fn]
  if (percent) {
    const values = (v as { values?: Record<string, number | null> }).values
    const value = values?.[percent]
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }
  if (parsed.fn === 'last') {
    const source = (v as { hits?: { hits?: Array<{ _source?: Record<string, unknown> }> } }).hits?.hits?.[0]?._source
    const value = source ? readPath(source, 'value') ?? readPath(source, Object.keys(source)[0] ?? '') : null
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }
  const value = (v as { value?: number | null }).value
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readPath(source: Record<string, unknown>, path: string): unknown {
  if (path in source) return source[path]
  let cur: unknown = source
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

// ---- the driver --------------------------------------------------------------------------

export interface TelemetryScrapeScope {
  service: string
  environment?: string
  windowSeconds: number
}

/**
 * One search per signal, not one per metric: a service mapping six metrics off its
 * traces costs a single round trip. A signal the service has never emitted returns
 * no documents and therefore no points — `ignore_unavailable` keeps that from being
 * an error on a workspace whose trace datastream does not exist yet.
 */
export async function runTelemetryScrape(
  ctx: ScrapeContext,
  scope: TelemetryScrapeScope,
  mapping: Array<[MetricKey, TelemetryMetricDef]>,
): Promise<MetricPoint[]> {
  const bySource = new Map<TelemetrySource, Array<[MetricKey, ParsedExpr]>>()
  for (const [key, def] of mapping) {
    const parsed = parseTelemetryExpr(def.expr)
    const list = bySource.get(def.from) ?? []
    list.push([key, parsed])
    bySource.set(def.from, list)
  }

  const points: MetricPoint[] = []
  for (const [source, metrics] of bySource) {
    const res = await esClient.search({
      index: INDEX_FOR_SOURCE[source],
      size: 0,
      track_total_hits: true,
      ignore_unavailable: true,
      query: { bool: { filter: sourceFilters(source, { workspaceId: ctx.workspaceId, ...scope }) } },
      aggregations: Object.fromEntries(metrics.map(([key, parsed]) => [key, metricAggregation(source, parsed)])),
    })
    const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
    for (const [key, parsed] of metrics) {
      const value = readMetricAgg(parsed, res.aggregations?.[key], total)
      if (value == null) continue
      points.push({ metric: key, value, labels: { service: scope.service, signal: source } })
    }
  }
  return points
}
