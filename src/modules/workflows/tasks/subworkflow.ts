import { and, eq } from 'drizzle-orm'
import { db } from '../../../db/index.js'
import { workflowRuns } from '../../../db/schema/workflows.js'
import { errors } from '../../../lib/errors.js'
import { createRedis } from '../../../redis.js'
import type { Redis } from 'ioredis'
import { cancelKey, enqueueWorkflowRun } from '../scheduling.js'
import { loadWorkflow, type WorkflowRunRow } from '../service.js'
import type { TaskContext, TaskResult } from './index.js'

/**
 * WORKFLOW_DAG W6 — a DAG calling a DAG.
 *
 * The child is a REAL run, not an inlined graph: it gets its own run row, its
 * own task rows, its own page and its own retry story. That costs a poll loop
 * here, and buys the thing that matters — a shared "load dimensions" workflow is
 * maintained once and observable on its own terms, instead of being copy-pasted
 * into nine parents where a fix has to be applied nine times.
 *
 * `parent_run_id` is what stitches the two back together, so a failure three
 * levels down is navigable from the top rather than being an orphan run that
 * happened at a suspiciously similar time.
 */

/** How deep the parent chain may go. A cycle is caught by ancestry, this catches depth. */
const MAX_SUBWORKFLOW_DEPTH = 5
const POLL_MS = 2000

// worker-side singleton, same pattern as the runner: the task runs in the worker
// process, which has no Fastify redis decoration to borrow
let taskRedis: Redis | null = null
function redis(): Redis {
  if (!taskRedis) taskRedis = createRedis('workflow-subworkflow')
  return taskRedis
}

export function closeSubworkflowTask(): void {
  taskRedis?.disconnect()
  taskRedis = null
}

export async function runSubworkflowTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'subworkflow') throw new Error('runSubworkflowTask called with a non-subworkflow task')

  const child = await loadWorkflow(ctx.workspaceId, spec.workflowId)
  if (child.status !== 'active') {
    throw errors.conflict('subworkflow_paused', `subworkflow "${child.name}" is paused`)
  }

  // ── recursion guards ────────────────────────────────────────────────────────
  // Depth alone is not enough: A → B → A terminates at depth 5 having run ten
  // workflows nobody asked for. The ancestor chain catches the cycle on the
  // first repeat, which is where an operator can still read the error.
  const ancestry = await ancestorWorkflowIds(ctx.runId)
  if (ancestry.includes(child.id) || child.id === ctx.workflow.id) {
    throw errors.badRequest(
      'subworkflow_cycle',
      `subworkflow "${child.name}" is already an ancestor of this run — that is a cycle, not a call`,
    )
  }
  if (ancestry.length >= MAX_SUBWORKFLOW_DEPTH) {
    throw errors.badRequest(
      'subworkflow_depth',
      `subworkflow nesting is ${ancestry.length} deep (max ${MAX_SUBWORKFLOW_DEPTH})`,
    )
  }

  if (ctx.dryRun) {
    // a dry run must not start a real child run — that is a side effect by any
    // definition, and the whole point of a dry run is that there are none
    ctx.log('system', `dry run: would trigger subworkflow "${child.name}"`)
    return {
      output: ctx.input,
      dryRunSkipped: true,
      preview: { subworkflow: child.name, workflowId: child.id, dryRun: true },
    }
  }

  const { runId: childRunId, status } = await enqueueWorkflowRun(redis(), child, {
    trigger: 'subworkflow',
    ctx: spec.input === 'passthrough' ? ctx.input : null,
    parentRunId: ctx.runId,
    parentTaskId: ctx.spec.id,
    // the child covers the same window as its caller — this is what makes a
    // backfill of the parent a backfill of everything it calls
    interval: spec.inheritInterval ? ctx.interval : null,
  })

  if (status === 'skipped') {
    throw errors.conflict(
      'subworkflow_skipped',
      `subworkflow "${child.name}" refused the run (its concurrency policy is "skip" and it is already at capacity)`,
    )
  }

  ctx.log('system', `subworkflow "${child.name}" started as run ${childRunId}`)

  const deadline = Date.now() + spec.timeoutSeconds * 1000
  for (;;) {
    if (ctx.signal.aborted) {
      // a canceled parent cancels its children — otherwise "cancel the run" would
      // leave work running that nobody is watching any more
      await requestCancel(childRunId)
      throw new Error(`canceled — subworkflow run ${childRunId} was canceled too`)
    }

    const run = await loadChildRun(ctx.workspaceId, childRunId)
    if (run && isTerminal(run.status)) {
      const preview = { subworkflow: child.name, workflowId: child.id, runId: childRunId, status: run.status }
      if (run.status === 'success') {
        ctx.log('system', `subworkflow "${child.name}" succeeded (${run.durationMs ?? 0}ms)`)
        return { output: run.output ?? null, preview }
      }
      if (run.status === 'skipped') {
        ctx.log('system', `subworkflow "${child.name}" was skipped by its concurrency policy`)
        return { output: ctx.input, dryRunSkipped: true, preview }
      }
      throw new Error(`subworkflow "${child.name}" run ${childRunId} ${run.status}: ${run.error ?? 'no error recorded'}`)
    }

    if (Date.now() >= deadline) {
      if (spec.cancelOnTimeout) await requestCancel(childRunId)
      throw new Error(
        `subworkflow "${child.name}" did not finish within ${spec.timeoutSeconds}s (run ${childRunId}${
          spec.cancelOnTimeout ? ', canceled' : ', left running'
        })`,
      )
    }
    await new Promise((res) => setTimeout(res, Math.min(POLL_MS, deadline - Date.now())))
  }
}

const isTerminal = (status: string): boolean =>
  ['success', 'error', 'skipped', 'canceled'].includes(status)

async function loadChildRun(workspaceId: string, runId: string): Promise<WorkflowRunRow | null> {
  const [row] = await db
    .select()
    .from(workflowRuns)
    .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.workspaceId, workspaceId)))
    .limit(1)
  return row ?? null
}

async function requestCancel(runId: string): Promise<void> {
  await redis().set(cancelKey(runId), '1', 'EX', 3600).catch(() => {})
}

/**
 * Walk `parent_run_id` up from a run. Bounded by the depth cap plus one so a
 * corrupted chain cannot spin here, and read as ids only — the caller wants to
 * know "have I seen this workflow above me", not the rows.
 */
export async function ancestorWorkflowIds(runId: string): Promise<string[]> {
  const out: string[] = []
  let current: string | null = runId
  for (let i = 0; i <= MAX_SUBWORKFLOW_DEPTH + 1 && current; i++) {
    const [row]: Array<{ workflowId: string; parentRunId: string | null }> = await db
      .select({ workflowId: workflowRuns.workflowId, parentRunId: workflowRuns.parentRunId })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, current))
      .limit(1)
    if (!row) break
    if (current !== runId) out.push(row.workflowId)
    current = row.parentRunId
  }
  return out
}
