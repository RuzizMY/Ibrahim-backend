import { and, desc, eq, or } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import {
  alertRules,
  alerts,
  dashboards,
  dataSources,
  models,
  monitoredServices,
  workflows,
} from '../../db/schema.js'
import type { Role } from '../../plugins/auth.js'
import { ASSISTANT_ACTION_TOOLS, ASSISTANT_DRAFT_TOOLS } from './actions.js'
import { ASSISTANT_APP_TOOLS } from './tools.apps.js'
import { ASSISTANT_K8S_TOOLS } from './tools.k8s.js'
import { ASSISTANT_SUPPORT_TOOLS } from './tools.support.js'
import { loadAlert, loadRule } from '../alerts/service.js'
import { loadSource, serializeSource } from '../data-sources/service.js'
import { findModelService } from '../models/monitor.js'
import { loadModelBySlugOrId, modelStats, serializeModel } from '../models/service.js'
import { getSummary, loadService } from '../observe/service.js'
import type { RangeKey } from '../observe/schemas.js'
import { searchLogs as searchLogDocs } from '../telemetry/search.js'
import { getTrace as getTraceById, searchTraces as searchTraceSummaries } from '../telemetry/traces.js'

/**
 * PLAN_9 N3 — the read tool set.
 *
 * Three rules hold for every tool here, and they are what keep the assistant from
 * becoming a privilege-escalation route:
 *
 *  1. A tool runs with the caller's identity. `ToolContext` carries the caller's
 *     workspace and role; nothing in this module has a service account.
 *  2. A tool reads through the owning module's loader/serializer wherever one
 *     exists (`loadAlert`, `serializeSource`, `modelStats`, `getSummary`, …), so
 *     not-found, workspace scoping and secret masking stay that module's logic.
 *     There is no HTTP-to-self and no free-form SQL anywhere.
 *  3. List projections are deliberately small — a compact summary, not the route's
 *     full serializer. A 40-field workflow object would blow the per-turn byte cap
 *     on the second row and tells a model less than six good fields do.
 *
 * Each tool declares its zod input (validated before `run`) *and* a hand-written
 * JSON Schema. The two are not generated from one another on purpose: the schema
 * is prompt surface, and a small local model needs a short, well-described one
 * rather than a faithful projection of an internal type.
 */

export type ToolRisk = 'read' | 'draft' | 'write' | 'dangerous'

export interface ToolContext {
  workspaceId: string
  userId: string
  /** the caller's role in this workspace — a tool never runs above it */
  role: Role
}

export interface ToolCitation {
  kind: 'log' | 'trace' | 'metric' | 'alert' | 'dashboard' | 'datasource' | 'model' | 'document' | 'case'
  label: string
  href?: string
  resourceId?: string
  excerpt?: string
}

export interface AssistantTool<I = Record<string, unknown>> {
  name: string
  description: string
  risk: ToolRisk
  /** the *parsed* type is what matters; a schema with `.default()` has a looser input type */
  input: z.ZodType<I, z.ZodTypeDef, any>
  /** JSON Schema handed to the model (or rendered into the prompted-JSON fallback) */
  parameters: Record<string, unknown>
  run(ctx: ToolContext, input: I): Promise<unknown>
  /** links back into the UI for whatever the result actually referenced */
  cite?(input: I, output: unknown): ToolCitation[]
}

