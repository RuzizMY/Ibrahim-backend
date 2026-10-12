import type { estypes } from '@elastic/elasticsearch'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { esClient } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { slugify } from '../../lib/ids.js'
import { vault } from '../../lib/vault.js'
import { registerCountProvider } from '../overview/registry.js'
import {
  RANGES,
  SCRAPE_SECRET_KEYS,
  SCRAPE_SECRET_KEY_LIST,
  type MetricAgg,
  type MetricKey,
  type RangeKey,
  type ScrapeConfig,
  type SloConfig,
} from './schemas.js'
import { computeStatus, errorBudget, type ErrorBudget, type ServiceStatus } from './status.js'

export type MonitoredServiceRow = typeof monitoredServices.$inferSelect

/** ES datastream holding normalized metric points (§11.2). */
export const METRIC_INDEX = 'ibrahim-metrics'

/** timeseries downsampling ceiling (§11.2) — 7d+ requests widen the bucket to stay under it. */
export const MAX_BUCKETS = 200
const UPTIME_BUCKETS = 20

export async function loadService(workspaceId: string, id: string): Promise<MonitoredServiceRow> {
  const [row] = await db
    .select()
    .from(monitoredServices)
    .where(and(eq(monitoredServices.id, id), eq(monitoredServices.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('service', id)
  return row
}

/** For the ES scrape driver — resolve a data source and assert it is elasticsearch. */
export async function loadEsSource(sourceId: string): Promise<{ config: unknown; type: string }> {
  const [row] = await db
    .select({ config: dataSources.config, type: dataSources.type })
    .from(dataSources)
    .where(eq(dataSources.id, sourceId))
    .limit(1)
  if (!row) throw errors.notFound('data source', sourceId)
  if (row.type !== 'elasticsearch') throw errors.badRequest('wrong_source_type', 'scrape source must be elasticsearch')
  return row
}

/** Per-workspace unique service slug (§3.1) — suffix on collision. */
export async function uniqueServiceSlug(workspaceId: string, name: string, excludeId?: string): Promise<string> {
  const base = slugify(name) || 'service'
  for (let i = 0; i < 20; i++) {
    const slug = i === 0 ? base : `${base}-${i}`
    const [clash] = await db
      .select({ id: monitoredServices.id })
      .from(monitoredServices)
      .where(and(eq(monitoredServices.workspaceId, workspaceId), eq(monitoredServices.slug, slug)))
      .limit(1)
    if (!clash || clash.id === excludeId) return slug
  }
  return `${base}-${Date.now()}`
}

// ---- scrape auth secrets (§22.1) ----------------------------------------------------

/**
 * Split write-only auth material out of a validated scrape config. The returned
 * config is what gets stored in the jsonb column (never any plaintext secret);
 * `secrets` is what the caller vaults under `monitored_service`. `clearKeys`
 * lists vault keys the new config no longer uses — e.g. switching bearer→basic
 * or auth→none — so stale material is removed rather than left dangling.
 */
export function splitScrapeSecrets(scrape: ScrapeConfig): {
  scrape: ScrapeConfig
  secrets: Record<string, string>
  clearKeys: string[]
} {
  // elasticsearch scrapes borrow the data source's credentials, and the telemetry
  // and model ones read our own store — none carries outbound auth of its own
  if (scrape.type === 'elasticsearch' || scrape.type === 'telemetry' || scrape.type === 'model' || !scrape.auth) {
    return { scrape, secrets: {}, clearKeys: [...SCRAPE_SECRET_KEY_LIST] }
  }
  const auth = scrape.auth
  if (auth.type === 'none') {
    return { scrape: { ...scrape, auth }, secrets: {}, clearKeys: [...SCRAPE_SECRET_KEY_LIST] }
  }
  if (auth.type === 'bearer') {
    const { token, ...rest } = auth
    return {
      scrape: { ...scrape, auth: rest },
      secrets: token ? { [SCRAPE_SECRET_KEYS.token]: token } : {},
      clearKeys: [SCRAPE_SECRET_KEYS.password],
    }
  }
  const { password, ...rest } = auth
  return {
    scrape: { ...scrape, auth: rest },
    secrets: password ? { [SCRAPE_SECRET_KEYS.password]: password } : {},
    clearKeys: [SCRAPE_SECRET_KEYS.token],
  }
}

/** Persist the split-out auth material and drop keys the config no longer uses. */
export async function persistScrapeSecrets(
  workspaceId: string,
  serviceId: string,
  split: { secrets: Record<string, string>; clearKeys: string[] },
): Promise<void> {
  for (const [key, value] of Object.entries(split.secrets)) {
    await vault.put(workspaceId, 'monitored_service', serviceId, key, value)
  }
  for (const key of split.clearKeys) {
    if (key in split.secrets) continue
    await vault.remove('monitored_service', serviceId, key)
  }
}

export const loadScrapeSecrets = (serviceId: string): Promise<Record<string, string>> =>
  vault.getAll('monitored_service', serviceId)

/** Assert a scrape source (elasticsearch driver) belongs to the workspace at create/update. */
export async function assertScrapeSource(workspaceId: string, sourceId: string): Promise<void> {
  const [row] = await db
    .select({ id: dataSources.id, type: dataSources.type })
    .from(dataSources)
    .where(and(eq(dataSources.id, sourceId), eq(dataSources.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('data source', sourceId)
  if (row.type !== 'elasticsearch') throw errors.badRequest('wrong_source_type', 'scrape source must be elasticsearch')
}

// ---- summary (§11.1) ----------------------------------------------------------------

export interface SummaryResult {
  status: ServiceStatus
  uptime: number
  requestRate: number
  errorRate: number
  p95Latency: number
  cpuPct: number
  memPct: number
  errorBudget: ErrorBudget
  /**
   * The buckets `uptime` was counted from, oldest first — only on request, because
   * the assistant's tools read this result and have no use for twenty rows. Time
   * before the service existed is not in it: that was never scraped, not downtime.
   */
  uptimeBuckets?: Array<{ time: string; up: boolean }>
}

const round = (n: number, dp = 4): number => {
  const f = 10 ** dp
  return Math.round(n * f) / f
}

interface AvgAgg {
  v: { value: number | null }
  doc_count: number
}

/** Every member optional: this is a cast over an untyped ES response, not a promise it made. */
interface SummaryAggs {
  requests?: Partial<AvgAgg>
  errors?: Partial<AvgAgg>
  latency?: { doc_count?: number; p?: { values?: Record<string, number | null> } }
  cpu?: Partial<AvgAgg>
  memory?: Partial<AvgAgg>
  uptime?: { buckets?: Array<{ key?: number; reqs?: { doc_count?: number } }> }
}

/** SLO thresholds a service is judged against when its own row carries none. */
const FALLBACK_SLO: SloConfig = { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 }

export async function getSummary(
  row: MonitoredServiceRow,
  range: RangeKey,
  opts: { buckets?: boolean } = {},
): Promise<SummaryResult> {
  // the column is NOT NULL, but a row written before the shape settled can still
  // hold something `computeStatus` would dereference into a TypeError — and a
  // summary that throws takes down every caller of it, the assistant included
  const stored = row.slo as Partial<SloConfig> | null
  const slo: SloConfig =
    stored && typeof stored.errorRatePct === 'number' && typeof stored.p95LatencyMs === 'number'
      ? { ...FALLBACK_SLO, ...stored }
      : FALLBACK_SLO
  const windowMs = RANGES[range]
  const now = Date.now()
  const from = now - windowMs
  // A bucket shorter than two scrape intervals can be empty on jitter alone, and an
  // empty bucket reads as downtime.
  const scrapeIntervalS = Number((row.scrape as { intervalSeconds?: unknown } | null)?.intervalSeconds) || 60
  const uptimeInterval = Math.max(1, Math.floor(windowMs / UPTIME_BUCKETS / 1000), scrapeIntervalS * 2)
  const uptimeIntervalMs = uptimeInterval * 1000
  // Time before the service existed was never scraped; it is not downtime.
  const createdMs = Date.parse(row.createdAt)
  const uptimeFrom = Number.isFinite(createdMs) ? Math.max(from, createdMs) : from

  const scrapeFailing = row.lastScrapeStatus === 'failing'

  let agg: SummaryAggs | null = null
  let total = 0

  try {
    const res = await esClient.search({
      index: METRIC_INDEX,
      size: 0,
      track_total_hits: true,
      query: {
        bool: {
          filter: [
            { term: { serviceId: row.id } },
            { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(now).toISOString() } } },
          ],
        },
      },
      aggregations: {
        requests: { filter: { term: { metric: 'requests' } }, aggregations: { v: { avg: { field: 'value' } } } },
        errors: { filter: { term: { metric: 'errors' } }, aggregations: { v: { avg: { field: 'value' } } } },
        latency: {
          filter: { term: { metric: 'latency' } },
          aggregations: { p: { percentiles: { field: 'value', percents: [50, 95, 99] } } },
        },
        cpu: { filter: { term: { metric: 'cpu' } }, aggregations: { v: { avg: { field: 'value' } } } },
        memory: { filter: { term: { metric: 'memory' } }, aggregations: { v: { avg: { field: 'value' } } } },
        uptime: {
          date_histogram: {
            field: '@timestamp',
            fixed_interval: `${uptimeInterval}s`,
            // boundaries anchored on `now`, not on the epoch: an epoch-aligned oldest
            // bucket is only partly inside the window, and whenever that slice held
            // no scrape it read as downtime — the status flapped every bucket width
            offset: `${now % uptimeIntervalMs}ms`,
            min_doc_count: 0,
            extended_bounds: { min: uptimeFrom, max: now },
          },
          aggregations: { reqs: { filter: { term: { metric: 'requests' } } } },
        },
      },
    })
    agg = res.aggregations as unknown as SummaryAggs
    total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  } catch {
    // ES unreachable — degrade to a scrape-status-only view (NFR 7.3)
    agg = null
  }

  // every hop optional: a cluster that answers the search but omits an aggregation
  // (a mapping change, a partial-shard result) must degrade to zero, not throw
  const avgRequests = agg?.requests?.v?.value ?? 0
  const avgErrors = agg?.errors?.v?.value ?? 0
  const p95 = agg?.latency?.p?.values?.['95.0'] ?? 0
  const cpuPct = agg?.cpu?.v?.value ?? 0
  const memPct = agg?.memory?.v?.value ?? 0

  const errorRate = avgRequests > 0 ? Math.min(100, (avgErrors / avgRequests) * 100) : 0

  // only buckets the window covers whole — a partial one at either edge is empty by
  // construction as often as it is empty because the service was down
  const uptimeBuckets = (agg?.uptime?.buckets ?? []).filter(
    (b) => typeof b.key !== 'number' || (b.key >= uptimeFrom && b.key + uptimeIntervalMs <= now + 1),
  )
  const present = uptimeBuckets.filter((b) => (b.reqs?.doc_count ?? 0) > 0).length
  const uptime = uptimeBuckets.length > 0 ? round((present / uptimeBuckets.length) * 100, 2) : scrapeFailing ? 0 : 100

  const hasData = total > 0

  return {
    status: computeStatus({ scrapeFailing, errorRatePct: errorRate, p95LatencyMs: p95, uptimePct: uptime, hasData }, slo),
    uptime,
    requestRate: round(avgRequests),
    errorRate: round(errorRate),
    p95Latency: round(p95 ?? 0),
    cpuPct: round(cpuPct ?? 0),
    memPct: round(memPct ?? 0),
    errorBudget: errorBudget(errorRate, slo),
    ...(opts.buckets
      ? {
          uptimeBuckets: uptimeBuckets
            .filter((b): b is typeof b & { key: number } => typeof b.key === 'number')
            .map((b) => ({ time: new Date(b.key).toISOString(), up: (b.reqs?.doc_count ?? 0) > 0 })),
        }
      : {}),
  }
}

// ---- timeseries (§11.1–11.2) --------------------------------------------------------

/**
 * A bucket with no sample carries `null`, not `0` — "not scraped" and "scraped
 * and measured zero" are different facts, and collapsing them draws a solid
 * zero line across every gap (an availability panel then reads as "down" for
 * time the worker simply wasn't running).
 */
export interface SeriesPoint {
  time: string
  value: number | null
  p50?: number | null
  p95?: number | null
  p99?: number | null
}

const DEFAULT_STEP_S = 60

/** Bucket sub-agg for a metric's configured collapse function. */
function bucketAggregation(agg: MetricAgg): Record<string, estypes.AggregationsAggregationContainer> {
  switch (agg) {
    case 'sum':
      return { v: { sum: { field: 'value' } } }
    case 'min':
      return { v: { min: { field: 'value' } } }
    case 'max':
      return { v: { max: { field: 'value' } } }
    case 'last':
      // newest sample in the bucket rather than a statistic over it
      return { v: { top_hits: { size: 1, sort: [{ '@timestamp': 'desc' }], _source: ['value'] } } }
    case 'p95':
      return { p: { percentiles: { field: 'value', percents: [50, 95, 99] } } }
    default:
      return { v: { avg: { field: 'value' } } }
  }
}

interface RawBucket {
  key: number
  key_as_string?: string
  /** 0 means the window had no sample — `sum` still reports 0, so this is the
   * only reliable empty signal. */
  doc_count?: number
  v?: { value?: number | null; hits?: { hits?: Array<{ _source?: { value?: number } }> } }
  p?: { values: Record<string, number | null> }
}

/** Percentile series carry p50/p95/p99 alongside `value` (= p95) so one panel can
 * draw all three. `latency` keeps that shape whatever its agg, for dashboards
 * built before metrics were configurable. */
const wantsPercentiles = (metric: MetricKey, agg: MetricAgg): boolean => agg === 'p95' || metric === 'latency'

const roundOrNull = (n: number | null | undefined): number | null =>
  n == null || !Number.isFinite(n) ? null : round(n)

function readBucket(b: RawBucket | undefined, percentiles: boolean, agg: MetricAgg): Omit<SeriesPoint, 'time'> {
  // an empty bucket is a gap in coverage, never a measurement
  const empty = !b || b.doc_count === 0
  if (percentiles) {
    if (empty) return { value: null, p50: null, p95: null, p99: null }
    const p95 = roundOrNull(b.p?.values['95.0'])
    return {
      value: p95,
      p50: roundOrNull(b.p?.values['50.0']),
      p95,
      p99: roundOrNull(b.p?.values['99.0']),
    }
  }
  if (empty) return { value: null }
  if (agg === 'last') {
    return { value: roundOrNull(b.v?.hits?.hits?.[0]?._source?.value) }
  }
  return { value: roundOrNull(b.v?.value) }
}

/** Bucket width honouring the requested step but never exceeding MAX_BUCKETS (§11.2). */
function effectiveStep(range: RangeKey, step?: number): { effStep: number; from: number; now: number } {
  const windowMs = RANGES[range]
  const now = Date.now()
  const minStep = Math.ceil(windowMs / MAX_BUCKETS / 1000)
  return { effStep: Math.max(step ?? DEFAULT_STEP_S, minStep), from: now - windowMs, now }
}

export async function getMetricSeries(
  serviceId: string,
  metric: MetricKey,
  range: RangeKey,
  step?: number,
  agg: MetricAgg = 'avg',
): Promise<{ points: SeriesPoint[]; step: number }> {
  const { effStep, from, now } = effectiveStep(range, step)
  const percentiles = wantsPercentiles(metric, agg)

  let buckets: RawBucket[] = []
  try {
    const res = await esClient.search({
      index: METRIC_INDEX,
      size: 0,
      query: {
        bool: {
          filter: [
            { term: { serviceId } },
            { term: { metric } },
            { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(now).toISOString() } } },
          ],
        },
      },
      aggregations: {
        series: {
          date_histogram: {
            field: '@timestamp',
            fixed_interval: `${effStep}s`,
            min_doc_count: 0,
            extended_bounds: { min: from, max: now },
          },
          aggregations: bucketAggregation(percentiles ? 'p95' : agg),
        },
      },
    })
    buckets = (res.aggregations?.series as { buckets?: RawBucket[] })?.buckets ?? []
  } catch {
    buckets = [] // ES unreachable degrades to empty (NFR 7.3)
  }

  const points = buckets.map((b): SeriesPoint => ({
    time: b.key_as_string ?? new Date(b.key).toISOString(),
    ...readBucket(b, percentiles, agg),
  }))
  return { points, step: effStep }
}

/**
 * Read several metrics in one round-trip (plan 15b). A user-built dashboard plots
 * as many keys as it likes; one search per panel series would fan a single page
 * render into a dozen ES queries, so the histogram is built once and each metric
 * becomes a filtered sub-agg under it.
 */
export async function getMetricSeriesMulti(
  serviceId: string,
  metrics: Array<{ key: MetricKey; agg: MetricAgg }>,
  range: RangeKey,
  step?: number,
): Promise<{ series: Record<string, SeriesPoint[]>; step: number }> {
  const { effStep, from, now } = effectiveStep(range, step)
  if (metrics.length === 0) return { series: {}, step: effStep }

  const plan = metrics.map((mtr) => ({ ...mtr, percentiles: wantsPercentiles(mtr.key, mtr.agg) }))

  let buckets: Array<{ key: number; key_as_string?: string } & Record<string, unknown>> = []
  try {
    const res = await esClient.search({
      index: METRIC_INDEX,
      size: 0,
      query: {
        bool: {
          filter: [
            { term: { serviceId } },
            { terms: { metric: plan.map((p) => p.key) } },
            { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(now).toISOString() } } },
          ],
        },
      },
      aggregations: {
        series: {
          date_histogram: {
            field: '@timestamp',
            fixed_interval: `${effStep}s`,
            min_doc_count: 0,
            extended_bounds: { min: from, max: now },
          },
          // metric keys are `[a-z][a-z0-9_]*`, so they are safe as agg names
          aggregations: Object.fromEntries(
            plan.map((p) => [
              p.key,
              { filter: { term: { metric: p.key } }, aggregations: bucketAggregation(p.percentiles ? 'p95' : p.agg) },
            ]),
          ),
        },
      },
    })
    buckets = (res.aggregations?.series as { buckets?: typeof buckets })?.buckets ?? []
  } catch {
    buckets = [] // ES unreachable degrades to empty (NFR 7.3)
  }

  const series: Record<string, SeriesPoint[]> = {}
  for (const p of plan) {
    series[p.key] = buckets.map((b): SeriesPoint => ({
      time: b.key_as_string ?? new Date(b.key).toISOString(),
      ...readBucket(b[p.key] as RawBucket | undefined, p.percentiles, p.agg),
    }))
  }
  return { series, step: effStep }
}

