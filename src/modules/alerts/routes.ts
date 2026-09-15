import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, asc, desc, eq, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { alertNotifications, alertRules, alerts, alertTransitions } from '../../db/schema/alerts.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { loadSource } from '../data-sources/service.js'
import { loadService } from '../observe/service.js'
import { publishAlertEvent, resolveAlertInternal, ruleLabels } from './evaluator.js'
import {
  buildAlertScope,
  defaultTemplateFor,
  renderAlertMessage,
  serviceForRule,
  type TemplateAlert,
  type TemplateRule,
} from './notify.js'
import {
  conditionSchema,
  createAlertRuleSchema,
  patchAlertRuleSchema,
  resolveBodySchema,
  silenceBodySchema,
  type AlertChannel,
  type AlertCondition,
  type AlertEscalation,
  type RuleEvalState,
} from './schemas.js'
import { cancelEscalation, removeAlertSchedule, syncAlertSchedule } from './scheduling.js'
import { createAlertRule, validateRefs } from './create.js'
import { listTransitions, recordTransitions } from './transitions.js'
import { compareValue, extractConditionValue, loadAlert, loadRule, type AlertRow, type AlertRuleRow } from './service.js'

/**
 * Alert rules CRUD + instance API (§9.2). Reads Viewer+, writes Editor+.
 * Acknowledge/resolve/silence default to Editor+ (§9.2 — a viewer-may-ack
 * toggle is a future config knob, not built until someone needs it).
 */