// ---- shared schema helpers ------------------------------------------------------------

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const timeFields = {
  from: { type: 'string', description: 'start of the window: "now-1h", "now-24h" or an ISO instant' },
  to: { type: 'string', description: 'end of the window; defaults to now' },
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const limitSchema = z.coerce.number().int().min(1).max(500).optional()
const timeSchema = z.string().max(64).optional()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ---- data sources ----------------------------------------------------------------------

const listDataSourcesInput = z.object({ type: z.string().max(64).optional(), limit: limitSchema })

const listDataSources: AssistantTool<z.infer<typeof listDataSourcesInput>> = {
  name: 'listDataSources',
  description: 'List the connectors configured in this workspace with their current health status.',
  risk: 'read',
  input: listDataSourcesInput,
  parameters: objectSchema({
    type: { type: 'string', description: 'filter by connector type, e.g. elasticsearch, postgres, mysql, mongodb' },
    limit: limitField('how many connectors to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(dataSources.workspaceId, ctx.workspaceId)]
    if (input.type) conds.push(eq(dataSources.type, input.type))
    const rows = await db
      .select()
      .from(dataSources)
      .where(and(...conds))
      .orderBy(desc(dataSources.createdAt))
      .limit(clampLimit(input.limit))
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        status: row.status,
        statusMessage: row.statusMessage,
        lastCheckedAt: row.lastCheckedAt,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((item) => ({
      kind: 'datasource' as const,
      label: item.name,
      href: '/data-sources',
      resourceId: item.id,
    })),
}

const getDataSourceStatusInput = z.object({ dataSourceId: z.string().uuid() })

const getDataSourceStatus: AssistantTool<z.infer<typeof getDataSourceStatusInput>> = {
  name: 'getDataSourceStatus',
  description: 'Health, configuration (never credentials) and last check result for one connector.',
  risk: 'read',
  input: getDataSourceStatusInput,
  parameters: objectSchema(
    { dataSourceId: { type: 'string', description: 'connector id from listDataSources' } },
    ['dataSourceId'],
  ),
  async run(ctx, input) {
    // the module's own serializer: secrets are replaced with presence flags there,
    // and this tool must never learn a different way to render a connector
    return serializeSource(await loadSource(ctx.workspaceId, input.dataSourceId))
  },
  cite: (input, output) => [
    {
      kind: 'datasource',
      label: String((output as { name?: string }).name ?? 'connector'),
      href: '/data-sources',
      resourceId: input.dataSourceId,
    },
  ],
}

// ---- logs -------------------------------------------------------------------------------

const searchLogsInput = z.object({
  q: z.string().max(2_000).optional(),
  service: z.string().max(200).optional(),
  severity: z.enum(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']).optional(),
  from: timeSchema,
  to: timeSchema,
  limit: limitSchema,
})

const searchLogs: AssistantTool<z.infer<typeof searchLogsInput>> = {
  name: 'searchLogs',
  description:
    'Search the platform log store. Returns the most recent matching lines with their service, severity and message.',
  risk: 'read',
  input: searchLogsInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'full-text query, e.g. "timeout" or "connection refused"' },
    service: { type: 'string', description: 'restrict to one service name' },
    severity: {
      type: 'string',
      enum: ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'],
      description: 'minimum interest severity — matched exactly, not as a floor',
    },
    ...timeFields,
    limit: limitField('how many log lines to return (default 20)'),
  }),
  async run(ctx, input) {
    const filters = [
      ...(input.service ? [{ field: 'service.name', op: 'eq' as const, value: input.service }] : []),
      ...(input.severity ? [{ field: 'severity', op: 'eq' as const, value: input.severity }] : []),
    ]
    const result = await searchLogDocs(ctx.workspaceId, {
      q: input.q,
      filters,
      sorts: [],
      from: input.from ?? 'now-1h',
      to: input.to,
      offset: 0,
      limit: clampLimit(input.limit),
    })
    return {
      total: result.total,
      items: result.items.map((hit) => {
        const doc = hit.source as Record<string, unknown>
        return {
          id: hit.id,
          timestamp: doc['@timestamp'],
          severity: doc.severity,
          service: doc['service.name'] ?? null,
          environment: doc.environment ?? null,
          traceId: doc.trace_id ?? null,
          message: doc.body,
        }
      }),
    }
  },
  cite: (input, output) => {
    const items = (output as { items: Array<{ id: string; message: unknown; service: unknown }> }).items ?? []
    if (items.length === 0) return []
    return [
      {
        kind: 'log',
        label: `${items.length} log line${items.length === 1 ? '' : 's'}${input.service ? ` from ${input.service}` : ''}`,
        href: '/logs',
        resourceId: items[0]!.id,
        excerpt: String(items[0]!.message ?? '').slice(0, 200),
      },
    ]
  },
}

// ---- traces ------------------------------------------------------------------------------

const searchTracesInput = z.object({
  service: z.string().max(200).optional(),
  operation: z.string().max(400).optional(),
  errorsOnly: z.boolean().optional(),
  minDurationMs: z.number().min(0).max(3_600_000).optional(),
  from: timeSchema,
  to: timeSchema,
  limit: limitSchema,
})

const searchTraces: AssistantTool<z.infer<typeof searchTracesInput>> = {
  name: 'searchTraces',
  description: 'Find traces, optionally only failing or slow ones. Returns one summary row per trace.',
  risk: 'read',
  input: searchTracesInput,
  parameters: objectSchema({
    service: { type: 'string', description: 'root service name' },
    operation: { type: 'string', description: 'root operation / span name' },
    errorsOnly: { type: 'boolean', description: 'only traces containing an error span' },
    minDurationMs: { type: 'number', description: 'only traces at least this slow, end to end' },
    ...timeFields,
    limit: limitField('how many traces to return (default 20)'),
  }),
  async run(ctx, input) {
    const items = await searchTraceSummaries(ctx.workspaceId, {
      filters: [],
      service: input.service,
      operation: input.operation,
      errorsOnly: input.errorsOnly ?? false,
      minDurationMs: input.minDurationMs,
      from: input.from ?? 'now-1h',
      to: input.to,
      offset: 0,
      limit: clampLimit(input.limit),
    })
    return { items }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ traceId: string; rootService: string | null; rootOperation: string | null }> })
      .items ?? [])
      .slice(0, 5)
      .map((trace) => ({
        kind: 'trace' as const,
        label: `${trace.rootService ?? 'trace'} ${trace.rootOperation ?? ''}`.trim(),
        href: `/traces/${trace.traceId}`,
        resourceId: trace.traceId,
      })),
}

