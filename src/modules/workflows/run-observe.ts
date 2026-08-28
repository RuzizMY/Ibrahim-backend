import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflowRuns, workflowTaskRuns } from '../../db/schema/workflows.js'
import { esClient } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import type { TaskSpec } from './schemas.js'
import type { WorkflowRunRow, WorkflowTaskRunRow } from './service.js'

const log = pino({ name: 'workflow-observe', level: config.LOG_LEVEL })

/**
 * WORKFLOW_DAG W2 — run observability, and the manual intervention Airflow calls
 * `set_state`.
 *
 * Two sources of truth for logs, on purpose: while a run is live the Redis
 * resume stream has every line (bounded), and once it finishes the whole run —
 * steps, logs, output — is one archived document. Reading the archive first for
 * terminal runs means an old run's log is complete rather than whatever survived
 * the stream's max length.
 */

export interface RunLogLine {
  ts: string
  stream: 'stdout' | 'stderr' | 'system'
  line: string
  taskId?: string
}

export interface TaskLogs {
  items: RunLogLine[]
  /** where the lines came from — the UI says so, because the two can differ in length */
  source: 'archive' | 'stream' | 'none'
  truncated: boolean
}

const TERMINAL_RUN_STATUSES = ['success', 'error', 'skipped', 'canceled']

/** Pull the archived run document written by the runner (`outputRef` = index/_id). */
async function archivedLogs(outputRef: string | null): Promise<RunLogLine[] | null> {
  if (!outputRef) return null
  const slash = outputRef.indexOf('/')
  if (slash <= 0) return null
  try {
    const res = await esClient.get<{ logs?: RunLogLine[] }>({
      index: outputRef.slice(0, slash),
      id: outputRef.slice(slash + 1),
    })
    return res._source?.logs ?? null
  } catch (err) {
    log.warn({ err: (err as Error).message, outputRef }, 'archived run read failed')
    return null
  }
}

/** Everything still in the run's Redis resume stream, oldest first. */
async function streamedLogs(
  replay: (channel: string, lastEventId: string) => Promise<Array<{ type: string; data: string }>>,
  runId: string,
): Promise<RunLogLine[]> {
  const messages = await replay(`workflow-run:${runId}`, '0-0').catch(() => [])
  const lines: RunLogLine[] = []
  for (const msg of messages) {
    if (msg.type !== 'log') continue
    try {
      const parsed = JSON.parse(msg.data) as RunLogLine
      if (typeof parsed?.line === 'string') lines.push(parsed)
    } catch {
      // a malformed frame is not worth failing the whole log read
    }
  }
  return lines
}

export async function loadRunLogs(
  run: WorkflowRunRow,
  replay: (channel: string, lastEventId: string) => Promise<Array<{ type: string; data: string }>>,
  opts: { taskId?: string; limit: number },
): Promise<TaskLogs> {
  const terminal = TERMINAL_RUN_STATUSES.includes(run.status)
  let items: RunLogLine[] | null = terminal ? await archivedLogs(run.outputRef) : null
  let source: TaskLogs['source'] = items ? 'archive' : 'none'
  if (!items) {
    items = await streamedLogs(replay, run.id)
    source = items.length > 0 ? 'stream' : 'none'
  }
  const filtered = opts.taskId ? items.filter((l) => l.taskId === opts.taskId) : items
  const truncated = filtered.length > opts.limit
  return { items: truncated ? filtered.slice(-opts.limit) : filtered, source, truncated }
}

/** Duration history of one task across runs — "usually 40 s, today 9 min". */
export async function loadTaskHistory(
  workspaceId: string,
  workflowId: string,
  taskId: string,
  limit: number,
): Promise<Array<Pick<WorkflowTaskRunRow, 'id' | 'runId' | 'attempt' | 'status' | 'durationMs' | 'startedAt' | 'createdAt'>>> {
  return db
    .select({
      id: workflowTaskRuns.id,
      runId: workflowTaskRuns.runId,
      attempt: workflowTaskRuns.attempt,
      status: workflowTaskRuns.status,
      durationMs: workflowTaskRuns.durationMs,
      startedAt: workflowTaskRuns.startedAt,
      createdAt: workflowTaskRuns.createdAt,
    })
    .from(workflowTaskRuns)
    .where(
      and(
        eq(workflowTaskRuns.workspaceId, workspaceId),
        eq(workflowTaskRuns.workflowId, workflowId),
        eq(workflowTaskRuns.taskId, taskId),
      ),
    )
    .orderBy(desc(workflowTaskRuns.createdAt))
    .limit(limit)
}

