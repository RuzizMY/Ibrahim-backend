import { telemetryReader, type Measure, type MeasureValue, type TelemetryFilter } from '../../telemetry-store/index.js'
import { SEVERITIES } from '../telemetry/schemas.js'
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

/**
 * `severity` is a keyword, so an ordered comparison has to become the set of levels
 * that satisfy it. `severity>=ERROR` meaning "ERROR or FATAL" is the single most
 * common thing anyone asks a log store, and a lexical range on a keyword would
 * quietly answer a different question.
 */
function severityFilters(op: PredicateOp, value: string): TelemetryFilter[] {
  const level = SEVERITY_ORDER.get(value.toUpperCase())
  if (level === undefined) return [{ field: 'severity', op: 'eq', value }]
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
  // no level satisfies it (`<TRACE`): match nothing — every document has a timestamp
  if (keep.length === 0) return [{ field: '@timestamp', op: 'missing' }]
  return [{ field: 'severity', op: 'in', value: keep.join(',') }]
}

export function predicateFilters(p: ExprPredicate): TelemetryFilter[] {
  if (p.field === 'severity') return severityFilters(p.op, p.value)
  switch (p.op) {
    case '>=': return [{ field: p.field, op: 'gte', value: p.value }]
    case '>': return [{ field: p.field, op: 'gt', value: p.value }]
    case '<=': return [{ field: p.field, op: 'lte', value: p.value }]
    case '<': return [{ field: p.field, op: 'lt', value: p.value }]
    case '!=': return [{ field: p.field, op: 'neq', value: p.value }]
    default: return [{ field: p.field, op: 'eq', value: p.value }]
  }
}

/**
 * The scope every metric in one scrape shares: this tenant, this service, this
 * environment, this interval. `metrics` documents carry the service under
 * `labels.*` because they keep the SHIPPED metric shape (D2) rather than the §4
 * identity block — same question, different field name.
 */
export function sourceScope(
  source: TelemetrySource,
  scope: { workspaceId: string; service: string; environment?: string; windowSeconds: number },
): { signal: TelemetrySource; workspaceId: string; filters: TelemetryFilter[]; from: string; to: string } {
  const serviceField = source === 'metrics' ? 'labels.service' : 'service.name'
  const envField = source === 'metrics' ? 'labels.environment' : 'environment'
  return {
    signal: source,
    workspaceId: scope.workspaceId,
    filters: [
      { field: serviceField, op: 'eq', value: scope.service },
      ...(scope.environment ? [{ field: envField, op: 'eq' as const, value: scope.environment }] : []),
    ],
    from: `now-${scope.windowSeconds}s`,
    to: 'now',
  }
}

/** The measure for a statistical function over `field`. */
function valueMeasure(fn: ExprFunction, field: string, where: TelemetryFilter[] | undefined): Measure {
  const w = where?.length ? { where } : {}
  switch (fn) {
    case 'sum':
    case 'min':
    case 'max':
      return { fn, field, ...w }
    case 'last': return { fn: 'docs', fields: [field], size: 1, ...w }
    case 'p50': return { fn: 'percentile', field, p: 50, ...w }
    case 'p95': return { fn: 'percentile', field, p: 95, ...w }
    case 'p99': return { fn: 'percentile', field, p: 99, ...w }
    default: return { fn: 'avg', field, ...w }
  }
}

const PERCENT_OF: Partial<Record<ExprFunction, string>> = { p50: '50.0', p95: '95.0', p99: '99.0' }

/**
 * One measure per mapped metric, all in a single read per source. Every measure
 * carries its own condition so `count()`, `rate(...)` and `avg(field)` can share
 * one round trip without their conditions leaking into each other.
 */
export function metricMeasure(source: TelemetrySource, parsed: ParsedExpr): Measure {
  const inner = parsed.predicate ? predicateFilters(parsed.predicate) : undefined
  if (parsed.fn === 'count' || parsed.fn === 'rate') return inner ? { fn: 'count', where: inner } : { fn: 'count' }
  // on `metrics` the argument names a metric; on logs/traces it is a numeric field
  const field = source === 'metrics' ? 'value' : parsed.field!
  const where: TelemetryFilter[] | undefined =
    source === 'metrics' ? [{ field: 'metric', op: 'eq', value: parsed.field! }] : inner
  return valueMeasure(parsed.fn, field, where)
}

/** A measure's answer in the bucket shape `readMetricAgg` reads. */
function asBucket(parsed: ParsedExpr, value: MeasureValue | undefined): Record<string, unknown> {
  if (parsed.fn === 'count' || parsed.fn === 'rate') return { doc_count: typeof value === 'number' ? value : 0 }
  const percent = PERCENT_OF[parsed.fn]
  if (percent) return { v: { values: { [percent]: value } } }
  if (parsed.fn === 'last') return { v: { hits: { hits: (Array.isArray(value) ? value : []).map((doc) => ({ _source: doc })) } } }
  return { v: { value } }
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
    const res = await telemetryReader.aggregate(sourceScope(source, { workspaceId: ctx.workspaceId, ...scope }), {
      measures: Object.fromEntries(metrics.map(([key, parsed]) => [key, metricMeasure(source, parsed)])),
    })
    const row = res.rows[0]
    const total = row?.count ?? 0
    for (const [key, parsed] of metrics) {
      const value = readMetricAgg(parsed, asBucket(parsed, row?.values[key]), total)
      if (value == null) continue
      points.push({ metric: key, value, labels: { service: scope.service, signal: source } })
    }
  }
  return points
}