// ---- events (§11.1) — the service's own timeline + deployments/alerts touching it ----

/** term on both `field` and `field.keyword` so unmapped/dynamic variants still match. */
const exactFilter = (field: string, value: string | string[]): Record<string, unknown> => ({
  bool: {
    should: [field, `${field}.keyword`].map((f) =>
      Array.isArray(value) ? { terms: { [f]: value } } : { term: { [f]: value } },
    ),
    minimum_should_match: 1,
  },
})

export type EventLevel = 'critical' | 'warning' | 'info'

export interface ServiceEvent {
  time: string
  kind: string
  resourceType: string
  resourceId: string
  /** severity for the timeline badge — from the payload when it carries one, else read off the kind */
  level: EventLevel
  /** one-line label; falls back to the kind when the payload has nothing better */
  message: string
  payload: Record<string, unknown> | null
}

const CRITICAL_MARKERS = ['fail', 'critical', 'error', 'down', 'fired', 'unhealthy']
const WARNING_MARKERS = ['degrad', 'warn', 'pending', 'silenced', 'timeout']

function readString(payload: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!payload) return undefined
  for (const k of keys) {
    const v = payload[k]
    if (typeof v === 'string' && v.trim() !== '') return v
  }
  return undefined
}

/** Payload severity wins; otherwise the kind decides (`service.scrape_failed` → critical). */
function eventLevel(kind: string, payload: Record<string, unknown> | undefined): EventLevel {
  const explicit = (readString(payload, ['severity', 'level']) ?? '').toLowerCase()
  if (explicit) {
    if (CRITICAL_MARKERS.some((m) => explicit.includes(m))) return 'critical'
    if (WARNING_MARKERS.some((m) => explicit.includes(m))) return 'warning'
    return 'info'
  }
  const k = kind.toLowerCase()
  if (CRITICAL_MARKERS.some((m) => k.includes(m))) return 'critical'
  if (WARNING_MARKERS.some((m) => k.includes(m))) return 'warning'
  return 'info'
}

