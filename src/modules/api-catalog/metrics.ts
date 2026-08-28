import type { estypes } from '@elastic/elasticsearch'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { catalogEndpoints, deployedEndpoints, monitoredServices } from '../../db/schema.js'
import { esClient } from '../../events/index.js'
import { METRIC_INDEX } from '../observe/service.js'
import { RANGES, type RangeKey } from '../observe/schemas.js'
import type { CatalogApiRow, CatalogEndpointRow } from './service.js'

/**
 * PLAN_4 P3 — the observability overlay. This is the join that makes catalog
 * documentation a live operational view instead of a static reference: a
 * documented operation is matched to the traffic it actually serves.
 *
 * Two sources, resolved per endpoint in this order:
 *
 * 1. **deployed** — the workspace hosts this method+path itself as a
 *    `/x/*` endpoint. Request metrics are first-party and exact
 *    (`kind: endpoint.request`, with `status` and `durationMs` per request).
 * 2. **service** — the catalog API is linked to a monitored service
 *    (`observeServiceId`) whose scraped metrics carry a route label. Values are
 *    the scraper's own semantics: `requests` is a RATE, not a count.
 *
 * Neither available → `source: "none"`, and the UI shows the docs without an
 * overlay rather than a fabricated zero.
 */

// ---- binding ------------------------------------------------------------------------

/** Route/method label keys as emitted by the common instrumentation libraries. */
const DEFAULT_PATH_LABELS = ['path', 'route', 'uri', 'handler', 'endpoint']
const DEFAULT_METHOD_LABELS = ['method', 'http_method', 'verb']
const DEFAULT_STATUS_LABELS = ['status', 'status_code', 'code']

export interface MetricsBinding {
  pathLabels: string[]
  methodLabels: string[]
  statusLabels: string[]
}

/** Per-API overrides on top of the defaults (stored on `catalog_apis.metrics_binding`). */
export function resolveBinding(api: CatalogApiRow): MetricsBinding {
  const raw = (api.metricsBinding ?? {}) as Partial<Record<keyof MetricsBinding, unknown>>
  const list = (v: unknown, fallback: string[]): string[] => {
    const arr = Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []
    return arr.length > 0 ? arr.slice(0, 8) : fallback
  }
  return {
    pathLabels: list(raw.pathLabels, DEFAULT_PATH_LABELS),
    methodLabels: list(raw.methodLabels, DEFAULT_METHOD_LABELS),
    statusLabels: list(raw.statusLabels, DEFAULT_STATUS_LABELS),
  }
}

// ---- path matching ---------------------------------------------------------------------

const PARAM_RE = /\{[^}]*\}|:[A-Za-z_][A-Za-z0-9_]*|<[^>]*>/g

/**
 * Collapse every path-parameter syntax to a single marker so a documented
 * `/users/{id}` matches whatever the runtime label says — `/users/:id`
 * (Express), `/users/<id>` (Flask), `/users/{id}` (FastAPI, Spring).
 */
export function canonicalPath(path: string): string {
  const collapsed = path.replace(PARAM_RE, '{}')
  const trimmed = collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/** Concrete label values a documented path may appear as, for an exact `terms` filter. */
export function pathVariants(path: string): string[] {
  const named: string[] = []
  const express = path.replace(/\{([^}]*)\}/g, (_m, name: string) => `:${name}`)
  const flask = path.replace(/\{([^}]*)\}/g, (_m, name: string) => `<${name}>`)
  for (const v of [path, express, flask]) {
    if (!named.includes(v)) named.push(v)
    const noTrailing = v.length > 1 ? v.replace(/\/+$/, '') : v
    if (!named.includes(noTrailing)) named.push(noTrailing)
  }
  return named
}

// ---- shared query pieces ------------------------------------------------------------------

/** term on both `field` and `field.keyword` — unmapped variants simply never match. */
const exactFilter = (field: string, value: string): estypes.QueryDslQueryContainer => ({
  bool: {
    should: [field, `${field}.keyword`].map((f) => ({ term: { [f]: value } })),
    minimum_should_match: 1,
  },
})

const anyLabelIn = (labelKeys: string[], values: string[]): estypes.QueryDslQueryContainer => ({
  bool: {
    should: labelKeys.map((key) => ({ terms: { [`labels.${key}`]: values } })),
    minimum_should_match: 1,
  },
})