const getTraceInput = z.object({ traceId: z.string().min(4).max(64), spanLimit: limitSchema })

const getTrace: AssistantTool<z.infer<typeof getTraceInput>> = {
  name: 'getTrace',
  description: 'One assembled trace: totals plus its slowest spans, for finding where the time went.',
  risk: 'read',
  input: getTraceInput,
  parameters: objectSchema(
    {
      traceId: { type: 'string', description: 'trace id from searchTraces or a log line' },
      spanLimit: limitField('how many of the slowest spans to include (default 20)'),
    },
    ['traceId'],
  ),
  async run(ctx, input) {
    const trace = await getTraceById(ctx.workspaceId, input.traceId)
    if (!trace) return { found: false }
    // slowest-first, not waterfall order: the model is looking for the bottleneck,
    // and the full ordered span list is both longer and less useful for that
    const spans = [...trace.spans]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, clampLimit(input.spanLimit))
      .map((span) => ({
        span: span.name,
        service: span['service.name'] ?? null,
        durationMs: span.durationMs,
        status: span.status,
        statusMessage: span.statusMessage ?? null,
      }))
    return {
      found: true,
      traceId: trace.traceId,
      startTime: trace.startTime,
      durationMs: trace.durationMs,
      spanCount: trace.spanCount,
      errorCount: trace.errorCount,
      services: trace.services,
      truncated: trace.truncated,
      slowestSpans: spans,
    }
  },
  cite: (input, output) =>
    (output as { found: boolean }).found
      ? [{ kind: 'trace', label: `trace ${input.traceId.slice(0, 12)}`, href: `/traces/${input.traceId}`, resourceId: input.traceId }]
      : [],
}

// ---- service metrics ------------------------------------------------------------------------

const listServicesInput = z.object({
  status: z.enum(['healthy', 'degraded', 'critical']).optional(),
  env: z.enum(['production', 'staging', 'development', 'other']).optional(),
  /** read each service's SLO summary too — costs one aggregation per service */
  includeMetrics: z.boolean().optional(),
  range: z.enum(['15m', '1h', '6h', '24h', '7d']).optional(),
  limit: limitSchema,
})

/** How many services a single `includeMetrics: true` call will summarize. */
const METRICS_FANOUT = 10

/**
 * The read `getServiceMetrics` was missing a partner. Without a way to enumerate
 * services, a model asked "how are the services doing?" has to guess a name — and a
 * guessed name is a not-found, which reads to the user as the assistant being unable
 * to see anything. This is that partner: what exists, what it is called, and how it
 * is doing.
 */
