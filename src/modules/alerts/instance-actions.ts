import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { alerts } from '../../db/schema/alerts.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { publishAlertEvent, ruleLabels } from './evaluator.js'
import { cancelEscalation } from './scheduling.js'
import { loadAlert, loadRule, type AlertRow } from './service.js'

/**
 * Acknowledge and silence, lifted out of the routes (the PLAN_9 N6 pattern) so the HTTP
 * handlers and the assistant's approved writes are ONE implementation: the same state
 * check, the same escalation cancel, the same event and the same audit row.
 *
 * The role is re-read from the database here, never accepted from the caller — an
 * approval executes as the approver, and the approver's membership may have changed
 * since the proposal was written.
 */

export interface AlertActor {
  workspaceId: string
  userId: string
  ip?: string
}

/**
 * Rule labels for an alert-instance event. Correlation metadata only — a deleted rule
 * (or any read failure) must not fail the acknowledge/silence itself, so it degrades to
 * no labels.
 */
const labelsForAlert = (workspaceId: string, ruleId: string): Promise<Record<string, unknown>> =>
  loadRule(workspaceId, ruleId)
    .then(ruleLabels)
    .catch(() => ({}))

export async function acknowledgeAlert(ctx: AlertActor, redis: Redis, id: string): Promise<AlertRow> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  const alert = await loadAlert(ctx.workspaceId, id)
  if (alert.status !== 'active') throw errors.conflict('invalid_transition', `Alert is already ${alert.status}`)
  const [row] = await db
    .update(alerts)
    .set({ status: 'acknowledged', acknowledgedAt: new Date().toISOString(), acknowledgedBy: ctx.userId })
    .where(and(eq(alerts.id, id), eq(alerts.status, 'active')))
    .returning()
  if (!row) throw errors.conflict('invalid_transition', 'Alert changed state concurrently')
  await cancelEscalation(id) // §9.3: acknowledge cancels the escalation timer
  await publishAlertEvent(
    redis,
    ctx.workspaceId,
    'acknowledged',
    { alertId: id, ruleId: row.ruleId, severity: row.severity, by: ctx.userId },
    await labelsForAlert(ctx.workspaceId, row.ruleId),
  )
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'alert.acknowledge',
    resourceType: 'alert',
    resourceId: id,
    ip: ctx.ip,
  })
  return row
}

/** §9.3: silence suppresses notifications, evaluation continues; expiry auto-clears. */
export async function silenceAlert(ctx: AlertActor, redis: Redis, id: string, untilIso: string): Promise<AlertRow> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  const until = new Date(untilIso)
  if (Number.isNaN(until.getTime()) || until <= new Date()) {
    throw errors.badRequest('invalid_until', '`until` must be in the future')
  }
  const alert = await loadAlert(ctx.workspaceId, id)
  if (alert.status === 'resolved') throw errors.conflict('invalid_transition', 'Alert is already resolved')
  const [row] = await db
    .update(alerts)
    .set({ silencedUntil: until.toISOString() })
    .where(and(eq(alerts.id, id), eq(alerts.workspaceId, ctx.workspaceId)))
    .returning()
  if (!row) throw errors.internal('alert update failed')
  await publishAlertEvent(
    redis,
    ctx.workspaceId,
    'silenced',
    { alertId: id, ruleId: row.ruleId, until: row.silencedUntil },
    await labelsForAlert(ctx.workspaceId, row.ruleId),
  )
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'alert.silence',
    resourceType: 'alert',
    resourceId: id,
    metadata: { until: row.silencedUntil },
    ip: ctx.ip,
  })
  return row
}