const round = (n: number | null | undefined, dp = 2): number | null => {
  if (n == null || !Number.isFinite(n)) return null
  const f = 10 ** dp
  return Math.round(n * f) / f
}

const UPTIME_BUCKETS = 20
const SERIES_BUCKETS = 60

export interface MetricWindow {
  range: RangeKey
  from: string
  to: string
}

const windowFor = (range: RangeKey): { from: number; to: number; window: MetricWindow } => {
  const to = Date.now()
  const from = to - RANGES[range]
  return { from, to, window: { range, from: new Date(from).toISOString(), to: new Date(to).toISOString() } }
}

export type MetricSource = 'deployed' | 'service' | 'none'

export interface EndpointMetrics {
  source: MetricSource
  /** exact request count — only the first-party `deployed` source can know this */
  requests: number | null
  /** average requests/second from the scraped `requests` metric — `service` source only */
  requestRate: number | null
  /** percent */
  errorRate: number | null
  latencyMs: { p50: number | null; p95: number | null; p99: number | null } | null
  /** percent of sampling buckets that saw traffic — a coverage proxy, not an SLA */
  availability: number | null
}

const EMPTY_METRICS: EndpointMetrics = {
  source: 'none',
  requests: null,
  requestRate: null,
  errorRate: null,
  latencyMs: null,
  availability: null,
}

// ---- deployed-endpoint resolution ------------------------------------------------------------

/**
 * Map documented operations onto self-hosted `/x/*` endpoints. `deployed_endpoints`
 * stores the Express-style path, so matching happens on the canonical form.
 */
export async function resolveDeployedMatches(
  workspaceId: string,
  endpoints: Pick<CatalogEndpointRow, 'id' | 'method' | 'path'>[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (endpoints.length === 0) return out
  const rows = await db
    .select({ id: deployedEndpoints.id, method: deployedEndpoints.method, path: deployedEndpoints.path })
    .from(deployedEndpoints)
    .where(eq(deployedEndpoints.workspaceId, workspaceId))
  if (rows.length === 0) return out

  const byKey = new Map<string, string>()
  for (const r of rows) byKey.set(`${r.method.toUpperCase()} ${canonicalPath(r.path)}`, r.id)
  for (const e of endpoints) {
    const hit = byKey.get(`${e.method.toUpperCase()} ${canonicalPath(e.path)}`)
    if (hit) out.set(e.id, hit)
  }
  return out
}

// ---- single-endpoint metrics ------------------------------------------------------------------

interface DeployedAggs {
  latency: { values: Record<string, number | null> }
  errors: { doc_count: number }
  coverage: { buckets: Array<{ doc_count: number }> }
}

async function deployedEndpointMetrics(
  workspaceId: string,
  deployedId: string,
  range: RangeKey,
): Promise<EndpointMetrics> {
  const { from, to } = windowFor(range)
  const interval = Math.max(1, Math.floor(RANGES[range] / UPTIME_BUCKETS / 1000))
  const res = await esClient.search({
    index: `${METRIC_INDEX}*`,
    size: 0,
    track_total_hits: true,
    query: {
      bool: {
        filter: [
          exactFilter('workspaceId', workspaceId),
          exactFilter('resourceId', deployedId),
          exactFilter('kind', 'endpoint.request'),
          { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(to).toISOString() } } },
        ],
      },
    },
    aggregations: {
      latency: { percentiles: { field: 'durationMs', percents: [50, 95, 99] } },
      errors: { filter: { range: { status: { gte: 400 } } } },
      coverage: {
        date_histogram: {
          field: '@timestamp',
          fixed_interval: `${interval}s`,
          min_doc_count: 0,
          extended_bounds: { min: from, max: to },
        },
      },
    },
  })
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  const aggs = res.aggregations as unknown as DeployedAggs | undefined
  const buckets = aggs?.coverage.buckets ?? []
  const seen = buckets.filter((b) => b.doc_count > 0).length

  return {
    source: 'deployed',
    requests: total,
    requestRate: round(total / (RANGES[range] / 1000), 4),
    errorRate: total > 0 ? round(((aggs?.errors.doc_count ?? 0) / total) * 100) : 0,
    latencyMs: {
      p50: round(aggs?.latency.values['50.0']),
      p95: round(aggs?.latency.values['95.0']),
      p99: round(aggs?.latency.values['99.0']),
    },
    availability: buckets.length > 0 ? round((seen / buckets.length) * 100) : null,
  }
}

