import { createHash, randomBytes } from 'node:crypto'
import { CronExpressionParser } from 'cron-parser'
import { and, asc, eq, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { workflows, workflowRuns, workflowTaskRuns } from '../../db/schema/workflows.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import type { StoredTrigger, TaskSpec, TriggerInput, WorkflowAction, WorkflowSource } from './schemas.js'

export type WorkflowRow = typeof workflows.$inferSelect
export type WorkflowRunRow = typeof workflowRuns.$inferSelect
export type WorkflowTaskRunRow = typeof workflowTaskRuns.$inferSelect

export async function loadWorkflow(workspaceId: string, id: string): Promise<WorkflowRow> {
  const [row] = await db
    .select()
    .from(workflows)
    .where(and(eq(workflows.id, id), eq(workflows.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('workflow', id)
  return row
}

export async function loadRun(workspaceId: string, workflowId: string, runId: string): Promise<WorkflowRunRow> {
  const [row] = await db
    .select()
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.id, runId),
        eq(workflowRuns.workflowId, workflowId),
        eq(workflowRuns.workspaceId, workspaceId),
      ),
    )
    .limit(1)
  if (!row) throw errors.notFound('workflow run', runId)
  return row
}

/**
 * W0 — load a run by its id alone. The workspace scope is the security boundary
 * here; the workflow id is derived from the row rather than demanded from the
 * caller, because the workspace run feed links to runs, not to workflow+run.
 */
export async function loadRunByIdOnly(workspaceId: string, runId: string): Promise<WorkflowRunRow> {
  const [row] = await db
    .select()
    .from(workflowRuns)
    .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('workflow run', runId)
  return row
}

/** W1 — every task attempt of a run, oldest first (the DAG view's row source). */
export async function loadTaskRuns(workspaceId: string, runId: string): Promise<WorkflowTaskRunRow[]> {
  return db
    .select()
    .from(workflowTaskRuns)
    .where(and(eq(workflowTaskRuns.runId, runId), eq(workflowTaskRuns.workspaceId, workspaceId)))
    .orderBy(asc(workflowTaskRuns.createdAt), asc(workflowTaskRuns.attempt))
}

/** Validate schedule triggers up front (§8.2): cron syntax AND timezone. */
export function validateTrigger(trigger: TriggerInput): void {
  if (trigger.type !== 'schedule') return
  try {
    CronExpressionParser.parse(trigger.cron, { tz: trigger.timezone })
  } catch (err) {
    throw errors.badRequest('invalid_cron', `Invalid cron expression or timezone: ${(err as Error).message}`)
  }
}

export const WEBHOOK_TOKEN_PREFIX = 'whk_'
export const newWebhookToken = (): string => WEBHOOK_TOKEN_PREFIX + randomBytes(24).toString('base64url')
export const hashWebhookToken = (token: string): string => createHash('sha256').update(token).digest('hex')

/**
 * Client input never carries a token — resolve the stored trigger. An existing
 * webhook token survives PATCHes that keep the webhook type (external systems
 * hold it); switching away and back rotates it.
 */
export function resolveStoredTrigger(
  input: TriggerInput,
  existing?: StoredTrigger | null,
): { trigger: StoredTrigger; webhookTokenHash: string | null } {
  if (input.type !== 'webhook') return { trigger: input, webhookTokenHash: null }
  const token =
    existing && existing.type === 'webhook' && 'token' in existing && existing.token
      ? existing.token
      : newWebhookToken()
  return { trigger: { type: 'webhook', token }, webhookTokenHash: hashWebhookToken(token) }
}

const slugify = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'workflow'

/** Per-workspace unique slug (§3.1) — suffix on collision. */
export async function uniqueSlug(workspaceId: string, name: string, excludeId?: string): Promise<string> {
  const base = slugify(name)
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`
    const [hit] = await db
      .select({ id: workflows.id })
      .from(workflows)
      .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.slug, candidate)))
      .limit(1)
    if (!hit || hit.id === excludeId) return candidate
  }
  return `${base}-${randomBytes(3).toString('hex')}`
}

/**
 * §8.4 monthly partitions: pre-create current + next month so rows land in
 * their month partition (a DEFAULT partition catches anything else). Called
 * from the scheduler-leader reconcile.
 */
export async function ensureRunPartitions(now = new Date()): Promise<void> {
  for (const offset of [0, 1]) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + 1, 1))
    const suffix = `${from.getUTCFullYear()}_${String(from.getUTCMonth() + 1).padStart(2, '0')}`
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "workflow_runs_${suffix}" PARTITION OF "workflow_runs" ` +
          `FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
      ),
    )
  }
}

// §5.2 DELETE guard: a data source cannot be deleted while a workflow's source
// or action references it. Module-level so it registers exactly once per process.
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({
      id: workflows.id,
      name: workflows.name,
      source: workflows.source,
      action: workflows.action,
      tasks: workflows.tasks,
    })
    .from(workflows)
    .where(eq(workflows.workspaceId, workspaceId))
  return rows
    .filter((r) => {
      const source = r.source as WorkflowSource
      // `action` is nullable since W1 (a DAG carries its actions as tasks), so it
      // is checked defensively and the graph is checked too — otherwise deleting
      // a connector a DAG depends on would look free
      const action = r.action as WorkflowAction | null
      const tasks = (r.tasks ?? []) as TaskSpec[]
      const taskUses = tasks.some((t) => {
        const run = t.run
        if (run.kind === 'query' || run.kind === 'sql_transform' || run.kind === 'sql_exec') return run.sourceId === sourceId
        if (run.kind === 'action') return 'sourceId' in run.action && run.action.sourceId === sourceId
        return false
      })
      return (
        (source.type === 'datasource' && source.sourceId === sourceId) ||
        (action !== null && 'sourceId' in action && action.sourceId === sourceId) ||
        taskUses
      )
    })
    .map((r) => ({ type: 'workflow', id: r.id, name: r.name }))
})
