import { z } from 'zod'
import { assertExpositionExpr } from './exposition-expr.js'
import { assertTelemetryExpr, TELEMETRY_SOURCES, type TelemetrySource } from './telemetry-expr.js'

/** §11.1 observe shapes — validated at the route layer, stored as jsonb. */

/**
 * Widened by PLAN_7 T4 (D8). Telemetry environments are free text out of the
 * collector config, so `development` had to become a first-class value rather than
 * being folded onto `staging`; `other` is where anything the ingest normalizer does
 * not recognise lands, with the raw string still on the document.
 */
export const OBSERVE_ENVIRONMENTS = ['production', 'staging', 'development', 'other'] as const
export type ObserveEnvironment = (typeof OBSERVE_ENVIRONMENTS)[number]

/** Free-text telemetry environment → the enum. Unknown is `other`, never a guess. */
export function toObserveEnvironment(raw: string | null | undefined): ObserveEnvironment {
  const value = (raw ?? '').trim().toLowerCase()
  return (OBSERVE_ENVIRONMENTS as readonly string[]).includes(value) ? (value as ObserveEnvironment) : 'other'
}

/**
 * Metric keys are free-form (§11.1): a service maps as many as it needs, named
 * whatever its exporter calls them. The six below keep their reserved meaning —
 * summary, SLO status and the overview count read them by name — but they are a
 * convention, not a closed set.
 */
export const METRIC_KEYS = ['cpu', 'memory', 'requests', 'errors', 'latency', 'connections'] as const
export type WellKnownMetricKey = (typeof METRIC_KEYS)[number]
/** any user-defined key; also the ES agg name, so keep it identifier-safe */
export type MetricKey = string
export const metricKeySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'metric key must be lowercase alphanumeric/underscore, starting with a letter')

/** How a metric's points are collapsed into one value per bucket when read back,
 * and (for the elasticsearch driver) aggregated at scrape time. */
export const METRIC_AGGS = ['avg', 'sum', 'min', 'max', 'last', 'p95'] as const
export type MetricAgg = (typeof METRIC_AGGS)[number]

/** Unit hint — drives axis/value formatting in the UI, never the stored value. */
export const METRIC_UNITS = ['none', 'percent', 'ms', 's', 'bytes', 'ops', 'count', 'currency'] as const
export type MetricUnit = (typeof METRIC_UNITS)[number]

/**
 * One mapped metric. `expr` is the per-driver selector — prometheus: series
 * `__name__`; promql: an expression; elasticsearch: a numeric field. The rest is
 * display metadata carried alongside so a dashboard panel can render the series
 * without a second lookup.
 *
 * A bare string is accepted for the pre-plan-15b shape (`"http_requests_total"`)
 * and normalized to `{ expr, agg: 'avg', unit: 'none' }`.
 */
export const metricDefSchema = z.object({
  expr: z.string().min(1).max(4000),
  label: z.string().max(200).optional(),
  unit: z.enum(METRIC_UNITS).default('none'),
  agg: z.enum(METRIC_AGGS).default('avg'),
  description: z.string().max(500).optional(),
})
export type MetricDef = z.infer<typeof metricDefSchema>

const metricEntrySchema = z.union([z.string().min(1).max(4000), metricDefSchema]).transform(
  (v): MetricDef => (typeof v === 'string' ? { expr: v, unit: 'none', agg: 'avg' } : v),
)

/** Bound on mapped metrics per service — each one costs a series write per tick. */
export const MAX_METRICS_PER_SERVICE = 60

/** driver mapping: metric key → definition. At least one metric must be mapped,
 * otherwise the scrape would write nothing on every tick. */
const mappingSchema = z
  .record(metricKeySchema, metricEntrySchema)
  .refine((m) => Object.keys(m).length > 0, { message: 'scrape.mapping must map at least one metric' })
  .refine((m) => Object.keys(m).length <= MAX_METRICS_PER_SERVICE, {
    message: `scrape.mapping accepts at most ${MAX_METRICS_PER_SERVICE} metrics`,
  })