interface ServiceAggs {
  requests: { v: { value: number | null } }
  errors: { v: { value: number | null } }
  latency: { doc_count: number; p: { values: Record<string, number | null> } }
  coverage: { buckets: Array<{ reqs: { doc_count: number } }> }
}

/** Route-scoped slice of a monitored service's scraped metrics. */
async function serviceEndpointMetrics(
  serviceId: string,
  binding: MetricsBinding,
  endpoint: Pick<CatalogEndpointRow, 'method' | 'path'>,
  range: RangeKey,
): Promise<EndpointMetrics> {
  const { from, to } = windowFor(range)
  const interval = Math.max(1, Math.floor(RANGES[range] / UPTIME_BUCKETS / 1000))
  const filters: estypes.QueryDslQueryContainer[] = [
    { term: { serviceId } },
    { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(to).toISOString() } } },
    anyLabelIn(binding.pathLabels, pathVariants(endpoint.path)),
  ]
  // method labels are commonly absent; only constrain when the series carries one
  filters.push({
    bool: {
      should: [
        anyLabelIn(binding.methodLabels, [endpoint.method, endpoint.method.toLowerCase()]),
        {
          bool: {
            must_not: binding.methodLabels.map((k) => ({ exists: { field: `labels.${k}` } })),
          },
        },
      ],
      minimum_should_match: 1,
    },
  })

  const res = await esClient.search({
    index: `${METRIC_INDEX}*`,
    size: 0,
    track_total_hits: true,
    query: { bool: { filter: filters } },
    aggregations: {
      requests: { filter: { term: { metric: 'requests' } }, aggregations: { v: { avg: { field: 'value' } } } },
      errors: { filter: { term: { metric: 'errors' } }, aggregations: { v: { avg: { field: 'value' } } } },
      latency: {
        filter: { term: { metric: 'latency' } },
        aggregations: { p: { percentiles: { field: 'value', percents: [50, 95, 99] } } },
      },
      coverage: {
        date_histogram: {
          field: '@timestamp',
          fixed_interval: `${interval}s`,
          min_doc_count: 0,
          extended_bounds: { min: from, max: to },
        },
        aggregations: { reqs: { filter: { term: { metric: 'requests' } } } },
      },
    },
  })
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  if (total === 0) return { ...EMPTY_METRICS, source: 'service' }

  const aggs = res.aggregations as unknown as ServiceAggs | undefined
  const avgRequests = aggs?.requests.v.value ?? 0
  const avgErrors = aggs?.errors.v.value ?? 0
  const buckets = aggs?.coverage.buckets ?? []
  const seen = buckets.filter((b) => b.reqs.doc_count > 0).length

  return {
    source: 'service',
    requests: null,
    requestRate: round(avgRequests, 4),
    errorRate: avgRequests > 0 ? round(Math.min(100, (avgErrors / avgRequests) * 100)) : 0,
    latencyMs: {
      p50: round(aggs?.latency.p.values['50.0']),
      p95: round(aggs?.latency.p.values['95.0']),
      p99: round(aggs?.latency.p.values['99.0']),
    },
    availability: buckets.length > 0 ? round((seen / buckets.length) * 100) : null,
  }
}

// ---- series + status breakdown ----------------------------------------------------------------

export interface SeriesPoint {
  time: string
  /** requests in the bucket (deployed) or average rate (service); null = no coverage */
  value: number | null
  errors: number | null
  p95: number | null
}

async function deployedSeries(workspaceId: string, deployedId: string, range: RangeKey) {
  const { from, to } = windowFor(range)
  const interval = Math.max(1, Math.floor(RANGES[range] / SERIES_BUCKETS / 1000))
  const res = await esClient.search({
    index: `${METRIC_INDEX}*`,
    size: 0,
    query: {
      bool: {
        filter: [
          exactFilter('workspaceId', workspaceId),
          exactFilter('resourceId', deployedId),
          exactFilter('kind', 'endpoint.request'),
          { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(to).toISOString() } } },
        ],
      },
    },
    aggregations: {
      series: {
        date_histogram: {
          field: '@timestamp',
          fixed_interval: `${interval}s`,
          min_doc_count: 0,
          extended_bounds: { min: from, max: to },
        },
        aggregations: {
          errors: { filter: { range: { status: { gte: 400 } } } },
          p: { percentiles: { field: 'durationMs', percents: [95] } },
        },
      },
      statuses: { terms: { field: 'status', size: 20 } },
    },
  })
  const agg = res.aggregations as unknown as
    | {
        series: {
          buckets: Array<{
            key_as_string?: string
            key: number
            doc_count: number
            errors: { doc_count: number }
            p: { values: Record<string, number | null> }
          }>
        }
        statuses: { buckets: Array<{ key: number | string; doc_count: number }> }
      }
    | undefined
  const points: SeriesPoint[] = (agg?.series.buckets ?? []).map((b) => ({
    time: b.key_as_string ?? new Date(b.key).toISOString(),
    value: b.doc_count,
    errors: b.errors.doc_count,
    p95: b.doc_count > 0 ? round(b.p.values['95.0']) : null,
  }))
  const statusCodes = (agg?.statuses.buckets ?? []).map((b) => ({ status: Number(b.key), count: b.doc_count }))
  return { points, statusCodes, step: interval }
}