const listServices: AssistantTool<z.infer<typeof listServicesInput>> = {
  name: 'listServices',
  description:
    'List the services monitored in Observe with their current status, environment and last scrape result. ' +
    'Use this first whenever the question is about services in general, or to find the exact name to pass to getServiceMetrics. ' +
    'Set includeMetrics to also get uptime, error rate and p95 latency for each one.',
  risk: 'read',
  input: listServicesInput,
  parameters: objectSchema({
    status: { type: 'string', enum: ['healthy', 'degraded', 'critical'], description: 'only services in this state' },
    env: {
      type: 'string',
      enum: ['production', 'staging', 'development', 'other'],
      description: 'only services in this environment',
    },
    includeMetrics: {
      type: 'boolean',
      description: `also read uptime, error rate and p95 latency for each service (first ${METRICS_FANOUT} only)`,
    },
    range: { type: 'string', enum: ['15m', '1h', '6h', '24h', '7d'], description: 'window for those metrics (default 1h)' },
    limit: limitField('how many services to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(monitoredServices.workspaceId, ctx.workspaceId)]
    if (input.status) conds.push(eq(monitoredServices.computedStatus, input.status))
    if (input.env) conds.push(eq(monitoredServices.env, input.env))
    const rows = await db
      .select()
      .from(monitoredServices)
      .where(and(...conds))
      .orderBy(desc(monitoredServices.createdAt))
      .limit(clampLimit(input.limit))

    const range = (input.range ?? '1h') as RangeKey
    // the fan-out is capped and the cap is reported: a silently truncated summary
    // reads as "these are the numbers for every service" when it is not
    const measured = input.includeMetrics ? rows.slice(0, METRICS_FANOUT) : []
    const summaries = new Map<string, Awaited<ReturnType<typeof getSummary>> | null>()
    await Promise.all(
      measured.map(async (row) => {
        summaries.set(row.id, await getSummary(row, range).catch(() => null))
      }),
    )

    return {
      items: rows.map((row) => {
        const summary = summaries.get(row.id)
        return {
          id: row.id,
          name: row.name,
          slug: row.slug,
          env: row.env,
          // the scraper's own verdict, so this costs nothing to read
          status: row.computedStatus,
          enabled: row.enabled,
          driver: (row.scrape as { type?: string }).type ?? null,
          scrapeStatus: row.lastScrapeStatus,
          lastScrapeAt: row.lastScrapeAt,
          lastScrapeError: row.lastScrapeError,
          ...(summary
            ? {
                range,
                uptimePct: summary.uptime,
                errorRatePct: summary.errorRate,
                p95LatencyMs: summary.p95Latency,
                errorBudget: summary.errorBudget,
              }
            : {}),
        }
      }),
      ...(input.includeMetrics && rows.length > measured.length
        ? {
            note: `Metrics were read for the first ${measured.length} of ${rows.length} services. Call getServiceMetrics by name for any of the rest.`,
          }
        : {}),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((service) => ({
      kind: 'metric' as const,
      label: service.name,
      href: `/observe/${service.id}`,
      resourceId: service.id,
    })),
}

const getServiceMetricsInput = z.object({
  service: z.string().min(1).max(200),
  range: z.enum(['15m', '1h', '6h', '24h', '7d']).optional(),
})

/**
 * The one thing this tool is *not* for: anything that is not a row in Observe.
 * A registered model, an application and a Kubernetes workload all have a name a
 * small model will happily pass here, and all three have their own read. Saying so
 * in the description is what stops the wrong call; saying so again in the
 * not-found result is what lets the model recover from one it made anyway.
 */
const NOT_A_SERVICE_HINT =
  'No monitored service by that name exists in Observe. This tool only reads services registered on the /observe screen — ' +
  'it is not the way to read a registered model (use getModelStats), an application (getApplication) or a cluster (getCluster). ' +
  'A model only appears here once someone has monitored it from the model registry.'

const getServiceMetrics: AssistantTool<z.infer<typeof getServiceMetricsInput>> = {
  name: 'getServiceMetrics',
  description:
    'SLO summary for one service registered in Observe (/observe): status, uptime, request and error rate, p95 latency, CPU and memory, error budget. ' +
    'The subject must be a monitored service — NOT a registered model (use getModelStats), an application (getApplication) or a Kubernetes workload (getCluster).',
  risk: 'read',
  input: getServiceMetricsInput,
  parameters: objectSchema(
    {
      service: {
        type: 'string',
        description: 'name, slug or id of a monitored service in Observe — not a model, application or workload name',
      },
      range: { type: 'string', enum: ['15m', '1h', '6h', '24h', '7d'], description: 'time window (default 1h)' },
    },
    ['service'],
  ),
  async run(ctx, input) {
    // a model has no reason to know uuids: accept the name or slug people use
    const [match] = await db
      .select({ id: monitoredServices.id })
      .from(monitoredServices)
      .where(
        and(
          eq(monitoredServices.workspaceId, ctx.workspaceId),
          or(
            eq(monitoredServices.slug, input.service),
            eq(monitoredServices.name, input.service),
            // the id column is a uuid — comparing it to a plain name makes Postgres
            // throw on the cast and fails the whole lookup, name match included
            ...(UUID_RE.test(input.service) ? [eq(monitoredServices.id, input.service)] : []),
          ),
        ),
      )
      .limit(1)
    if (!match) return { found: false, service: input.service, hint: NOT_A_SERVICE_HINT }
    const row = await loadService(ctx.workspaceId, match.id)
    const summary = await getSummary(row, (input.range ?? '1h') as RangeKey)
    return { found: true, id: row.id, name: row.name, env: row.env, range: input.range ?? '1h', ...summary }
  },
  cite: (_input, output) => {
    const result = output as { found: boolean; id?: string; name?: string }
    return result.found
      ? [{ kind: 'metric', label: result.name ?? 'service', href: `/observe/${result.id}`, resourceId: result.id }]
      : []
  },
}

// ---- alerts ---------------------------------------------------------------------------------

const listAlertsInput = z.object({
  status: z.enum(['active', 'acknowledged', 'resolved']).optional(),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  limit: limitSchema,
})

const listAlerts: AssistantTool<z.infer<typeof listAlertsInput>> = {
  name: 'listAlerts',
  description: 'List alerts in this workspace, most recent first, with the rule that fired them.',
  risk: 'read',
  input: listAlertsInput,
  parameters: objectSchema({
    status: { type: 'string', enum: ['active', 'acknowledged', 'resolved'], description: 'filter by state' },
    severity: { type: 'string', enum: ['info', 'warning', 'critical'], description: 'filter by severity' },
    limit: limitField('how many alerts to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(alerts.workspaceId, ctx.workspaceId)]
    if (input.status) conds.push(eq(alerts.status, input.status))
    if (input.severity) conds.push(eq(alerts.severity, input.severity))
    const rows = await db
      .select({
        id: alerts.id,
        ruleId: alerts.ruleId,
        ruleName: alertRules.name,
        status: alerts.status,
        severity: alerts.severity,
        value: alerts.value,
        threshold: alerts.threshold,
        triggeredAt: alerts.triggeredAt,
        silencedUntil: alerts.silencedUntil,
      })
      .from(alerts)
      .leftJoin(alertRules, eq(alertRules.id, alerts.ruleId))
      .where(and(...conds))
      .orderBy(desc(alerts.triggeredAt))
      .limit(clampLimit(input.limit))
    return { items: rows }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; ruleName: string | null }> }).items ?? []).slice(0, 5).map((alert) => ({
      kind: 'alert' as const,
      label: alert.ruleName ?? 'alert',
      href: '/alerts',
      resourceId: alert.id,
    })),
}

const getAlertInput = z.object({ alertId: z.string().uuid() })

const getAlert: AssistantTool<z.infer<typeof getAlertInput>> = {
  name: 'getAlert',
  description: 'One alert in full, including the rule condition that produced it.',
  risk: 'read',
  input: getAlertInput,
  parameters: objectSchema({ alertId: { type: 'string', description: 'alert id from listAlerts' } }, ['alertId']),
  async run(ctx, input) {
    const alert = await loadAlert(ctx.workspaceId, input.alertId)
    const rule = await loadRule(ctx.workspaceId, alert.ruleId).catch(() => null)
    return {
      id: alert.id,
      status: alert.status,
      severity: alert.severity,
      value: alert.value,
      threshold: alert.threshold,
      triggeredAt: alert.triggeredAt,
      acknowledgedAt: alert.acknowledgedAt,
      resolvedAt: alert.resolvedAt,
      resolutionNote: alert.resolutionNote,
      silencedUntil: alert.silencedUntil,
      rule: rule ? { id: rule.id, name: rule.name, description: rule.description, condition: rule.condition } : null,
    }
  },
  cite: (input, output) => [
    {
      kind: 'alert',
      label: String((output as { rule?: { name?: string } }).rule?.name ?? 'alert'),
      href: '/alerts',
      resourceId: input.alertId,
    },
  ],
}

// ---- models ------------------------------------------------------------------------------------

const listModelsInput = z.object({ stage: z.string().max(40).optional(), limit: limitSchema })

const listModels: AssistantTool<z.infer<typeof listModelsInput>> = {
  name: 'listModels',
  description: 'List registered models with their stage, provider and whether their prediction API is enabled.',
  risk: 'read',
  input: listModelsInput,
  parameters: objectSchema({
    stage: {
      type: 'string',
      enum: ['development', 'validation', 'staging', 'production', 'archived'],
      description: 'filter by registry stage',
    },
    limit: limitField('how many models to return (default 20)'),
  }),
  async run(ctx, input) {
    const rows = await db
      .select()
      .from(models)
      .where(eq(models.workspaceId, ctx.workspaceId))
      .orderBy(desc(models.createdAt))
      .limit(clampLimit(input.limit))
    const items = rows
      // serializeModel first: it is what masks the vaulted credential
      .map(serializeModel)
      .map((model) => ({ ...model, registry: model.registry as { stage?: string } | null }))
      .filter((model) => !input.stage || model.registry?.stage === input.stage)
      .map((model) => ({
        id: model.id,
        slug: model.slug,
        name: model.name,
        task: model.task,
        version: model.version,
        stage: model.registry?.stage ?? null,
        provider: (model.source as { provider?: string }).provider ?? (model.source as { kind: string }).kind,
        status: model.status,
        apiEnabled: model.apiEnabled,
      }))
    return { items }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ slug: string; name: string; id: string }> }).items ?? []).slice(0, 5).map((model) => ({
      kind: 'model' as const,
      label: model.name,
      href: '/models',
      resourceId: model.id,
    })),
}

