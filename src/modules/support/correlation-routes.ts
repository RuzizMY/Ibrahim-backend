import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { alertRules, alerts } from '../../db/schema/alerts.js'
import { deployments, servicesDeploy } from '../../db/schema/deployments.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { getLogById } from '../telemetry/search.js'
import { getTrace } from '../telemetry/traces.js'
import { correlateCase, linkedResources, technicalTimeline, type LinkTargetType } from './correlation.js'
import { LINK_KINDS } from './schemas.js'
import { loadCase, recordCaseEvent, userName } from './service.js'

/**
 * PLAN_10 Phase 6 — the case ↔ technical-signal seam.
 *
 * Every link route resolves its target through the owning module's own reader
 * before writing anything: the request names an id, and the server decides what
 * that id is and whether this workspace can see it. The snapshot stored on the
 * link is built from what the server read, never from the request body — so a
 * linked panel cannot be made to display something that was never there.
 */

const linkBody = z.object({
  kind: z.enum(LINK_KINDS).default('related'),
  note: z.string().max(2000).default(''),
})

export async function supportCorrelationRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:support')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:support')]

  /**
   * Upsert on (case, targetType, targetId): linking the same trace twice refreshes
   * the snapshot rather than stacking duplicate rows in the panel.
   */
  const putLink = async (
    req: any,
    caseId: string,
    targetType: LinkTargetType,
    targetId: string,
    kind: string,
    note: string,
    data: Record<string, unknown>,
  ) => {
    const workspaceId = req.workspaceId as string
    const [row] = await db
      .insert(supportCaseLinks)
      .values({ workspaceId, caseId, kind, targetType, targetId, note, data, createdBy: req.auth!.userId })
      .onConflictDoUpdate({
        target: [supportCaseLinks.caseId, supportCaseLinks.targetType, supportCaseLinks.targetId],
        set: { kind, note, data },
      })
      .returning()
    if (!row) throw errors.internal('link insert failed')
    await recordCaseEvent({
      workspaceId,
      caseId,
      type: 'case.linked',
      actorId: req.auth!.userId,
      actorName: await userName(req.auth!.userId),
      message: `Linked ${targetType}: ${String(data.title ?? targetId)}`,
      data: { linkId: row.id, targetType, targetId },
    })
    await writeAudit({
      workspaceId,
      actorId: req.auth?.userId ?? null,
      action: 'support_case.link',
      resourceType: 'support_case',
      resourceId: caseId,
      metadata: { targetType, targetId },
      ip: req.ip,
    })
    return row
  }

  /**
   * Ranked correlation candidates. Deliberately a POST-free read: it is expensive
   * (telemetry round trips) but it mutates nothing, so it stays cacheable and
   * re-runnable, and the agent decides what becomes a link.
   */
  app.get('/support/cases/:id/correlations', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadCase(req.workspaceId!, id)
    return correlateCase(req.workspaceId!, row)
  })

  /** The links already made, with the snapshot each was taken at. */
  app.get('/support/cases/:id/technical-links', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    return { items: await linkedResources(req.workspaceId!, id) }
  })

  /** Case events, evidence and linked resources in one time-ordered stream. */
  app.get('/support/cases/:id/technical-timeline', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadCase(req.workspaceId!, id)
    return technicalTimeline(req.workspaceId!, row)
  })

  app.post('/support/cases/:id/link-log', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const body = linkBody.extend({ logId: z.string().min(1).max(200) }).parse(req.body)
    const hit = await getLogById(req.workspaceId!, body.logId)
    if (!hit) throw errors.notFound('log document', body.logId)
    const doc = hit.source
    const text = String(doc.body ?? '')
    const data = {
      title: `${String(doc.severity ?? 'LOG')} · ${String(doc['service.name'] ?? 'unknown service')}`,
      detail: text.length > 300 ? `${text.slice(0, 299)}…` : text,
      at: typeof doc['@timestamp'] === 'string' ? doc['@timestamp'] : null,
      href: '/logs',
      severity: doc.severity ?? null,
      service: doc['service.name'] ?? null,
      environment: doc.environment ?? null,
      traceId: doc.trace_id ?? null,
      body: text.slice(0, 1000),
    }
    const row = await putLink(req, id, 'log', hit.id, body.kind, body.note, data)
    return reply.status(201).send(row)
  })

  app.post('/support/cases/:id/link-trace', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const body = linkBody.extend({ traceId: z.string().min(4).max(64) }).parse(req.body)
    const trace = await getTrace(req.workspaceId!, body.traceId)
    if (!trace) throw errors.notFound('trace', body.traceId)
    const data = {
      title: `${trace.services[0] ?? 'trace'} · ${trace.spanCount} spans`,
      detail: `${Math.round(trace.durationMs)}ms${trace.errorCount > 0 ? ` · ${trace.errorCount} errored spans` : ''}`,
      at: trace.startTime,
      href: `/traces/${trace.traceId}`,
      services: trace.services,
      durationMs: trace.durationMs,
      spanCount: trace.spanCount,
      errorCount: trace.errorCount,
    }
    const row = await putLink(req, id, 'trace', trace.traceId, body.kind, body.note, data)
    return reply.status(201).send(row)
  })

  app.post('/support/cases/:id/link-deployment', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const caseRow = await loadCase(req.workspaceId!, id)
    const body = linkBody.extend({ deploymentId: z.string().uuid() }).parse(req.body)
    const [row] = await db
      .select({
        id: deployments.id,
        serviceId: deployments.serviceId,
        environment: deployments.environment,
        version: deployments.version,
        commitSha: deployments.commitSha,
        status: deployments.status,
        strategy: deployments.strategy,
        triggeredBy: deployments.triggeredBy,
        startedAt: deployments.startedAt,
        finishedAt: deployments.finishedAt,
        createdAt: deployments.createdAt,
        serviceName: servicesDeploy.name,
      })
      .from(deployments)
      .leftJoin(servicesDeploy, eq(servicesDeploy.id, deployments.serviceId))
      .where(and(eq(deployments.id, body.deploymentId), eq(deployments.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('deployment', body.deploymentId)

    const landed = new Date(row.finishedAt ?? row.startedAt ?? row.createdAt).getTime()
    const gapMinutes = Math.round((new Date(caseRow.createdAt).getTime() - landed) / 60_000)
    const data = {
      title: `${row.serviceName ?? 'service'} ${row.version} → ${row.environment}`,
      detail: `${row.status}${row.commitSha ? ` · ${row.commitSha.slice(0, 8)}` : ''}`,
      at: row.finishedAt ?? row.startedAt ?? row.createdAt,
      href: '/deployments',
      serviceId: row.serviceId,
      serviceName: row.serviceName ?? null,
      environment: row.environment,
      version: row.version,
      commitSha: row.commitSha,
      status: row.status,
      strategy: row.strategy,
      triggeredBy: row.triggeredBy,
      // minutes between the deploy landing and the case opening — negative means
      // the deploy came after the report, which is worth seeing rather than hiding
      gapMinutes,
    }
    const link = await putLink(req, id, 'deployment', row.id, body.kind, body.note, data)
    return reply.status(201).send(link)
  })

  app.post('/support/cases/:id/link-alert', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const body = linkBody.extend({ alertId: z.string().uuid() }).parse(req.body)
    const [row] = await db
      .select({
        id: alerts.id,
        status: alerts.status,
        severity: alerts.severity,
        value: alerts.value,
        threshold: alerts.threshold,
        triggeredAt: alerts.triggeredAt,
        resolvedAt: alerts.resolvedAt,
        ruleName: alertRules.name,
      })
      .from(alerts)
      .leftJoin(alertRules, eq(alertRules.id, alerts.ruleId))
      .where(and(eq(alerts.id, body.alertId), eq(alerts.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('alert', body.alertId)

    const data = {
      title: row.ruleName ?? 'alert',
      detail: `${row.severity} · ${row.status} · value ${row.value} vs threshold ${row.threshold}`,
      at: row.triggeredAt,
      href: '/alerts',
      ruleName: row.ruleName ?? null,
      severity: row.severity,
      status: row.status,
      value: row.value,
      threshold: row.threshold,
      triggeredAt: row.triggeredAt,
      resolvedAt: row.resolvedAt,
    }
    const link = await putLink(req, id, 'alert', row.id, body.kind, body.note, data)
    return reply.status(201).send(link)
  })

}