/** The direct `prometheus` scrape's mapping: same shape, but every `expr` must parse
 * in the exposition grammar (`exposition-expr.ts`) — a bare series name always does,
 * so every mapping stored before the grammar still validates. */
const expositionMappingSchema = mappingSchema.superRefine((m, ctx) => {
  for (const [key, def] of Object.entries(m)) {
    try {
      assertExpositionExpr(def.expr)
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [key, 'expr'], message: (err as Error).message })
    }
  }
})

/** Read a stored mapping back in the normalized shape, tolerating legacy strings. */
export function normalizeMapping(mapping: unknown): Record<string, MetricDef> {
  if (!mapping || typeof mapping !== 'object') return {}
  const out: Record<string, MetricDef> = {}
  for (const [key, raw] of Object.entries(mapping as Record<string, unknown>)) {
    if (typeof raw === 'string') {
      if (raw.length > 0) out[key] = { expr: raw, unit: 'none', agg: 'avg' }
      continue
    }
    const parsed = metricDefSchema.safeParse(raw)
    if (parsed.success) out[key] = parsed.data
  }
  return out
}

/** Vault keys holding scrape auth material (ownerType `monitored_service`). */
export const SCRAPE_SECRET_KEYS = { token: 'scrapeToken', password: 'scrapePassword' } as const
export const SCRAPE_SECRET_KEY_LIST = Object.values(SCRAPE_SECRET_KEYS)

/**
 * Auth for the HTTP scrape drivers (§22.1). `token`/`password` are write-only:
 * routes strip them into the vault before the config is stored, so no secret
 * material ever lands in the jsonb column or a response body. Omitting them on
 * a PATCH keeps whatever is already vaulted.
 */
export const scrapeAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('bearer'), token: z.string().min(1).max(8192).optional() }),
  z.object({
    type: z.literal('basic'),
    username: z.string().min(1).max(200),
    password: z.string().min(1).max(8192).optional(),
  }),
])
export type ScrapeAuth = z.infer<typeof scrapeAuthSchema>

/**
 * Built-in fields the `http` probe records on every check, without the target
 * exposing anything. Any other mapping value on that driver is read as a dotted
 * JSON path into the response body (`data.users.total`).
 */
export const HTTP_PROBE_FIELDS = {
  'probe.checks': 'always 1 — one document per check, so uptime has a denominator',
  'probe.up': '1 when the response matched the expected status (and content), else 0',
  'probe.down': 'inverse of probe.up — 1 on a failed check',
  'probe.status': 'HTTP status code',
  'probe.latency_ms': 'wall-clock time to the last byte, in milliseconds',
  'probe.bytes': 'response body size in bytes',
  'probe.content_match': '1 when `contentMatch` was found in the body (0 when configured and absent)',
} as const
export type HttpProbeField = keyof typeof HTTP_PROBE_FIELDS
export const HTTP_PROBE_FIELD_LIST = Object.keys(HTTP_PROBE_FIELDS) as HttpProbeField[]

export const HTTP_METHODS = ['GET', 'HEAD', 'POST'] as const
export type HttpMethod = (typeof HTTP_METHODS)[number]

/**
 * What an `http` check records when no mapping is given. A URL is enough to
 * create a service: the probe already knows what it measured, so asking the
 * operator to name six metrics first would be busywork. The reserved keys
 * (`requests`/`errors`/`latency`) are used deliberately — the SLO summary and
 * computed status read them by name, so uptime and status work out of the box.
 */
export const DEFAULT_PROBE_MAPPING: Record<string, MetricDef> = {
  requests: { expr: 'probe.checks', label: 'Checks', unit: 'count', agg: 'sum' },
  errors: { expr: 'probe.down', label: 'Failed checks', unit: 'count', agg: 'sum' },
  latency: { expr: 'probe.latency_ms', label: 'Response time', unit: 'ms', agg: 'p95' },
  up: { expr: 'probe.up', label: 'Availability', unit: 'none', agg: 'avg' },
  status_code: { expr: 'probe.status', label: 'HTTP status', unit: 'none', agg: 'last' },
  page_bytes: { expr: 'probe.bytes', label: 'Page size', unit: 'bytes', agg: 'avg' },
}

