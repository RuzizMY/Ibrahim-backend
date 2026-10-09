import { db } from '../../db/index.js'
import { workflows } from '../../db/schema/workflows.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { getMemberRole, requireMemberRole } from '../../plugins/auth.js'
import { loadCluster } from '../k8s/service.js'
import { loadNode } from '../infra/service.js'
import { loadSavedSearch } from '../saved-searches/service.js'
import { validateDag } from './compile.js'
import { unknownPools } from './pools.js'
import { syncWorkflowSchedule } from './scheduling.js'
import { loadSource } from '../data-sources/service.js'
import { SQL_SOURCE_TYPES } from '../data-sources/registry.js'
import { loadWorkflow, resolveStoredTrigger, uniqueSlug, validateTrigger, type WorkflowRow } from './service.js'
import { recordVersion } from './versions.js'
import type {
  CreateWorkflowInput,
  TaskSpec,
  WorkflowAction,
  WorkflowSource,
} from './schemas.js'

/**
 * Workflow creation and the write-time validation around it, lifted out of the
 * route so there is exactly one implementation (PLAN_9 N6).
 *
 * The assistant may propose a workflow; an approved proposal executes `createWorkflow`
 * below with the approver's identity. Every guard the UI path runs — DAG shape,
 * reference resolution, the admin role a table-writing task needs, dual control's
 * `tasksUpdatedBy` stamp — therefore runs for it too, because it is the same function.
 */

export interface ActorContext {
  workspaceId: string
  userId: string
  ip?: string
}

const QUERY_SOURCE_TYPES: Record<string, string[]> = {
  es: ['elasticsearch'],
  sql: SQL_SOURCE_TYPES,
  mongo: ['mongodb'],
  http: ['bearer'],
}

const ACTION_SOURCE_TYPES: Record<string, string[]> = {
  slack: ['slack'],
  email: ['email_smtp', 'resend'],
  telegram: ['telegram'],
  index: ['elasticsearch'],
  // TRACKER_SYNC §6.4 — the `tracker` action's connector must be a tracker
  tracker: ['jira', 'notion', 'clickup'],
}

export async function validateQueryRef(workspaceId: string, kind: string, sourceId: string): Promise<void> {
  const row = await loadSource(workspaceId, sourceId)
  const allowed = QUERY_SOURCE_TYPES[kind] ?? []
  if (!allowed.includes(row.type)) {
    throw errors.badRequest('wrong_source_type', `${kind} query requires a ${allowed.join(' or ')} source`)
  }
}

export async function validateActionRef(workspaceId: string, action: WorkflowAction): Promise<void> {
  if (!('sourceId' in action) || !action.sourceId) return
  const row = await loadSource(workspaceId, action.sourceId)
  const allowed = ACTION_SOURCE_TYPES[action.type] ?? []
  if (allowed.length > 0 && !allowed.includes(row.type)) {
    throw errors.badRequest('wrong_source_type', `${action.type} action requires a ${allowed.join(' or ')} source`)
  }
}


/** Structural DAG check on write — every issue at once, so the builder can list them. */
export function assertDag(tasks: TaskSpec[], selfWorkflowId?: string): void {
  const issues = validateDag(tasks, { selfWorkflowId })
  if (issues.length > 0) {
    throw errors.badRequest(
      'invalid_dag',
      issues.map((i: { taskId?: string; message: string }) => (i.taskId ? `${i.taskId}: ${i.message}` : i.message)).join('; '),
    )
  }
}

export async function validateRefs(
  workspaceId: string,
  source: WorkflowSource,
  action: WorkflowAction | null,
  tasks: TaskSpec[] | null,
  trigger?: { type: string; workflowId?: string },
): Promise<void> {
  if (source.type === 'datasource') await validateQueryRef(workspaceId, source.query.kind, source.sourceId)
  if (source.type === 'saved_search') await loadSavedSearch(workspaceId, source.savedSearchId)
  if (action) await validateActionRef(workspaceId, action)

  // W6: an upstream workflow that does not exist is a dependency that will never
  // fire — a save-time 404 beats a workflow that silently never runs
  if (trigger?.type === 'workflow' && trigger.workflowId) {
    await loadWorkflow(workspaceId, trigger.workflowId)
  }
  // W1: a task's references are checked exactly like the legacy fields' — the
  // graph must not be able to smuggle in a connector the workspace cannot use
  for (const task of tasks ?? []) {
    if (task.run.kind === 'query') await validateQueryRef(workspaceId, task.run.query.kind, task.run.sourceId)
    if (task.run.kind === 'saved-search') await loadSavedSearch(workspaceId, task.run.savedSearchId)
    if (task.run.kind === 'action') await validateActionRef(workspaceId, task.run.action)
    // W3: a sql_transform reads (and possibly writes) a SQL connection
    if (task.run.kind === 'sql_transform' || task.run.kind === 'sql_exec') {
      await validateQueryRef(workspaceId, 'sql', task.run.sourceId)
    }
  }

  // W4: a pool a task names must exist. Checked on write so a missing pool is a
  // save-time error in the builder rather than a task that stalls at 3am against
  // a pool nobody created.
  const missing = await unknownPools(
    workspaceId,
    (tasks ?? []).map((t) => t.pool).filter((p): p is string => Boolean(p)),
  )
  if (missing.length > 0) {
    throw errors.badRequest('unknown_pool', `no concurrency pool named ${missing.map((m) => `"${m}"`).join(', ')}`)
  }

  // W5: an executor target must resolve now, not at run time
  for (const task of tasks ?? []) {
    const ref = task.executor
    if (!ref) continue
    if (ref.kind === 'k8sJob') await loadCluster(workspaceId, ref.clusterId)
    if (ref.kind === 'node' && ref.nodeId) await loadNode(workspaceId, ref.nodeId)
  }

  // W6: the same rule for what a task WAITS on — a subworkflow or a sensor
  // pointed at a workflow that was deleted is a 3am stall, not a run-time detail
  for (const task of tasks ?? []) {
    if (task.run.kind === 'subworkflow') await loadWorkflow(workspaceId, task.run.workflowId)
    if (task.run.kind === 'sensor') {
      if (task.run.check.type === 'workflow') await loadWorkflow(workspaceId, task.run.check.workflowId)
      if (task.run.check.type === 'query') await validateQueryRef(workspaceId, task.run.check.query.kind, task.run.check.sourceId)
    }
  }
}