export type ManualState = 'success' | 'skipped'

interface StepRecord {
  name: string
  status: string
  startedAt?: string
  finishedAt?: string
  error?: unknown
  preview?: Record<string, unknown>
  manualBy?: string
  [key: string]: unknown
}

/**
 * Mark a task success/skipped by hand (Airflow's `set_state`).
 *
 * It writes a NEW attempt row rather than editing history: the failed attempts
 * stay visible, and the override is attributed (`executor.kind = "manual"`). The
 * run's `steps` rollup and status are recomputed so the run reads as what it now
 * is — and the next retry reuses the override instead of re-running the task,
 * which is the entire point of marking it.
 *
 * Only allowed on a finished run: changing the state of a task the scheduler is
 * still holding would race the runner for the same row.
 */
export async function applyManualTaskState(args: {
  redis: Redis
  run: WorkflowRunRow
  tasks: TaskSpec[]
  taskId: string
  state: ManualState
  actorId: string
  note?: string
}): Promise<{ taskRun: WorkflowTaskRunRow; runStatus: string }> {
  const { redis, run, tasks, taskId, state, actorId } = args
  if (!TERMINAL_RUN_STATUSES.includes(run.status)) {
    throw errors.conflict('run_active', `Run is ${run.status} — cancel it before setting a task state by hand`)
  }
  if (!tasks.some((t) => t.id === taskId)) throw errors.badRequest('unknown_task', `workflow has no task "${taskId}"`)

  const prior = await db
    .select()
    .from(workflowTaskRuns)
    .where(and(eq(workflowTaskRuns.runId, run.id), eq(workflowTaskRuns.taskId, taskId)))
    .orderBy(desc(workflowTaskRuns.attempt))
    .limit(1)
  const last = prior[0]
  const now = new Date().toISOString()

  const [inserted] = await db
    .insert(workflowTaskRuns)
    .values({
      runId: run.id,
      workflowId: run.workflowId,
      workspaceId: run.workspaceId,
      taskId,
      attempt: (last?.attempt ?? 0) + 1,
      status: state,
      // the marker the retry seeder and the UI both read
      executor: { kind: 'manual', by: actorId, note: args.note ?? null },
      // keep whatever the last real attempt produced: marking success must not
      // silently hand downstream tasks a null they never had
      output: state === 'success' ? (last?.output ?? null) : null,
      // W3: a spilled output is inherited as a pointer, not re-read — the next
      // retry seeds from this row and must find the dataset the same way
      outputRef: state === 'success' ? (last?.outputRef ?? null) : null,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
    })
    .returning()
  if (!inserted) throw errors.internal('task state insert failed')

  // rollup + run status: with the override applied, a run whose only failure was
  // this task is no longer a failed run
  const steps = ((run.steps ?? []) as StepRecord[]).map((s) =>
    s.name === taskId ? { ...s, status: state, manualBy: actorId, finishedAt: now } : s,
  )
  const stillFailing = steps.some((s) => s.status === 'error' || s.status === 'upstream_failed')
  const runStatus = run.status === 'canceled' ? 'canceled' : stillFailing ? 'error' : 'success'
  await db
    .update(workflowRuns)
    .set({
      steps,
      status: runStatus as WorkflowRunRow['status'],
      error: stillFailing ? run.error : null,
    })
    .where(eq(workflowRuns.id, run.id))

  await publishRealtimeEvent(
    redis,
    `workflow-run:${run.id}`,
    { taskId, status: state, manual: true, by: actorId },
    'task',
  ).catch(() => {})

  return { taskRun: inserted, runStatus }
}
