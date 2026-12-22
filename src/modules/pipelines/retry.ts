import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { enqueuePipelineRun } from './scheduling.js'
import { loadProject, loadRun, type CommitRef, type PipelineRunRow } from './service.js'

/**
 * §12.2 retry, lifted out of the route so the HTTP handler and the assistant's approved
 * `retryBuild` are one implementation (the PLAN_9 N6 pattern).
 *
 * A retry is a NEW numbered run for the same commit — history stays intact, and nothing
 * about the original run is rewritten.
 */
export async function retryPipelineRun(
  ctx: { workspaceId: string; userId: string; ip?: string },
  runId: string,
  opts: { noCache?: boolean } = {},
): Promise<PipelineRunRow> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  const run = await loadRun(ctx.workspaceId, runId)
  if (run.status === 'queued' || run.status === 'building') {
    throw errors.conflict('run_active', 'Run is still in progress')
  }
  const project = await loadProject(ctx.workspaceId, run.projectId)
  // "without cache" is asked per build: a retry of one never inherits it
  const { noCache: _previous, ...commit } = (run.commit ?? {}) as CommitRef
  const retried = await enqueuePipelineRun(
    project,
    run.trigger,
    run.commit ? { ...commit, ...(opts.noCache ? { noCache: true as const } : {}) } : null,
    run.environment,
  )
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'project.run_retry',
    resourceType: 'project',
    resourceId: run.projectId,
    metadata: { fromRunId: runId, runId: retried.id, ...(opts.noCache ? { noCache: true } : {}) },
    ip: ctx.ip,
  })
  return retried
}