const listRulesQuerySchema = z.object({
  // z.coerce.boolean() would turn "false" into true
  enabled: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  severity: z.enum(['critical', 'warning', 'info']).optional(),
  /** rules belonging to one monitored service — a metric condition on it, or a
   * rule of any kind tagged `labels.serviceId` */
  serviceId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

/** Dry-run body: a rule that may not exist yet, plus the template to render. */
const previewBodySchema = z.object({
  name: z.string().min(1).max(120).default('Untitled rule'),
  description: z.string().max(2000).default(''),
  severity: z.enum(['critical', 'warning', 'info']).default('warning'),
  condition: conditionSchema,
  template: z.string().max(20_000).optional(),
  labels: z.record(z.string().max(255)).default({}),
  kind: z.enum(['fire', 'escalate', 'resolve', 'warn']).default('fire'),
})

const listAlertsQuerySchema = z.object({
  status: z.enum(['active', 'acknowledged', 'resolved']).optional(),
  severity: z.enum(['critical', 'warning', 'info']).optional(),
  ruleId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

/**
 * Rule labels for an alert-instance event. Correlation metadata only — a
 * deleted rule (or any read failure) must not fail the acknowledge/silence
 * itself, so it degrades to no labels.
 */
async function labelsForAlert(workspaceId: string, ruleId: string): Promise<Record<string, unknown>> {
  return loadRule(workspaceId, ruleId)
    .then(ruleLabels)
    .catch(() => ({}))
}

const serializeRule = (row: AlertRuleRow) => {
  const state = row.evalState as RuleEvalState
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description,
    severity: row.severity,
    enabled: row.enabled,
    condition: row.condition,
    channels: row.channels,
    escalation: row.escalation,
    labels: row.labels,
    autoResolve: row.autoResolve,
    state: {
      status: state.status ?? 'ok',
      lastValue: state.lastValue ?? null,
      lastEvaluatedAt: state.lastEvaluatedAt ?? null,
      lastError: state.lastError ?? null,
      activeAlertId: state.activeAlertId ?? null,
      /** O4 — the incident case repeated firings append to, while it is open */
      incidentCaseId: state.incidentCaseId ?? null,
    },
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

const serializeAlert = (row: AlertRow) => ({
  id: row.id,
  ruleId: row.ruleId,
  workspaceId: row.workspaceId,
  status: row.status,
  severity: row.severity,
  value: row.value,
  threshold: row.threshold,
  triggeredAt: row.triggeredAt,
  acknowledgedAt: row.acknowledgedAt,
  acknowledgedBy: row.acknowledgedBy,
  resolvedAt: row.resolvedAt,
  resolutionNote: row.resolutionNote,
  silencedUntil: row.silencedUntil,
  createdAt: row.createdAt,
})

export async function alertRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:alerts')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:alerts')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    resourceType: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType,
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- rules CRUD (§9.2) ------------------------------------------------------

  app.get('/alert-rules', { preHandler: read }, async (req) => {
    const query = listRulesQuerySchema.parse(req.query)
    const conds = [eq(alertRules.workspaceId, req.workspaceId!)]
    if (query.enabled !== undefined) conds.push(eq(alertRules.enabled, query.enabled))
    if (query.severity) conds.push(eq(alertRules.severity, query.severity))
    if (query.serviceId) {
      conds.push(
        sql`(${alertRules.condition} #>> '{query,serviceId}' = ${query.serviceId} OR ${alertRules.labels} ->> 'serviceId' = ${query.serviceId})`,
      )
    }
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(alertRules.createdAt, c.createdAt), and(eq(alertRules.createdAt, c.createdAt), lt(alertRules.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(alertRules)
      .where(and(...conds))
      .orderBy(desc(alertRules.createdAt), desc(alertRules.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeRule), nextCursor: page.nextCursor }
  })

  app.post('/alert-rules', { preHandler: write }, async (req, reply) => {
    const body = createAlertRuleSchema.parse(req.body)
    // creation lives in the service so the assistant's approved action (PLAN_9 N6)
    // runs exactly this code path, guards included
    const row = await createAlertRule({ workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip }, body)
    return reply.status(201).send(serializeRule(row))
  })

  app.get('/alert-rules/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeRule(await loadRule(req.workspaceId!, id))
  })

  app.patch('/alert-rules/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchAlertRuleSchema.parse(req.body)
    const existing = await loadRule(req.workspaceId!, id)
    await validateRefs(
      req.workspaceId!,
      (body.condition ?? existing.condition) as AlertCondition,
      (body.channels ?? existing.channels ?? []) as AlertChannel[],
      (body.escalation !== undefined ? body.escalation : existing.escalation) as AlertEscalation | null,
      id,
    )
    if (Object.keys(body).length === 0) return serializeRule(existing)
    const [row] = await db
      .update(alertRules)
      .set(body)
      .where(and(eq(alertRules.id, id), eq(alertRules.workspaceId, req.workspaceId!)))
      .returning()
    const updated = row ?? existing
    await syncAlertSchedule(updated).catch(() => {})
    await audit(req, 'alert_rule.update', 'alert_rule', id, { fields: Object.keys(body) })
    return serializeRule(updated)
  })

  app.delete('/alert-rules/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadRule(req.workspaceId!, id)
    // O4 — a composite over a deleted rule can never be decided again; refuse and name it,
    // the way a data source in use is refused (§5.2)
    const composites = (
      await db
        .select({ id: alertRules.id, name: alertRules.name, condition: alertRules.condition })
        .from(alertRules)
        .where(eq(alertRules.workspaceId, req.workspaceId!))
    ).filter((r) => {
      const query = (r.condition as AlertCondition).query
      return query.kind === 'composite' && query.ruleIds.includes(id)
    })
    if (composites.length) {
      throw errors.conflict(
        'rule_in_use',
        `Used by composite rule${composites.length === 1 ? '' : 's'}: ${composites.map((c) => c.name).join(', ')}`,
      )
    }
    await removeAlertSchedule(id).catch(() => {})
    // instances + their notification log go with the rule
    const ruleAlerts = await db.select({ id: alerts.id }).from(alerts).where(eq(alerts.ruleId, id))
    for (const a of ruleAlerts) {
      await cancelEscalation(a.id)
      await db.delete(alertNotifications).where(eq(alertNotifications.alertId, a.id))
    }
    // warn deliveries have no alert — they hang off the rule (O4)
    await db.delete(alertNotifications).where(eq(alertNotifications.ruleId, id))
    await db.delete(alertTransitions).where(eq(alertTransitions.ruleId, id))
    await db.delete(alerts).where(eq(alerts.ruleId, id))
    await db.delete(alertRules).where(and(eq(alertRules.id, id), eq(alertRules.workspaceId, req.workspaceId!)))
    await audit(req, 'alert_rule.delete', 'alert_rule', id)
    return reply.status(204).send()
  })

  // O4 — how the rule's status changed over time, newest first
  app.get('/alert-rules/:id/transitions', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query)
    await loadRule(req.workspaceId!, id)
    return { items: await listTransitions(req.workspaceId!, id, limit) }
  })

  // §9.2: evaluate immediately — no state change, no notifications
  app.post('/alert-rules/:id/test', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const rule = await loadRule(req.workspaceId!, id)
    const condition = rule.condition as AlertCondition
    const value = await extractConditionValue(req.workspaceId!, condition)
    return { value, wouldFire: compareValue(value, condition.operator, condition.threshold) }
  })

  /**
   * Dry-run an unsaved rule: evaluate the condition now and render the message
   * the channels would send, so the editor can show a real sample before the
   * rule exists. No state, no delivery.
   */
  app.post('/alert-rules/preview', { preHandler: write }, async (req) => {
    const body = previewBodySchema.parse(req.body)
    await validateRefs(req.workspaceId!, body.condition as AlertCondition, [], null)
    const condition = body.condition as AlertCondition

    let value: number | null = null
    let error: string | null = null
    try {
      value = await extractConditionValue(req.workspaceId!, condition)
    } catch (err) {
      error = (err as Error).message
    }

    const rule: TemplateRule = {
      id: '00000000-0000-0000-0000-000000000000',
      name: body.name,
      description: body.description,
      labels: body.labels,
      condition,
      severity: body.severity,
    }
    // sample values stand in for whatever the evaluation could not produce
    const sampleValue = value ?? condition.threshold
    const alert: TemplateAlert = {
      id: '00000000-0000-0000-0000-000000000000',
      status: body.kind === 'resolve' ? 'resolved' : 'active',
      severity: body.severity,
      value: sampleValue,
      threshold: condition.threshold,
      triggeredAt: new Date().toISOString(),
      resolvedAt: body.kind === 'resolve' ? new Date().toISOString() : null,
    }
    const service = await serviceForRule(rule)
    const template = body.template ?? defaultTemplateFor(rule)
    return {
      value,
      wouldFire: value === null ? false : compareValue(value, condition.operator, condition.threshold),
      error,
      /** true when `message` used a stand-in value because evaluation failed */
      sampled: value === null,
      message: renderAlertMessage(template, rule, alert, body.kind, service),
      scope: buildAlertScope(rule, alert, body.kind, service),
    }
  })

  // ---- alert instances (§9.2) ---------------------------------------------------

  app.get('/alerts', { preHandler: read }, async (req) => {
    const query = listAlertsQuerySchema.parse(req.query)
    const conds = [eq(alerts.workspaceId, req.workspaceId!)]
    if (query.status) conds.push(eq(alerts.status, query.status))
    if (query.severity) conds.push(eq(alerts.severity, query.severity))
    if (query.ruleId) conds.push(eq(alerts.ruleId, query.ruleId))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(or(lt(alerts.createdAt, c.createdAt), and(eq(alerts.createdAt, c.createdAt), lt(alerts.id, c.id)))!)
    }
    const rows = await db
      .select()
      .from(alerts)
      .where(and(...conds))
      .orderBy(desc(alerts.createdAt), desc(alerts.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeAlert), nextCursor: page.nextCursor }
  })

  app.get('/alerts/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeAlert(await loadAlert(req.workspaceId!, id))
  })

  app.post('/alerts/:id/acknowledge', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const alert = await loadAlert(req.workspaceId!, id)
    if (alert.status !== 'active') throw errors.conflict('invalid_transition', `Alert is already ${alert.status}`)
    const [row] = await db
      .update(alerts)
      .set({ status: 'acknowledged', acknowledgedAt: new Date().toISOString(), acknowledgedBy: req.auth!.userId })
      .where(and(eq(alerts.id, id), eq(alerts.status, 'active')))
      .returning()
    if (!row) throw errors.conflict('invalid_transition', 'Alert changed state concurrently')
    await cancelEscalation(id) // §9.3: acknowledge cancels the escalation timer
    await publishAlertEvent(
      app.redis,
      req.workspaceId!,
      'acknowledged',
      { alertId: id, ruleId: row.ruleId, severity: row.severity, by: req.auth!.userId },
      await labelsForAlert(req.workspaceId!, row.ruleId),
    )
    await audit(req, 'alert.acknowledge', 'alert', id)
    return serializeAlert(row)
  })

  app.post('/alerts/:id/resolve', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = resolveBodySchema.parse(req.body ?? {})
    const alert = await loadAlert(req.workspaceId!, id)
    if (alert.status === 'resolved') throw errors.conflict('invalid_transition', 'Alert is already resolved')
    const rule = await loadRule(req.workspaceId!, alert.ruleId)
    const resolved = await resolveAlertInternal(app.redis, rule, alert, body.note ?? null)
    // clear the evaluator's open-alert pointer so a fresh breach starts a new cycle
    const state = rule.evalState as RuleEvalState
    if (state.activeAlertId === id) {
      await db
        .update(alertRules)
        .set({ evalState: { ...state, status: 'ok', activeAlertId: null, pendingSince: null, warnNotified: false } })
        .where(eq(alertRules.id, rule.id))
      // a person resolved it: nothing was measured, so the transition carries no value
      await recordTransitions(rule, [
        { from: state.status ?? 'firing', to: 'ok', value: null, threshold: alert.threshold, alertId: id },
      ])
    }
    await audit(req, 'alert.resolve', 'alert', id, body.note ? { note: body.note } : undefined)
    return serializeAlert(resolved)
  })

  // §9.3: silence suppresses notifications, evaluation continues; expiry auto-clears
  app.post('/alerts/:id/silence', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = silenceBodySchema.parse(req.body)
    const until = new Date(body.until)
    if (until <= new Date()) throw errors.badRequest('invalid_until', '`until` must be in the future')
    const alert = await loadAlert(req.workspaceId!, id)
    if (alert.status === 'resolved') throw errors.conflict('invalid_transition', 'Alert is already resolved')
    const [row] = await db
      .update(alerts)
      .set({ silencedUntil: until.toISOString() })
      .where(and(eq(alerts.id, id), eq(alerts.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.internal('alert update failed')
    await publishAlertEvent(
      app.redis,
      req.workspaceId!,
      'silenced',
      { alertId: id, ruleId: row.ruleId, until: row.silencedUntil },
      await labelsForAlert(req.workspaceId!, row.ruleId),
    )
    await audit(req, 'alert.silence', 'alert', id, { until: row.silencedUntil })
    return serializeAlert(row)
  })

  // §9.2: state-transition timeline + notification log. Transitions come from
  // the instance row (authoritative even when ES is down); every transition is
  // also mirrored to the event store by publishAlertEvent.
  app.get('/alerts/:id/history', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const alert = await loadAlert(req.workspaceId!, id)
    const transitions: Array<{ at: string; type: string; detail?: Record<string, unknown> }> = [
      { at: alert.triggeredAt, type: 'fired', detail: { value: alert.value, threshold: alert.threshold } },
    ]
    if (alert.acknowledgedAt) {
      transitions.push({ at: alert.acknowledgedAt, type: 'acknowledged', detail: { by: alert.acknowledgedBy } })
    }
    if (alert.silencedUntil) {
      transitions.push({ at: alert.silencedUntil, type: 'silenced_until' })
    }
    if (alert.resolvedAt) {
      transitions.push({
        at: alert.resolvedAt,
        type: 'resolved',
        detail: alert.resolutionNote ? { note: alert.resolutionNote } : undefined,
      })
    }
    transitions.sort((a, b) => a.at.localeCompare(b.at))
    const notifications = await db
      .select()
      .from(alertNotifications)
      .where(eq(alertNotifications.alertId, id))
      .orderBy(asc(alertNotifications.attemptedAt))
    return {
      alert: serializeAlert(alert),
      transitions,
      notifications: notifications.map((n) => ({
        id: n.id,
        channelSourceId: n.channelSourceId,
        kind: n.kind,
        status: n.status,
        error: n.error,
        attempt: n.attempt,
        attemptedAt: n.attemptedAt,
      })),
    }
  })
}
