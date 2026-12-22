import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { supportCases, supportWidgets } from '../../db/schema/support.js'
import { workflowRuns, workflows } from '../../db/schema/workflows.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { enqueueWorkflowRun } from '../workflows/scheduling.js'
import { authSupportIngest, ingestRouteOptions, matchOrCreateCustomer } from './evidence-routes.js'
import { portalCase } from './portal.js'
import { redactString } from './redact.js'
import { type CaseRow, defaultSlaPolicy, nextCaseNumber, recordCaseEvent, slaDueTimes } from './service.js'
import {
  createWidgetSchema,
  describeWidgetInput,
  loadWidget,
  mintWidgetSecret,
  patchWidgetSchema,
  publicSuggestion,
  removeWidgetSecret,
  requireWidgetUser,
  resolveWidgetInput,
  serializeWidget,
  widgetCasesBodySchema,
  widgetConfigBodySchema,
  widgetRunBodySchema,
  widgetSuggestions,
  widgetUserVerified,
  type WidgetSuggestion,
} from './widgets.js'
import { caseEventPayload, fireSupportWorkflows } from './workflow-triggers.js'

/**
 * Support widgets — the staff CRUD, and the three doors the SDK calls.
 *
 * The SDK doors sit under `/support/diagnostics/` on purpose: that prefix is the
 * one app.ts opens to any origin, and it authenticates with the same
 * `ingest:support` token. The token resolves the WORKSPACE; `requireWidgetUser`
 * resolves the PERSON. Neither is read from the body.
 */

interface WidgetCaseMeta {
  widgetId?: string
  suggestionId?: string
  suggestionLabel?: string
  input?: Record<string, string | number>
  runId?: string
  replicatedFrom?: string
}

const widgetMeta = (row: CaseRow): WidgetCaseMeta =>
  ((row.metadata as { widget?: WidgetCaseMeta } | null)?.widget ?? {}) as WidgetCaseMeta

/** A case is this reporter's only when THIS widget's secret verified them on it. */
const reporterConds = (workspaceId: string, widgetId: string, userId: string) => [
  eq(supportCases.workspaceId, workspaceId),
  eq(supportCases.reporterExternalId, userId),
  sql`${supportCases.metadata} -> 'widget' ->> 'widgetId' = ${widgetId}`,
]

async function assertWorkflows(workspaceId: string, suggestions: WidgetSuggestion[]): Promise<void> {
  const ids = [...new Set(suggestions.map((s) => s.workflowId))]
  if (ids.length === 0) return
  const rows = await db
    .select({ id: workflows.id })
    .from(workflows)
    .where(and(eq(workflows.workspaceId, workspaceId), inArray(workflows.id, ids)))
  const found = new Set(rows.map((r) => r.id))
  const missing = ids.find((id) => !found.has(id))
  if (missing) throw errors.notFound('workflow', missing)
}

async function assertApplication(workspaceId: string, applicationId: string | null | undefined): Promise<void> {
  if (!applicationId) return
  const [row] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.id, applicationId), eq(applications.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('application', applicationId)
}

