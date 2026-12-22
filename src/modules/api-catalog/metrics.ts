import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { catalogEndpoints, deployedEndpoints, monitoredServices } from '../../db/schema.js'
import { telemetryReader, type Scope, type TelemetryFilter } from '../../telemetry-store/index.js'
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

/** Self-hosted request metrics: `endpoint.request` points of the given deployed ids. */
const deployedScope = (workspaceId: string, deployedIds: string[], from: number, to: number): Scope => ({
  signal: 'metrics',
  workspaceId,
  // `field` OR `field.keyword` — unmapped variants simply never match
  tolerant: true,
  filters: [
    { field: 'kind', op: 'eq', value: 'endpoint.request' },
    deployedIds.length === 1
      ? { field: 'resourceId', op: 'eq', value: deployedIds[0]! }
      : { field: 'resourceId', op: 'in', value: deployedIds.join(',') },
  ],
  from: new Date(from).toISOString(),
  to: new Date(to).toISOString(),
})

const labelIn = (key: string, values: string[]): TelemetryFilter => ({
  field: `labels.${key}`,
  op: 'in',
  value: values.join(','),
})

/**
 * Route-scoped slice of a monitored service's scraped metrics: any path label holds one of the
 * documented path's variants and, with `method`, any method label holds the method — or the
 * series carries no method label at all (they are commonly absent). Written as the product of
 * the two OR-lists, since a scope has one `anyOf`.
 */
function serviceScope(
  workspaceId: string,
  serviceId: string,
  binding: MetricsBinding,
  endpoint: Pick<CatalogEndpointRow, 'method' | 'path'>,
  from: number,
  to: number,
  method: boolean,
): Scope {
  const variants = pathVariants(endpoint.path)
  const methods = [endpoint.method, endpoint.method.toLowerCase()]
  const pathGroups = binding.pathLabels.map((k) => [labelIn(k, variants)])
  const methodGroups: TelemetryFilter[][] = [
    ...binding.methodLabels.map((k) => [labelIn(k, methods)]),
    binding.methodLabels.map((k): TelemetryFilter => ({ field: `labels.${k}`, op: 'missing' })),
  ]
  return {
    signal: 'metrics',
    workspaceId,
    filters: [{ field: 'serviceId', op: 'eq', value: serviceId }],
    anyOf: method ? pathGroups.flatMap((p) => methodGroups.map((m) => [...p, ...m])) : pathGroups,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
  }
}

const metricIs = (metric: string): TelemetryFilter[] => [{ field: 'metric', op: 'eq', value: metric }]
const ERRORS: TelemetryFilter[] = [{ field: 'status', op: 'gte', value: '400' }]

const num = (v: unknown): number | null => (typeof v === 'number' ? v : null)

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

async function deployedEndpointMetrics(
  workspaceId: string,
  deployedId: string,
  range: RangeKey,
): Promise<EndpointMetrics> {
  const { from, to } = windowFor(range)
  const interval = Math.max(1, Math.floor(RANGES[range] / UPTIME_BUCKETS / 1000))
  const scope = deployedScope(workspaceId, [deployedId], from, to)
  const [totals, coverage] = await Promise.all([
    telemetryReader.aggregate(scope, {
      measures: {
        p50: { fn: 'percentile', field: 'durationMs', p: 50 },
        p95: { fn: 'percentile', field: 'durationMs', p: 95 },
        p99: { fn: 'percentile', field: 'durationMs', p: 99 },
        errors: { fn: 'count', where: ERRORS },
      },
    }),
    telemetryReader.aggregate(scope, {
      by: [{ kind: 'time', every: `${interval}s`, bounds: { min: from, max: to } }],
      measures: {},
    }),
  ])
  const row = totals.rows[0]
  const total = row?.count ?? 0
  const buckets = coverage.rows
  const seen = buckets.filter((b) => b.count > 0).length

  return {
    source: 'deployed',
    requests: total,
    requestRate: round(total / (RANGES[range] / 1000), 4),
    errorRate: total > 0 ? round(((num(row?.values.errors) ?? 0) / total) * 100) : 0,
    latencyMs: {
      p50: round(num(row?.values.p50)),
      p95: round(num(row?.values.p95)),
      p99: round(num(row?.values.p99)),
    },
    availability: buckets.length > 0 ? round((seen / buckets.length) * 100) : null,
  }
}