async function serviceSeries(
  serviceId: string,
  binding: MetricsBinding,
  endpoint: Pick<CatalogEndpointRow, 'method' | 'path'>,
  range: RangeKey,
) {
  const { from, to } = windowFor(range)
  const interval = Math.max(1, Math.floor(RANGES[range] / SERIES_BUCKETS / 1000))
  const res = await esClient.search({
    index: `${METRIC_INDEX}*`,
    size: 0,
    query: {
      bool: {
        filter: [
          { term: { serviceId } },
          { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(to).toISOString() } } },
          anyLabelIn(binding.pathLabels, pathVariants(endpoint.path)),
        ],
      },
    },
    aggregations: {
      series: {
        date_histogram: {
          field: '@timestamp',
          fixed_interval: `${interval}s`,
          min_doc_count: 0,
          extended_bounds: { min: from, max: to },
        },
        aggregations: {
          reqs: { filter: { term: { metric: 'requests' } }, aggregations: { v: { avg: { field: 'value' } } } },
          errs: { filter: { term: { metric: 'errors' } }, aggregations: { v: { avg: { field: 'value' } } } },
          lat: {
            filter: { term: { metric: 'latency' } },
            aggregations: { p: { percentiles: { field: 'value', percents: [95] } } },
          },
        },
      },
      statuses: {
        terms: { field: `labels.${binding.statusLabels[0] ?? 'status'}`, size: 20 },
      },
    },
  })
  const agg = res.aggregations as unknown as
    | {
        series: {
          buckets: Array<{
            key_as_string?: string
            key: number
            doc_count: number
            reqs: { doc_count: number; v: { value: number | null } }
            errs: { v: { value: number | null } }
            lat: { doc_count: number; p: { values: Record<string, number | null> } }
          }>
        }
        statuses?: { buckets: Array<{ key: number | string; doc_count: number }> }
      }
    | undefined
  const points: SeriesPoint[] = (agg?.series.buckets ?? []).map((b) => ({
    time: b.key_as_string ?? new Date(b.key).toISOString(),
    // an empty bucket is a gap in scrape coverage, never a measured zero
    value: b.reqs.doc_count > 0 ? round(b.reqs.v.value, 4) : null,
    errors: b.reqs.doc_count > 0 ? round(b.errs.v.value, 4) : null,
    p95: b.lat.doc_count > 0 ? round(b.lat.p.values['95.0']) : null,
  }))
  const statusCodes = (agg?.statuses?.buckets ?? [])
    .map((b) => ({ status: Number(b.key), count: b.doc_count }))
    .filter((s) => Number.isFinite(s.status))
  return { points, statusCodes, step: interval }
}

// ---- public API ----------------------------------------------------------------------------------

export interface EndpointOverlay {
  endpointId: string
  method: string
  path: string
  metrics: EndpointMetrics
}

export interface EndpointDetail extends EndpointOverlay {
  window: MetricWindow
  step: number
  series: SeriesPoint[]
  statusCodes: { status: number; count: number }[]
}

/**
 * Full overlay for one documented operation. ES being unreachable degrades to
 * `source: "none"` — the documentation must render even when the event store is
 * down (NFR 7.3).
 */
