import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { supportCaseLinks, supportCases } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { OPEN_STATUSES, type CasePriority } from './schemas.js'
import { defaultSlaPolicy, nextCaseNumber, recordCaseEvent, slaDueTimes } from './service.js'
import { caseEventPayload, fireSupportWorkflows } from './workflow-triggers.js'
import { onCallForService } from '../teams/oncall.js'

/**
 * DATADOG_IMPLT_2 O4 — incidents ARE support cases of `type: 'incident'` (D10).
 *
 * The case already has a timeline, tasks, links, SLA, assignment, AI investigation and
 * workflow triggers; an `incidents` table would be a second copy of all of it. This file is
 * the only door an alert rule has into the support module, and it goes through the same
 * pieces a case made by hand does: the case counter, the default SLA policy, the timeline,
 * and the `case.created` workflow fan-out.
 *
 * Dedup is the caller's pointer (`eval_state.incidentCaseId`): while that case is open, a
 * repeated firing links the new alert and writes a timeline entry instead of opening a case.
 * A resolved, closed or cancelled case is finished — the next firing opens a fresh one.
 */

export interface IncidentAlert {
  workspaceId: string
  alertId: string
  ruleId: string
  ruleName: string
  ruleDescription: string
  severity: 'critical' | 'warning' | 'info'
  value: number
  threshold: number
  triggeredAt: string
  /** the monitored service the rule watches, when it names one */
  serviceId: string | null
}

const IMPACT: Record<IncidentAlert['severity'], { priority: CasePriority; severity: 'critical' | 'high' | 'medium' }> = {
  critical: { priority: 'P1', severity: 'critical' },
  warning: { priority: 'P2', severity: 'high' },
  info: { priority: 'P3', severity: 'medium' },
}

const ACTOR = 'Alerting'

async function openCase(workspaceId: string, caseId: string) {
  const [row] = await db
    .select()
    .from(supportCases)
    .where(and(eq(supportCases.id, caseId), eq(supportCases.workspaceId, workspaceId)))
    .limit(1)
  return row && (OPEN_STATUSES as string[]).includes(row.status) ? row : null
}

async function linkAlert(caseId: string, alert: IncidentAlert): Promise<void> {
  await db
    .insert(supportCaseLinks)
    .values({
      workspaceId: alert.workspaceId,
      caseId,
      kind: 'caused_by',
      targetType: 'alert',
      targetId: alert.alertId,
      note: `Alert rule "${alert.ruleName}"`,
      data: {
        at: alert.triggeredAt,
        ruleId: alert.ruleId,
        ruleName: alert.ruleName,
        severity: alert.severity,
        value: alert.value,
        threshold: alert.threshold,
      },
    })
    .onConflictDoNothing()
}

/** Returns the case the firing now belongs to, and whether this call opened it. */
export async function openOrAppendIncident(
  redis: Redis,
  alert: IncidentAlert,
  existingCaseId: string | null,
): Promise<{ caseId: string; created: boolean }> {
  const existing = existingCaseId ? await openCase(alert.workspaceId, existingCaseId) : null
  if (existing) {
    await linkAlert(existing.id, alert)
    await recordCaseEvent({
      workspaceId: alert.workspaceId,
      caseId: existing.id,
      type: 'alert.refired',
      actorName: ACTOR,
      message: `"${alert.ruleName}" fired again (value ${alert.value}, threshold ${alert.threshold})`,
      data: { alertId: alert.alertId, ruleId: alert.ruleId, value: alert.value },
    })
    return { caseId: existing.id, created: false }
  }

  const impact = IMPACT[alert.severity]
  const policy = await defaultSlaPolicy(alert.workspaceId)
  const anchor = new Date().toISOString()
  const number = await nextCaseNumber(alert.workspaceId)
  // docs/TEAMS.md TM4 — a service its team owns goes to whoever is on call for that team now
  const onCall = alert.serviceId ? await onCallForService(alert.workspaceId, alert.serviceId) : null
  const [row] = await db
    .insert(supportCases)
    .values({
      workspaceId: alert.workspaceId,
      number,
      title: `${alert.ruleName} is firing`,
      description:
        `Opened automatically when alert rule "${alert.ruleName}" fired at ${alert.triggeredAt}: ` +
        `value ${alert.value}, threshold ${alert.threshold}.` +
        (alert.ruleDescription ? `\n\n${alert.ruleDescription}` : ''),
      type: 'incident',
      status: 'new',
      priority: impact.priority,
      severity: impact.severity,
      channel: 'alert',
      serviceId: alert.serviceId,
      assigneeId: onCall?.userId ?? null,
      slaPolicyId: policy?.id ?? null,
      ...slaDueTimes(policy, impact.priority, anchor),
      metadata: { source: 'alert', alert: { ruleId: alert.ruleId, ruleName: alert.ruleName, alertId: alert.alertId } },
      createdBy: null,
    })
    .returning()
  if (!row) throw errors.internal('incident case insert failed')

  await recordCaseEvent({
    workspaceId: alert.workspaceId,
    caseId: row.id,
    type: 'case.created',
    actorName: ACTOR,
    message: `Incident opened by alert rule "${alert.ruleName}"`,
    data: { priority: row.priority, type: row.type, status: row.status, alertId: alert.alertId },
  })
  if (onCall) {
    await recordCaseEvent({
      workspaceId: alert.workspaceId,
      caseId: row.id,
      type: 'case.assigned',
      actorName: ACTOR,
      message: `Assigned to ${onCall.userName}, on call for ${onCall.teamName}`,
      data: { assigneeId: onCall.userId, teamId: onCall.teamId, reason: 'oncall' },
    })
  }
  await linkAlert(row.id, alert)
  // the same fan-out a hand-made case gets, so "page on-call when a P1 incident opens" is
  // one workflow over both
  await fireSupportWorkflows(redis, alert.workspaceId, caseEventPayload('case.created', row))
  return { caseId: row.id, created: true }
}

/** A timeline entry on the incident, only while it is still open. Never changes its status. */
export async function noteIncidentAlertResolved(
  workspaceId: string,
  caseId: string,
  input: { alertId: string; ruleName: string; note: string | null },
): Promise<void> {
  const row = await openCase(workspaceId, caseId)
  if (!row) return
  // resolving the alert does not resolve the incident: a person decides the incident is over
  await recordCaseEvent({
    workspaceId,
    caseId,
    type: 'alert.resolved',
    actorName: ACTOR,
    message: `"${input.ruleName}" resolved${input.note ? ` — ${input.note}` : ''}`,
    data: { alertId: input.alertId },
  })
}
