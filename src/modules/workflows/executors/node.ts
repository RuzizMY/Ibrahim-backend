import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../../db/index.js'
import { infraNodes } from '../../../db/schema/infra.js'
import { createRedis } from '../../../redis.js'
import { awaitCommandResult, issueCommand } from '../../infra/command-service.js'
import { effectiveStatus } from '../../infra/service.js'
import type { ExecutorRef } from '../schemas.js'
import type { TaskContext, TaskResult } from '../tasks/index.js'
import { buildScriptProgram, parseScriptOutput } from './remote-script.js'
import type { Executor } from './types.js'

/**
 * WORKFLOW_DAG W5 — the Fleet Agents executor.
 *
 * A task runs on a real host through the signed command channel PLAN_2 already
 * built: same Ed25519 envelope, same per-node allowlist, same kill-switch, same
 * audit row. There is deliberately no second exec route — if `run-script` is not
 * allowed on a node, a workflow cannot run a script there either.
 *
 * **Dual control.** `run-script` is in DUAL_CONTROL_ACTIONS, so it needs a second
 * approver. Per-run approval would defeat the point of automation, so the
 * approval is on the GRAPH: an admin who is not the author approves the workflow
 * (`POST /workflows/:id/approve-executors`), the decision is pinned to a hash of
 * `tasks`, and the runner passes that approver on every command it issues. Edit a
 * script and the hash changes, which revokes the approval — the next run fails
 * closed with `approval_required` rather than executing unreviewed code.
 */

let executorRedis: import('ioredis').Redis | null = null
function redis(): import('ioredis').Redis {
  if (!executorRedis) executorRedis = createRedis('workflow-executor')
  return executorRedis
}

export function closeNodeExecutor(): void {
  executorRedis?.disconnect()
  executorRedis = null
}

export interface ExecutorApproval {
  approvedBy: string
  approvedAt: string
  tasksHash: string
}

/**
 * Pick the host. `nodeId` is exact; `roleTag` resolves like an Auto-Fix policy
 * target, and a mapped task spreads its instances round-robin across the matching
 * hosts — otherwise fan-out on a role tag would hammer whichever node sorted first.
 */
export async function resolveTargetNode(
  workspaceId: string,
  ref: Extract<ExecutorRef, { kind: 'node' }>,
  mapIndex: number | null,
): Promise<{ id: string; name: string }> {
  const rows = await db
    .select()
    .from(infraNodes)
    .where(
      ref.nodeId
        ? and(eq(infraNodes.workspaceId, workspaceId), eq(infraNodes.id, ref.nodeId))
        : eq(infraNodes.workspaceId, workspaceId),
    )
    .orderBy(desc(infraNodes.createdAt))

  const candidates = rows.filter((row) => {
    if (!row.agentTokenHash) return false // never enrolled — a command would only expire
    if (effectiveStatus(row) === 'offline') return false
    if (ref.nodeId) return row.id === ref.nodeId
    const tags = Array.isArray(row.roleTags) ? (row.roleTags as string[]) : []
    return tags.includes(ref.roleTag!)
  })

  if (candidates.length === 0) {
    throw new Error(
      ref.nodeId
        ? `node ${ref.nodeId} is not enrolled or is offline`
        : `no online enrolled node carries the role tag "${ref.roleTag}"`,
    )
  }
  const picked = candidates[(mapIndex ?? 0) % candidates.length]!
  return { id: picked.id, name: picked.name }
}

export const nodeExecutor: Executor = {
  kind: 'node',
  async run(ctx: TaskContext, ref: ExecutorRef): Promise<TaskResult> {
    if (ref.kind !== 'node') throw new Error('nodeExecutor got a non-node executor ref')
    if (ctx.spec.run.kind !== 'script') {
      throw new Error(
        `the node executor runs \`script\` tasks; "${ctx.spec.id}" is a ${ctx.spec.run.kind} task. ` +
          'Use the docker or k8sJob executor for containers, or inline for queries and actions.',
      )
    }

    const approval = ctx.workflow.executorApproval as ExecutorApproval | null
    const node = await resolveTargetNode(ctx.workspaceId, ref, ctx.mapIndex)
    const program = buildScriptProgram(ctx)
    ctx.log('system', `dispatching to node ${node.name} (${node.id}) as run-script`)

    // actor is the workflow, not a user: the kill-switch is meant to stop robots,
    // and an unattended run must be halted by it
    const issued = await issueCommand({
      redis: redis(),
      workspaceId: ctx.workspaceId,
      nodeId: node.id,
      action: 'run-script',
      params: { script: program.shell, shell: 'bash', ...(ref.cwd ? { cwd: ref.cwd } : {}) },
      actor: { type: 'rule', id: ctx.workflow.id },
      approvedBy: approval?.approvedBy ?? null,
      timeoutMs: ctx.timeoutMs,
    })

    const waitSeconds = Math.ceil(ctx.timeoutMs / 1000) + 15
    const result = await awaitCommandResult(issued.row.id, waitSeconds)
    const parsed = parseScriptOutput(result.stdout ?? '', { plainMarker: ctx.spec.run.source?.type === 'file' })
    for (const line of parsed.logLines.slice(0, 500)) ctx.log('stdout', line.slice(0, 8192))
    for (const line of (result.stderr ?? '').split('\n')) {
      if (line.trim().length > 0) ctx.log('stderr', line.slice(0, 8192))
    }

    if (result.status !== 'ok') {
      throw new Error(
        `node ${node.name}: command ${result.status}${result.exitCode !== null ? ` (exit ${result.exitCode})` : ''}` +
          (result.stderr ? `: ${result.stderr.slice(0, 500)}` : ''),
      )
    }
    return {
      output: parsed.hasOutput ? parsed.output : null,
      rowCount: ctx.rows.length,
      preview: { executor: 'node', nodeId: node.id, nodeName: node.name, commandId: issued.row.id },
    }
  },
}
