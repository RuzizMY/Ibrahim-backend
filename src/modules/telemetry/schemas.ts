import { z } from 'zod'

/**
 * PLAN_7 T0/T1 shapes. Two families live here:
 *   - the ingest envelopes (what a collector or an application POSTs), and
 *   - the collector desired-state document (what an operator configures).
 *
 * Tenant fields are deliberately ABSENT from every ingest shape: `workspaceId` and
 * `nodeId` are resolved from the credential and stamped server-side, so a payload
 * carrying them is not an error — the value is simply never read (PLAN_7_IMPLT §4).
 */

// ---- canonical document --------------------------------------------------------------

export const SEVERITIES = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const
export type Severity = (typeof SEVERITIES)[number]

/**
 * `kubernetes` is what the rendered collector config stamps for a `kubernetes` log source
 * (`source kubernetes` in Fluent Bit, `ibr_source_kind` in the A2 pipeline). It was missing
 * here, so `rawLogRecordSchema` refused every such record and `/telemetry/logs` skipped it.
 */
export const LOG_SOURCE_KINDS = ['file', 'journald', 'docker', 'kubernetes', 'otlp', 'windows_event'] as const
export type LogSourceKind = (typeof LOG_SOURCE_KINDS)[number]

export const LOG_FORMATS = ['auto', 'json', 'docker', 'cri', 'journald', 'syslog', 'nginx', 'plain'] as const
export type LogFormat = (typeof LOG_FORMATS)[number]

/** The §4 document, minus the server-stamped tenant block. */
export interface TelemetryIdentity {
  appId?: string | null
  environment?: string
  trace_id?: string | null
  span_id?: string | null
  'service.name'?: string
  'service.version'?: string
  'host.name'?: string
  'container.name'?: string
  'container.image'?: string
  'k8s.cluster.name'?: string
  'k8s.namespace.name'?: string
  'k8s.pod.name'?: string
  'k8s.container.name'?: string
}

export interface LogDocument extends TelemetryIdentity {
  /** UUIDv7, stamped when the batch is enqueued (docs/CLICKHOUSE.md C1); the store's document id */
  id?: string
  '@timestamp': string
  workspaceId: string
  nodeId: string | null
  severity: Severity
  body: string
  source: LogSourceKind
  sourceId?: string
  sourcePath?: string
  late?: boolean
  attributes: Record<string, unknown>
}

export interface TraceDocument extends TelemetryIdentity {
  /** UUIDv7, stamped when the batch is enqueued (docs/CLICKHOUSE.md C1); the store's document id */
  id?: string
  '@timestamp': string
  workspaceId: string
  nodeId: string | null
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
  events?: Array<Record<string, unknown>>
  late?: boolean
  attributes: Record<string, unknown>
}

/** The shipped `ibrahim-metrics` shape — OTel metric points are mapped ONTO it (D2). */
export interface MetricDocument {
  /** UUIDv7, stamped when the batch is enqueued (docs/CLICKHOUSE.md C1); the store's document id */
  id?: string
  '@timestamp': string
  workspaceId: string
  serviceId: string
  metric: string
  value: number
  labels: Record<string, unknown>
}

// ---- POST /telemetry/logs ------------------------------------------------------------

/**
 * The plain batch shape, for Fluent Bit's `http` output and for anything that would
 * rather not speak OTLP. Every field is optional but `body`/`log`/`message`: a
 * collector that knows nothing about us still produces an ingestible record.
 */
export const rawLogRecordSchema = z
  .object({
    '@timestamp': z.union([z.string(), z.number()]).optional(),
    timestamp: z.union([z.string(), z.number()]).optional(),
    time: z.union([z.string(), z.number()]).optional(),
    date: z.union([z.string(), z.number()]).optional(),
    body: z.string().optional(),
    message: z.string().optional(),
    log: z.string().optional(),
    severity: z.string().optional(),
    level: z.string().optional(),
    source: z.enum(LOG_SOURCE_KINDS).optional(),
    /** set by the rendered collector config — binds the line back to a configured source */
    ibr_source_id: z.string().max(80).optional(),
    ibr_service_name: z.string().max(200).optional(),
    ibr_environment: z.string().max(80).optional(),
    ibr_app_id: z.string().uuid().optional(),
    ibr_format: z.enum(LOG_FORMATS).optional(),
    sourcePath: z.string().max(4096).optional(),
    trace_id: z.string().max(64).optional(),
    span_id: z.string().max(32).optional(),
  })
  // everything else the collector attached survives into `attributes` (§4)
  .passthrough()

