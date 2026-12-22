import { and, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appDeployApprovals, appEnvironments, applications } from '../../db/schema/applications.js'
import { servicesDeploy } from '../../db/schema/deployments.js'
import { errors } from '../../lib/errors.js'
import { registerDeployGate } from '../deployments/runner.js'
import { triggerDeployment } from '../deployments/service.js'
import { deployApplication } from './provision.js'
import { releaseForRun } from '../pipelines/releases.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'
import { emitAppEvent } from './timeline.js'

/**
 * PLAN_6 A7 — the approval gate (§11 "Safe", §12).
 *
 * The gate is a property of the ENVIRONMENT (`requiresApproval`, built in A4),
 * not a pipeline step. That is deliberate: a step would only cover pipeline
 * deploys, and production is also reachable from the Deploy button, from an
 * auto-deploy branch rule and from A3's retry autofix. One gate, consulted by
 * the single place every deploy funnels through, covers all four.
 *
 * An approval is bound to the commit it was granted for and CONSUMED when it
 * releases. Approving "deploy abc123 to production" must never release def456
 * an hour later.
 */

export type ApprovalRow = typeof appDeployApprovals.$inferSelect

export const serializeApproval = (row: ApprovalRow) => ({
  id: row.id,
  appId: row.appId,
  environmentId: row.environmentId,
  runId: row.runId,
  deploymentId: row.deploymentId,
  commitSha: row.commitSha,
  branch: row.branch,
  status: row.status,
  reason: row.reason,
  requestedBy: row.requestedBy,
  decidedBy: row.decidedBy,
  decidedAt: row.decidedAt,
  createdAt: row.createdAt,
})

/** An approval releases exactly one commit; a blank sha means "the next one". */
const matchesCommit = (row: ApprovalRow, sha: string | undefined): boolean =>
  !row.commitSha || !sha || row.commitSha === sha

export async function findApproval(
  environmentId: string,
  status: ApprovalRow['status'][],
  sha?: string,
): Promise<ApprovalRow | null> {
  const rows = await db
    .select()
    .from(appDeployApprovals)
    .where(and(eq(appDeployApprovals.environmentId, environmentId), inArray(appDeployApprovals.status, status)))
    .orderBy(desc(appDeployApprovals.createdAt))
    .limit(20)
  return rows.find((row) => matchesCommit(row, sha)) ?? null
}

export async function listApprovals(app: ApplicationRow, limit = 20): Promise<ApprovalRow[]> {
  return db
    .select()
    .from(appDeployApprovals)
    .where(and(eq(appDeployApprovals.appId, app.id), eq(appDeployApprovals.workspaceId, app.workspaceId)))
    .orderBy(desc(appDeployApprovals.createdAt))
    .limit(limit)
}

export async function loadApproval(app: ApplicationRow, id: string): Promise<ApprovalRow> {
  const [row] = await db
    .select()
    .from(appDeployApprovals)
    .where(
      and(
        eq(appDeployApprovals.id, id),
        eq(appDeployApprovals.appId, app.id),
        eq(appDeployApprovals.workspaceId, app.workspaceId),
      ),
    )
    .limit(1)
  if (!row) throw errors.notFound('approval', id)
  return row
}

export interface GateContext {
  app: ApplicationRow
  environment: AppEnvironmentRow
  runId?: string | null
  sha?: string
  branch?: string
  actorId?: string | null
}

export interface GateVerdict {
  allow: boolean
  approval: ApprovalRow | null
  reason: string
}

/**
 * May this deploy proceed? Creates the request when it may not, so the answer to
 * "why did nothing deploy" is a row someone can act on rather than silence.
 */
export async function checkApproval(ctx: GateContext): Promise<GateVerdict> {
  if (!ctx.environment.requiresApproval) return { allow: true, approval: null, reason: '' }

  const approved = await findApproval(ctx.environment.id, ['approved'], ctx.sha)
  if (approved) return { allow: true, approval: approved, reason: '' }

  const pending = await findApproval(ctx.environment.id, ['pending'], ctx.sha)
  if (pending) {
    return {
      allow: false,
      approval: pending,
      reason: `${ctx.environment.name} is waiting for an approval before it deploys.`,
    }
  }

  const [row] = await db
    .insert(appDeployApprovals)
    .values({
      workspaceId: ctx.app.workspaceId,
      appId: ctx.app.id,
      environmentId: ctx.environment.id,
      runId: ctx.runId ?? null,
      commitSha: ctx.sha ?? '',
      branch: ctx.branch ?? ctx.environment.branchPattern,
      requestedBy: ctx.actorId ?? null,
    })
    .returning()

  await emitAppEvent({
    workspaceId: ctx.app.workspaceId,
    appId: ctx.app.id,
    environmentId: ctx.environment.id,
    runId: ctx.runId ?? null,
    type: 'ApprovalRequested',
    phase: 'queued',
    status: 'info',
    message: `Waiting for approval to deploy to ${ctx.environment.name}`,
    data: { approvalId: row?.id, sha: ctx.sha ?? null, branch: ctx.branch ?? null },
  })

  return {
    allow: false,
    approval: row ?? null,
    reason: `${ctx.environment.name} requires an approval before deploying. Approve the release to continue.`,
  }
}

/** Mark the approval spent, so the next commit asks again. */
export async function consumeApproval(id: string, deploymentId?: string | null): Promise<void> {
  await db
    .update(appDeployApprovals)
    .set({ status: 'consumed', deploymentId: deploymentId ?? null })
    .where(eq(appDeployApprovals.id, id))
}