/** Mapping rules for the probe driver: omitted or empty falls back to the defaults. */
const probeMappingSchema = z
  .record(metricKeySchema, metricEntrySchema)
  .optional()
  .transform((m) => (m && Object.keys(m).length > 0 ? m : { ...DEFAULT_PROBE_MAPPING }))
  .refine((m) => Object.keys(m).length <= MAX_METRICS_PER_SERVICE, {
    message: `scrape.mapping accepts at most ${MAX_METRICS_PER_SERVICE} metrics`,
  })

/** Accepted-status expression: `200`, `2xx`, `200-299`, or a comma list of those. */
export const httpExpectStatusSchema = z
  .string()
  .max(100)
  .regex(/^\s*(\d{3}|[1-5]xx|\d{3}-\d{3})(\s*,\s*(\d{3}|[1-5]xx|\d{3}-\d{3}))*\s*$/i, {
    message: 'expectStatus must be like "200", "2xx", "200-299" or a comma-separated list',
  })

// ---- telemetry mapping (PLAN_7 T4) ---------------------------------------------------

/**
 * A telemetry metric names the signal it reads as well as the expression, because
 * "error rate" means a different aggregation over logs than over traces. `expr` is
 * the mini-language in `telemetry-expr.ts` — `count()`, `rate(severity>=ERROR)`,
 * `p95(durationMs)`, `avg(system.cpu.utilization)`.
 */
export const telemetryMetricDefSchema = metricDefSchema.extend({
  from: z.enum(TELEMETRY_SOURCES).default('traces'),
})
export type TelemetryMetricDef = z.infer<typeof telemetryMetricDefSchema>
export type { TelemetrySource }

const telemetryEntrySchema = z
  .union([z.string().min(1).max(4000), telemetryMetricDefSchema])
  .transform((v): TelemetryMetricDef => (typeof v === 'string' ? { expr: v, unit: 'none', agg: 'avg', from: 'traces' } : v))
  .superRefine((v, ctx) => {
    // an unparseable expression is a 400 on the service, not a scrape that fails
    // silently for an hour before anyone looks at the chart
    try {
      assertTelemetryExpr(v)
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message })
    }
  })

const telemetryMappingSchema = z
  .record(metricKeySchema, telemetryEntrySchema)
  .refine((m) => Object.keys(m).length > 0, { message: 'scrape.mapping must map at least one metric' })
  .refine((m) => Object.keys(m).length <= MAX_METRICS_PER_SERVICE, {
    message: `scrape.mapping accepts at most ${MAX_METRICS_PER_SERVICE} metrics`,
  })

/**
 * Validate a caller-supplied mapping, expressions included. Routes use this rather
 * than `normalizeTelemetryMapping` (which is the tolerant READ path): a typo in
 * `p95(duraiton)` must be a 400 on the request that sent it, not an empty chart an
 * hour later.
 */
export function validateTelemetryMapping(mapping: unknown): Record<string, TelemetryMetricDef> {
  return telemetryMappingSchema.parse(mapping)
}

/** Read a stored telemetry mapping back, dropping entries that no longer parse. */
export function normalizeTelemetryMapping(mapping: unknown): Record<string, TelemetryMetricDef> {
  if (!mapping || typeof mapping !== 'object') return {}
  const out: Record<string, TelemetryMetricDef> = {}
  for (const [key, raw] of Object.entries(mapping as Record<string, unknown>)) {
    const parsed = telemetryMetricDefSchema.safeParse(
      typeof raw === 'string' ? { expr: raw, from: 'traces' } : raw,
    )
    if (parsed.success) out[key] = parsed.data
  }
  return out
}

/**
 * What a promoted service measures out of the box, chosen from the signals it has
 * actually been seen emitting. The RESERVED keys are used deliberately: `requests`,
 * `errors` and `latency` are what `getSummary`, `computeStatus` and the overview
 * count read by name, so SLO status works on a service nobody configured — the same
 * reasoning as DEFAULT_PROBE_MAPPING above.
 *
 * A traces-only default on a logs-only service would write no `requests` points at
 * all, and the uptime denominator would read the silence as downtime — which is why
 * the fallback measures log volume instead of pretending there are spans.
 */