export type RawLogRecord = z.infer<typeof rawLogRecordSchema>

export const rawLogBatchSchema = z.union([
  z.array(rawLogRecordSchema),
  z.object({ records: z.array(rawLogRecordSchema) }),
  rawLogRecordSchema,
])

// ---- T1 collector desired state ------------------------------------------------------

const sourceId = z
  .string()
  .min(1)
  .max(60)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'source id must be alphanumeric with . _ -')

/** Absolute path or glob. No traversal segments — the agent re-checks its own view. */
const sourcePath = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^(\/|[A-Za-z]:[\\/])/, 'path must be absolute')
  .refine((p) => !p.split(/[\\/]/).includes('..'), 'path must not contain ".."')

/**
 * PLAN_7 T5 — where a host's data plane runs. One agent binary everywhere; the
 * platform decides what is rendered for it.
 */
export const TELEMETRY_PLATFORMS = ['linux', 'kubernetes', 'docker', 'windows'] as const
export type TelemetryPlatform = (typeof TELEMETRY_PLATFORMS)[number]

export const logSourceSchema = z
  .object({
    id: sourceId,
    /** `kubernetes` tails the node's container logs and enriches them from the API server (T5) */
    kind: z.enum(['file', 'journald', 'docker', 'kubernetes', 'windows_event']),
    /**
     * file: path or glob. journald: optional systemd unit. windows_event: the channel.
     * docker takes neither — it tails every container on the host, because narrowing to
     * one needs the `container.*` enrichment T5 adds.
     */
    path: sourcePath.optional(),
    unit: z.string().min(1).max(255).optional(),
    format: z.enum(LOG_FORMATS).default('auto'),
    /**
     * Optional for `kubernetes`/`docker`: on those the service is a property of each
     * RECORD (pod labels, container name), not of the source, and forcing one name
     * across a whole node would label every pod on it identically.
     */
    serviceName: z.string().max(200).optional(),
    environment: z.string().min(1).max(80).default('production'),
    /** correlation only — a bad value narrows a search, it can never widen one (§4) */
    appId: z.string().uuid().nullable().optional(),
    /** fluent-bit built-in multiline parser name (go, java, python, ruby, cri, docker) */
    multiline: z.enum(['go', 'java', 'python', 'ruby', 'cri', 'docker']).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'file' && !v.path) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['path'], message: 'file sources need a path' })
    }
    if (v.kind === 'windows_event' && !v.unit) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['unit'], message: 'windows_event needs a channel in `unit`' })
    }
    if ((v.kind === 'file' || v.kind === 'journald' || v.kind === 'windows_event') && !v.serviceName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['serviceName'],
        message: `${v.kind} sources need a service name — nothing on the line supplies one`,
      })
    }
  })

export type LogSource = z.infer<typeof logSourceSchema>

/**
 * DATADOG_IMPLT_2 O3c — tail sampling in the host's OTLP receiver. Only the agent's
 * pipeline sees a whole trace before it leaves the host, so this is where "keep the trace
 * because one span failed or it was slow" can be decided. Errors are always kept.
 *
 * Stored inside the `otlp` jsonb (no migration) and OPTIONAL, so every existing row renders
 * byte-identically and no collector restarts because this field exists.
 */
export const traceSamplingSchema = z.object({
  enabled: z.boolean().default(false),
  /** percent of traces kept that are neither errors nor slow. 100 keeps everything */
  percent: z.number().min(0).max(100).default(10),
  /** a trace lasting at least this long is always kept; null = no latency rule */
  slowMs: z.number().int().min(1).max(3_600_000).nullable().default(null),
})
export type TraceSampling = z.infer<typeof traceSamplingSchema>

