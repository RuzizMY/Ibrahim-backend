import type { Job } from 'bullmq'
import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { alertRules, alerts } from '../../db/schema/alerts.js'
import { workflows } from '../../db/schema/workflows.js'
import { emitEvent } from '../../events/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { createRedis } from '../../redis.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { fanOut } from '../remediation/runner.js'
import { policiesForAlertRule } from '../remediation/service.js'
import type { StoredTrigger } from '../workflows/schemas.js'
import { enqueueWorkflowRun } from '../workflows/scheduling.js'
import { onAlertFired } from '../pentest/auto-assess.js'
import { noteIncidentAlertResolved, openOrAppendIncident } from '../support/incidents.js'
import { enqueueIncidentTrackers } from '../trackers/incident.js'
import { enqueueAlertNotifications, enqueueWarnNotifications } from './notify.js'
import { parseDuration, type AlertChannel, type AlertCondition, type AlertEscalation, type RuleEvalState } from './schemas.js'
import { cancelEscalation, saveRuleEvalState, scheduleEscalation } from './scheduling.js'
import { compareValue, extractConditionValue, type AlertRow, type AlertRuleRow } from './service.js'
import { shadowAlertState } from './store-shadow.js'
import { recordTransitions, type EvalStatus, type TransitionInput } from './transitions.js'

const log = pino({ name: 'alert-evaluator', level: config.LOG_LEVEL })

/**
 * Evaluator worker (plan 07 task 2, NFR 7.3): standalone loop needing only
 * DB + query-proxy internals + channel drivers — no Fastify app involved.
 * State machine per rule: ok → pending (breach starts) → active (breached
 * continuously ≥ forDuration) → acknowledged/resolved. Query failure is NOT a
 * breach: the rule keeps its state, the error lands in eval_state + event
 * store, and the processor never throws.
 */

// worker-side singleton — same pattern as the workflow runner
let evalRedis: Redis | null = null
function redis(): Redis {
  if (!evalRedis) evalRedis = createRedis('alert-evaluator')
  return evalRedis
}

export function closeAlertEvaluator(): void {
  evalRedis?.disconnect()
  evalRedis = null
}

const nowIso = (): string => new Date().toISOString()

/**
 * Every state change → `alerts:{workspaceId}` SSE channel (topbar bell) + event
 * store (§9.2).
 *
 * `labels` are the rule's own labels, copied onto the event so correlation by
 * label works downstream — a rule tagged `{ service: "checkout-api" }` shows up
 * on that monitored service's timeline (see observe `getEvents`). Omitting them
 * only costs that correlation; the alert itself is unaffected.
 */
export async function publishAlertEvent(
  r: Redis,
  workspaceId: string,
  type: string,
  payload: Record<string, unknown>,
  labels?: Record<string, unknown> | null,
): Promise<void> {
  const withLabels = labels && Object.keys(labels).length > 0 ? { ...payload, labels } : payload
  emitEvent({
    workspaceId,
    kind: `alert.${type}`,
    resourceType: 'alert',
    resourceId: String(payload.alertId ?? payload.ruleId ?? ''),
    payload: withLabels,
  })
  await publishRealtimeEvent(r, `alerts:${workspaceId}`, { type, ...withLabels }, type).catch(() => {})
}

/** Rule labels as a plain object — the column is jsonb, so it can be anything. */
export function ruleLabels(rule: Pick<AlertRuleRow, 'labels'>): Record<string, unknown> {
  const raw = rule.labels
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

/**
 * PLAN_2 P4: fan out to remediation policies subscribed to this rule. Deliberately
 * separate from the workflow fan-out below — a policy carries its own guards
 * (kill-switch, cooldown, blast radius) that a workflow does not, so routing
 * actuation through a workflow instead would quietly skip them.
 *
 * Failure here must not affect the alert: a rule that cannot actuate still fires
 * and still notifies.
 */
async function triggerRemediationPolicies(rule: AlertRuleRow, on: 'fired' | 'resolved', alert: AlertRow): Promise<void> {
  try {
    const policies = await policiesForAlertRule(rule.workspaceId, rule.id, on)
    for (const policy of policies) {
      const enqueued = await fanOut(policy, {
        kind: 'alert',
        alertId: alert.id,
        ruleId: rule.id,
        on,
        severity: alert.severity,
        value: alert.value,
      })
      log.info({ policyId: policy.id, ruleId: rule.id, nodes: enqueued }, 'remediation policy triggered by alert')
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, ruleId: rule.id }, 'remediation fan-out failed')
  }
}

