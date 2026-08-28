import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { db } from '../../../db/index.js'
import { infraNodes } from '../../../db/schema/infra.js'
import { k8sClusters } from '../../../db/schema/k8s.js'
import { effectiveStatus } from '../../infra/service.js'
import { canonicalJson } from '../../infra/protocol.js'
import type { ExecutorRef, TaskSpec } from '../schemas.js'
import { SandboxError } from '../sandbox/index.js'
import { dockerAvailable, dockerExecutor } from './docker.js'
import { inlineExecutor } from './inline.js'
import { k8sJobExecutor } from './k8sjob.js'
import { nodeExecutor, type ExecutorApproval } from './node.js'
import { TaskTimeoutError, type Executor } from './types.js'

/**
 * WORKFLOW_DAG W5 — executor routing.
 *
 * One table keyed by `ExecutorRef.kind`. Adding an executor is an entry here and
 * a file; the scheduler is untouched, which was the whole point of extracting
 * `inline` behind this interface in W1.
 */

const REGISTRY: Record<ExecutorRef['kind'], Executor> = {
  inline: inlineExecutor,
  node: nodeExecutor,
  k8sJob: k8sJobExecutor,
  docker: dockerExecutor,
}

export const INLINE: ExecutorRef = { kind: 'inline' }

/**
 * A task's effective executor. `container` tasks have no inline implementation —
 * this process is not a container runtime — so they default to the local docker
 * daemon rather than failing with "inline cannot do that".
 */
export function resolveExecutorRef(spec: TaskSpec): ExecutorRef {
  if (spec.executor) return spec.executor
  if (spec.run.kind === 'container') return { kind: 'docker' }
  return INLINE
}

export function executorFor(ref: ExecutorRef): Executor {
  return REGISTRY[ref.kind] ?? inlineExecutor
}

/** Human-readable, for the run log and the task-run row. */
export function describeRef(ref: ExecutorRef): string {
  switch (ref.kind) {
    case 'inline':
      return 'inline'
    case 'node':
      return ref.nodeId ? `node ${ref.nodeId}` : `node roleTag=${ref.roleTag}`
    case 'k8sJob':
      return `k8sJob ${ref.namespace}`
    case 'docker':
      return `docker${ref.image ? ` ${ref.image}` : ''}`
  }
}

// ---- dual control (W5) ----------------------------------------------------------

/**
 * Which tasks in a graph actuate a real host. These are the ones dual control is
 * about: everything else runs in a sandbox, a container, or a pod that the
 * workspace could already create.
 */
export const nodeExecutorTasks = (tasks: TaskSpec[] | null): TaskSpec[] =>
  (tasks ?? []).filter((t) => resolveExecutorRef(t).kind === 'node')

/**
 * The approval is pinned to this. It covers what runs and where — so editing a
 * script body, adding a task, or repointing one at another role tag all revoke
 * the approval, while renaming the workflow or changing its schedule do not.
 */
export function tasksApprovalHash(tasks: TaskSpec[] | null): string {
  const material = nodeExecutorTasks(tasks).map((t) => ({ id: t.id, run: t.run, executor: resolveExecutorRef(t) }))
  return createHash('sha256').update(canonicalJson(material)).digest('hex')
}

export interface ApprovalState {
  required: boolean
  approved: boolean
  approval: ExecutorApproval | null
  /** set when an approval exists but no longer matches the graph */
  stale: boolean
  taskIds: string[]
}

export function approvalState(tasks: TaskSpec[] | null, stored: unknown): ApprovalState {
  const affected = nodeExecutorTasks(tasks)
  const approval = (stored ?? null) as ExecutorApproval | null
  if (affected.length === 0) {
    return { required: false, approved: true, approval, stale: false, taskIds: [] }
  }
  const hash = tasksApprovalHash(tasks)
  const matches = Boolean(approval && approval.tasksHash === hash)
  return {
    required: true,
    approved: matches,
    approval,
    stale: Boolean(approval) && !matches,
    taskIds: affected.map((t) => t.id),
  }
}

// ---- capability discovery (GET /workflows/executors) ------------------------------

export interface ExecutorCapability {
  kind: ExecutorRef['kind']
  available: boolean
  /** why it is unavailable, or what it needs */
  reason?: string
  /** targets the workspace can actually pick */
  targets?: Array<{ id: string; name: string; detail?: string }>
}

/**
 * What this workspace can target right now. The builder reads it so an operator
 * picks from real hosts and clusters instead of typing an id and finding out at
 * 3am that nothing carries the tag.
 */
export async function describeExecutors(workspaceId: string): Promise<ExecutorCapability[]> {
  const nodes = await db.select().from(infraNodes).where(eq(infraNodes.workspaceId, workspaceId))
  const online = nodes.filter((n) => n.agentTokenHash && effectiveStatus(n) !== 'offline')
  const roleTags = [...new Set(online.flatMap((n) => (Array.isArray(n.roleTags) ? (n.roleTags as string[]) : [])))]

  const clusters = await db
    .select()
    .from(k8sClusters)
    .where(and(eq(k8sClusters.workspaceId, workspaceId)))

  return [
    { kind: 'inline', available: true, reason: 'runs in the workflow worker' },
    {
      kind: 'node',
      available: online.length > 0,
      reason: online.length > 0 ? undefined : 'no enrolled agent is online',
      targets: [
        ...online.map((n) => ({ id: n.id, name: n.name, detail: 'node' })),
        ...roleTags.map((t) => ({ id: t, name: t, detail: 'roleTag' })),
      ],
    },
    {
      kind: 'k8sJob',
      available: clusters.length > 0,
      reason: clusters.length > 0 ? undefined : 'no cluster is registered',
      targets: clusters.map((c) => ({ id: c.id, name: c.name, detail: c.status })),
    },
    {
      kind: 'docker',
      available: await dockerAvailable(),
      reason: 'local docker daemon of the workflow worker',
    },
  ]
}

export { SandboxError, TaskTimeoutError }
export type { Executor, ExecutorApproval }