export const otlpConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    grpcPort: z.number().int().min(1).max(65535).default(4317),
    httpPort: z.number().int().min(1).max(65535).default(4318),
    sampling: traceSamplingSchema.optional(),
  })
  .superRefine((v, ctx) => {
    // refuse rather than store a policy nothing on the host would ever apply
    if (v.sampling?.enabled && !v.enabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sampling'],
        message: "trace sampling runs in this host's OTLP receiver — enable OTLP first",
      })
    }
  })
export type OtlpConfig = z.infer<typeof otlpConfigSchema>

export const collectorConfigSchema = z.object({
  /**
   * T5: read-only from the API's point of view — the agent reports it at enrollment
   * and a PUT cannot change what a host is. Sent back on reads so the UI can say
   * "this is a DaemonSet" instead of guessing from the source list.
   */
  platform: z.enum(TELEMETRY_PLATFORMS).default('linux'),
  sources: z.array(logSourceSchema).max(50).default([]),
  otlp: otlpConfigSchema.default({ enabled: false, grpcPort: 4317, httpPort: 4318 }),
  /** static resource attributes stamped on every signal this host ships */
  resource: z.record(z.string().max(200)).default({}),
})
export type CollectorConfig = z.infer<typeof collectorConfigSchema>

/** One supervised child process, as the agent reports it on every heartbeat (§31). */
export const collectorReportSchema = z.object({
  /** `pipeline` — DATADOG_IMPLT_2 A2: one embedded collector doing logs AND OTLP receive */
  name: z.enum(['fluentbit', 'otelcol', 'pipeline']),
  running: z.boolean().default(false),
  pid: z.number().int().nullable().optional(),
  restarts: z.number().int().min(0).default(0),
  configVersion: z.number().int().min(0).nullable().optional(),
  configHash: z.string().max(80).nullable().optional(),
  bufferBytes: z.number().min(0).nullable().optional(),
  recordsShipped: z.number().min(0).nullable().optional(),
  recordsDropped: z.number().min(0).nullable().optional(),
  lastError: z.string().max(2000).nullable().optional(),
})
export type CollectorReport = z.infer<typeof collectorReportSchema>

export const collectorReportsSchema = z.array(collectorReportSchema).max(8)

// ---- T2/T3 read API ---------------------------------------------------------------------

/**
 * Structured, storage-agnostic query. Deliberately NOT Elasticsearch DSL: the read
 * API is the abstraction that would let a dedicated trace store be swapped in behind
 * it (D1), and a route that accepted a raw query body would also have to prove that
 * body could not reach another tenant's documents.
 */
export const TELEMETRY_FILTER_OPS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'like',
  'ilike',
  'exists',
  'missing',
] as const

export const telemetryFilterSchema = z.object({
  field: z.string().min(1).max(200),
  op: z.enum(TELEMETRY_FILTER_OPS),
  /** absent for `exists` / `missing`; a comma-separated list for `in` */
  value: z.string().max(2000).optional(),
})
export type TelemetryFilter = z.infer<typeof telemetryFilterSchema>

export const telemetrySortSchema = z.object({
  field: z.string().min(1).max(200),
  direction: z.enum(['asc', 'desc']).default('desc'),
})

/** `now-1h` / `now-15m` style relative anchors, or an ISO instant. ES parses both. */
const timeAnchor = z.string().min(1).max(64)

export const logSearchSchema = z.object({
  q: z.string().max(4000).optional(),
  filters: z.array(telemetryFilterSchema).max(30).default([]),
  /**
   * At least one group matches, each group ANDed — ANDed with `filters`. The OR a
   * flat filter list cannot say: "this app's id, OR a service linked to it".
   * Grants nothing `filters` could not already ask for (workspace is still first).
   */
  anyOf: z.array(z.array(telemetryFilterSchema).min(1).max(10)).max(10).optional(),
  sorts: z.array(telemetrySortSchema).max(5).default([]),
  from: timeAnchor.optional(),
  to: timeAnchor.optional(),
  offset: z.number().int().min(0).max(10_000).default(0),
  limit: z.number().int().min(1).max(500).default(50),
})
export type LogSearchInput = z.infer<typeof logSearchSchema>