export function defaultTelemetryMapping(signals: {
  logs?: boolean
  traces?: boolean
  metrics?: boolean
}): Record<string, TelemetryMetricDef> {
  const mapping: Record<string, TelemetryMetricDef> = {}
  if (signals.traces) {
    mapping.requests = { expr: 'count()', from: 'traces', label: 'Requests', unit: 'count', agg: 'sum' }
    mapping.errors = { expr: 'count(status==error)', from: 'traces', label: 'Failed requests', unit: 'count', agg: 'sum' }
    mapping.latency = { expr: 'p95(durationMs)', from: 'traces', label: 'Latency p95', unit: 'ms', agg: 'p95' }
  } else {
    mapping.requests = { expr: 'count()', from: 'logs', label: 'Log lines', unit: 'count', agg: 'sum' }
    mapping.errors = { expr: 'count(severity>=ERROR)', from: 'logs', label: 'Error lines', unit: 'count', agg: 'sum' }
  }
  if (signals.logs) {
    mapping.error_rate = { expr: 'rate(severity>=ERROR)', from: 'logs', label: 'Error log rate', unit: 'percent', agg: 'avg' }
  }
  if (signals.metrics) {
    mapping.cpu = { expr: 'avg(system.cpu.utilization)', from: 'metrics', label: 'CPU', unit: 'percent', agg: 'avg' }
    mapping.memory = { expr: 'avg(system.memory.utilization)', from: 'metrics', label: 'Memory', unit: 'percent', agg: 'avg' }
  }
  return mapping
}

// ---- model traffic ------------------------------------------------------------------

/**
 * Fields the `model` driver records on every tick. A registered model already
 * writes one `ibrahim-metrics` document per call — `model.predict` from the
 * predict route, `assistant.message` from an assistant turn answered by it,
 * `model.workflow_call` from a workflow `model` task — so
 * monitoring a model is not a new collection path: it is an aggregation over
 * documents we already have, rewritten as the normalized points every other
 * driver produces.
 *
 * That is the whole reason this is a scrape type rather than a second metrics
 * screen. Once the points carry a `serviceId`, the SLO summary, computed status,
 * panels, dashboards, alert rules and the assistant's `getServiceMetrics` all
 * work over a model with no further code.
 */
export const MODEL_METRIC_FIELDS = {
  'model.calls': 'calls in the interval — predict requests plus assistant turns',
  'model.errors': 'calls in the interval that returned a status >= 400',
  'model.error_rate': 'errors as a percentage of calls in the interval',
  'model.latency_ms': 'p95 call duration over the interval, in milliseconds',
  'model.latency_avg_ms': 'mean call duration over the interval, in milliseconds',
  'model.predict_calls': 'calls that came through POST /models/:id/predict',
  'model.assistant_calls': 'assistant turns this model answered',
  'model.workflow_calls': 'calls made by a workflow `model` task',
} as const
export type ModelMetricField = keyof typeof MODEL_METRIC_FIELDS
export const MODEL_METRIC_FIELD_LIST = Object.keys(MODEL_METRIC_FIELDS) as ModelMetricField[]

/**
 * What monitoring a model measures out of the box. The reserved keys are used
 * deliberately, for the same reason as `DEFAULT_PROBE_MAPPING`: `requests`,
 * `errors` and `latency` are what `getSummary`, `computeStatus` and the overview
 * count read by name, so SLO status works on a service nobody configured.
 *
 * `latency` stores the interval's p95 rather than raw per-call durations, so the
 * summary's own percentile is a percentile over per-tick p95s — a high-side
 * estimate, never a low one. `latency_avg` is kept beside it so a chart can show
 * the honest mean.
 */