export interface DecisionResult {
  approval: ApprovalRow
  deploy: { runId: string | null; deploymentId: string | null } | null
  message: string
}

/**
 * Approve and release. A request that came from a pipeline run already has a
 * built and pushed image, so approving deploys THAT image rather than starting a
 * second build of the same commit — which is the whole reason the gate sits at
 * the release and not before the build.
 */
export async function approveDeploy(
  app: ApplicationRow,
  approval: ApprovalRow,
  actorId: string,
  reason?: string,
): Promise<DecisionResult> {
  if (approval.status !== 'pending') {
    throw errors.conflict('already_decided', `This request was already ${approval.status}`)
  }
  const [environment] = await db
    .select()
    .from(appEnvironments)
    .where(eq(appEnvironments.id, approval.environmentId))
    .limit(1)
  if (!environment) throw errors.notFound('app environment', approval.environmentId)

  const [updated] = await db
    .update(appDeployApprovals)
    .set({ status: 'approved', decidedBy: actorId, decidedAt: new Date().toISOString(), reason: reason ?? '' })
    .where(eq(appDeployApprovals.id, approval.id))
    .returning()

  await emitAppEvent({
    workspaceId: app.workspaceId,
    appId: app.id,
    environmentId: environment.id,
    runId: approval.runId,
    type: 'ApprovalGranted',
    phase: 'queued',
    status: 'success',
    message: `Approved release to ${environment.name}`,
    data: { approvalId: approval.id, by: actorId },
  })

  const deploy = await releaseApproved(app, environment, updated ?? approval)
  return {
    approval: updated ?? approval,
    deploy,
    message: deploy
      ? `Approved — deploying to ${environment.name}.`
      : `Approved. The next deploy to ${environment.name} will run without waiting.`,
  }
}

/**
 * Turn an approved request into a deployment. With an image already built for the
 * commit, deploy it directly; otherwise fall back to the normal Deploy path.
 */
async function releaseApproved(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  approval: ApprovalRow,
): Promise<{ runId: string | null; deploymentId: string | null } | null> {
  if (approval.runId && app.serviceId) {
    const [service] = await db
      .select()
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.id, app.serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
      .limit(1)
    if (service) {
      // the build's release when it minted one: deploy THAT (its version is the
      // image tag), so an approved promotion ships the image staging ran
      const found = await releaseForRun(app.workspaceId, approval.runId).catch(() => null)
      const release = found && found.status !== 'revoked' ? found : null
      const deployment = await triggerDeployment(service, {
        environment: environment.slot,
        version: release?.version ?? (approval.commitSha ? approval.commitSha.slice(0, 12) : 'latest'),
        commitSha: approval.commitSha,
        releaseId: release?.id ?? null,
        triggeredBy: { kind: 'pipeline', runId: approval.runId },
        createdBy: approval.decidedBy,
      })
      await consumeApproval(approval.id, deployment.id)
      return { runId: approval.runId, deploymentId: deployment.id }
    }
  }

  // a manual request has no image of its own — run the normal deploy, which the
  // gate now lets through because the approval is `approved` for this commit
  const result = await deployApplication(app, environment, {
    actorId: approval.decidedBy,
    sha: approval.commitSha || undefined,
    branch: approval.branch || undefined,
  }).catch(() => null)
  if (result) await consumeApproval(approval.id, result.deploymentId)
  return result ? { runId: result.runId, deploymentId: result.deploymentId } : null
}

export async function rejectDeploy(
  app: ApplicationRow,
  approval: ApprovalRow,
  actorId: string,
  reason?: string,
): Promise<ApprovalRow> {
  if (approval.status !== 'pending') {
    throw errors.conflict('already_decided', `This request was already ${approval.status}`)
  }
  const [updated] = await db
    .update(appDeployApprovals)
    .set({ status: 'rejected', decidedBy: actorId, decidedAt: new Date().toISOString(), reason: reason ?? '' })
    .where(eq(appDeployApprovals.id, approval.id))
    .returning()

  await emitAppEvent({
    workspaceId: app.workspaceId,
    appId: app.id,
    environmentId: approval.environmentId,
    runId: approval.runId,
    type: 'ApprovalRejected',
    phase: 'canceled',
    status: 'failed',
    message: `Release to this environment was rejected${reason ? `: ${reason}` : ''}`,
    data: { approvalId: approval.id, by: actorId },
  })
  return updated ?? approval
}

// ---- the seam ------------------------------------------------------------------------------

/**
 * Registered against the shipped deploy handler: every pipeline deploy step and
 * every auto-deploy branch rule passes through here. An app that is not gated
 * (no Application, or `requiresApproval` off) is allowed with one indexed read.
 */
registerDeployGate(async (req) => {
  const [app] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.workspaceId, req.workspaceId), eq(applications.projectId, req.projectId)))
    .limit(1)
  if (!app) return { allow: true }

  const environments = await db
    .select()
    .from(appEnvironments)
    .where(and(eq(appEnvironments.appId, app.id), eq(appEnvironments.workspaceId, app.workspaceId)))
    .orderBy(appEnvironments.order)
  const environment = environments.find((row) => row.slot === req.environment)
  if (!environment?.requiresApproval) return { allow: true }

  const verdict = await checkApproval({
    app,
    environment,
    runId: req.runId,
    sha: req.sha,
    branch: req.branch,
  })
  if (verdict.allow && verdict.approval) await consumeApproval(verdict.approval.id)
  return { allow: verdict.allow, reason: verdict.reason }
})
