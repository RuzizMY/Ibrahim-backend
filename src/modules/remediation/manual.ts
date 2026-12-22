import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { loadNode } from '../infra/service.js'
import { fanOut } from './runner.js'
import type { RemediationTarget } from './schemas.js'
import { enqueuePolicyRun } from './scheduling.js'
import { loadPolicy, resolveTargetNodes, type PolicyRow } from './service.js'

/**
 * "Run this policy now", lifted out of the route so the HTTP handler and the assistant's
 * approved `runAutoFixPolicy` are one implementation (the PLAN_9 N6 pattern).
 *
 * Admin+. A manual run bypasses the TRIGGER, never the guards: the kill switch,
 * maintenance windows, cooldown and the rate window all still apply inside the engine —
 * which is why this enqueues rather than executes, and why "enqueued: 3" is not a promise
 * that three hosts were touched.
 */
export async function runPolicyNow(
  ctx: { workspaceId: string; userId: string; ip?: string },
  id: string,
  input: { nodeId?: string; dryRun?: boolean } = {},
): Promise<{ enqueued: number; policy: PolicyRow; dryRun: boolean }> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'admin')
  const policy = await loadPolicy(ctx.workspaceId, id)
  const trigger = { kind: 'manual', actorId: ctx.userId }
  const audit = (metadata: Record<string, unknown>) =>
    writeAudit({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      action: 'remediation.policy_run',
      resourceType: 'remediation_policy',
      resourceId: id,
      metadata,
      ip: ctx.ip,
    })

  if (input.nodeId) {
    const node = await loadNode(ctx.workspaceId, input.nodeId)
    const allowed = await resolveTargetNodes(ctx.workspaceId, policy.target as RemediationTarget)
    if (!allowed.some((n) => n.id === node.id)) {
      throw errors.badRequest('node_not_targeted', "Node is not selected by this policy's target")
    }
    await enqueuePolicyRun({ policy, nodeId: node.id, trigger, dryRunOverride: input.dryRun })
    const dryRun = input.dryRun ?? policy.dryRun
    await audit({ nodeId: node.id, dryRun })
    return { enqueued: 1, policy, dryRun }
  }

  // a fan-out has no per-run override: it runs the policy as it is configured
  const enqueued = await fanOut(policy, trigger)
  await audit({ nodes: enqueued, dryRun: policy.dryRun })
  return { enqueued, policy, dryRun: policy.dryRun }
}
