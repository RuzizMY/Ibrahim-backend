import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflowRuns, workflows } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { replayRealtimeChannel } from '../../realtime/hub.js'
import { createRedis } from '../../redis.js'
import { loadRunLogs } from '../workflows/run-observe.js'
import {
  loadRunByIdOnly,
  loadTaskRuns,
  loadWorkflow,
  type WorkflowRow,
  type WorkflowRunRow,
} from '../workflows/service.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * WORKFLOW_DAG × PLAN_9 — the workflow RUN read tools
 * (`docs/AI_ASSISTANT_TOOLS.md` Tier 1).
 *
 * The `workflow` scope shipped able to list workflows and to propose new ones,
 * and unable to say why one failed — which is the only question anybody opens a
 * workflow drawer with. These three answer it, in the order an investigation
 * actually goes: which runs went wrong (`listWorkflowRuns`), which task inside a
 * run stopped it (`getWorkflowRun`), and what that task printed
 * (`getTaskRunLogs`).
 *
 * Every one reads through `workflows/service.ts` and `run-observe.ts`, so the
 * workspace scoping, the archive-then-stream log rule and the not-found are that
 * module's logic and not a second copy of it. A task run's `output` is
 * deliberately NOT returned: it is an arbitrary payload capped at 256KB that
 * would eat a whole turn's byte budget on one row, and W3 spills the large ones
 * to object storage anyway.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const RUN_STATUSES = ['queued', 'running', 'success', 'error', 'skipped', 'canceled'] as const

/**
 * A live run's log lives in its Redis resume stream; a finished run's lives in
 * the archived document. `loadRunLogs` reads both and needs a replay function —
 * one lazy connection per process, as everything outside a route does.
 */
let toolRedis: Redis | null = null
function workflowRedis(): Redis {
  if (!toolRedis) toolRedis = createRedis('assistant-workflows')
  return toolRedis
}

export function closeAssistantWorkflowTools(): void {
  toolRedis?.disconnect()
  toolRedis = null
}

