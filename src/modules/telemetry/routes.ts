import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { telemetryCollectors, telemetryServices } from '../../db/schema/telemetry.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { getMemberRole } from '../../plugins/auth.js'
import { telemetryIngestGrpcUrl, telemetryIngestUrl } from '../../config.js'
import { openStream } from '../realtime/routes.js'
import { issueCommand } from '../infra/command-service.js'
import { loadNode } from '../infra/service.js'
import { TELEMETRY_APPLY_ACTION } from '../infra/protocol.js'
import { registerTelemetryLimitRoutes } from './limits-routes.js'
import { registerTelemetryRetentionRoutes } from './retention-routes.js'
import { registerTelemetrySavedViewRoutes } from './saved-views.js'
import {
  configOf,
  loadCollectorRow,
  putCollectorConfig,
  nodeCapabilities,
  renderCollectors,
  supportsPipelineLogs,
  serializeCollector,
} from './collectors.js'
import {
  arrivalSchema,
  collectorConfigSchema,
  detectedListQuerySchema,
  logFacetsSchema,
  promoteDetectedSchema,
  logHistogramSchema,
  logSearchSchema,
  serviceEdgeQuerySchema,
  traceLogsSchema,
  traceSearchSchema,
} from './schemas.js'
import {
  loadDetected,
  promoteDetected,
  serializeDetected,
  type PromoteInput,
} from './discovery.js'
import { validateTelemetryMapping } from '../observe/schemas.js'
import { logArrival, logFacets, logFields, logHistogram, logsForTrace, searchLogs } from './search.js'
import { eventFacets, eventFields, eventHistogram, searchEvents } from './events.js'
import { resolveAnchor, runGuardedQuery, type QuerySignal, type RangeRule } from './query-guard.js'
import { getTrace, searchTraces, serviceEdges, traceArrival, traceOperations } from './traces.js'
import { tailChannel } from './tail.js'
import { INGEST_SCOPE } from './ingest-routes.js'

/**
 * PLAN_7 T1–T3 — the operator-facing telemetry API.
 *
 * Three groups: the collector desired state that makes a host start collecting (T1),
 * the log read API the `/logs` explorer runs on (T2), and trace assembly (T3).
 *
 * Everything read here goes through `search.ts` / `traces.ts`, which add the
 * `workspaceId` filter themselves. No route accepts an index name and none accepts a
 * raw query body — platform telemetry is never exposed as a `data_sources` row, and
 * the query proxy is not involved.
 *
 * Scopes reuse `read:infra` / `write:infra`: a node's collector config is node
 * configuration, and giving it a scope of its own would mean every existing infra
 * token silently loses the ability to manage the host it already manages.
 */
