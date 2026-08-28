import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { alertRules } from '../../db/schema/alerts.js'
import { getQueue } from '../../queue/index.js'
import { parseDuration, type AlertCondition } from './schemas.js'
import type { AlertRuleRow } from './service.js'

const log = pino({ name: 'alert-scheduler', level: config.LOG_LEVEL })

/**
 * Rule → BullMQ job-scheduler sync (plan 07 task 2). DB is the source of
 * truth: create/update/enable upserts the repeatable eval job at
 * `evaluateEvery`, disable/delete removes it, and the scheduler-leader
 * reconcile repairs drift on boot. Same pattern as workflow scheduling.
 */

const schedulerId = (ruleId: string) => `alert:${ruleId}`

export async function syncAlertSchedule(rule: AlertRuleRow): Promise<void> {
  if (!rule.enabled) {
    await removeAlertSchedule(rule.id)
    return
  }
  const condition = rule.condition as AlertCondition
  await getQueue('alert-evals').upsertJobScheduler(
    schedulerId(rule.id),
    { every: parseDuration(condition.evaluateEvery) },
    {
      name: 'alert-eval',
      data: {
        meta: { workspaceId: rule.workspaceId, enqueuedAt: new Date().toISOString() },
        ruleId: rule.id,
      },
    },
  )
}

export async function removeAlertSchedule(ruleId: string): Promise<void> {
  await getQueue('alert-evals').removeJobScheduler(schedulerId(ruleId))
}

/** Scheduler-leader reconcile (§2.1): repair repeatable eval jobs from the DB. */
export async function reconcileAlertSchedulers(): Promise<void> {
  const rows = await db.select().from(alertRules)
  const wanted = new Set(rows.filter((r) => r.enabled).map((r) => schedulerId(r.id)))
  const queue = getQueue('alert-evals')
  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key.startsWith('alert:') && !wanted.has(scheduler.key)) {
      await queue.removeJobScheduler(scheduler.key)
    }
  }
  for (const row of rows) {
    if (row.enabled) await syncAlertSchedule(row)
  }
  log.info({ rules: rows.length, scheduled: wanted.size }, 'alert schedulers reconciled')
}

// ---- escalation timer (§9.3) — a delayed job on the same queue; the
// deterministic jobId lets acknowledge/resolve cancel it before it fires.

// BullMQ rejects ":" in custom job ids
export const escalationJobId = (alertId: string) => `escalate-${alertId}`

export async function scheduleEscalation(rule: AlertRuleRow, alertId: string, afterMinutes: number): Promise<void> {
  await getQueue('alert-evals').add(
    'alert-escalate',
    {
      meta: { workspaceId: rule.workspaceId, enqueuedAt: new Date().toISOString() },
      ruleId: rule.id,
      escalateAlertId: alertId,
    },
    { delay: Math.round(afterMinutes * 60_000), jobId: escalationJobId(alertId) },
  )
}

export async function cancelEscalation(alertId: string): Promise<void> {
  await getQueue('alert-evals')
    .remove(escalationJobId(alertId))
    .catch(() => {}) // already fired or never scheduled
}

/** Evaluator-owned eval_state write — the only column the evaluator updates on rules. */
export async function saveRuleEvalState(ruleId: string, state: Record<string, unknown>): Promise<void> {
  await db.update(alertRules).set({ evalState: state }).where(eq(alertRules.id, ruleId))
}