export const DEFAULT_MODEL_MAPPING: Record<string, MetricDef> = {
  requests: { expr: 'model.calls', label: 'Calls', unit: 'count', agg: 'sum' },
  errors: { expr: 'model.errors', label: 'Failed calls', unit: 'count', agg: 'sum' },
  latency: { expr: 'model.latency_ms', label: 'Latency p95', unit: 'ms', agg: 'avg' },
  latency_avg: { expr: 'model.latency_avg_ms', label: 'Latency mean', unit: 'ms', agg: 'avg' },
  error_rate: { expr: 'model.error_rate', label: 'Error rate', unit: 'percent', agg: 'avg' },
  predict_calls: { expr: 'model.predict_calls', label: 'Predict API calls', unit: 'count', agg: 'sum' },
  assistant_calls: { expr: 'model.assistant_calls', label: 'Assistant turns', unit: 'count', agg: 'sum' },
  workflow_calls: { expr: 'model.workflow_calls', label: 'Workflow calls', unit: 'count', agg: 'sum' },
}

/** Mapping rules for the model driver: omitted or empty falls back to the defaults. */
const modelMappingSchema = z
  .record(metricKeySchema, metricEntrySchema)
  .optional()
  .transform((m) => (m && Object.keys(m).length > 0 ? m : { ...DEFAULT_MODEL_MAPPING }))
  .refine((m) => Object.keys(m).length <= MAX_METRICS_PER_SERVICE, {
    message: `scrape.mapping accepts at most ${MAX_METRICS_PER_SERVICE} metrics`,
  })
  .refine((m) => Object.values(m).every((def) => (MODEL_METRIC_FIELD_LIST as string[]).includes(def.expr)), {
    message: `model scrape expressions must be one of: ${MODEL_METRIC_FIELD_LIST.join(', ')}`,
  })

export const scrapeSchema = z.discriminatedUnion('type', [
  z.object({
    /** probe a plain HTTP endpoint — a website, an API, a health check. No
     * exporter and no Prometheus server needed (§11.1, plan 15c). */
    type: z.literal('http'),
    url: z.string().url(),
    method: z.enum(HTTP_METHODS).default('GET'),
    /** extra request headers, e.g. an API version or a cookie */
    headers: z.record(z.string().max(200), z.string().max(2000)).optional(),
    /** request body for POST — sent verbatim */
    body: z.string().max(20_000).optional(),
    /** which statuses count as up; defaults to any 2xx */
    expectStatus: httpExpectStatusSchema.default('2xx'),
    /** substring that must appear in the body for the check to pass */
    contentMatch: z.string().max(500).optional(),
    timeoutMs: z.number().int().min(500).max(60_000).default(10_000),
    intervalSeconds: z.number().int().min(5).max(3600).default(60),
    auth: scrapeAuthSchema.optional(),
    /** metricKey → a `probe.*` field or a dotted JSON path into the body.
     * Optional: omitted (or empty) means DEFAULT_PROBE_MAPPING. */
    mapping: probeMappingSchema,
  }),
  z.object({
    type: z.literal('prometheus'),
    /** exposition endpoint scraped on interval */
    url: z.string().url(),
    intervalSeconds: z.number().int().min(5).max(3600).default(60),
    auth: scrapeAuthSchema.optional(),
    /** metricKey → exposition expression: a series name, or `sum(...)`, `rate(...)`… */
    mapping: expositionMappingSchema,
  }),
  z.object({
    type: z.literal('promql'),
    /** base URL of a Prometheus-compatible query API (Prometheus, Thanos, Mimir,
     * Cortex, VictoriaMetrics) — `/api/v1/query` is appended per metric */
    url: z.string().url(),
    intervalSeconds: z.number().int().min(5).max(3600).default(60),
    auth: scrapeAuthSchema.optional(),
    /** metricKey → PromQL expression, e.g. `histogram_quantile(0.95, ...)` */
    mapping: mappingSchema,
  }),
  z.object({
    type: z.literal('elasticsearch'),
    /** an existing elasticsearch data source (plan 02) */
    sourceId: z.string().uuid(),
    index: z.string().min(1).max(500),
    timeField: z.string().min(1).max(200).default('@timestamp'),
    intervalSeconds: z.number().int().min(5).max(3600).default(60),
    /** metricKey → numeric field on the source index (avg over the interval) */
    mapping: mappingSchema,
  }),
  z.object({
    /**
     * PLAN_7 T4 — read OUR OWN telemetry instead of a remote target. The service is
     * identified the way telemetry identifies it: `service.name` plus an environment,
     * not a URL. Omitting `environment` monitors the service across all of them.
     */
    type: z.literal('telemetry'),
    service: z.string().min(1).max(200),
    environment: z.string().max(80).optional(),
    // floor is 15s rather than 5s: each tick is an aggregation over a datastream we
    // also write to, and a five-second window mostly measures ingest lag
    intervalSeconds: z.number().int().min(15).max(3600).default(60),
    /** metricKey → `{ from: logs|traces|metrics, expr }` */
    mapping: telemetryMappingSchema,
  }),
  z.object({
    /**
     * A registered model's own call traffic, read out of `ibrahim-metrics` — the
     * documents `/models/:id/predict` and the assistant already write. No target is
     * reached out to, so there is no URL, no auth and no data source: the subject is
     * the model id.
     */
    type: z.literal('model'),
    modelId: z.string().uuid(),
    // same floor as `telemetry`: each tick aggregates a datastream we also write to,
    // and a five-second window mostly measures ingest lag
    intervalSeconds: z.number().int().min(15).max(3600).default(60),
    /** metricKey → a `model.*` field. Omitted (or empty) means DEFAULT_MODEL_MAPPING. */
    mapping: modelMappingSchema,
  }),
])
export type ScrapeConfig = z.infer<typeof scrapeSchema>
export type HttpScrapeConfig = Extract<ScrapeConfig, { type: 'prometheus' | 'promql' }>

