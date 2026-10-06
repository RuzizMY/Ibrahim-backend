import type { Redis } from 'ioredis'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { compileWorkflow } from './compile.js'
import { enqueueWorkflowRun } from './scheduling.js'
import { loadRun, loadWorkflow } from './service.js'

/**
 * W1 resume, lifted out of the routes so the HTTP handlers and the assistant's approved
 * `retryWorkflowTask` are one implementation (the PLAN_9 N6 pattern).
 *
 * A retry is a NEW run that reuses the prior run's successful task outputs and re-runs
 * only `fromTaskId` (or every task that did not succeed) and its descendants. The
 * engine's own admission control — max active runs, pools, dual control on host
 * executors — still decides whether it starts.
 */

export interface RetryActor {
  workspaceId: string
  userId: string
  ip?: string
}

export interface RetryRunInput {
  workflowId: string
  runId: string
  /** absent = everything that did not succeed */
  fromTaskId?: string
  dryRun?: boolean
  /** the task route and the run route audit under different actions */
  auditAs: 'workflow.task_retry' | 'workflow.run_retry'
}

export interface RetryRunResult {
  runId: string
  status: 'queued' | 'skipped'
  retryOfRunId: string
  fromTaskId: string | null
  workflow: { id: string; name: string }
}

export async function retryWorkflowRun(ctx: RetryActor, redis: Redis, input: RetryRunInput): Promise<RetryRunResult> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  const workflow = await loadWorkflow(ctx.workspaceId, input.workflowId)
  const prior = await loadRun(ctx.workspaceId, input.workflowId, input.runId)
  if (prior.status === 'queued' || prior.status === 'running') {
    throw errors.conflict('run_active', 'Run is still active — cancel it before retrying')
  }
  const tasks = compileWorkflow(workflow)
  if (input.fromTaskId && !tasks.some((t) => t.id === input.fromTaskId)) {
    throw errors.badRequest('unknown_task', `workflow has no task "${input.fromTaskId}"`)
  }
  const { runId: newRunId, status } = await enqueueWorkflowRun(redis, workflow, {
    trigger: 'manual',
    ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
    retryOfRunId: input.runId,
    fromTaskId: input.fromTaskId,
  })
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: input.auditAs,
    resourceType: 'workflow',
    resourceId: workflow.id,
    metadata:
      input.auditAs === 'workflow.task_retry'
        ? { runId: input.runId, newRunId, taskId: input.fromTaskId }
        : { runId: input.runId, newRunId, fromTaskId: input.fromTaskId ?? null },
    ip: ctx.ip,
  })
  return {
    runId: newRunId,
    status,
    retryOfRunId: input.runId,
    fromTaskId: input.fromTaskId ?? null,
    workflow: { id: workflow.id, name: workflow.name },
  }
}