/**
 * WORKFLOW_DAG W3, open question 3 — "does sql_transform need its own connector
 * permissions model?" It does not: writing back to a source is a higher ROLE,
 * not a new axis. Reading stays editor; authoring a task that creates or appends
 * to a table in someone's database is admin.
 */
export async function assertMaterializePermission(
  req: { workspaceId?: string | null; auth: { userId: string } | null },
  tasks: TaskSpec[] | null,
): Promise<void> {
  const writes = (tasks ?? []).filter(
    (t) => t.run.kind === 'sql_exec' || (t.run.kind === 'sql_transform' && t.run.materialize.type === 'table'),
  )
  if (writes.length === 0) return
  const role = await getMemberRole(req.workspaceId!, req.auth!.userId)
  if (role !== 'admin' && role !== 'owner') {
    throw errors.forbidden(
      `Task "${writes[0]!.id}" writes to a data source — that needs the admin role`,
    )
  }
}


export interface CreateWorkflowOptions {
  /**
   * Created paused rather than active. Not part of the public create schema — the
   * HTTP API has no reason to offer it — but the assistant's `draftWorkflow`
   * (PLAN_9 N6) depends on it: a paused workflow is what makes a generated shell
   * inert instead of something that starts firing on a schedule nobody reviewed.
   */
  status?: 'active' | 'paused'
}

/** The one place a `workflows` row is created. */
export async function createWorkflow(
  ctx: ActorContext,
  input: CreateWorkflowInput,
  opts: CreateWorkflowOptions = {},
): Promise<WorkflowRow> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  validateTrigger(input.trigger)
  if (input.tasks) assertDag(input.tasks)
  await assertMaterializePermission({ workspaceId: ctx.workspaceId, auth: { userId: ctx.userId } }, input.tasks)
  await validateRefs(ctx.workspaceId, input.source, input.action, input.tasks, input.trigger)
  const { trigger, webhookTokenHash } = resolveStoredTrigger(input.trigger)
  const [row] = await db
    .insert(workflows)
    .values({
      workspaceId: ctx.workspaceId,
      slug: await uniqueSlug(ctx.workspaceId, input.name),
      name: input.name,
      description: input.description,
      trigger,
      webhookTokenHash,
      source: input.source,
      transform: input.transform,
      action: input.action,
      tasks: input.tasks,
      // W5 dual control: "a second admin" only means something against a first
      tasksUpdatedBy: input.tasks ? ctx.userId : null,
      maxParallelTasks: input.maxParallelTasks,
      maxActiveRuns: input.maxActiveRuns,
      graph: input.graph,
      concurrency: input.concurrency,
      retries: input.retries,
      backoffSeconds: input.backoffSeconds,
      dryRunDefault: input.dryRunDefault,
      catchup: input.catchup,
      expectedDurationMs: input.expectedDurationMs,
      gitSource: input.gitSource,
      createdBy: ctx.userId,
      ...(opts.status ? { status: opts.status } : {}),
    })
    .returning()
  if (!row) throw errors.internal('workflow insert failed')
  await syncWorkflowSchedule(row).catch(() => {}) // best-effort; reconcile repairs
  // W7 — v1 exists from the first save, so the history never starts halfway
  await recordVersion({ workflow: row, note: 'created', actorId: ctx.userId }).catch(() => null)
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'workflow.create',
    resourceType: 'workflow',
    resourceId: row.id,
    metadata: { name: row.name, trigger: (row.trigger as { type: string }).type },
    ip: ctx.ip,
  })
  return row
}
