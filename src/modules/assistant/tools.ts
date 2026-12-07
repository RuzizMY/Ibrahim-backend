import { and, desc, eq, ilike, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import {
  alertRules,
  alerts,
  auditLogs,
  cloudAccounts,
  dashboards,
  dataSources,
  models,
  monitoredServices,
  remediationExecutions,
  remediationPolicies,
  workflows,
} from '../../db/schema.js'
import type { Role } from '../../plugins/auth.js'
import { ASSISTANT_ACTION_TOOLS, ASSISTANT_DRAFT_TOOLS } from './actions.js'
import { ASSISTANT_ANALYTICS_TOOLS } from './tools.analytics.js'
import { ASSISTANT_APP_TOOLS } from './tools.apps.js'
import { ASSISTANT_RUM_TOOLS } from './tools.rum.js'
import { ASSISTANT_CLOUD_TOOLS } from './tools.cloud.js'
import { ASSISTANT_CLOUDFLARE_TOOLS } from './tools.cloudflare.js'
import { ASSISTANT_EVENT_TOOLS } from './tools.events.js'
import { ASSISTANT_INFRA_TOOLS } from './tools.infra.js'
import { ASSISTANT_K8S_TOOLS } from './tools.k8s.js'
import { ASSISTANT_LIBRARY_TOOLS } from './tools.library.js'
import { ASSISTANT_LOADTEST_TOOLS } from './tools.loadtests.js'
import { ASSISTANT_SECURITY_TOOLS } from './tools.security.js'
import { ASSISTANT_METRIC_TOOLS } from './tools.metrics.js'
import { ASSISTANT_PIPELINE_TOOLS } from './tools.pipelines.js'
import { ASSISTANT_PLATFORM_TOOLS } from './tools.platform.js'
import { ASSISTANT_SUPPORT_TOOLS } from './tools.support.js'
import { ASSISTANT_TRACKER_TOOLS } from './tools.trackers.js'
import { ASSISTANT_TELEMETRY_TOOLS } from './tools.telemetry.js'
import { ASSISTANT_TRIAGE_TOOLS } from './tools.triage.js'
import { ASSISTANT_WORKFLOW_TOOLS } from './tools.workflows.js'
import { loadAlert, loadRule } from '../alerts/service.js'
import { loadSource, serializeSource } from '../data-sources/service.js'
import { findModelService } from '../models/monitor.js'
import { loadModelBySlugOrId, modelStats, serializeModel } from '../models/service.js'
import { getSummary, loadService } from '../observe/service.js'
import type { RangeKey } from '../observe/schemas.js'
import { listReleases as listProjectReleases, loadRelease, serializeRelease } from '../pipelines/releases.js'
import { searchLogs as searchLogDocs } from '../telemetry/search.js'
import { checkTimeRange } from '../telemetry/query-guard.js'
import { getTrace as getTraceById, searchTraces as searchTraceSummaries, serviceEdges } from '../telemetry/traces.js'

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
  kind: 'log' | 'trace' | 'metric' | 'alert' | 'dashboard' | 'datasource' | 'model' | 'document' | 'case' | 'audit'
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

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()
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

// ---- audit log -------------------------------------------------------------------------

const searchAuditLogInput = z.object({
  q: z.string().max(500).optional(),
  action: z.string().max(120).optional(),
  resourceType: z.string().max(120).optional(),
  resourceId: z.string().max(200).optional(),
  actorId: z.string().uuid().optional(),
  limit: limitSchema,
})

const searchAuditLog: AssistantTool<z.infer<typeof searchAuditLogInput>> = {
  name: 'searchAuditLog',
  description:
    'Search the workspace audit trail: who did what, to which resource, and when. Use for governance/change-history questions.',
  risk: 'read',
  input: searchAuditLogInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'substring search across action, resource type, resource id and metadata JSON' },
    action: { type: 'string', description: 'exact audit action, e.g. assistant.tool_call or assistant.settings.update' },
    resourceType: { type: 'string', description: 'exact audited resource type' },
    resourceId: { type: 'string', description: 'specific audited resource id' },
    actorId: { type: 'string', description: 'user id that performed the action' },
    limit: limitField('how many audit rows to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(auditLogs.workspaceId, ctx.workspaceId)]
    if (input.action) conds.push(eq(auditLogs.action, input.action))
    if (input.resourceType) conds.push(eq(auditLogs.resourceType, input.resourceType))
    if (input.resourceId) conds.push(eq(auditLogs.resourceId, input.resourceId))
    if (input.actorId) conds.push(eq(auditLogs.actorId, input.actorId))
    if (input.q) {
      conds.push(
        or(
          ilike(auditLogs.action, `%${input.q}%`),
          ilike(auditLogs.resourceType, `%${input.q}%`),
          ilike(auditLogs.resourceId, `%${input.q}%`),
          sql`${auditLogs.metadata}::text ILIKE ${`%${input.q}%`}`,
        )!,
      )
    }
    const rows = await db
      .select()
      .from(auditLogs)
      .where(and(...conds))
      .orderBy(desc(auditLogs.createdAt))
      .limit(clampLimit(input.limit))
    return {
      items: rows.map((row) => ({
        id: row.id,
        actorId: row.actorId,
        action: row.action,
        resourceType: row.resourceType,
        resourceId: row.resourceId,
        metadata: row.metadata,
        createdAt: row.createdAt,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; action: string }> }).items ?? []).slice(0, 5).map((row) => ({
      kind: 'audit' as const,
      label: row.action,
      href: '/settings/audit',
      resourceId: row.id,
    })),
}

// ---- logs -------------------------------------------------------------------------------

const searchLogsInput = z.object({
  q: z.string().max(2_000).optional(),
  service: z.string().max(200).optional(),
  severity: z.enum(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']).optional(),
  /**
   * Wave 1 (`AI_ASSISTANT_TOOLS.md` §10.1): a host investigation had no way to narrow to
   * the host. `host` is the hostname the line carries; `nodeId` is the Fleet Agent node it
   * was collected by — the exact one, since a node's display name and its hostname are
   * separately chosen and only usually agree.
   */
  host: z.string().max(200).optional(),
  nodeId: z.string().max(200).optional(),
  from: timeSchema,
  to: timeSchema,
  limit: limitSchema,
})

const searchLogs: AssistantTool<z.infer<typeof searchLogsInput>> = {
  name: 'searchLogs',
  description:
    'Search the platform log store. Returns the most recent matching lines with their service, severity, host and message. ' +
    'Narrow to one machine with host (a hostname) or nodeId (a Fleet Agent node id) when investigating a host rather than a service.',
  risk: 'read',
  input: searchLogsInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'full-text query, e.g. "timeout" or "connection refused"' },
    service: { type: 'string', description: 'restrict to one service name' },
    host: { type: 'string', description: 'restrict to one host by its hostname, e.g. "web-01"' },
    nodeId: { type: 'string', description: 'restrict to the lines collected by one Fleet Agent node, by node id (from listNodes)' },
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
      ...(input.host ? [{ field: 'host.name', op: 'eq' as const, value: input.host }] : []),
      ...(input.nodeId ? [{ field: 'nodeId', op: 'eq' as const, value: input.nodeId }] : []),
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
          host: doc['host.name'] ?? null,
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
    const from = input.service ?? input.host ?? input.nodeId
    return [
      {
        kind: 'log',
        label: `${items.length} log line${items.length === 1 ? '' : 's'}${from ? ` from ${from}` : ''}`,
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

const findMonitoredService = async (workspaceId: string, service: string) => {
  const [match] = await db
    .select({ id: monitoredServices.id })
    .from(monitoredServices)
    .where(
      and(
        eq(monitoredServices.workspaceId, workspaceId),
        or(
          eq(monitoredServices.slug, service),
          eq(monitoredServices.name, service),
          // the id column is a uuid — comparing it to a plain name makes Postgres
          // throw on the cast and fails the whole lookup, name match included
          ...(UUID_RE.test(service) ? [eq(monitoredServices.id, service)] : []),
        ),
      ),
    )
    .limit(1)
  return match ? loadService(workspaceId, match.id) : null
}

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
    const row = await findMonitoredService(ctx.workspaceId, input.service)
    if (!row) return { found: false, service: input.service, hint: NOT_A_SERVICE_HINT }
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

const getSloStatusInput = z.object({
  service: z.string().min(1).max(200),
  range: z.enum(['15m', '1h', '6h', '24h', '7d']).optional(),
})

const getSloStatus: AssistantTool<z.infer<typeof getSloStatusInput>> = {
  name: 'getSloStatus',
  description:
    'Focused SLO status for one monitored service: actual uptime/error/latency against configured thresholds and error budget.',
  risk: 'read',
  input: getSloStatusInput,
  parameters: objectSchema(
    {
      service: { type: 'string', description: 'name, slug or id of a monitored service in Observe' },
      range: { type: 'string', enum: ['15m', '1h', '6h', '24h', '7d'], description: 'SLO window (default 1h)' },
    },
    ['service'],
  ),
  async run(ctx, input) {
    const row = await findMonitoredService(ctx.workspaceId, input.service)
    if (!row) return { found: false, service: input.service, hint: NOT_A_SERVICE_HINT }
    const summary = await getSummary(row, (input.range ?? '1h') as RangeKey)
    const slo = row.slo as { p95LatencyMs?: number; errorRatePct?: number; uptimePct?: number }
    return {
      found: true,
      id: row.id,
      name: row.name,
      env: row.env,
      range: input.range ?? '1h',
      status: summary.status,
      actual: { uptimePct: summary.uptime, errorRatePct: summary.errorRate, p95LatencyMs: summary.p95Latency },
      target: {
        uptimePct: slo.uptimePct ?? 99.9,
        errorRatePct: slo.errorRatePct ?? 1,
        p95LatencyMs: slo.p95LatencyMs ?? 500,
      },
      errorBudget: summary.errorBudget,
      scrapeStatus: row.lastScrapeStatus,
      lastScrapeAt: row.lastScrapeAt,
      lastScrapeError: row.lastScrapeError,
    }
  },
  cite: (_input, output) => {
    const result = output as { found: boolean; id?: string; name?: string }
    return result.found
      ? [{ kind: 'metric', label: `${result.name ?? 'service'} SLO`, href: `/observe/${result.id}`, resourceId: result.id }]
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

const getDashboardInput = z.object({ dashboardId: z.string().uuid() })

const getDashboard: AssistantTool<z.infer<typeof getDashboardInput>> = {
  name: 'getDashboard',
  description: 'Read one dashboard definition: variables, filters, pages and panel summaries.',
  risk: 'read',
  input: getDashboardInput,
  parameters: objectSchema({ dashboardId: { type: 'string', description: 'dashboard id from listDashboards' } }, ['dashboardId']),
  async run(ctx, input) {
    const [row] = await db
      .select()
      .from(dashboards)
      .where(and(eq(dashboards.workspaceId, ctx.workspaceId), eq(dashboards.id, input.dashboardId)))
      .limit(1)
    if (!row) return { found: false, dashboardId: input.dashboardId }
    const panels = Array.isArray(row.panels) ? (row.panels as Array<Record<string, unknown>>) : []
    const pages = Array.isArray(row.pages) ? (row.pages as Array<Record<string, unknown>>) : []
    return {
      found: true,
      id: row.id,
      name: row.name,
      description: row.description,
      tags: row.tags,
      timeRange: row.timeRange,
      refreshInterval: row.refreshInterval,
      variables: row.variables,
      filters: row.filters,
      pages: pages.map((page) => ({
        id: page.id,
        name: page.name,
        panels: Array.isArray(page.panels) ? page.panels.length : 0,
      })),
      panels: panels.slice(0, 40).map((panel) => ({
        id: panel.id,
        title: panel.title,
        type: panel.type ?? panel.kind ?? 'unknown',
        layout: panel.layout,
      })),
      updatedAt: row.updatedAt,
    }
  },
  cite: (input, output) => {
    const dashboard = output as { found: boolean; name?: string }
    return dashboard.found
      ? [{ kind: 'dashboard', label: dashboard.name ?? 'dashboard', href: '/dashboards', resourceId: input.dashboardId }]
      : []
  },
}

const listReleasesInput = z.object({
  projectId: z.string().uuid().optional(),
  status: z.enum(['available', 'revoked']).optional(),
  limit: limitSchema,
})

const listReleases: AssistantTool<z.infer<typeof listReleasesInput>> = {
  name: 'listReleases',
  description: 'List immutable CI/CD releases in this workspace with test, scan and signing summaries.',
  risk: 'read',
  input: listReleasesInput,
  parameters: objectSchema({
    projectId: { type: 'string', description: 'optional project id to filter releases' },
    status: { type: 'string', enum: ['available', 'revoked'], description: 'release availability filter' },
    limit: limitField('how many releases to return (default 20)'),
  }),
  async run(ctx, input) {
    const rows = await listProjectReleases(ctx.workspaceId, {
      projectId: input.projectId,
      status: input.status,
      limit: clampLimit(input.limit),
    })
    return {
      items: rows.map((row) => {
        const release = serializeRelease(row)
        return {
          id: release.id,
          projectId: release.projectId,
          number: release.number,
          version: release.version,
          repo: release.repo,
          branch: release.branch,
          shortSha: release.shortSha,
          status: release.status,
          imageRef: release.imageRef,
          testSummary: release.testSummary,
          scanSummary: release.scanSummary,
          signed: !!release.signature,
          createdAt: release.createdAt,
        }
      }),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; version: string }> }).items ?? []).slice(0, 5).map((release) => ({
      kind: 'document' as const,
      label: `release ${release.version}`,
      href: '/pipelines',
      resourceId: release.id,
    })),
}

const getReleaseInput = z.object({ releaseId: z.string().uuid() })

const getRelease: AssistantTool<z.infer<typeof getReleaseInput>> = {
  name: 'getRelease',
  description: 'Read one immutable release in full, including artifacts, scan summary, test summary and signature metadata.',
  risk: 'read',
  input: getReleaseInput,
  parameters: objectSchema({ releaseId: { type: 'string', description: 'release id from listReleases' } }, ['releaseId']),
  async run(ctx, input) {
    return serializeRelease(await loadRelease(ctx.workspaceId, input.releaseId))
  },
  cite: (input, output) => [
    {
      kind: 'document',
      label: `release ${(output as { version?: string }).version ?? input.releaseId}`,
      href: '/pipelines',
      resourceId: input.releaseId,
    },
  ],
}

const listCloudResourcesInput = z.object({
  provider: z.string().max(40).optional(),
  status: z.enum(['connected', 'error', 'unknown']).optional(),
  limit: limitSchema,
})

const listCloudResources: AssistantTool<z.infer<typeof listCloudResourcesInput>> = {
  name: 'listCloudResources',
  description:
    'List connected cloud accounts/resources known to the platform, with non-secret config and health status.',
  risk: 'read',
  input: listCloudResourcesInput,
  parameters: objectSchema({
    provider: { type: 'string', description: 'optional provider, e.g. aws, gcp, azure, cloudflare' },
    status: { type: 'string', enum: ['connected', 'error', 'unknown'], description: 'health status filter' },
    limit: limitField('how many cloud accounts to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(cloudAccounts.workspaceId, ctx.workspaceId)]
    if (input.provider) conds.push(eq(cloudAccounts.provider, input.provider))
    if (input.status) conds.push(eq(cloudAccounts.status, input.status))
    const rows = await db
      .select()
      .from(cloudAccounts)
      .where(and(...conds))
      .orderBy(desc(cloudAccounts.createdAt))
      .limit(clampLimit(input.limit))
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        provider: row.provider,
        status: row.status,
        statusMessage: row.statusMessage,
        config: row.config,
        lastCheckedAt: row.lastCheckedAt,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((account) => ({
      kind: 'document' as const,
      label: account.name,
      href: '/cloud-accounts',
      resourceId: account.id,
    })),
}

const listAutoFixExecutionsInput = z.object({
  status: z.enum(['running', 'succeeded', 'failed', 'skipped', 'escalated']).optional(),
  policyId: z.string().uuid().optional(),
  nodeId: z.string().uuid().optional(),
  limit: limitSchema,
})

const listAutoFixExecutions: AssistantTool<z.infer<typeof listAutoFixExecutionsInput>> = {
  name: 'listAutoFixExecutions',
  description: 'List automated remediation/autofix executions, including dry-run, guard skips, errors and step counts.',
  risk: 'read',
  input: listAutoFixExecutionsInput,
  parameters: objectSchema({
    status: {
      type: 'string',
      enum: ['running', 'succeeded', 'failed', 'skipped', 'escalated'],
      description: 'execution status filter',
    },
    policyId: { type: 'string', description: 'filter to one remediation policy' },
    nodeId: { type: 'string', description: 'filter to one fleet node' },
    limit: limitField('how many executions to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(remediationExecutions.workspaceId, ctx.workspaceId)]
    if (input.status) conds.push(eq(remediationExecutions.status, input.status))
    if (input.policyId) conds.push(eq(remediationExecutions.policyId, input.policyId))
    if (input.nodeId) conds.push(eq(remediationExecutions.nodeId, input.nodeId))
    const rows = await db
      .select({
        id: remediationExecutions.id,
        policyId: remediationExecutions.policyId,
        policyName: remediationPolicies.name,
        nodeId: remediationExecutions.nodeId,
        status: remediationExecutions.status,
        dryRun: remediationExecutions.dryRun,
        trigger: remediationExecutions.trigger,
        steps: remediationExecutions.steps,
        commandIds: remediationExecutions.commandIds,
        skipReason: remediationExecutions.skipReason,
        error: remediationExecutions.error,
        startedAt: remediationExecutions.startedAt,
        finishedAt: remediationExecutions.finishedAt,
      })
      .from(remediationExecutions)
      .leftJoin(remediationPolicies, eq(remediationPolicies.id, remediationExecutions.policyId))
      .where(and(...conds))
      .orderBy(desc(remediationExecutions.startedAt))
      .limit(clampLimit(input.limit))
    return {
      items: rows.map((row) => ({
        ...row,
        steps: Array.isArray(row.steps) ? row.steps.length : 0,
        commands: Array.isArray(row.commandIds) ? row.commandIds.length : 0,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; policyName: string | null }> }).items ?? []).slice(0, 5).map((run) => ({
      kind: 'document' as const,
      label: run.policyName ?? 'autofix execution',
      href: '/remediation',
      resourceId: run.id,
    })),
}

const getServiceGraphInput = z.object({
  status: z.enum(['healthy', 'degraded', 'critical']).optional(),
  from: timeSchema,
  to: timeSchema,
  limit: limitSchema,
})

/** Spans read to build the call edges — the route's own floor, so a turn stays cheap. */
const GRAPH_SAMPLE_SIZE = 2_000

const getServiceGraph: AssistantTool<z.infer<typeof getServiceGraphInput>> = {
  name: 'getServiceGraph',
  description:
    'The service call graph: monitored services as nodes, the calls between services as edges (who calls whom, how often, the error rate and p95 of each call), ' +
    'and active alerts as risk signals. Edges are read from the trace store, so they exist only between services that send traces. ' +
    'Use it for "what does this service depend on" and "what breaks if this one is slow". For what uses a data source or dataset, use getDependencyGraph instead.',
  risk: 'read',
  input: getServiceGraphInput,
  parameters: objectSchema({
    status: { type: 'string', enum: ['healthy', 'degraded', 'critical'], description: 'only monitored services in this state' },
    from: { type: 'string', description: 'start of the window the call edges are read over (default "now-1h")' },
    to: timeFields.to,
    limit: limitField('how many services to include (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(monitoredServices.workspaceId, ctx.workspaceId)]
    if (input.status) conds.push(eq(monitoredServices.computedStatus, input.status))
    const limit = clampLimit(input.limit)
    const services = await db
      .select()
      .from(monitoredServices)
      .where(and(...conds))
      .orderBy(desc(monitoredServices.createdAt))
      .limit(limit)
    const activeAlerts = await db
      .select({
        id: alerts.id,
        ruleId: alerts.ruleId,
        ruleName: alertRules.name,
        severity: alerts.severity,
        value: alerts.value,
        threshold: alerts.threshold,
        triggeredAt: alerts.triggeredAt,
      })
      .from(alerts)
      .leftJoin(alertRules, eq(alertRules.id, alerts.ruleId))
      .where(and(eq(alerts.workspaceId, ctx.workspaceId), eq(alerts.status, 'active')))
      .orderBy(desc(alerts.triggeredAt))
      .limit(50)

    // A tool calls the loader, not the route, so the route's range guard is applied here
    // by hand: a window is chosen rather than omitted, and one wider than the ceiling is
    // refused exactly as the service map would refuse it.
    const window = { from: input.from ?? 'now-1h', ...(input.to ? { to: input.to } : {}) }
    checkTimeRange('traces', window, 'required')
    /**
     * `null` is "the trace store could not be read"; an empty list is "it was read and no
     * service called another in this window". They are different answers and a model told
     * only "no edges" would report an isolated service where there is a dead search.
     */
    const graph = await serviceEdges(ctx.workspaceId, { ...window, sampleSize: GRAPH_SAMPLE_SIZE }).catch(() => null)

    const monitored = new Map<string, (typeof services)[number]>()
    for (const row of services) {
      monitored.set(row.name.toLowerCase(), row)
      monitored.set(row.slug.toLowerCase(), row)
    }
    const traced = new Map((graph?.nodes ?? []).map((node) => [node.name.toLowerCase(), node]))
    const edges = (graph?.edges ?? [])
      .slice()
      .sort((a, b) => b.count - a.count)
      .slice(0, limit * 3)
    // a service that only ever appears in traces is still a real dependency: leaving it out
    // would draw an edge to a node the answer never mentions
    const inEdges = new Set(edges.flatMap((edge) => [edge.source.toLowerCase(), edge.target.toLowerCase()]))
    const tracedOnly = [...traced.values()].filter(
      (node) => !monitored.has(node.name.toLowerCase()) && (!input.status ? true : inEdges.has(node.name.toLowerCase())),
    )

    return {
      nodes: [
        ...services.map((row) => {
          const seen = traced.get(row.name.toLowerCase()) ?? traced.get(row.slug.toLowerCase())
          return {
            id: row.id,
            kind: 'service',
            name: row.name,
            slug: row.slug,
            env: row.env,
            status: row.computedStatus,
            team: row.team,
            enabled: row.enabled,
            monitored: true,
            // null = this service sent no spans in the window, so it has no edges to read
            traced: seen ? { spans: seen.spanCount, errors: seen.errorCount, p95DurationMs: seen.p95DurationMs } : null,
          }
        }),
        ...tracedOnly.slice(0, limit).map((node) => ({
          id: null,
          kind: 'service',
          name: node.name,
          monitored: false,
          traced: { spans: node.spanCount, errors: node.errorCount, p95DurationMs: node.p95DurationMs },
        })),
      ],
      // source CALLS target
      edges: graph ? edges : null,
      edgeWindow: window,
      sampledSpans: graph?.sampled ?? 0,
      ...(graph?.truncated ? { edgesTruncated: true } : {}),
      signals: activeAlerts,
      note: !graph
        ? 'The trace store could not be read, so the call edges are unknown — this is not evidence that services are independent.'
        : graph.sampled === 0
          ? 'No spans arrived in this window, so there are no call edges to draw. Services that do not send traces never appear as callers or callees.'
          : graph.truncated
            ? `Edges are built from the most recent ${graph.sampled} spans in the window, not all of them: a rare call may be missing, and counts are a sample.`
            : `Edges are built from all ${graph.sampled} spans in the window. A service that sends no traces has no edges here whatever it really calls.`,
    }
  },
  cite: (_input, output) =>
    ((output as { nodes: Array<{ id: string | null; name: string }> }).nodes ?? [])
      // a traced-only service has no Observe page to link to
      .filter((node): node is { id: string; name: string } => node.id !== null)
      .slice(0, 5)
      .map((node) => ({
        kind: 'metric' as const,
        label: node.name,
        href: `/observe/${node.id}`,
        resourceId: node.id,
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
 *
 * The four `docs/AI_ASSISTANT_TOOLS.md` Tier 1 sets follow the same rule —
 * analytics (`tools.analytics.ts`), workflow runs (`tools.workflows.ts`), Fleet
 * Agent hosts (`tools.infra.ts`) and builds (`tools.pipelines.ts`). §9 of that
 * doc is the constraint they were sized against: prompt length is what degrades a
 * small model's first tool choice, so each one is narrow, and the scopes in
 * `scope.ts` decide which drawer is offered which — none of them joins
 * `CORE_TOOLS`.
 */
export const ASSISTANT_TOOLS: AssistantTool<never>[] = [
  listDataSources,
  getDataSourceStatus,
  searchAuditLog,
  searchLogs,
  searchTraces,
  getTrace,
  listServices,
  getServiceMetrics,
  getSloStatus,
  getServiceGraph,
  listAlerts,
  getAlert,
  listModels,
  getModelStats,
  listDashboards,
  getDashboard,
  listReleases,
  getRelease,
  listCloudResources,
  listAutoFixExecutions,
  listWorkflows,
  ...ASSISTANT_APP_TOOLS,
  ...ASSISTANT_RUM_TOOLS,
  ...ASSISTANT_K8S_TOOLS,
  ...ASSISTANT_SUPPORT_TOOLS,
  ...ASSISTANT_TRACKER_TOOLS,
  ...ASSISTANT_ANALYTICS_TOOLS,
  ...ASSISTANT_WORKFLOW_TOOLS,
  ...ASSISTANT_INFRA_TOOLS,
  ...ASSISTANT_PIPELINE_TOOLS,
  ...ASSISTANT_LOADTEST_TOOLS,
  ...ASSISTANT_SECURITY_TOOLS,
  ...ASSISTANT_CLOUD_TOOLS,
  ...ASSISTANT_EVENT_TOOLS,
  ...ASSISTANT_TELEMETRY_TOOLS,
  ...ASSISTANT_TRIAGE_TOOLS,
  ...ASSISTANT_CLOUDFLARE_TOOLS,
  ...ASSISTANT_PLATFORM_TOOLS,
  ...ASSISTANT_METRIC_TOOLS,
  ...ASSISTANT_LIBRARY_TOOLS,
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