function eventMessage(kind: string, payload: Record<string, unknown> | undefined): string {
  return readString(payload, ['message', 'name', 'title', 'error', 'version']) ?? kind
}

/**
 * An event belongs on the service timeline when it is written *about* this
 * service row (resourceType `monitored_service`, resourceId = its id — scrape
 * transitions, status changes, audit entries), or when a deployment/alert
 * payload references it (Open Decision #2):
 *   payload.service | payload.serviceName | payload.labels.service == slug/name
 *   payload.monitoredServiceId == id
 *
 * Alert rules link themselves by tagging `labels.service` with the slug.
 */
export async function getEvents(row: MonitoredServiceRow, range: RangeKey): Promise<ServiceEvent[]> {
  const now = Date.now()
  const from = now - RANGES[range]
  try {
    const res = await esClient.search<{
      '@timestamp': string
      kind: string
      resourceType: string
      resourceId: string
      payload?: Record<string, unknown>
    }>({
      index: 'ibrahim-events',
      size: 500,
      // newest first — the timeline reads top-down
      sort: [{ '@timestamp': 'desc' }],
      query: {
        bool: {
          filter: [
            exactFilter('workspaceId', row.workspaceId),
            exactFilter('resourceType', ['deployment', 'alert', 'monitored_service']),
            { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(now).toISOString() } } },
          ],
          minimum_should_match: 1,
          should: [
            // the service's own events: scrape failures, status transitions, audit
            {
              bool: {
                filter: [exactFilter('resourceType', 'monitored_service'), exactFilter('resourceId', row.id)],
              },
            },
            exactFilter('payload.service', row.slug),
            exactFilter('payload.serviceName', row.name),
            exactFilter('payload.labels.service', row.slug),
            exactFilter('payload.monitoredServiceId', row.id),
          ],
        },
      },
    })
    return res.hits.hits.flatMap((hit) =>
      hit._source
        ? [
            {
              time: hit._source['@timestamp'],
              kind: hit._source.kind,
              resourceType: hit._source.resourceType,
              resourceId: hit._source.resourceId,
              level: eventLevel(hit._source.kind, hit._source.payload),
              message: eventMessage(hit._source.kind, hit._source.payload),
              payload: hit._source.payload ?? null,
            },
          ]
        : [],
    )
  } catch {
    return [] // event store unreachable degrades to empty (NFR 7.3)
  }
}

// ---- §19 overview count -------------------------------------------------------------

registerCountProvider('servicesUnhealthy', async (workspaceId) => {
  const [res] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(monitoredServices)
    .where(
      and(
        eq(monitoredServices.workspaceId, workspaceId),
        inArray(monitoredServices.computedStatus, ['degraded', 'critical']),
      ),
    )
  return res?.count ?? 0
})
