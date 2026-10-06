import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflowRuns, workflows } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { replayRealtimeChannel } from '../../realtime/hub.js'
import { createRedis } from '../../redis.js'
import { backfillProgress, listBackfills } from '../workflows/backfills.js'
import { compileWorkflow } from '../workflows/compile.js'
import { listPools, poolUsage } from '../workflows/pools.js'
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

// ---- the definition ----------------------------------------------------------------------------

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §7 — the DEFINITION, the pools and the backfills.
 *
 * The run tools above say which task failed. They cannot say what that task was meant to
 * do, what it waits on, or why a run that looks idle is in fact waiting for a slot — all
 * three are properties of the graph and of the workspace's pools, not of a run.
 *
 * A task's `run` block is returned as its KIND and the NAMES of its settings, never their
 * values. A script task's settings are the script; an http task's are its URL and headers;
 * a notify task's are a message template. The shape of the graph answers "what does this
 * do and in what order", and the values are where an inline token ends up.
 */

const getWorkflowInput = z.object({ workflow: z.string().min(1).max(200) })

/** A webhook trigger stores its token beside its type; everything else is schedule shape. */
function safeTrigger(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {}
  const { token: _token, ...rest } = raw as Record<string, unknown>
  return rest
}

const getWorkflow: AssistantTool<z.infer<typeof getWorkflowInput>> = {
  name: 'getWorkflow',
  description:
    'The definition of one workflow: its trigger, whether it is active or paused, its concurrency and retry settings, and every task in the graph — ' +
    'what kind of task it is, which tasks it waits on, its guard expression, its pool, where it runs, and its retry and timeout. ' +
    'Use it to explain what a workflow does, why a task was skipped (its "when" guard), why one is waiting (its pool or its upstream), ' +
    'and to find the task id that retryWorkflowTask needs. Task settings are listed by name only — scripts, URLs and templates are not returned.',
  risk: 'read',
  input: getWorkflowInput,
  parameters: objectSchema({ workflow: { type: 'string', description: 'workflow slug or id (from listWorkflows)' } }, ['workflow']),
  async run(ctx, input) {
    const row = await resolveWorkflow(ctx, input.workflow)
    // the SAME compile the engine runs, so a legacy source→transform→action row reads as
    // the three-task graph it executes as, not as three columns the model has to interpret
    const tasks = compileWorkflow(row)
    const approval = row.executorApproval as { approvedBy?: string; approvedAt?: string } | null
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      status: row.status,
      trigger: safeTrigger(row.trigger),
      maxParallelTasks: row.maxParallelTasks,
      maxActiveRuns: row.maxActiveRuns,
      retries: row.retries,
      backoffSeconds: row.backoffSeconds,
      dryRunDefault: row.dryRunDefault,
      catchup: row.catchup,
      // set only when the graph runs something on a host: an unapproved one does not start
      hostExecutionApproved: approval?.approvedAt ? { at: approval.approvedAt } : null,
      taskCount: tasks.length,
      tasks: tasks.map((task) => {
        const run = (task.run ?? {}) as Record<string, unknown>
        const { kind, ...settings } = run
        return {
          id: task.id,
          name: task.name,
          kind: typeof kind === 'string' ? kind : 'unknown',
          needs: task.needs,
          settings: Object.keys(settings),
          ...(task.when ? { when: task.when } : {}),
          onFailure: task.onFailure,
          ...(task.pool ? { pool: task.pool } : {}),
          ...(task.executor ? { executor: (task.executor as { kind?: string }).kind ?? 'custom' } : {}),
          ...(task.mapOver ? { fanOut: true } : {}),
          ...(task.retries !== undefined ? { retries: task.retries } : {}),
          ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
          ...(task.expectedDurationMs !== undefined ? { expectedDurationMs: task.expectedDurationMs } : {}),
        }
      }),
    }
  },
  cite: (_input, output) => {
    const wf = output as { id: string; name: string }
    return [{ kind: 'document' as const, label: wf.name, href: `/workflows/${wf.id}/edit`, resourceId: wf.id }]
  },
}

// ---- pools ------------------------------------------------------------------------------------

const listWorkflowPoolsInput = z.object({})