export async function endpointOverlay(
  api: CatalogApiRow,
  endpoint: CatalogEndpointRow,
  range: RangeKey,
): Promise<EndpointDetail> {
  const { window } = windowFor(range)
  const base = { endpointId: endpoint.id, method: endpoint.method, path: endpoint.path, window }
  const empty: EndpointDetail = { ...base, metrics: EMPTY_METRICS, step: 0, series: [], statusCodes: [] }

  const deployed = await resolveDeployedMatches(api.workspaceId, [endpoint])
  const deployedId = deployed.get(endpoint.id)

  try {
    if (deployedId) {
      const [metrics, series] = await Promise.all([
        deployedEndpointMetrics(api.workspaceId, deployedId, range),
        deployedSeries(api.workspaceId, deployedId, range),
      ])
      return { ...base, metrics, step: series.step, series: series.points, statusCodes: series.statusCodes }
    }
    if (api.observeServiceId) {
      const binding = resolveBinding(api)
      const [metrics, series] = await Promise.all([
        serviceEndpointMetrics(api.observeServiceId, binding, endpoint, range),
        serviceSeries(api.observeServiceId, binding, endpoint, range),
      ])
      return { ...base, metrics, step: series.step, series: series.points, statusCodes: series.statusCodes }
    }
  } catch {
    return empty
  }
  return empty
}

export interface ApiOverlay {
  window: MetricWindow
  serviceId: string | null
  serviceName: string | null
  /** how each documented operation is being measured */
  coverage: { deployed: number; service: number; none: number; total: number }
  endpoints: EndpointOverlay[]
  /**
   * Route labels carrying traffic that no documented operation matches — the
   * governance signal PLAN_4 §19 wants: undocumented surface area.
   */
  undocumented: { path: string; samples: number }[]
}

interface RollupAggs {
  [key: string]: {
    buckets: Array<{
      key: string
      doc_count: number
      requests: { v: { value: number | null } }
      errors: { v: { value: number | null } }
      latency: { doc_count: number; p: { values: Record<string, number | null> } }
    }>
  }
}

/**
 * Overlay for every operation of one revision, in a bounded number of queries:
 * one terms aggregation over the route labels covers the whole service, and the
 * self-hosted endpoints are aggregated per deployed id.
 */