/** Plan-06 `alert` trigger: fire workflows subscribed to this rule's transitions. */
async function triggerAlertWorkflows(r: Redis, rule: AlertRuleRow, on: 'fired' | 'resolved', alert: AlertRow): Promise<void> {
  const rows = await db.select().from(workflows).where(eq(workflows.workspaceId, rule.workspaceId))
  for (const wf of rows) {
    const trigger = wf.trigger as StoredTrigger
    if (wf.status !== 'active' || trigger.type !== 'alert') continue
    if (trigger.alertRuleId !== rule.id || trigger.on !== on) continue
    await enqueueWorkflowRun(r, wf, {
      trigger: 'alert',
      ctx: { alertId: alert.id, ruleId: rule.id, on, severity: alert.severity, value: alert.value },
    }).catch((err) => log.warn({ err: (err as Error).message, workflowId: wf.id }, 'alert-triggered workflow enqueue failed'))
  }
}

export async function processAlertEval(job: Pick<Job<QueuePayloads['alert-evals']>, 'data'>): Promise<void> {
  try {
    if (job.data.escalateAlertId) {
      await handleEscalation(job.data.ruleId, job.data.escalateAlertId)
    } else {
      await evaluateAlertRule(job.data.ruleId)
    }
  } catch (err) {
    // NFR 7.3 backstop — evaluation must never crash the worker
    log.error({ err: (err as Error).message, ruleId: job.data.ruleId }, 'alert eval escaped')
  }
}

/**
 * Escalation (§9.3): fires once, `afterMinutes` after active, unless the alert
 * was acknowledged/resolved (job canceled or status check below) or silenced.
 */
async function handleEscalation(ruleId: string, alertId: string): Promise<void> {
  const [rule] = await db.select().from(alertRules).where(eq(alertRules.id, ruleId)).limit(1)
  const [alert] = await db.select().from(alerts).where(eq(alerts.id, alertId)).limit(1)
  if (!rule || !alert) return
  if (alert.status !== 'active') return // acknowledged or resolved before the timer fired
  const escalation = rule.escalation as AlertEscalation | null
  if (!escalation) return
  await enqueueAlertNotifications(rule, alert, 'escalate', escalation.channels)
  await publishAlertEvent(
    redis(),
    rule.workspaceId,
    'escalated',
    { alertId: alert.id, ruleId: rule.id, name: rule.name, severity: alert.severity },
    ruleLabels(rule),
  )
}

/**
 * One evaluation tick for a rule. Exported directly so tests drive it without a queue.
 *
 * DATADOG_IMPLT_2 O4 — the status is `ok | warning | pending | firing`, and every change
 * is collected as a transition and stored after the state write. With a 0s hold one tick
 * can move twice (warning → pending → firing), and both moves are recorded.
 */