export const sloSchema = z.object({
  p95LatencyMs: z.number().positive().max(600_000),
  errorRatePct: z.number().min(0).max(100),
  uptimePct: z.number().min(0).max(100),
})
export type SloConfig = z.infer<typeof sloSchema>

// ---- dashboard (§11.3, plan 15b) ----------------------------------------------------

/** Panel renderers available to a service dashboard. */
export const PANEL_TYPES = ['line', 'area', 'bar', 'stat', 'gauge', 'table'] as const
export type PanelType = (typeof PANEL_TYPES)[number]

/** Named accents rather than raw hex — the UI resolves them against the theme. */
export const PANEL_COLORS = ['primary', 'emerald', 'amber', 'red', 'violet', 'sky', 'pink', 'slate'] as const
export type PanelColor = (typeof PANEL_COLORS)[number]

export const MAX_PANELS_PER_DASHBOARD = 40
/** panels wider than the 12-column grid, or with more series than a legend can carry, are rejected */
export const PANEL_GRID_COLUMNS = 12

/** One series on a panel — a reference to a key in `scrape.mapping`. */
export const panelSeriesSchema = z.object({
  key: metricKeySchema,
  label: z.string().max(200).optional(),
  color: z.enum(PANEL_COLORS).optional(),
})

/** Colour band applied above `value` — drives stat/gauge tint and a chart reference line. */
export const panelThresholdSchema = z.object({
  value: z.number(),
  color: z.enum(['emerald', 'amber', 'red']),
})

export const panelSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  description: z.string().max(500).optional(),
  type: z.enum(PANEL_TYPES).default('line'),
  series: z.array(panelSeriesSchema).min(1).max(8),
  /** overrides the unit of the first mapped metric when set */
  unit: z.enum(METRIC_UNITS).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  stacked: z.boolean().default(false),
  /** latency-style panels draw p50/p95/p99 from the same key */
  percentiles: z.boolean().default(false),
  thresholds: z.array(panelThresholdSchema).max(4).default([]),
  layout: z.object({
    x: z.number().int().min(0).max(PANEL_GRID_COLUMNS - 1).default(0),
    y: z.number().int().min(0).max(999).default(0),
    w: z.number().int().min(1).max(PANEL_GRID_COLUMNS).default(6),
    h: z.number().int().min(1).max(24).default(8),
  }),
})
export type PanelConfig = z.infer<typeof panelSchema>