/** Route-scoped slice of a monitored service's scraped metrics. */
async function serviceEndpointMetrics(
  workspaceId: string,
  serviceId: string,
  binding: MetricsBinding,
  endpoint: Pick<CatalogEndpointRow, 'method' | 'path'>,
  range: RangeKey,
): Promise<EndpointMetrics> {
  const { from, to } = windowFor(range)
  const interval = Math.max(1, Math.floor(RANGES[range] / UPTIME_BUCKETS / 1000))
  const scope = serviceScope(workspaceId, serviceId, binding, endpoint, from, to, true)

  const [totals, coverage] = await Promise.all([
    telemetryReader.aggregate(scope, {
      measures: {
        requests: { fn: 'avg', field: 'value', where: metricIs('requests') },
        errors: { fn: 'avg', field: 'value', where: metricIs('errors') },
        p50: { fn: 'percentile', field: 'value', p: 50, where: metricIs('latency') },
        p95: { fn: 'percentile', field: 'value', p: 95, where: metricIs('latency') },
        p99: { fn: 'percentile', field: 'value', p: 99, where: metricIs('latency') },
      },
    }),
    telemetryReader.aggregate(scope, {
      by: [{ kind: 'time', every: `${interval}s`, bounds: { min: from, max: to } }],
      measures: { reqs: { fn: 'count', where: metricIs('requests') } },
    }),
  ])
  const row = totals.rows[0]
  const total = row?.count ?? 0
  if (total === 0) return { ...EMPTY_METRICS, source: 'service' }

  const avgRequests = num(row?.values.requests) ?? 0
  const avgErrors = num(row?.values.errors) ?? 0
  const buckets = coverage.rows
  const seen = buckets.filter((b) => (num(b.values.reqs) ?? 0) > 0).length

  return {
    source: 'service',
    requests: null,
    requestRate: round(avgRequests, 4),
    errorRate: avgRequests > 0 ? round(Math.min(100, (avgErrors / avgRequests) * 100)) : 0,
    latencyMs: {
      p50: round(num(row?.values.p50)),
      p95: round(num(row?.values.p95)),
      p99: round(num(row?.values.p99)),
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

const bucketTime = (b: { bucket?: number; bucketAsString?: string }): string =>
  b.bucketAsString ?? new Date(b.bucket ?? 0).toISOString()

async function deployedSeries(workspaceId: string, deployedId: string, range: RangeKey) {
  const { from, to } = windowFor(range)
  const interval = Math.max(1, Math.floor(RANGES[range] / SERIES_BUCKETS / 1000))
  const scope = deployedScope(workspaceId, [deployedId], from, to)
  const [series, statuses] = await Promise.all([
    telemetryReader.aggregate(scope, {
      by: [{ kind: 'time', every: `${interval}s`, bounds: { min: from, max: to } }],
      measures: {
        errors: { fn: 'count', where: ERRORS },
        p95: { fn: 'percentile', field: 'durationMs', p: 95 },
      },
    }),
    telemetryReader.aggregate(scope, { by: [{ kind: 'terms', field: 'status', size: 20 }], measures: {} }),
  ])
  const points: SeriesPoint[] = series.rows.map((b) => ({
    time: bucketTime(b),
    value: b.count,
    errors: num(b.values.errors) ?? 0,
    p95: b.count > 0 ? round(num(b.values.p95)) : null,
  }))
  const statusCodes = statuses.rows.map((b) => ({ status: Number(b.key.status), count: b.count }))
  return { points, statusCodes, step: interval }
}

async function serviceSeries(
  workspaceId: string,
  serviceId: string,
  binding: MetricsBinding,
  endpoint: Pick<CatalogEndpointRow, 'method' | 'path'>,
  range: RangeKey,
) {
  const { from, to } = windowFor(range)
  const interval = Math.max(1, Math.floor(RANGES[range] / SERIES_BUCKETS / 1000))
  const scope = serviceScope(workspaceId, serviceId, binding, endpoint, from, to, false)
  const statusField = `labels.${binding.statusLabels[0] ?? 'status'}`
  const [series, statuses] = await Promise.all([
    telemetryReader.aggregate(scope, {
      by: [{ kind: 'time', every: `${interval}s`, bounds: { min: from, max: to } }],
      measures: {
        reqs: { fn: 'count', where: metricIs('requests') },
        reqsAvg: { fn: 'avg', field: 'value', where: metricIs('requests') },
        errsAvg: { fn: 'avg', field: 'value', where: metricIs('errors') },
        lat: { fn: 'count', where: metricIs('latency') },
        p95: { fn: 'percentile', field: 'value', p: 95, where: metricIs('latency') },
      },
    }),
    telemetryReader.aggregate(scope, { by: [{ kind: 'terms', field: statusField, size: 20 }], measures: {} }),
  ])
  const points: SeriesPoint[] = series.rows.map((b) => {
    const reqs = num(b.values.reqs) ?? 0
    return {
      time: bucketTime(b),
      // an empty bucket is a gap in scrape coverage, never a measured zero
      value: reqs > 0 ? round(num(b.values.reqsAvg), 4) : null,
      errors: reqs > 0 ? round(num(b.values.errsAvg), 4) : null,
      p95: (num(b.values.lat) ?? 0) > 0 ? round(num(b.values.p95)) : null,
    }
  })
  const statusCodes = statuses.rows
    .map((b) => ({ status: Number(b.key[statusField]), count: b.count }))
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
        serviceEndpointMetrics(api.workspaceId, api.observeServiceId, binding, endpoint, range),
        serviceSeries(api.workspaceId, api.observeServiceId, binding, endpoint, range),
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
      const { rows } = await telemetryReader.aggregate(deployedScope(api.workspaceId, ids, from, to), {
        by: [{ kind: 'terms', field: 'resourceId', size: Math.min(1_000, ids.length) }],
        measures: {
          p50: { fn: 'percentile', field: 'durationMs', p: 50 },
          p95: { fn: 'percentile', field: 'durationMs', p: 95 },
          p99: { fn: 'percentile', field: 'durationMs', p: 99 },
          errors: { fn: 'count', where: ERRORS },
        },
      })
      const byDeployedId = new Map(rows.map((b) => [b.key.resourceId, b]))
      for (const [endpointId, deployedId] of deployed) {
        const b = byDeployedId.get(deployedId)
        overlays.set(endpointId, {
          source: 'deployed',
          requests: b?.count ?? 0,
          requestRate: round((b?.count ?? 0) / (RANGES[range] / 1000), 4),
          errorRate: b && b.count > 0 ? round(((num(b.values.errors) ?? 0) / b.count) * 100) : 0,
          latencyMs: {
            p50: round(num(b?.values.p50)),
            p95: round(num(b?.values.p95)),
            p99: round(num(b?.values.p99)),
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
        const scope: Scope = {
          signal: 'metrics',
          workspaceId: api.workspaceId,
          filters: [{ field: 'serviceId', op: 'eq', value: api.observeServiceId }],
          from: new Date(from).toISOString(),
          to: new Date(to).toISOString(),
        }
        // one terms aggregation per candidate route label
        const byLabel = await Promise.all(
          binding.pathLabels.map((label) =>
            telemetryReader.aggregate(scope, {
              by: [{ kind: 'terms', field: `labels.${label}`, size: 500 }],
              measures: {
                requests: { fn: 'avg', field: 'value', where: metricIs('requests') },
                errors: { fn: 'avg', field: 'value', where: metricIs('errors') },
                p50: { fn: 'percentile', field: 'value', p: 50, where: metricIs('latency') },
                p95: { fn: 'percentile', field: 'value', p: 95, where: metricIs('latency') },
                p99: { fn: 'percentile', field: 'value', p: 99, where: metricIs('latency') },
              },
            }),
          ),
        )

        const seenLabels = new Map<string, { samples: number; raw: string }>()
        binding.pathLabels.forEach((label, i) => {
          for (const bucket of byLabel[i]!.rows) {
            const key = bucket.key[`labels.${label}`] ?? ''
            const canonical = canonicalPath(key)
            const matches = byCanonical.get(canonical)
            if (!matches) {
              const prev = seenLabels.get(canonical)
              seenLabels.set(canonical, { samples: (prev?.samples ?? 0) + bucket.count, raw: key })
              continue
            }
            const avgRequests = num(bucket.values.requests) ?? 0
            const avgErrors = num(bucket.values.errors) ?? 0
            const metrics: EndpointMetrics = {
              source: 'service',
              requests: null,
              requestRate: round(avgRequests, 4),
              errorRate: avgRequests > 0 ? round(Math.min(100, (avgErrors / avgRequests) * 100)) : 0,
              latencyMs: {
                p50: round(num(bucket.values.p50)),
                p95: round(num(bucket.values.p95)),
                p99: round(num(bucket.values.p99)),
              },
              availability: null,
            }
            // one label value cannot distinguish GET from POST on the same path;
            // every documented method on it gets the same slice
            for (const e of matches) if (!overlays.has(e.id)) overlays.set(e.id, metrics)
          }
        })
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