const listWorkflowPools: AssistantTool<z.infer<typeof listWorkflowPoolsInput>> = {
  name: 'listWorkflowPools',
  description:
    'The concurrency pools in this workspace: each pool\'s slot count and how many slots are held right now. ' +
    'A task that names a pool waits in "scheduled" until a slot frees, so a full pool is why a run looks stuck while nothing is failing. ' +
    'getWorkflow shows which pool each task uses.',
  risk: 'read',
  input: listWorkflowPoolsInput,
  parameters: objectSchema({}),
  async run(ctx) {
    const pools = await listPools(ctx.workspaceId)
    const redis = workflowRedis()
    const items = await Promise.all(
      pools.map(async (pool) => {
        // `null` when the lease store could not be read: a pool reported as empty when it
        // is in fact unknown would send the investigation somewhere else
        const inUse = await poolUsage(redis, ctx.workspaceId, pool.name).catch(() => null)
        return {
          id: pool.id,
          name: pool.name,
          slots: pool.slots,
          inUse,
          free: inUse === null ? null : Math.max(0, pool.slots - inUse),
          full: inUse === null ? null : inUse >= pool.slots,
          description: pool.description,
        }
      }),
    )
    const full = items.filter((pool) => pool.full).map((pool) => pool.name)
    return {
      total: items.length,
      items,
      ...(items.length === 0
        ? { note: 'No pools are defined. A task with no pool is limited only by its workflow\'s maxParallelTasks.' }
        : full.length > 0
          ? { note: `Full right now: ${full.join(', ')}. Tasks naming ${full.length === 1 ? 'it' : 'one of them'} wait until a slot is released.` }
          : {}),
    }
  },
  cite: () => [{ kind: 'document', label: 'Workflow pools', href: '/workflows?tab=pools' }],
}

// ---- backfills --------------------------------------------------------------------------------

const listWorkflowBackfillsInput = z.object({ workflow: z.string().min(1).max(200).optional(), limit: limitSchema })

/** Each backfill costs one count query for its progress, so a turn reads a handful, not fifty. */
const MAX_BACKFILLS = 10

const listWorkflowBackfills: AssistantTool<z.infer<typeof listWorkflowBackfillsInput>> = {
  name: 'listWorkflowBackfills',
  description:
    'Backfills — a workflow re-run over a range of past intervals — newest first, with the window each covers, how many of its runs are ' +
    'pending, running, succeeded and failed, and how many it releases at once. Use it for "is the backfill done", "which intervals failed" ' +
    'and to tell a slow backfill (throttled on purpose by maxParallel) from a stuck one.',
  risk: 'read',
  input: listWorkflowBackfillsInput,
  parameters: objectSchema({
    workflow: { type: 'string', description: 'workflow slug or id; omit for every workflow in the workspace' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_BACKFILLS, description: `how many backfills to return (default 5, at most ${MAX_BACKFILLS})` },
  }),
  async run(ctx, input) {
    const workflow = input.workflow ? await resolveWorkflow(ctx, input.workflow) : null
    const rows = await listBackfills(ctx.workspaceId, workflow?.id, Math.min(input.limit ?? 5, MAX_BACKFILLS))
    const items = await Promise.all(
      rows.map(async (row) => {
        const progress = await backfillProgress(row.id)
        return {
          id: row.id,
          workflowId: row.workflowId,
          status: row.status,
          from: row.fromTs,
          to: row.toTs,
          maxParallel: row.maxParallel,
          createdAt: row.createdAt,
          progress,
          // pending is "not released yet", which is the throttle working — not a failure
          settled: progress.success + progress.error + progress.skipped + progress.canceled,
        }
      }),
    )
    return {
      ...(workflow ? { workflow: { id: workflow.id, name: workflow.name } } : {}),
      total: items.length,
      items,
      ...(items.length === 0 ? { note: 'No backfills have been started. A scheduled run is not a backfill and is listed by listWorkflowRuns.' } : {}),
    }
  },
  cite: (_input, output) => {
    const wf = (output as { workflow?: { id: string; name: string } }).workflow
    return wf ? [{ kind: 'document' as const, label: `${wf.name} — backfills`, href: `/workflows/${wf.id}/edit`, resourceId: wf.id }] : []
  },
}

export const ASSISTANT_WORKFLOW_TOOLS: AssistantTool<never>[] = [
  listWorkflowRuns,
  getWorkflowRun,
  getTaskRunLogs,
  getWorkflow,
  listWorkflowPools,
  listWorkflowBackfills,
] as unknown as AssistantTool<never>[]