export async function supportWidgetRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:support')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:support')]

  const audit = (req: any, action: string, id: string, metadata?: Record<string, unknown>) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action,
      resourceType: 'support_widget',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---------- staff ----------

  app.get('/support/widgets', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(supportWidgets)
      .where(eq(supportWidgets.workspaceId, req.workspaceId!))
      .orderBy(desc(supportWidgets.createdAt))
      .limit(100)
    return { items: rows.map(serializeWidget) }
  })

  app.post('/support/widgets', { preHandler: write }, async (req, reply) => {
    const body = createWidgetSchema.parse(req.body)
    await assertApplication(req.workspaceId!, body.applicationId)
    await assertWorkflows(req.workspaceId!, body.suggestions)
    const [row] = await db
      .insert(supportWidgets)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        applicationId: body.applicationId ?? null,
        enabled: body.enabled,
        suggestions: body.suggestions,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('widget insert failed')
    const identitySecret = await mintWidgetSecret(req.workspaceId!, row.id)
    await audit(req, 'support_widget.create', row.id, { name: row.name })
    // the only response that ever carries the secret, besides a rotation
    return reply.status(201).send({ ...serializeWidget(row), identitySecret })
  })

  app.patch('/support/widgets/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchWidgetSchema.parse(req.body)
    const existing = await loadWidget(req.workspaceId!, id)
    if (Object.keys(body).length === 0) return serializeWidget(existing)
    await assertApplication(req.workspaceId!, body.applicationId)
    if (body.suggestions) await assertWorkflows(req.workspaceId!, body.suggestions)
    const [row] = await db
      .update(supportWidgets)
      .set(body)
      .where(and(eq(supportWidgets.id, id), eq(supportWidgets.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'support_widget.update', id, { fields: Object.keys(body) })
    return serializeWidget(row ?? existing)
  })

  /** Every signature minted with the old secret stops verifying at once. */
  app.post('/support/widgets/:id/rotate-secret', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadWidget(req.workspaceId!, id)
    const identitySecret = await mintWidgetSecret(req.workspaceId!, row.id)
    await audit(req, 'support_widget.rotate_secret', id)
    return { ...serializeWidget(row), identitySecret }
  })

  app.delete('/support/widgets/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadWidget(req.workspaceId!, id)
    await db
      .delete(supportWidgets)
      .where(and(eq(supportWidgets.id, id), eq(supportWidgets.workspaceId, req.workspaceId!)))
    await removeWidgetSecret(id)
    await audit(req, 'support_widget.delete', id, { name: row.name })
    return reply.status(204).send()
  })

  // ---------- SDK doors (ingest token; open CORS under /support/diagnostics/) ----------

  /** What to draw. `verified` tells the page whether the two identity features will answer. */
  app.post('/support/diagnostics/widget/config', ingestRouteOptions(), async (req) => {
    const { workspaceId } = await authSupportIngest(req)
    const body = widgetConfigBodySchema.parse(req.body)
    const widget = await loadWidget(workspaceId, body.widgetId)
    if (!widget.enabled) return { enabled: false, verified: false, applicationId: widget.applicationId, suggestions: [] }
    const verified = await widgetUserVerified(widget, body.user.id, body.userHash)
    return {
      enabled: true,
      verified,
      applicationId: widget.applicationId,
      // labels and field shapes only — and only for somebody who could submit one
      suggestions: verified ? widgetSuggestions(widget).map(publicSuggestion) : [],
    }
  })

  /** The reporter's own requests through this widget, newest first. */
  app.post('/support/diagnostics/widget/cases', ingestRouteOptions(), async (req) => {
    const { workspaceId } = await authSupportIngest(req)
    const body = widgetCasesBodySchema.parse(req.body)
    const widget = await loadWidget(workspaceId, body.widgetId)
    const userId = await requireWidgetUser(widget, body.user.id, body.userHash)

    const conds = reporterConds(workspaceId, widget.id, userId)
    const applicationId = widget.applicationId ?? body.applicationId ?? null
    if (applicationId) conds.push(eq(supportCases.applicationId, applicationId))
    const rows = await db
      .select()
      .from(supportCases)
      .where(and(...conds))
      .orderBy(desc(supportCases.createdAt))
      .limit(50)

    const runIds = rows.map((r) => widgetMeta(r).runId).filter((id): id is string => !!id)
    const runs = runIds.length
      ? await db
          .select({ id: workflowRuns.id, status: workflowRuns.status })
          .from(workflowRuns)
          .where(and(eq(workflowRuns.workspaceId, workspaceId), inArray(workflowRuns.id, runIds)))
      : []
    const runStatus = new Map(runs.map((r) => [r.id, r.status as string]))
    const live = new Set(widgetSuggestions(widget).map((s) => s.id))

    return {
      items: rows.map((row) => {
        const meta = widgetMeta(row)
        return {
          // the portal's serializer: a list of what is safe, so a new case column stays invisible here
          ...portalCase(row),
          applicationId: row.applicationId,
          suggestion: meta.suggestionId
            ? {
                id: meta.suggestionId,
                label: meta.suggestionLabel ?? '',
                // what they typed themselves, handed back so a request can be repeated
                input: meta.input ?? {},
                /** false once the suggestion was removed — nothing to replicate into */
                available: live.has(meta.suggestionId),
                runStatus: meta.runId ? (runStatus.get(meta.runId) ?? null) : null,
              }
            : null,
        }
      }),
    }
  })

  /** Submit a suggestion: open the case, then start the one workflow it names. */
  app.post('/support/diagnostics/widget/run', ingestRouteOptions(), async (req, reply) => {
    const { workspaceId } = await authSupportIngest(req)
    const body = widgetRunBodySchema.parse(req.body)
    const widget = await loadWidget(workspaceId, body.widgetId)
    const userId = await requireWidgetUser(widget, body.user.id, body.userHash)

    const suggestion = widgetSuggestions(widget).find((s) => s.id === body.suggestionId)
    if (!suggestion) throw errors.notFound('suggestion', body.suggestionId)
    const input = resolveWidgetInput(suggestion, body.input)

    const [wf] = await db
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, suggestion.workflowId), eq(workflows.workspaceId, workspaceId)))
      .limit(1)
    // refused BEFORE a case exists: a request that can never run is not a request
    if (!wf || wf.status !== 'active') {
      throw errors.conflict('suggestion_unavailable', 'This request is not available right now')
    }

    let replicatedFrom: string | null = null
    if (body.replicateOf) {
      const [source] = await db
        .select({ number: supportCases.number })
        .from(supportCases)
        .where(and(eq(supportCases.id, body.replicateOf), ...reporterConds(workspaceId, widget.id, userId)))
        .limit(1)
      replicatedFrom = source ? `SUP-${source.number}` : null
    }

    const note = redactString(body.note)
    const reporter = { id: userId, email: body.user.email, name: body.user.name }
    const actorName = body.user.name ?? body.user.email ?? userId
    const customerId = await matchOrCreateCustomer(workspaceId, reporter)
    const policy = await defaultSlaPolicy(workspaceId)
    const number = await nextCaseNumber(workspaceId)
    const [row] = await db
      .insert(supportCases)
      .values({
        workspaceId,
        number,
        title: suggestion.label,
        description: describeWidgetInput(suggestion, input, note),
        type: 'service_request',
        status: 'new',
        priority: 'P3',
        severity: 'low',
        channel: 'browser_sdk',
        customerId,
        reporterExternalId: userId,
        applicationId: widget.applicationId ?? body.applicationId ?? null,
        slaPolicyId: policy?.id ?? null,
        ...slaDueTimes(policy, 'P3', new Date().toISOString()),
        metadata: {
          widget: {
            widgetId: widget.id,
            suggestionId: suggestion.id,
            suggestionLabel: suggestion.label,
            input,
            ...(replicatedFrom ? { replicatedFrom } : {}),
          },
        },
      })
      .returning()
    if (!row) throw errors.internal('case insert failed')

    await recordCaseEvent({
      workspaceId,
      caseId: row.id,
      type: 'case.created',
      actorName,
      message: replicatedFrom
        ? `Request "${suggestion.label}" submitted from the widget (copied from ${replicatedFrom})`
        : `Request "${suggestion.label}" submitted from the widget`,
      data: { channel: 'browser_sdk', widgetId: widget.id, suggestionId: suggestion.id },
    })
    await fireSupportWorkflows(app.redis, workspaceId, caseEventPayload('case.created', row))

    // the case fields ride along (`ctx.caseId`), the form arrives as `ctx.input.<name>`
    const { runId, status } = await enqueueWorkflowRun(app.redis, wf, {
      trigger: 'support',
      ctx: { ...caseEventPayload('manual', row), input, reporter },
    })
    if (status === 'skipped') {
      // admission said no (the workflow's own concurrency limit) — the case stays, and says so
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'workflow.skipped',
        actorName: 'automation',
        message: `Workflow "${wf.name}" did not start — it is already running at its limit`,
        data: { workflowId: wf.id, workflowName: wf.name },
      })
    } else {
      await db
        .update(supportCases)
        .set({ metadata: { ...(row.metadata as object), widget: { ...widgetMeta(row), runId } } })
        .where(eq(supportCases.id, row.id))
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'workflow.started',
        actorName,
        message: `Workflow "${wf.name}" started from the widget`,
        data: { workflowId: wf.id, workflowName: wf.name, runId, event: 'manual' },
      })
    }

    return reply.status(201).send({
      caseId: row.id,
      caseKey: `SUP-${row.number}`,
      runId: status === 'skipped' ? null : runId,
      runStatus: status,
    })
  })
}