export const dashboardSchema = z.object({
  panels: z.array(panelSchema).max(MAX_PANELS_PER_DASHBOARD).default([]),
  /** default window the service dashboard opens on */
  defaultRange: z.enum(['15m', '1h', '6h', '24h', '7d']).default('1h'),
  /** auto-refresh seconds; null disables */
  refreshSeconds: z.number().int().min(5).max(3600).nullable().default(null),
  /** template this dashboard was seeded from, for provenance in the UI */
  templateId: z.string().max(100).nullable().default(null),
})
export type DashboardConfig = z.infer<typeof dashboardSchema>

export const EMPTY_DASHBOARD: DashboardConfig = {
  panels: [],
  defaultRange: '1h',
  refreshSeconds: null,
  templateId: null,
}

/** Read a stored dashboard back, tolerating rows written before the column existed. */
export function normalizeDashboard(raw: unknown): DashboardConfig {
  const parsed = dashboardSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : EMPTY_DASHBOARD
}

/** Panels may only plot metrics the scrape actually collects — otherwise the panel
 * renders permanently empty with no hint why. Returns the offending keys. */
export function unmappedPanelKeys(dashboard: DashboardConfig, mapping: Record<string, unknown>): string[] {
  const known = new Set(Object.keys(mapping))
  const missing = new Set<string>()
  for (const panel of dashboard.panels) {
    for (const s of panel.series) if (!known.has(s.key)) missing.add(s.key)
  }
  return [...missing]
}

const serviceBase = {
  name: z.string().min(1).max(200),
  env: z.enum(OBSERVE_ENVIRONMENTS),
  team: z.string().max(200).nullable().optional(),
  scrape: scrapeSchema,
  slo: sloSchema,
  dashboard: dashboardSchema.optional(),
  retentionDays: z.number().int().min(1).max(3650).default(30),
  enabled: z.boolean().default(true),
}

export const createServiceSchema = z.object(serviceBase)

export const patchServiceSchema = z
  .object({
    name: z.string().min(1).max(200),
    env: z.enum(OBSERVE_ENVIRONMENTS),
    team: z.string().max(200).nullable(),
    scrape: scrapeSchema,
    slo: sloSchema,
    dashboard: dashboardSchema,
    retentionDays: z.number().int().min(1).max(3650),
    enabled: z.boolean(),
  })
  .partial()

// ---- read queries ------------------------------------------------------------------

/** window presets (§11.1) → milliseconds */
export const RANGES = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
} as const
export type RangeKey = keyof typeof RANGES
export const rangeSchema = z.enum(['15m', '1h', '6h', '24h', '7d'])

export const summaryQuerySchema = z.object({
  range: rangeSchema.default('1h'),
})

export const metricsQuerySchema = z.object({
  range: rangeSchema.default('1h'),
  /** requested bucket seconds; downsampling widens it so bucket count stays bounded (§11.2) */
  step: z.coerce.number().int().min(5).max(24 * 3600).optional(),
})

/** Batch read: one request per dashboard render instead of one per panel series. */
export const MAX_BATCH_METRICS = 20
export const metricsBatchQuerySchema = z.object({
  /** comma-separated metric keys; omitted means every mapped key (capped) */
  keys: z
    .string()
    .optional()
    .transform((v) =>
      (v ?? '')
        .split(',')
        .map((k) => k.trim())
        .filter((k) => k.length > 0),
    )
    .refine((keys) => keys.length <= MAX_BATCH_METRICS, {
      message: `at most ${MAX_BATCH_METRICS} keys per request`,
    })
    .refine((keys) => keys.every((k) => metricKeySchema.safeParse(k).success), {
      message: 'keys must be valid metric keys',
    }),
  range: rangeSchema.default('1h'),
  step: z.coerce.number().int().min(5).max(24 * 3600).optional(),
})

export const eventsQuerySchema = z.object({
  range: rangeSchema.default('24h'),
})
