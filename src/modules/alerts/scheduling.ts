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
  await upsertAlertSchedule(rule)
}

function evalEvery(rule: AlertRuleRow): number {
  return parseDuration((rule.condition as AlertCondition).evaluateEvery)
}

async function upsertAlertSchedule(rule: AlertRuleRow): Promise<void> {
  await getQueue('alert-evals').upsertJobScheduler(
    schedulerId(rule.id),
    { every: evalEvery(rule) },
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

/** how many scheduler writes reconcile keeps in flight at once (one Redis connection) */
const RECONCILE_BATCH = 100

async function inBatches<T>(items: T[], fn: (item: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += RECONCILE_BATCH) {
    await Promise.all(items.slice(i, i + RECONCILE_BATCH).map(fn))
  }
}

/**
 * Scheduler-leader reconcile (§2.1): repair repeatable eval jobs from the DB.
 *
 * Bulk compare (IMPROVEMENT.md P1): ONE listing of the queue's schedulers, then only the
 * drift is written — a rule whose scheduler already exists with the same interval and
 * template is left alone, so a steady-state reconcile across every tenant does no
 * writes. The writes that are needed go out in concurrent batches, which ioredis
 * pipelines on the one connection instead of paying a round-trip per rule.
 */
export async function reconcileAlertSchedulers(): Promise<{ added: number; removed: number; unchanged: number }> {
  const rows = await db.select().from(alertRules)
  const enabled = rows.filter((r) => r.enabled)
  const wanted = new Set(enabled.map((r) => schedulerId(r.id)))
  const queue = getQueue('alert-evals')
  const existing = new Map(
    (await queue.getJobSchedulers(0, -1)).filter((s) => s.key.startsWith('alert:')).map((s) => [s.key, s]),
  )

  const stale = [...existing.keys()].filter((key) => !wanted.has(key))
  const drifted = enabled.filter((row) => {
    const s = existing.get(schedulerId(row.id))
    if (!s) return true
    const data = s.template?.data as { ruleId?: string; meta?: { workspaceId?: string } } | undefined
    return (
      s.every !== evalEvery(row) ||
      s.pattern != null ||
      s.name !== 'alert-eval' ||
      data?.ruleId !== row.id ||
      data?.meta?.workspaceId !== row.workspaceId
    )
  })

  await inBatches(stale, (key) => queue.removeJobScheduler(key))
  await inBatches(drifted, (row) => upsertAlertSchedule(row))
  const result = { added: drifted.length, removed: stale.length, unchanged: enabled.length - drifted.length }
  log.info({ rules: rows.length, scheduled: wanted.size, ...result }, 'alert schedulers reconciled')
  return result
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
