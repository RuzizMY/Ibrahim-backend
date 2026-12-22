import type { Job } from 'bullmq'
import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { remediationPolicies } from '../../db/schema/remediation.js'
import type { QueuePayloads } from '../../queue/types.js'
import { compareValue, extractConditionValue } from '../alerts/service.js'
import { loadNode } from '../infra/service.js'
import { executePolicy } from './engine.js'
import type { RemediationTrigger } from './schemas.js'
import { enqueuePolicyRun } from './scheduling.js'
import { isActuationHalted, resolveTargetNodes, type PolicyRow } from './service.js'

const log = pino({ name: 'remediation-runner', level: config.LOG_LEVEL })

/**
 * PLAN_2 P4 — queue processor. Two job shapes on one queue:
 *
 * - `{ policyId }`            → tick for a `metric` trigger (fans out on breach) or
 *                               a `schedule` trigger (fans out unconditionally).
 * - `{ policyId, nodeId }`    → execute the policy on that host.
 *
 * The processor never throws (NFR 7.3): an escaped error would retry the job and
 * a retried *actuation* is exactly what a blast-radius cap exists to prevent.
 */

export async function processRemediationRun(job: Pick<Job<QueuePayloads['remediation-runs']>, 'data'>): Promise<void> {
  try {
    const [policy] = await db.select().from(remediationPolicies).where(eq(remediationPolicies.id, job.data.policyId)).limit(1)
    if (!policy || !policy.enabled) return // deleted or disabled between tick and claim
    if (job.data.nodeId) {
      const node = await loadNode(policy.workspaceId, job.data.nodeId)
      await executePolicy({
        policy,
        node,
        trigger: (job.data.trigger as Record<string, unknown>) ?? {},
        dryRunOverride: job.data.dryRunOverride,
      })
      return
    }
    await evaluatePolicyTrigger(policy)
  } catch (err) {
    log.error({ err: (err as Error).message, policyId: job.data.policyId }, 'remediation job escaped')
  }
}

/**
 * One evaluation tick for a `metric`-triggered policy. Condition evaluation is
 * the alert module's, verbatim — the same query layer, the same operators — so a
 * policy and an alert rule watching the same thing can never disagree.
 *
 * A query failure is NOT a breach: it logs and returns, exactly as the alert
 * evaluator does. Actuating on "I could not read the metric" is how a monitoring
 * outage becomes a fleet outage.
 */
export async function evaluatePolicyTrigger(policy: PolicyRow): Promise<void> {
  const trigger = policy.trigger as RemediationTrigger
  if (trigger.kind !== 'metric' && trigger.kind !== 'schedule') return
  if (await isActuationHalted(policy.workspaceId)) return

  if (trigger.kind === 'schedule') {
    await fanOut(policy, { kind: 'schedule', cron: trigger.cron, timezone: trigger.timezone, firedAt: new Date().toISOString() })
    return
  }

  let value: number
  try {
    value = await extractConditionValue(policy.workspaceId, trigger.condition)
  } catch (err) {
    log.warn({ err: (err as Error).message, policyId: policy.id }, 'remediation condition eval failed')
    return
  }
  if (!compareValue(value, trigger.condition.operator, trigger.condition.threshold)) return

  await fanOut(policy, { kind: 'metric', value, threshold: trigger.condition.threshold, operator: trigger.condition.operator })
}

/**
 * Enqueue one run per selected node, capped by `maxNodes` (§2.7 blast radius).
 * What the cap dropped is logged rather than silently swallowed — a truncated
 * fan-out that looks total is worse than one that says so.
 */
export async function fanOut(policy: PolicyRow, trigger: Record<string, unknown>): Promise<number> {
  const nodes = await resolveTargetNodes(policy.workspaceId, policy.target as never)
  const selected = nodes.slice(0, policy.maxNodes)
  if (nodes.length > selected.length) {
    log.warn(
      { policyId: policy.id, matched: nodes.length, capped: selected.length, maxNodes: policy.maxNodes },
      'remediation fan-out capped by maxNodes',
    )
  }
  for (const node of selected) {
    await enqueuePolicyRun({ policy, nodeId: node.id, trigger })
  }
  return selected.length
}