/** Workflows are addressed by slug in the UI and by id in a scope. */
async function resolveWorkflow(ctx: ToolContext, ref: string): Promise<WorkflowRow> {
  const [bySlug] = await db
    .select()
    .from(workflows)
    .where(and(eq(workflows.slug, ref), eq(workflows.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (bySlug) return bySlug
  if (UUID_RE.test(ref)) return loadWorkflow(ctx.workspaceId, ref)
  throw errors.notFound('workflow', ref)
}

const runCitation = (run: { id: string }) => [
  { kind: 'document' as const, label: `workflow run ${run.id.slice(0, 8)}`, href: `/workflows/runs/${run.id}`, resourceId: run.id },
]

/** The compact run projection — six good fields, not the route's whole serializer. */
const runSummary = (run: WorkflowRunRow) => ({
  runId: run.id,
  workflowId: run.workflowId,
  status: run.status,
  trigger: run.trigger,
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
  durationMs: run.durationMs,
  slaBreached: run.slaBreached,
  error: run.error,
})

// ---- runs of a workflow ----------------------------------------------------------------------

const listWorkflowRunsInput = z.object({
  workflow: z.string().min(1).max(200).optional(),
  status: z.enum(RUN_STATUSES).optional(),
  limit: limitSchema,
})

const listWorkflowRuns: AssistantTool<z.infer<typeof listWorkflowRunsInput>> = {
  name: 'listWorkflowRuns',
  description:
    'List recent workflow runs, newest first — for one workflow when you name it, otherwise across the whole workspace. ' +
    'Use status "error" to find what has been failing. Each row carries the run id that getWorkflowRun takes.',
  risk: 'read',
  input: listWorkflowRunsInput,
  parameters: objectSchema({
    workflow: { type: 'string', description: 'workflow slug or id; omit for every workflow in the workspace' },
    status: { type: 'string', enum: [...RUN_STATUSES], description: 'only runs in this state' },
    limit: limitField('how many runs to return (default 20)'),
  }),
  async run(ctx, input) {
    const workflow = input.workflow ? await resolveWorkflow(ctx, input.workflow) : null
    const conds = [eq(workflowRuns.workspaceId, ctx.workspaceId)]
    if (workflow) conds.push(eq(workflowRuns.workflowId, workflow.id))
    if (input.status) conds.push(eq(workflowRuns.status, input.status))
    const rows = await db
      .select({ run: workflowRuns, workflowName: workflows.name, workflowSlug: workflows.slug })
      .from(workflowRuns)
      .leftJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
      .where(and(...conds))
      .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
      .limit(clampLimit(input.limit))
    return {
      items: rows.map((row) => ({
        ...runSummary(row.run),
        workflow: row.workflowName ?? null,
        workflowSlug: row.workflowSlug ?? null,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ runId: string }> }).items ?? []).slice(0, 5).flatMap((row) => runCitation({ id: row.runId })),
}

// ---- one run ---------------------------------------------------------------------------------

const getWorkflowRunInput = z.object({ runId: z.string().min(1).max(64) })

const getWorkflowRun: AssistantTool<z.infer<typeof getWorkflowRunInput>> = {
  name: 'getWorkflowRun',
  description:
    'One workflow run with every task attempt: which tasks succeeded, which failed and with what error, which were skipped because an upstream task failed, and how long each took. ' +
    'This is what says WHY a run failed — the failing task is the one with status "error", and the ones marked "upstream_failed" are consequences, not causes.',
  risk: 'read',
  input: getWorkflowRunInput,
  parameters: objectSchema({ runId: { type: 'string', description: 'run id from listWorkflowRuns' } }, ['runId']),
  async run(ctx, input) {
    const run = await loadRunByIdOnly(ctx.workspaceId, input.runId)
    const workflow = await loadWorkflow(ctx.workspaceId, run.workflowId)
    const tasks = await loadTaskRuns(ctx.workspaceId, run.id)
    return {
      ...runSummary(run),
      workflow: workflow.name,
      workflowSlug: workflow.slug,
      workflowVersion: run.workflowVersion,
      // W6 — the window of data this run was responsible for, which is what makes
      // "yesterday's run" mean something other than "the run that started yesterday"
      logicalInterval:
        run.logicalIntervalStart || run.logicalIntervalEnd
          ? { from: run.logicalIntervalStart, to: run.logicalIntervalEnd }
          : null,
      taskRuns: tasks.map((task) => ({
        taskId: task.taskId,
        // W4 fan-out — null unless the task was mapped
        mapIndex: task.mapIndex,
        attempt: task.attempt,
        status: task.status,
        durationMs: task.durationMs,
        // the payload itself is not returned: it is capped at 256KB and would
        // spend a whole turn's byte budget on one row
        error: task.error,
        executor: (task.executor as { type?: string } | null)?.type ?? null,
      })),
    }
  },
  cite: (_input, output) => runCitation({ id: (output as { runId: string }).runId }),
}

// ---- logs ------------------------------------------------------------------------------------

const getTaskRunLogsInput = z.object({
  runId: z.string().min(1).max(64),
  taskId: z.string().min(1).max(200).optional(),
  limit: limitSchema,
})

const getTaskRunLogs: AssistantTool<z.infer<typeof getTaskRunLogsInput>> = {
  name: 'getTaskRunLogs',
  description:
    'The log of a workflow run, or of one task inside it when you name the task. Returns the LAST lines, which is where a failure is. ' +
    'Use it after getWorkflowRun has told you which task failed.',
  risk: 'read',
  input: getTaskRunLogsInput,
  parameters: objectSchema(
    {
      runId: { type: 'string', description: 'run id from listWorkflowRuns' },
      taskId: { type: 'string', description: 'the task id from getWorkflowRun; omit for the whole run' },
      limit: limitField('how many log lines to return (default 20, newest kept)'),
    },
    ['runId'],
  ),
  async run(ctx, input) {
    const run = await loadRunByIdOnly(ctx.workspaceId, input.runId)
    const logs = await loadRunLogs(run, (channel, last) => replayRealtimeChannel(workflowRedis(), channel, last), {
      ...(input.taskId ? { taskId: input.taskId } : {}),
      limit: clampLimit(input.limit),
    })
    return {
      runId: run.id,
      taskId: input.taskId ?? null,
      status: run.status,
      // 'archive' for a finished run, 'stream' for a live one, 'none' when the run
      // produced no lines — which is an answer, not an error
      source: logs.source,
      truncated: logs.truncated,
      lines: logs.items.map((line) => ({ ts: line.ts, stream: line.stream, line: line.line, taskId: line.taskId ?? null })),
    }
  },
  cite: (_input, output) => runCitation({ id: (output as { runId: string }).runId }),
}

export const ASSISTANT_WORKFLOW_TOOLS: AssistantTool<never>[] = [
  listWorkflowRuns,
  getWorkflowRun,
  getTaskRunLogs,
] as unknown as AssistantTool<never>[]