const getModelStatsInput = z.object({ model: z.string().min(1).max(200) })

const getModelStats: AssistantTool<z.infer<typeof getModelStatsInput>> = {
  name: 'getModelStats',
  description: 'Prediction traffic for one model over the last 24 hours: call count, p95 latency and error rate.',
  risk: 'read',
  input: getModelStatsInput,
  parameters: objectSchema({ model: { type: 'string', description: 'model slug or id' } }, ['model']),
  async run(ctx, input) {
    const model = await loadModelBySlugOrId(ctx.workspaceId, input.model)
    const stats = await modelStats(ctx.workspaceId, model.id)
    // says which subject getServiceMetrics would accept — and, when there is none,
    // that the absence is a setup step rather than a tool that failed
    const service = await findModelService(ctx.workspaceId, model.id)
    return {
      id: model.id,
      slug: model.slug,
      name: model.name,
      version: model.version,
      ...stats,
      monitoredServiceId: service?.id ?? null,
      monitoring: service
        ? 'This model is monitored in Observe: getServiceMetrics accepts its id for status, uptime and error budget.'
        : 'This model is not monitored in Observe, so it has no SLO status, uptime or error budget — only the 24h counters above. Monitoring it from the model registry is what creates those.',
    }
  },
  cite: (_input, output) => {
    const model = output as { id: string; name: string }
    return [{ kind: 'model', label: model.name, href: '/models', resourceId: model.id }]
  },
}