export async function telemetryRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:infra')]

  /**
   * DATADOG_IMPLT_2 O7 — every read below goes through the query guard: the time range rule,
   * a per-workspace concurrency slot, and a `telemetry.query` metric point. The Elasticsearch
   * timeout itself is applied inside search.ts / traces.ts / events.ts.
   */
  const guard = <T>(
    req: FastifyRequest,
    reply: FastifyReply,
    signal: QuerySignal,
    op: string,
    range: { from?: string; to?: string },
    rule: RangeRule,
    run: () => Promise<T>,
    hitsOf?: (result: T) => number,
  ): Promise<T> =>
    runGuardedQuery({ redis: app.redis, workspaceId: req.workspaceId!, signal, op, range, rule, reply }, run, hitsOf)

  /** Every route resolves the node first — that is also the workspace-ownership check. */
  const nodeOf = async (req: { workspaceId?: string | null; params: unknown }) => {
    const { nodeId } = req.params as { nodeId: string }
    return loadNode(req.workspaceId!, nodeId)
  }

  app.get('/telemetry/collectors', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(telemetryCollectors)
      .where(eq(telemetryCollectors.workspaceId, req.workspaceId!))
    return { items: rows.map((row) => serializeCollector(row.nodeId, row)) }
  })

  app.get('/telemetry/collectors/:nodeId', { preHandler: read }, async (req) => {
    const node = await nodeOf(req)
    return serializeCollector(node.id, await loadCollectorRow(node.workspaceId, node.id))
  })

  /**
   * Full replace, not a patch: the desired state IS the document, and a partial write
   * of a list of sources has no obvious meaning ("did you mean to delete the others?").
   */
  app.put('/telemetry/collectors/:nodeId', { preHandler: write }, async (req) => {
    const node = await nodeOf(req)
    const cfg = collectorConfigSchema.parse(req.body)
    const ids = new Set(cfg.sources.map((s) => s.id))
    if (ids.size !== cfg.sources.length) {
      throw errors.badRequest('duplicate_source_id', 'Every log source needs a unique id')
    }
    const { row, changed } = await putCollectorConfig({
      workspaceId: node.workspaceId,
      nodeId: node.id,
      cfg,
      actorId: req.auth!.userId,
      pipelineLogs: supportsPipelineLogs(nodeCapabilities(node)),
    })
    await writeAudit({
      workspaceId: node.workspaceId,
      actorId: req.auth!.userId,
      action: 'telemetry.collectors_update',
      resourceType: 'node',
      resourceId: node.id,
      metadata: { version: row.version, changed, sources: cfg.sources.length, otlp: cfg.otlp.enabled },
      ip: req.ip,
    })
    return serializeCollector(node.id, row)
  })

  /**
   * PLAN_7 T6 — where an application with no agent on its host sends OTLP.
   *
   * The browser cannot derive this: ingest is its own entrypoint (D5) and in a split
   * deployment it is a different origin from the API the UI talks to. Reading it back
   * from the plane is the only way the "Direct OTLP" instructions are true everywhere.
   * No secret is involved — the endpoint is public by nature, the token is what
   * authorises, and that is minted separately through `/api-tokens`.
   */
  app.get('/telemetry/ingest', { preHandler: read }, async () => {
    const base = telemetryIngestUrl()
    return {
      url: base,
      scope: INGEST_SCOPE,
      // O1: what OTEL_EXPORTER_OTLP_ENDPOINT should say. The SDK appends `/v1/<signal>`,
      // so this is `…/otlp` — handing out `url` made every SDK post to `/api/v1/v1/traces`
      otlpEndpoint: `${base}/otlp`,
      // null when the receiver is off; http/protobuf and http/json both use otlpEndpoint
      grpc: telemetryIngestGrpcUrl(),
      endpoints: {
        traces: `${base}/otlp/v1/traces`,
        logs: `${base}/otlp/v1/logs`,
        metrics: `${base}/otlp/v1/metrics`,
        rawLogs: `${base}/telemetry/logs`,
      },
    }
  })

  // DATADOG_IMPLT_2 O2 — usage against limits, metric cardinality, label drop rules.
  // Drop rules change what gets stored for the whole workspace, so writing them is admin.
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:infra')]
  registerTelemetryLimitRoutes(app, { read, admin })

  // O3 — retention (read-only: env + the workspace_limits tier) and direct-OTLP sampling
  // (the workspace's own policy, admin-written)
  registerTelemetryRetentionRoutes(app, { read, admin })
  await registerTelemetrySavedViewRoutes(app)

  /**
   * The rendered files, exactly as the agent will write them (§T6 "Advanced": hide the
   * implementation, never lock it away). Safe to show verbatim — the agent token is a
   * `${IBRAHIM_AGENT_TOKEN}` reference expanded on the host, not a value in the file.
   */
  app.get('/telemetry/collectors/:nodeId/rendered', { preHandler: read }, async (req) => {
    const node = await nodeOf(req)
    const row = await loadCollectorRow(node.workspaceId, node.id)
    // A2: the shape THIS node is served — pipeline.yaml for an agent reporting `pipeline.logs`
    const { files, hash } = renderCollectors(configOf(row), row?.version ?? 0, {
      pipelineLogs: supportsPipelineLogs(nodeCapabilities(node)),
    })
    return { version: row?.version ?? 0, hash, files }
  })

  /**
   * The instant path. The agent picks config up on its next heartbeat regardless, so
   * this is a latency optimisation, not the delivery mechanism — which is why a node
   * whose policy does not allow `telemetry-apply` still gets its config, just slower.
   */
  app.post('/telemetry/collectors/:nodeId/apply', { preHandler: write }, async (req, reply) => {
    const node = await nodeOf(req)
    const row = await loadCollectorRow(node.workspaceId, node.id)
    if (!row) throw errors.notFound('collector config', node.id)
    const { row: command } = await issueCommand({
      redis: app.redis,
      workspaceId: node.workspaceId,
      nodeId: node.id,
      action: TELEMETRY_APPLY_ACTION,
      params: { version: row.version, hash: row.desiredHash },
      actor: { type: 'user', id: req.auth!.userId },
      ip: req.ip,
    })
    await db
      .update(telemetryCollectors)
      .set({ status: 'pending' })
      .where(and(eq(telemetryCollectors.id, row.id), eq(telemetryCollectors.workspaceId, node.workspaceId)))
    return reply.status(202).send({ commandId: command.id, version: row.version })
  })

  // ---- T2: log read API ---------------------------------------------------------------
  //
  // Shaped to mirror `api.query.es.*` so the frontend's Discover reuse is mechanical:
  // search returns hits + total, histogram returns date-histogram buckets, fields
  // returns a field list. What it does NOT mirror is the input — that stays structured
  // rather than Elasticsearch DSL (see schemas.ts).

  app.post('/telemetry/logs/search', { preHandler: read }, async (req, reply) => {
    const input = logSearchSchema.parse(req.body ?? {})
    return guard(req, reply, 'logs', 'search', input, 'required', () => searchLogs(req.workspaceId!, input), (r) => r.items.length)
  })

  app.post('/telemetry/logs/histogram', { preHandler: read }, async (req, reply) => {
    const input = logHistogramSchema.parse(req.body ?? {})
    return guard(req, reply, 'logs', 'histogram', input, 'required', () => logHistogram(req.workspaceId!, input))
  })

  app.get('/telemetry/logs/fields', { preHandler: read }, async (req, reply) => {
    return guard(req, reply, 'logs', 'fields', {}, 'none', () => logFields(req.workspaceId!))
  })

  app.post('/telemetry/logs/facets', { preHandler: read }, async (req, reply) => {
    const input = logFacetsSchema.parse(req.body ?? {})
    return guard(req, reply, 'logs', 'facets', input, 'required', () => logFacets(req.workspaceId!, input, input.size))
  })

  /**
   * O7 — "has anything arrived since `from`". Stops at the first match (`terminate_after`), so its
   * cost does not grow with the window and it is exempt from the range ceiling; `from` is still
   * required and still has to parse.
   */
  app.post('/telemetry/logs/arrival', { preHandler: read }, async (req, reply) => {
    const input = arrivalSchema.parse(req.body ?? {})
    resolveAnchor(input.from, Date.now())
    return guard(req, reply, 'logs', 'arrival', input, 'none', () => logArrival(req.workspaceId!, input))
  })

  /**
   * Live tail. The hub channel carries a SAMPLED copy published by the ingest worker
   * — the durable path is the queue, and this stream existing or not changes nothing
   * about what is searchable.
   */
  app.realtime.registerAuthorizer('telemetry-logs', async (channel, ctx) => {
    const workspaceId = channel.slice('telemetry-logs:'.length)
    return workspaceId.length > 0 && (await getMemberRole(workspaceId, ctx.userId)) !== null
  })

  app.get('/telemetry/logs/stream', async (req, reply) => {
    const workspaceId = req.workspaceId ?? (req.query as { workspaceId?: string }).workspaceId
    if (!workspaceId) {
      throw errors.badRequest('workspace_required', 'Provide X-Workspace-Id header or ?workspaceId=')
    }
    await openStream(app, req, reply, tailChannel(workspaceId))
  })

  // ---- T3: traces -----------------------------------------------------------------------

  app.post('/telemetry/traces/search', { preHandler: read }, async (req, reply) => {
    const input = traceSearchSchema.parse(req.body ?? {})
    return guard(req, reply, 'traces', 'search', input, 'required', () => searchTraces(req.workspaceId!, input), (r) => r.items.length)
  })

  app.post('/telemetry/traces/arrival', { preHandler: read }, async (req, reply) => {
    const input = arrivalSchema.parse(req.body ?? {})
    resolveAnchor(input.from, Date.now())
    return guard(req, reply, 'traces', 'arrival', input, 'none', () => traceArrival(req.workspaceId!, input))
  })

  /** Services and operations seen in the trace store — the list page's pickers. */
  app.get('/telemetry/traces/operations', { preHandler: read }, async (req, reply) => {
    const { service } = (req.query ?? {}) as { service?: string }
    return guard(req, reply, 'traces', 'operations', {}, 'none', () => traceOperations(req.workspaceId!, service))
  })

  /**
   * Service map. Read BEFORE `/:traceId` — Fastify's router prefers the static
   * segment, but keeping the order explicit means a future `:traceId` pattern change
   * cannot silently shadow it.
   */
  app.get('/telemetry/traces/service-edges', { preHandler: read }, async (req, reply) => {
    const input = serviceEdgeQuerySchema.parse(req.query ?? {})
    // bounded by its sample size, so a range is optional — but one that is given must fit
    return guard(req, reply, 'traces', 'service-edges', input, 'optional', () => serviceEdges(req.workspaceId!, input))
  })

  app.get('/telemetry/traces/:traceId', { preHandler: read }, async (req, reply) => {
    const { traceId } = req.params as { traceId: string }
    const trace = await guard(req, reply, 'traces', 'trace', {}, 'none', () => getTrace(req.workspaceId!, traceId))
    if (!trace) throw errors.notFound('trace', traceId)
    return trace
  })

  /** Correlated logs — the other half of "a log line links to its trace". */
  app.get('/telemetry/traces/:traceId/logs', { preHandler: read }, async (req, reply) => {
    const { traceId } = req.params as { traceId: string }
    const { spanId, limit } = traceLogsSchema.parse(req.query ?? {})
    return guard(req, reply, 'logs', 'trace-logs', {}, 'none', () => logsForTrace(req.workspaceId!, traceId, spanId, limit))
  })

  // ---- O7: events -----------------------------------------------------------------------
  //
  // `ibrahim-events` — alerts, deployments, audit entries and the agent lifecycle. Viewer +
  // read:infra like every read here: the service timeline on /observe already shows audit
  // entries to viewers, and §21 mirrors audit into the event store to be searchable.

  app.post('/telemetry/events/search', { preHandler: read }, async (req, reply) => {
    const input = logSearchSchema.parse(req.body ?? {})
    return guard(req, reply, 'events', 'search', input, 'required', () => searchEvents(req.workspaceId!, input), (r) => r.items.length)
  })

  app.post('/telemetry/events/histogram', { preHandler: read }, async (req, reply) => {
    const input = logHistogramSchema.parse(req.body ?? {})
    return guard(req, reply, 'events', 'histogram', input, 'required', () => eventHistogram(req.workspaceId!, input))
  })

  app.post('/telemetry/events/facets', { preHandler: read }, async (req, reply) => {
    const input = logFacetsSchema.parse(req.body ?? {})
    return guard(req, reply, 'events', 'facets', input, 'required', () => eventFacets(req.workspaceId!, input, input.size))
  })

  app.get('/telemetry/events/fields', { preHandler: read }, async (req, reply) => {
    return guard(req, reply, 'events', 'fields', {}, 'none', () => eventFields(req.workspaceId!))
  })

  // ---- T4: discovered services ----------------------------------------------------------
  //
  // These carry the OBSERVE scopes, not the infra ones the collector routes use: a
  // detected service is a monitoring fact, and the screen that reads it is `/observe`.
  // Promotion writes a `monitored_services` row, so it needs exactly the permission
  // creating one by hand already needs.
  const readServices: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:observe')]
  const writeServices: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:observe')]

  /**
   * What telemetry says exists, whether or not anyone registered it. `signals` carries
   * a last-seen timestamp per signal so the UI can show freshness rather than a
   * boolean — a service that stopped sending traces an hour ago is a different fact
   * from one that never sent any.
   */
  app.get('/telemetry/services', { preHandler: readServices }, async (req) => {
    const query = detectedListQuerySchema.parse(req.query ?? {})
    const rows = await db
      .select()
      .from(telemetryServices)
      .where(eq(telemetryServices.workspaceId, req.workspaceId!))
      .orderBy(desc(telemetryServices.lastSeenAt))
      .limit(500)
    const cutoff = query.staleAfterHours > 0 ? Date.now() - query.staleAfterHours * 3600_000 : null
    const items = rows
      .filter((row) => (query.status === 'all' ? true : query.status === 'monitored' ? !!row.monitoredServiceId : !row.monitoredServiceId))
      .filter((row) => (cutoff === null ? true : Date.parse(row.lastSeenAt) >= cutoff))
      .map(serializeDetected)
    return { items }
  })

  /**
   * Promotion: one detected service becomes a monitored one on the `telemetry` scrape
   * type. No new monitoring UI is built for this — the shipped SLO, panel and
   * dashboard screens render it from here on (PLAN_7_IMPLT §6 T4).
   */
  app.post('/telemetry/services/:id/monitor', { preHandler: writeServices }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = promoteDetectedSchema.parse(req.body ?? {})
    // validated before the row is loaded, so a bad expression is a 400 about the
    // expression rather than whatever state the detected service happens to be in
    const mapping = body.mapping ? validateTelemetryMapping(body.mapping) : undefined
    const row = await loadDetected(req.workspaceId!, id)
    const { mapping: _raw, ...rest } = body
    const input: PromoteInput = { ...rest, ...(mapping ? { mapping } : {}) }
    const { serviceId, row: updated } = await promoteDetected({
      workspaceId: req.workspaceId!,
      row,
      input,
      actorId: req.auth!.userId,
    })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'telemetry.service_promoted',
      resourceType: 'monitored_service',
      resourceId: serviceId,
      metadata: { detectedId: row.id, service: row.name, environment: row.environment },
      ip: req.ip,
    })
    return reply.status(201).send({ serviceId, detected: serializeDetected(updated) })
  })

  /**
   * Forget a detected service. It comes back if it keeps sending — the row is a
   * rollup of observation, not a registration — which is exactly what makes this
   * safe to offer for a one-off name that will never be seen again.
   */
  app.delete('/telemetry/services/:id', { preHandler: writeServices }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadDetected(req.workspaceId!, id)
    await db
      .delete(telemetryServices)
      .where(and(eq(telemetryServices.id, row.id), eq(telemetryServices.workspaceId, req.workspaceId!)))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'telemetry.service_forgotten',
      resourceType: 'telemetry_service',
      resourceId: row.id,
      metadata: { service: row.name, environment: row.environment, wasMonitored: !!row.monitoredServiceId },
      ip: req.ip,
    })
    return reply.status(204).send()
  })
}
