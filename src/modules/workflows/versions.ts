import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { workflows, workflowVersions } from '../../db/schema/workflows.js'
import { errors } from '../../lib/errors.js'
import { compileWorkflow } from './compile.js'
import { definitionOf, toYaml } from './dsl.js'
import type { WorkflowDefinition } from './schemas.js'
import type { WorkflowRow } from './service.js'

/**
 * WORKFLOW_DAG W7 — definition history.
 *
 * Two questions this answers that a workflow row alone cannot: "what changed
 * between Tuesday and Thursday, when it started failing", and "what did THIS run
 * actually execute" — a run pins `workflow_version`, so editing the graph never
 * rewrites the history of what already ran.
 *
 * A version is only cut when the PROGRAM changes. Moving a box on the canvas,
 * renaming nothing and re-saving does not produce a version, because a history
 * where nine of ten entries are identical is a history nobody reads.
 */

export type WorkflowVersionRow = typeof workflowVersions.$inferSelect

export interface RecordVersionArgs {
  workflow: WorkflowRow
  note: string
  actorId: string | null
  /** skip the "did anything change" check — a rollback records even an identical body */
  force?: boolean
}

/**
 * Cut a version for the workflow's CURRENT state. Called after the row is
 * written, so the version always describes something that really exists — a
 * version recorded before the update could describe a save that then failed.
 */
export async function recordVersion(args: RecordVersionArgs): Promise<WorkflowVersionRow | null> {
  const { workflow, note, actorId } = args
  let definition: WorkflowDefinition
  let source: string
  try {
    const tasks = compileWorkflow(workflow)
    definition = definitionOf(workflow, tasks)
    source = toYaml(definition)
  } catch {
    // a row whose graph does not compile (hand-edited, or mid-migration) still
    // saves; it just has no version to show, which beats blocking the write
    return null
  }

  const [latest] = await db
    .select()
    .from(workflowVersions)
    .where(eq(workflowVersions.workflowId, workflow.id))
    .orderBy(desc(workflowVersions.version))
    .limit(1)

  if (!args.force && latest && latest.source === source) return latest

  const version = (latest?.version ?? 0) + 1
  const [row] = await db
    .insert(workflowVersions)
    .values({
      workspaceId: workflow.workspaceId,
      workflowId: workflow.id,
      version,
      definition,
      source,
      note,
      createdBy: actorId,
    })
    .returning()

  // the row's `version` is the pointer runs pin — it moves with the history
  await db
    .update(workflows)
    .set({ version })
    .where(eq(workflows.id, workflow.id))

  return row ?? null
}

export async function listVersions(
  workspaceId: string,
  workflowId: string,
  limit = 50,
): Promise<WorkflowVersionRow[]> {
  return db
    .select()
    .from(workflowVersions)
    .where(and(eq(workflowVersions.workspaceId, workspaceId), eq(workflowVersions.workflowId, workflowId)))
    .orderBy(desc(workflowVersions.version))
    .limit(limit)
}

export async function loadVersion(
  workspaceId: string,
  workflowId: string,
  version: number,
): Promise<WorkflowVersionRow> {
  const [row] = await db
    .select()
    .from(workflowVersions)
    .where(
      and(
        eq(workflowVersions.workspaceId, workspaceId),
        eq(workflowVersions.workflowId, workflowId),
        eq(workflowVersions.version, version),
      ),
    )
    .limit(1)
  if (!row) throw errors.notFound('workflow version', String(version))
  return row
}

/**
 * The patch that puts a workflow back on an old definition. Returned rather than
 * applied so the caller runs it through the same validation, permission and
 * audit path as any other save — a rollback must not be a back door that skips
 * the checks a normal edit passes.
 */
export function rollbackPatch(version: WorkflowVersionRow): Partial<typeof workflows.$inferInsert> {
  const definition = version.definition as WorkflowDefinition
  return {
    name: definition.name,
    description: definition.description,
    trigger: definition.trigger,
    tasks: definition.tasks,
    maxParallelTasks: definition.maxParallelTasks,
    maxActiveRuns: definition.maxActiveRuns,
    retries: definition.retries,
    backoffSeconds: definition.backoffSeconds,
    concurrency: definition.concurrency,
    catchup: definition.catchup,
    expectedDurationMs: definition.expectedDurationMs,
    dryRunDefault: definition.dryRunDefault,
  }
}