export async function evaluateAlertRule(ruleId: string): Promise<void> {
  const [rule] = await db.select().from(alertRules).where(eq(alertRules.id, ruleId)).limit(1)
  if (!rule || !rule.enabled) return // deleted/disabled between tick and claim

  const r = redis()
  const condition = rule.condition as AlertCondition
  const state = { ...(rule.evalState as RuleEvalState) }

  let value: number
  try {
    value = await extractConditionValue(rule.workspaceId, condition)
  } catch (err) {
    // docs/CLICKHOUSE.md C7: "nothing to compute over" is a state the shadow store must agree on
    shadowAlertState(rule, condition, { error: err }, compareValue)
    // query failure ≠ breach (§9.3): keep state, record the error, emit event — and no
    // transition, because nothing was learned about the value
    const message = (err as Error).message
    await saveRuleEvalState(rule.id, { ...state, lastError: message, lastEvaluatedAt: nowIso() })
    await publishAlertEvent(r, rule.workspaceId, 'eval_error', { ruleId: rule.id, name: rule.name, error: message }, ruleLabels(rule))
    return
  }

  // docs/CLICKHOUSE.md C7: while logs/traces read `shadow`, the same rule is replayed on ClickHouse
  // and the two STATES compared; never awaited, and never changes what this tick decides
  shadowAlertState(rule, condition, { value }, compareValue)
  const breached = compareValue(value, condition.operator, condition.threshold)
  // the schema guarantees a warning threshold sits BEFORE the threshold, so a value past
  // the threshold is always past the warning too — "warned" means the band between them
  const warned = !breached && !!condition.warning && compareValue(value, condition.operator, condition.warning.threshold)
  state.lastValue = value
  state.lastEvaluatedAt = nowIso()
  state.lastError = null

  let current: EvalStatus = state.status ?? 'ok'
  const transitions: TransitionInput[] = []
  const moveTo = (to: EvalStatus, alertId: string | null = null) => {
    if (to === current) return
    const warningBand = to === 'warning' || (current === 'warning' && to === 'ok')
    transitions.push({
      from: current,
      to,
      value,
      threshold: warningBand && condition.warning ? condition.warning.threshold : condition.threshold,
      alertId,
    })
    current = to
  }

  // open alert? (active|acknowledged) — the instance row is the source of truth
  let openAlert: AlertRow | null = null
  if (state.activeAlertId) {
    const [row] = await db.select().from(alerts).where(eq(alerts.id, state.activeAlertId)).limit(1)
    if (row && row.status !== 'resolved') openAlert = row
  }

  if (openAlert) {
    if (!breached && rule.autoResolve) {
      await resolveAlertInternal(r, rule, openAlert, 'auto-resolved: condition cleared')
      state.activeAlertId = null
      state.pendingSince = null
      moveTo(warned ? 'warning' : 'ok', openAlert.id)
      // the resolve notification already told everyone; a warn right behind it is noise
      state.warnNotified = warned
    }
    // still breached (or autoResolve off): the open alert carries on unchanged
  } else if (breached) {
    if (current !== 'pending' || !state.pendingSince) {
      state.pendingSince = nowIso()
      moveTo('pending')
      await publishAlertEvent(r, rule.workspaceId, 'pending', { ruleId: rule.id, name: rule.name, value }, ruleLabels(rule))
    }
    // fresh clock read: pendingSince may have been set a line above — a stale
    // `now` would make elapsed negative and a "0s" forDuration never fire
    const elapsedMs = Date.now() - new Date(state.pendingSince!).getTime()
    if (elapsedMs >= parseDuration(condition.forDuration)) {
      const fired = await fireAlert(r, rule, value)
      state.activeAlertId = fired.alert.id
      state.pendingSince = null
      if (fired.incidentCaseId) state.incidentCaseId = fired.incidentCaseId
      moveTo('firing', fired.alert.id)
      // PENTEST Phase 4 — a firing alert on a monitored service may trigger an
      // authorized assessment of a linked target. Best-effort and opt-in; it
      // never throws into the evaluator and does nothing unless a workspace linked one.
      const serviceId = (condition as { serviceId?: string }).serviceId
      if (serviceId) void onAlertFired({ workspaceId: rule.workspaceId, serviceId, alertId: fired.alert.id })
    }
  } else {
    if (current === 'pending') {
      // dipped below mid-pending — streak resets, no notification (§9.3)
      await publishAlertEvent(r, rule.workspaceId, 'pending_reset', { ruleId: rule.id, name: rule.name, value }, ruleLabels(rule))
    }
    state.pendingSince = null
    state.activeAlertId = null
    if (warned) {
      moveTo('warning')
      // once per excursion: ok → warning notifies, warning → pending → warning does not
      if (!state.warnNotified) {
        await enqueueWarnNotifications(rule, value, condition.warning!.threshold)
        await publishAlertEvent(
          r,
          rule.workspaceId,
          'warning',
          { ruleId: rule.id, name: rule.name, value, threshold: condition.warning!.threshold },
          ruleLabels(rule),
        )
        state.warnNotified = true
      }
    } else {
      moveTo('ok')
      state.warnNotified = false
    }
  }

  state.status = current
  await saveRuleEvalState(rule.id, state as Record<string, unknown>)
  await recordTransitions(rule, transitions)
}

/** Breach held for forDuration → create the instance, fan out, start escalation (§9.3). */
async function fireAlert(r: Redis, rule: AlertRuleRow, value: number): Promise<{ alert: AlertRow; incidentCaseId: string | null }> {
  const condition = rule.condition as AlertCondition
  const [alert] = await db
    .insert(alerts)
    .values({
      ruleId: rule.id,
      workspaceId: rule.workspaceId,
      status: 'active',
      severity: rule.severity,
      value,
      threshold: condition.threshold,
    })
    .returning()
  if (!alert) throw new Error('alert insert failed')

  await publishAlertEvent(
    r,
    rule.workspaceId,
    'fired',
    {
      alertId: alert.id,
      ruleId: rule.id,
      name: rule.name,
      severity: alert.severity,
      value,
      threshold: condition.threshold,
      triggeredAt: alert.triggeredAt,
    },
    ruleLabels(rule),
  )
  await enqueueAlertNotifications(rule, alert, 'fire', (rule.channels ?? []) as AlertChannel[])
  const escalation = rule.escalation as AlertEscalation | null
  if (escalation) await scheduleEscalation(rule, alert.id, escalation.afterMinutes)
  await triggerAlertWorkflows(r, rule, 'fired', alert)
  await triggerRemediationPolicies(rule, 'fired', alert)
  const incidentCaseId = condition.openIncident ? await openIncident(r, rule, alert) : null
  return { alert, incidentCaseId }
}

