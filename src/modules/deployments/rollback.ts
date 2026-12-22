import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import {
  findRollbackCandidate,
  loadDeployment,
  loadServiceDeploy,
  triggerDeployment,
  type DeploymentRow,
} from './service.js'

/**
 * §13.3 rollback, lifted out of the route so the HTTP handler and the assistant's approved
 * `rollbackDeployment` are one implementation (the PLAN_9 N6 pattern).
 *
 * A rollback is a NEW deployment of the previous healthy version — and of the previous
 * RELEASE (§36), not just its version string. Nothing is rebuilt and the failed
 * deployment's row is left exactly as it finished.
 */

export interface RollbackResult {
  rollback: DeploymentRow
  from: DeploymentRow
  target: { version: string; commitSha: string; releaseId: string | null }
}

/**
 * What a rollback WOULD ship, without shipping it. The approval card reads this, so the
 * person deciding sees the version they are about to put back rather than a deployment id.
 */
export async function previewRollback(workspaceId: string, id: string): Promise<Omit<RollbackResult, 'rollback'>> {
  const deployment = await loadDeployment(workspaceId, id)
  if (deployment.status === 'pending' || deployment.status === 'in_progress') {
    throw errors.conflict('deployment_active', 'Deployment is still in progress')
  }
  const candidate = await findRollbackCandidate(deployment)
  if (!candidate) {
    throw errors.conflict('no_rollback_target', 'No previous healthy deployment to roll back to')
  }
  return {
    from: deployment,
    target: { version: candidate.version, commitSha: candidate.commitSha, releaseId: candidate.releaseId },
  }
}

export async function rollbackDeployment(
  ctx: { workspaceId: string; userId: string; ip?: string },
  id: string,
): Promise<RollbackResult> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  // re-resolved here rather than trusted from a preview: the candidate is whatever is
  // healthy NOW, and another deploy may have landed since somebody looked
  const { from, target } = await previewRollback(ctx.workspaceId, id)
  const service = await loadServiceDeploy(ctx.workspaceId, from.serviceId)
  const rollback = await triggerDeployment(service, {
    environment: from.environment,
    version: target.version,
    commitSha: target.commitSha,
    releaseId: target.releaseId,
    triggeredBy: { kind: 'rollback', fromDeploymentId: from.id },
    createdBy: ctx.userId,
  })
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'deployment.rollback',
    resourceType: 'deployment',
    resourceId: rollback.id,
    metadata: {
      fromDeploymentId: from.id,
      serviceId: service.id,
      environment: from.environment,
      version: target.version,
    },
    ip: ctx.ip,
  })
  return { rollback, from, target }
}