export const logHistogramSchema = logSearchSchema.extend({
  /** fixed_interval — the caller picks it from its own time range */
  interval: z.string().regex(/^\d+(ms|s|m|h|d)$/, 'interval must be like 30s / 5m / 1h').default('5m'),
})

export const logFacetsSchema = logSearchSchema.extend({
  size: z.number().int().min(1).max(50).default(10),
})

export const traceSearchSchema = z.object({
  q: z.string().max(4000).optional(),
  filters: z.array(telemetryFilterSchema).max(30).default([]),
  service: z.string().max(200).optional(),
  operation: z.string().max(400).optional(),
  /** trace-level, not span-level: a trace is slow as a whole */
  minDurationMs: z.number().min(0).max(3_600_000).optional(),
  errorsOnly: z.boolean().default(false),
  from: timeAnchor.optional(),
  to: timeAnchor.optional(),
  offset: z.number().int().min(0).max(1000).default(0),
  limit: z.number().int().min(1).max(100).default(25),
})
export type TraceSearchInput = z.infer<typeof traceSearchSchema>

export const serviceEdgeSchema = z.object({
  from: timeAnchor.optional(),
  to: timeAnchor.optional(),
  /**
   * Spans read to build the map. Elasticsearch cannot join a span to its parent, so
   * the join happens in memory over a bounded recent window — the response reports
   * what it actually read rather than implying full coverage.
   */
  sampleSize: z.coerce.number().int().min(100).max(10_000).default(5000),
})
export type ServiceEdgeInput = z.infer<typeof serviceEdgeSchema>

export const traceLogsSchema = z.object({
  spanId: z.string().max(32).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
})

export const serviceEdgeQuerySchema = serviceEdgeSchema

/** O7 — "has anything arrived since `from`" (terminate_after: 1, so `from` may look back far) */
export const arrivalSchema = z.object({
  filters: z.array(telemetryFilterSchema).max(30).default([]),
  from: timeAnchor,
})

// ---- T4 service discovery ------------------------------------------------------------

/**
 * Promotion input. Every field is optional because the point of T4 is that one click
 * is enough: the name, environment and mapping are all derivable from what the
 * service has been observed emitting. These exist so the same endpoint can also serve
 * a "promote, but call it this and watch it every 30s" flow.
 */
export const promoteDetectedSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  team: z.string().max(200).nullable().optional(),
  intervalSeconds: z.number().int().min(15).max(3600).optional(),
  slo: z
    .object({
      p95LatencyMs: z.number().positive().max(600_000),
      errorRatePct: z.number().min(0).max(100),
      uptimePct: z.number().min(0).max(100),
    })
    .optional(),
  /** metricKey -> { from, expr }; omitted means the signal-derived default mapping */
  mapping: z.record(z.string().max(64), z.unknown()).optional(),
})

export const detectedListQuerySchema = z.object({
  /** `all` (default) | `monitored` | `unmonitored` — the Detected section asks for the last */
  status: z.enum(['all', 'monitored', 'unmonitored']).default('all'),
  /** hide services no signal has arrived from in this many hours; 0 disables */
  staleAfterHours: z.coerce.number().int().min(0).max(24 * 90).default(0),
})

// ---- DATADOG_IMPLT_2 O2: ingest guards ----------------------------------------------------

export const telemetryUsageQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(7).default(1),
})

export const telemetryCardinalityQuerySchema = z.object({
  /** metrics returned, ranked by estimated series */
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

export const dropLabelRuleSchema = z.object({
  /** a metric name, or a glob over names with `*` and `?` */
  metric: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9_.:\-/*?]+$/, 'metric pattern may use name characters plus * and ?'),
  label: z.string().trim().min(1).max(200),
})
export type DropLabelRule = z.infer<typeof dropLabelRuleSchema>

/** PUT replaces the list — it is the whole policy, not an append log */
export const putDropLabelsSchema = z.object({
  rules: z.array(dropLabelRuleSchema).max(200),
})

// ---- DATADOG_IMPLT_2 O3: server-side sampling ---------------------------------------------

/** `null` removes the workspace's setting — every direct-OTLP trace is kept again */
export const putTelemetrySamplingSchema = z.object({
  tracePercent: z.number().min(0).max(100).nullable(),
})