/** The monitored service a rule watches, for the incident's outward link. */
function ruleServiceId(rule: AlertRuleRow): string | null {
  const query = (rule.condition as AlertCondition).query
  if (query.kind === 'metric') return query.serviceId
  const label = ruleLabels(rule).serviceId
  return typeof label === 'string' && /^[0-9a-f-]{36}$/i.test(label) ? label : null
}

/**
 * O4 — best-effort, like the workflow and remediation fan-outs above it: a support module
 * that cannot open a case must not stop the alert from firing or notifying. Returns the
 * case the firing belongs to, or null (the pointer is then left as it was).
 */
async function openIncident(r: Redis, rule: AlertRuleRow, alert: AlertRow): Promise<string | null> {
  const previous = (rule.evalState as RuleEvalState).incidentCaseId ?? null
  try {
    const { caseId, created } = await openOrAppendIncident(
      r,
      {
        workspaceId: rule.workspaceId,
        alertId: alert.id,
        ruleId: rule.id,
        ruleName: rule.name,
        ruleDescription: rule.description,
        severity: alert.severity,
        value: alert.value,
        threshold: alert.threshold,
        triggeredAt: alert.triggeredAt,
        serviceId: ruleServiceId(rule),
      },
      previous,
    )
    await publishAlertEvent(
      r,
      rule.workspaceId,
      created ? 'incident_opened' : 'incident_appended',
      { alertId: alert.id, ruleId: rule.id, name: rule.name, caseId },
      ruleLabels(rule),
    )
    // TRACKER_SYNC §6.3 — the evaluator never calls a tracker: it enqueues, after the case exists
    await enqueueIncidentTrackers(rule.workspaceId, caseId, {
      event: created ? 'opened' : 'refired',
      ruleName: rule.name,
      value: alert.value,
      threshold: alert.threshold,
      trackers: (rule.condition as AlertCondition).incidentTrackers ?? [],
    })
    return caseId
  } catch (err) {
    log.warn({ err: (err as Error).message, ruleId: rule.id }, 'incident case could not be opened')
    await publishAlertEvent(
      r,
      rule.workspaceId,
      'incident_failed',
      { alertId: alert.id, ruleId: rule.id, name: rule.name, error: (err as Error).message },
      ruleLabels(rule),
    )
    return null
  }
}

/**
 * Shared resolve path — auto (evaluator) and manual (routes). Marks the row,
 * cancels the escalation timer, fans out resolve notifications, clears rule state.
 */
export async function resolveAlertInternal(
  r: Redis,
  rule: AlertRuleRow,
  alert: AlertRow,
  note: string | null,
): Promise<AlertRow> {
  const [updated] = await db
    .update(alerts)
    .set({ status: 'resolved', resolvedAt: nowIso(), resolutionNote: note })
    .where(and(eq(alerts.id, alert.id), eq(alerts.workspaceId, rule.workspaceId)))
    .returning()
  const resolved = updated ?? alert
  await cancelEscalation(alert.id)
  await publishAlertEvent(
    r,
    rule.workspaceId,
    'resolved',
    {
      alertId: alert.id,
      ruleId: rule.id,
      name: rule.name,
      severity: alert.severity,
      note: note ?? undefined,
    },
    ruleLabels(rule),
  )
  await enqueueAlertNotifications(rule, resolved, 'resolve', (rule.channels ?? []) as AlertChannel[])
  await triggerAlertWorkflows(r, rule, 'resolved', resolved)
  await triggerRemediationPolicies(rule, 'resolved', resolved)
  const incidentCaseId = (rule.evalState as RuleEvalState).incidentCaseId
  if (incidentCaseId) {
    await noteIncidentAlertResolved(rule.workspaceId, incidentCaseId, { alertId: alert.id, ruleName: rule.name, note }).catch(
      (err: Error) => log.warn({ err: err.message, ruleId: rule.id }, 'incident timeline entry not written'),
    )
    await enqueueIncidentTrackers(rule.workspaceId, incidentCaseId, {
      event: 'resolved',
      ruleName: rule.name,
      value: resolved.value,
      threshold: resolved.threshold,
      note: note ?? undefined,
      trackers: [],
    })
  }
  return resolved
}