export async function apiOverlay(
  api: CatalogApiRow,
  endpoints: CatalogEndpointRow[],
  range: RangeKey,
): Promise<ApiOverlay> {
  const { from, to, window } = windowFor(range)
  const deployed = await resolveDeployedMatches(api.workspaceId, endpoints)

  let serviceName: string | null = null
  if (api.observeServiceId) {
    const [svc] = await db
      .select({ name: monitoredServices.name })
      .from(monitoredServices)
      .where(
        and(eq(monitoredServices.id, api.observeServiceId), eq(monitoredServices.workspaceId, api.workspaceId)),
      )
      .limit(1)
    serviceName = svc?.name ?? null
  }

  const overlays = new Map<string, EndpointMetrics>()
  const undocumented: { path: string; samples: number }[] = []

  // ---- self-hosted operations, one aggregation over all matched deployed ids
  if (deployed.size > 0) {
    try {
      const ids = [...new Set(deployed.values())]
      const res = await esClient.search({
        index: `${METRIC_INDEX}*`,
        size: 0,
        query: {
          bool: {
            filter: [
              exactFilter('workspaceId', api.workspaceId),
              exactFilter('kind', 'endpoint.request'),
              { terms: { resourceId: ids } },
              { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(to).toISOString() } } },
            ],
          },
        },
        aggregations: {
          byEndpoint: {
            terms: { field: 'resourceId', size: Math.min(1_000, ids.length) },
            aggregations: {
              latency: { percentiles: { field: 'durationMs', percents: [50, 95, 99] } },
              errors: { filter: { range: { status: { gte: 400 } } } },
            },
          },
        },
      })
      const agg = res.aggregations as unknown as
        | {
            byEndpoint: {
              buckets: Array<{
                key: string
                doc_count: number
                latency: { values: Record<string, number | null> }
                errors: { doc_count: number }
              }>
            }
          }
        | undefined
      const byDeployedId = new Map((agg?.byEndpoint.buckets ?? []).map((b) => [b.key, b]))
      for (const [endpointId, deployedId] of deployed) {
        const b = byDeployedId.get(deployedId)
        overlays.set(endpointId, {
          source: 'deployed',
          requests: b?.doc_count ?? 0,
          requestRate: round((b?.doc_count ?? 0) / (RANGES[range] / 1000), 4),
          errorRate: b && b.doc_count > 0 ? round((b.errors.doc_count / b.doc_count) * 100) : 0,
          latencyMs: {
            p50: round(b?.latency.values['50.0']),
            p95: round(b?.latency.values['95.0']),
            p99: round(b?.latency.values['99.0']),
          },
          availability: null,
        })
      }
    } catch {
      /* event store down — those endpoints fall through to `none` below */
    }
  }

  // ---- linked service, one terms aggregation per candidate route label
  if (api.observeServiceId) {
    const binding = resolveBinding(api)
    const byCanonical = new Map<string, CatalogEndpointRow[]>()
    for (const e of endpoints) {
      if (overlays.has(e.id)) continue // already measured first-party
      const key = canonicalPath(e.path)
      const list = byCanonical.get(key)
      if (list) list.push(e)
      else byCanonical.set(key, [e])
    }

    if (byCanonical.size > 0) {
      try {
        const aggregations: Record<string, estypes.AggregationsAggregationContainer> = {}
        for (const label of binding.pathLabels) {
          aggregations[`by_${label}`] = {
            terms: { field: `labels.${label}`, size: 500 },
            aggregations: {
              requests: { filter: { term: { metric: 'requests' } }, aggregations: { v: { avg: { field: 'value' } } } },
              errors: { filter: { term: { metric: 'errors' } }, aggregations: { v: { avg: { field: 'value' } } } },
              latency: {
                filter: { term: { metric: 'latency' } },
                aggregations: { p: { percentiles: { field: 'value', percents: [50, 95, 99] } } },
              },
            },
          }
        }
        const res = await esClient.search({
          index: `${METRIC_INDEX}*`,
          size: 0,
          query: {
            bool: {
              filter: [
                { term: { serviceId: api.observeServiceId } },
                { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(to).toISOString() } } },
              ],
            },
          },
          aggregations,
        })
        const aggs = (res.aggregations ?? {}) as unknown as RollupAggs

        const seenLabels = new Map<string, { samples: number; raw: string }>()
        for (const label of binding.pathLabels) {
          for (const bucket of aggs[`by_${label}`]?.buckets ?? []) {
            const canonical = canonicalPath(bucket.key)
            const matches = byCanonical.get(canonical)
            if (!matches) {
              const prev = seenLabels.get(canonical)
              seenLabels.set(canonical, { samples: (prev?.samples ?? 0) + bucket.doc_count, raw: bucket.key })
              continue
            }
            const avgRequests = bucket.requests.v.value ?? 0
            const avgErrors = bucket.errors.v.value ?? 0
            const metrics: EndpointMetrics = {
              source: 'service',
              requests: null,
              requestRate: round(avgRequests, 4),
              errorRate: avgRequests > 0 ? round(Math.min(100, (avgErrors / avgRequests) * 100)) : 0,
              latencyMs: {
                p50: round(bucket.latency.p.values['50.0']),
                p95: round(bucket.latency.p.values['95.0']),
                p99: round(bucket.latency.p.values['99.0']),
              },
              availability: null,
            }
            // one label value cannot distinguish GET from POST on the same path;
            // every documented method on it gets the same slice
            for (const e of matches) if (!overlays.has(e.id)) overlays.set(e.id, metrics)
          }
        }
        for (const [, v] of seenLabels) undocumented.push({ path: v.raw, samples: v.samples })
        undocumented.sort((a, b) => b.samples - a.samples)
      } catch {
        /* event store down — endpoints fall through to `none` */
      }
    }
  }

  const rows: EndpointOverlay[] = endpoints.map((e) => ({
    endpointId: e.id,
    method: e.method,
    path: e.path,
    metrics: overlays.get(e.id) ?? EMPTY_METRICS,
  }))
  const coverage = { deployed: 0, service: 0, none: 0, total: rows.length }
  for (const r of rows) coverage[r.metrics.source]++

  return {
    window,
    serviceId: api.observeServiceId,
    serviceName,
    coverage,
    endpoints: rows,
    undocumented: undocumented.slice(0, 50),
  }
}

/** Endpoints of one revision, ordered for a stable overlay table. */
export async function versionEndpoints(specVersionId: string): Promise<CatalogEndpointRow[]> {
  return db
    .select()
    .from(catalogEndpoints)
    .where(eq(catalogEndpoints.specVersionId, specVersionId))
    .orderBy(catalogEndpoints.path, catalogEndpoints.method)
}

export async function endpointsByIds(workspaceId: string, ids: string[]): Promise<CatalogEndpointRow[]> {
  if (ids.length === 0) return []
  return db
    .select()
    .from(catalogEndpoints)
    .where(and(eq(catalogEndpoints.workspaceId, workspaceId), inArray(catalogEndpoints.id, ids)))
}
