import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { remediationPolicies } from '../../db/schema/remediation.js'
import { getQueue } from '../../queue/index.js'
import { parseDuration } from '../alerts/schemas.js'
import type { RemediationTrigger } from './schemas.js'
import type { PolicyRow } from './service.js'

const log = pino({ name: 'remediation-scheduler', level: config.LOG_LEVEL })

/**
 * PLAN_2 P4 — policy → BullMQ sync. `metric` triggers get a repeatable evaluation
 * job and `schedule` triggers a cron one; `alert` policies ride the alert
 * evaluator's fan-out and `manual` ones have no schedule at all. Same DB-is-truth
 * reconcile as alerts/workflows.
 */

const schedulerId = (policyId: string) => `remediation:${policyId}`

type TimedTrigger = Extract<RemediationTrigger, { kind: 'metric' | 'schedule' }>

const timedTrigger = (policy: PolicyRow): TimedTrigger | null => {
  const trigger = policy.trigger as RemediationTrigger
  return trigger.kind === 'metric' || trigger.kind === 'schedule' ? trigger : null
}

export async function syncPolicySchedule(policy: PolicyRow): Promise<void> {
  const trigger = timedTrigger(policy)
  if (!policy.enabled || !trigger) {
    await removePolicySchedule(policy.id)
    return
  }
  await getQueue('remediation-runs').upsertJobScheduler(
    schedulerId(policy.id),
    trigger.kind === 'schedule'
      ? { pattern: trigger.cron, tz: trigger.timezone }
      : { every: parseDuration(trigger.condition.evaluateEvery) },
    {
      name: 'remediation-eval',
      data: {
        meta: { workspaceId: policy.workspaceId, enqueuedAt: new Date().toISOString() },
        policyId: policy.id,
      },
    },
  )
}

export async function removePolicySchedule(policyId: string): Promise<void> {
  await getQueue('remediation-runs').removeJobScheduler(schedulerId(policyId))
}

/** Scheduler-leader reconcile: repair repeatable evaluation jobs from the DB. */
export async function reconcileRemediationSchedulers(): Promise<void> {
  const rows = await db.select().from(remediationPolicies)
  const wanted = new Set(rows.filter((r) => r.enabled && timedTrigger(r)).map((r) => schedulerId(r.id)))
  const queue = getQueue('remediation-runs')
  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key.startsWith('remediation:') && !wanted.has(scheduler.key)) {
      await queue.removeJobScheduler(scheduler.key)
    }
  }
  for (const row of rows) await syncPolicySchedule(row)
  log.info({ policies: rows.length, scheduled: wanted.size }, 'remediation schedulers reconciled')
}

/**
 * Fan out one policy to one node. Called by the alert evaluator, the manual-run
 * route, and the metric/schedule tick — all three go through the queue so a
 * long remediation never blocks the caller (an alert evaluation, or an HTTP request).
 */
export async function enqueuePolicyRun(args: {
  policy: Pick<PolicyRow, 'id' | 'workspaceId'>
  nodeId: string
  trigger: Record<string, unknown>
  dryRunOverride?: boolean
}): Promise<void> {
  await getQueue('remediation-runs').add('remediation-run', {
    meta: { workspaceId: args.policy.workspaceId, enqueuedAt: new Date().toISOString() },
    policyId: args.policy.id,
    nodeId: args.nodeId,
    trigger: args.trigger,
    dryRunOverride: args.dryRunOverride,
  })
}

export async function touchPolicyTriggered(policyId: string): Promise<void> {
  await db
    .update(remediationPolicies)
    .set({ lastTriggeredAt: new Date().toISOString() })
    .where(eq(remediationPolicies.id, policyId))
}