// ---- dashboards + workflows -----------------------------------------------------------------------

const listDashboardsInput = z.object({ limit: limitSchema })

const listDashboards: AssistantTool<z.infer<typeof listDashboardsInput>> = {
  name: 'listDashboards',
  description: 'List dashboards in this workspace with their tags and panel count.',
  risk: 'read',
  input: listDashboardsInput,
  parameters: objectSchema({ limit: limitField('how many dashboards to return (default 20)') }),
  async run(ctx, input) {
    const rows = await db
      .select()
      .from(dashboards)
      .where(eq(dashboards.workspaceId, ctx.workspaceId))
      .orderBy(desc(dashboards.createdAt))
      .limit(clampLimit(input.limit))
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        tags: row.tags,
        panels: Array.isArray(row.panels) ? row.panels.length : 0,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((dashboard) => ({
      kind: 'dashboard' as const,
      label: dashboard.name,
      href: '/dashboards',
      resourceId: dashboard.id,
    })),
}

const listWorkflowsInput = z.object({
  status: z.enum(['active', 'paused']).optional(),
  limit: limitSchema,
})

const listWorkflows: AssistantTool<z.infer<typeof listWorkflowsInput>> = {
  name: 'listWorkflows',
  description: 'List workflows with their status and trigger kind.',
  risk: 'read',
  input: listWorkflowsInput,
  parameters: objectSchema({
    status: { type: 'string', enum: ['active', 'paused'], description: 'filter by workflow status' },
    limit: limitField('how many workflows to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(workflows.workspaceId, ctx.workspaceId)]
    if (input.status) conds.push(eq(workflows.status, input.status))
    const rows = await db
      .select()
      .from(workflows)
      .where(and(...conds))
      .orderBy(desc(workflows.createdAt))
      .limit(clampLimit(input.limit))
    return {
      items: rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        status: row.status,
        // the token inside a webhook trigger never leaves the workflows module
        trigger: (row.trigger as { type?: string }).type ?? 'unknown',
        description: row.description,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((workflow) => ({
      kind: 'document' as const,
      label: workflow.name,
      href: `/workflows/${workflow.id}`,
      resourceId: workflow.id,
    })),
}

// ---- registry ---------------------------------------------------------------------------------------

/**
 * The read tool set (PLAN_9 §18), plus what N7's scopes need: the Application
 * reads live in ./tools.apps.ts and the Kubernetes reads in ./tools.k8s.ts, one
 * file per owning module rather than one growing registry file.
 */
export const ASSISTANT_TOOLS: AssistantTool<never>[] = [
  listDataSources,
  getDataSourceStatus,
  searchLogs,
  searchTraces,
  getTrace,
  listServices,
  getServiceMetrics,
  listAlerts,
  getAlert,
  listModels,
  getModelStats,
  listDashboards,
  listWorkflows,
  ...ASSISTANT_APP_TOOLS,
  ...ASSISTANT_K8S_TOOLS,
  ...ASSISTANT_SUPPORT_TOOLS,
] as unknown as AssistantTool<never>[]

/**
 * Everything the assistant can call: reads, inert drafts, and the writes that only
 * execute behind an approval (PLAN_9 N6). One registry, because the executor has
 * to be able to resolve any name the model produces — including a write, which it
 * then refuses to run.
 */
export const ALL_TOOLS: AssistantTool<never>[] = [
  ...ASSISTANT_TOOLS,
  ...ASSISTANT_DRAFT_TOOLS,
  ...(ASSISTANT_ACTION_TOOLS as unknown as AssistantTool<never>[]),
]

const BY_NAME = new Map(ALL_TOOLS.map((tool) => [tool.name, tool]))

export const toolByName = (name: string): AssistantTool<never> | undefined => BY_NAME.get(name)

/**
 * What a caller may be offered. A viewer gets reads only — a draft executes on the
 * spot and would fail their role gate, and offering a write to someone who cannot
 * approve one only produces requests nobody asked for.
 */
export const toolsFor = (role: Role): AssistantTool<never>[] =>
  role === 'viewer' ? ASSISTANT_TOOLS : ALL_TOOLS

/** What `GET /assistant/tools` returns, and what the provider is handed as `tools`. */
export const toolDefinitions = (
  tools: AssistantTool<never>[] = ALL_TOOLS,
): Array<{
  name: string
  description: string
  risk: ToolRisk
  parameters: Record<string, unknown>
}> =>
  tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    risk: tool.risk,
    parameters: tool.parameters,
  }))
