import type { Job } from 'bullmq'
import { and, asc, desc, eq, lt } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflowRuns, workflowTaskRuns } from '../../db/schema/workflows.js'
import { esClient } from '../../events/index.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { createRedis } from '../../redis.js'
import { notifyUser, publishRealtimeEvent } from '../../realtime/hub.js'
import { compileWorkflow, descendantsOf, leafTaskIds } from './compile.js'
import { asDataRef, materializeRef, readDataset, spillOutput, type DataRef } from './dataref.js'
import { approvalState, describeRef, executorFor, resolveExecutorRef } from './executors/index.js'
import { workflowInterval, type LogicalInterval } from './intervals.js'
import { acquireSlot, type PoolLease } from './pools.js'
import type { ExecutorRef } from './schemas.js'
import type { StoredTrigger, TaskSpec } from './schemas.js'
import {
  activeRunCount,
  admitRun,
  cancelKey,
  claimRunSlot,
  enqueueWorkflowRun,
  releaseRunSlot,
  type RunTrigger,
} from './scheduling.js'
import { SandboxError } from './sandbox/index.js'
import { isWaitingKind, type TaskContext, type TaskResult } from './tasks/index.js'
import { loadWorkflow, type WorkflowRow, type WorkflowRunRow } from './service.js'
import { evaluateWhen, WhenError } from './when.js'
import { workflows as workflowsTable } from '../../db/schema/workflows.js'
import { emitEvent } from '../../events/index.js'

const log = pino({ name: 'workflow-runner', level: config.LOG_LEVEL })

/**
 * WORKFLOW_DAG W1 — the DAG runner.
 *
 * There is one engine. `compile.ts` turns every workflow (legacy trio or stored
 * `tasks`) into a task graph, and this file schedules that graph: ready tasks run
 * concurrently up to `maxParallelTasks`, each task retries on its own, a failure
 * marks its descendants `upstream_failed` rather than re-running them, and a
 * false `when` marks a task `skipped` rather than failed.
 *
 * The linear pipeline is now the one-branch case of that, so the `steps` jsonb
 * keeps being written (as a rollup of the task runs, in graph order) and every
 * view built against it keeps working.
 *
 * Per-run isolation (NFR 7.3) is unchanged: the processor never throws — any
 * failure ends in the run row, not the worker.
 */

// worker-side singleton — the worker process has no Fastify app/redis decoration
let runnerRedis: Redis | null = null
function redis(): Redis {
  if (!runnerRedis) runnerRedis = createRedis('workflow-runner')
  return runnerRedis
}

export function closeWorkflowRunner(): void {
  runnerRedis?.disconnect()
  runnerRedis = null
}

export type TaskStatus =
  | 'pending'
  /** W4 — admitted by the scheduler, waiting for a pool slot */
  | 'scheduled'
  | 'running'
  | 'success'
  | 'error'
  | 'skipped'
  | 'upstream_failed'
  | 'canceled'

const TERMINAL: TaskStatus[] = ['success', 'error', 'skipped', 'upstream_failed', 'canceled']
const isTerminal = (s: TaskStatus): boolean => TERMINAL.includes(s)

interface StepRecord {
  /** TaskSpec.id — `source` | `transform` | `action` for a compiled legacy workflow */
  name: string
  status: TaskStatus
  startedAt: string
  finishedAt: string
  inputSummary?: { rowCount: number }
  error?: { message: string; stack?: string }
  /** rendered action preview — dry-run or delivery detail */
  preview?: Record<string, unknown>
  attempts?: number
  reusedFromRunId?: string
  /** W4 — mapped-task rollup: how much of the batch made it */
  instances?: { total: number; success: number; failed: number; skipped: number }
  /** W5 — where it ran, when that was not inline */
  executor?: string
}

interface RunLogLine {
  ts: string
  stream: 'stdout' | 'stderr' | 'system'
  line: string
  /** which task emitted it — W2 slices the run log per task on this */
  taskId?: string
}

const MAX_LOG_LINES = 1000

class RunLogger {
  readonly lines: RunLogLine[] = []
  constructor(
    private readonly r: Redis,
    private readonly runId: string,
  ) {}

  log(stream: RunLogLine['stream'], line: string, taskId?: string): void {
    const entry: RunLogLine = { ts: new Date().toISOString(), stream, line, ...(taskId ? { taskId } : {}) }
    if (this.lines.length < MAX_LOG_LINES) this.lines.push(entry)
    // fire-and-forget: log streaming must never fail the run (NFR 7.3)
    void publishRealtimeEvent(this.r, `workflow-run:${this.runId}`, entry, 'log').catch(() => {})
  }

  status(payload: Record<string, unknown>): void {
    void publishRealtimeEvent(this.r, `workflow-run:${this.runId}`, payload, 'status').catch(() => {})
  }

  /** per-task transitions — the run page colours its DAG from these */
  task(payload: Record<string, unknown>): void {
    void publishRealtimeEvent(this.r, `workflow-run:${this.runId}`, payload, 'task').catch(() => {})
  }
}

const nowIso = (): string => new Date().toISOString()

const errShape = (err: unknown): { message: string; stack?: string } => {
  if (err instanceof SandboxError) return { message: err.message, stack: err.stack2 }
  const e = err as Error
  return { message: e.message || String(err), stack: e.stack?.split('\n').slice(0, 10).join('\n') }
}

/**
 * WORKFLOW_DAG W3 — decide where a finished task's output lives.
 *
 * A task that streamed its own dataset (`data.write`, `sql_transform`) already
 * has the ref and is left alone. Anything else is measured: under the inline cap
 * it stays jsonb, over it spills to object storage and downstream tasks receive
 * the ref envelope instead of the array.
 *
 * Spilling must never fail the task that produced the data — a storage outage
 * degrades to the W1 truncation behaviour, said out loud in the run log.
 */
async function persistTaskOutput(
  workflow: WorkflowRow,
  runId: string,
  spec: TaskSpec,
  attempt: number,
  result: TaskResult,
  logger: RunLogger,
  mapIndex: number | null = null,
): Promise<{ inline: unknown; ref: DataRef | null; value: unknown }> {
  if (result.outputRef) return { inline: result.output, ref: result.outputRef, value: result.output }

  const origin = {
    workspaceId: workflow.workspaceId,
    workflowId: workflow.id,
    runId,
    taskId: spec.id,
    attempt,
    mapIndex,
  }
  try {
    const spilled = await spillOutput(origin, result.output)
    if (spilled.spilled && spilled.ref) {
      logger.log(
        'system',
        `task "${spec.id}" output spilled to ${spilled.ref.uri} (${spilled.ref.rows} rows, ${spilled.ref.bytes} bytes)`,
        spec.id,
      )
    } else if (spilled.degraded) {
      logger.log(
        'stderr',
        `task "${spec.id}" output is over ${config.WORKFLOW_MAX_OUTPUT_BYTES} bytes and object storage is not configured — the stored copy is truncated`,
        spec.id,
      )
    }
    return { inline: spilled.inline, ref: spilled.ref, value: spilled.value }
  } catch (err) {
    logger.log('stderr', `task "${spec.id}" output spill failed: ${errShape(err).message}`, spec.id)
    const capped = capOutput(result.output)
    return { inline: capped.value, ref: null, value: result.output }
  }
}

/** §8.1: output truncated to 256KB — oversize payloads keep a flagged preview. */
function capOutput(output: unknown): { value: unknown; truncated: boolean } {
  if (output === undefined || output === null) return { value: null, truncated: false }
  const json = JSON.stringify(output)
  if (json === undefined) return { value: null, truncated: false }
  if (Buffer.byteLength(json, 'utf8') <= config.WORKFLOW_MAX_OUTPUT_BYTES) return { value: output, truncated: false }
  return { value: { __truncated: true, preview: json.slice(0, config.WORKFLOW_MAX_OUTPUT_BYTES) }, truncated: true }
}

async function updateRun(runId: string, patch: Partial<typeof workflowRuns.$inferInsert>): Promise<void> {
  await db.update(workflowRuns).set(patch).where(eq(workflowRuns.id, runId))
}

/** Archive the finished run to the event store; returns the doc pointer (§8.3). */
async function archiveRun(
  workflow: WorkflowRow,
  runId: string,
  status: string,
  steps: StepRecord[],
  logs: RunLogLine[],
  output: unknown,
  durationMs: number | null,
): Promise<string | null> {
  try {
    const res = await esClient.index({
      index: 'ibrahim-workflow-runs',
      op_type: 'create',
      document: {
        '@timestamp': nowIso(),
        workspaceId: workflow.workspaceId,
        kind: 'workflow.run',
        resourceType: 'workflow',
        resourceId: workflow.id,
        runId,
        workflowName: workflow.name,
        status,
        durationMs,
        steps,
        logs,
        // string field — a jsonb-shaped `output` would explode/conflict the ES
        // dynamic mapping across runs (object vs scalar); the run row keeps the
        // structured value
        outputJson: JSON.stringify(output ?? null),
      },
    })
    return `ibrahim-workflow-runs/${res._id}`
  } catch (err) {
    log.warn({ err: (err as Error).message, runId }, 'run archive drop: es unreachable')
    return null
  }
}

export async function processWorkflowRun(job: Pick<Job<QueuePayloads['workflow-runs']>, 'data'>): Promise<void> {
  const data = job.data
  try {
    await executeRun(data)
  } catch (err) {
    // NFR 7.3 backstop — a run must never crash the worker or poison the queue
    log.error({ err: (err as Error).message, workflowId: data.workflowId, runId: data.runId }, 'run pipeline escaped')
    if (data.runId) {
      await updateRun(data.runId, { status: 'error', error: (err as Error).message, finishedAt: nowIso() }).catch(
        () => {},
      )
    }
  }
}

// ── task state ───────────────────────────────────────────────────────────────

interface TaskState {
  spec: TaskSpec
  status: TaskStatus
  /**
   * The value downstream tasks see. In-memory while it fits; a `{__dataref}`
   * envelope once W3 spilled it, which is what keeps a 50 M-row output from
   * being a JS array in the first place.
   */
  output: unknown
  /** W3 — set when this task's output lives in object storage */
  outputRef?: DataRef | null
  attempts: number
  error: { message: string; stack?: string } | null
  preview?: Record<string, unknown>
  rowCount?: number
  startedAt?: string
  finishedAt?: string
  /** dry run skipped delivery — descendants must still run, so this reads as success */
  dryRunSkipped?: boolean
  reusedFromRunId?: string
  /** W4 — per-instance rollup when the task is mapped (`mapOver`) */
  instances?: { total: number; success: number; failed: number; skipped: number }
}

/** W4 — one mapped instance's outcome; the task's own state is the rollup of these. */
interface InstanceOutcome {
  mapIndex: number | null
  status: TaskStatus
  output: unknown
  outputRef: DataRef | null
  error: { message: string; stack?: string } | null
  preview?: Record<string, unknown>
  rowCount?: number
  attempts: number
  dryRunSkipped?: boolean
}

const DEFAULT_TASK_TIMEOUT_MS = 60_000
const SCRIPT_TASK_TIMEOUT_MS = 30_000
/** an in-run retry sleep must not hold a worker slot indefinitely */
const MAX_RETRY_SLEEP_MS = 300_000

function taskTimeout(spec: TaskSpec): number {
  if (spec.timeoutMs) return spec.timeoutMs
  return spec.run.kind === 'script' ? SCRIPT_TASK_TIMEOUT_MS : DEFAULT_TASK_TIMEOUT_MS
}

async function executeRun(data: QueuePayloads['workflow-runs']): Promise<void> {
  const r = redis()
  let workflow: WorkflowRow
  try {
    workflow = await loadWorkflow(data.meta.workspaceId, data.workflowId)
  } catch {
    // deleted since scheduling — orphaned scheduler jobs are removed by reconcile
    if (data.runId) await updateRun(data.runId, { status: 'error', error: 'workflow deleted', finishedAt: nowIso() })
    return
  }

  const dryRun = data.dryRun === true
  const trigger = (data.trigger as RunTrigger) ?? 'manual'

  // scheduler-produced jobs carry no runId — admit here (concurrency §8.1)
  let runId = data.runId
  if (!runId) {
    if (workflow.status !== 'active') return // paused between tick and claim
    const admitted = await admitRun(r, workflow, { trigger, dryRun })
    if (admitted.status === 'skipped') return
    runId = admitted.runId
    // W6 catchup: a schedule that was paused (or a worker that was down) left a
    // hole. Repairing it through a BACKFILL rather than a burst of enqueues is
    // what stops "turn the workflow back on" from meaning "run 400 jobs at once".
    if (!dryRun && workflow.catchup) await catchUp(r, workflow, runId).catch(() => {})
  } else {
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1)
    const existing = run as WorkflowRunRow | undefined
    if (!existing || existing.status === 'canceled') return // canceled while queued
    // API-admitted runs re-check `skip` at claim time — an earlier run may have
    // started between enqueue and now
    const policy = (workflow.concurrency as { policy?: string } | null)?.policy ?? 'allow'
    if (!dryRun && policy === 'skip' && (await activeRunCount(r, workflow.id)) >= (workflow.maxActiveRuns ?? 1)) {
      await updateRun(runId, {
        status: 'skipped',
        error: 'concurrency policy "skip": a run is already active',
        finishedAt: nowIso(),
      })
      return
    }
  }

  const policy = (workflow.concurrency as { policy?: string } | null)?.policy ?? 'allow'

  // W6 — the window of data this run is responsible for. Written at admission
  // (by the trigger, a backfill or a parent run), read back here so every path
  // agrees on it rather than re-deriving "now" and disagreeing on a retry.
  const interval = await loadRunInterval(runId)

  // compile before taking the lock: an invalid graph is a run error, not a hang
  let tasks: TaskSpec[]
  try {
    tasks = compileWorkflow(workflow)
  } catch (err) {
    await updateRun(runId, { status: 'error', error: errShape(err).message, finishedAt: nowIso(), startedAt: nowIso() })
    return
  }

  /**
   * W5 dual control. A graph with a task that runs on a Fleet Agents host issues
   * `run-script`, an RCE-grade action — so it fails CLOSED here unless a second
   * admin approved this exact graph. The check is on the compiled tasks and the
   * hash covers what runs and where, so editing a script revokes the approval.
   */
  const approval = approvalState(tasks, workflow.executorApproval)
  if (!approval.approved) {
    await updateRun(runId, {
      status: 'error',
      startedAt: nowIso(),
      finishedAt: nowIso(),
      error: approval.stale
        ? `tasks ${approval.taskIds.join(', ')} run on a Fleet Agents host and the graph changed since it was approved — re-approve the workflow`
        : `tasks ${approval.taskIds.join(', ')} run on a Fleet Agents host, which needs a second admin's approval before the workflow can run`,
    })
    return
  }

  const lockTtlMs = tasks.reduce((sum, t) => sum + taskTimeout(t), 0) + 120_000

  // `queue` policy: wait for the active run by bouncing the job with a delay
  let holdsLock = false
  if (!dryRun && policy !== 'allow') {
    const acquired = await claimRunSlot(r, workflow.id, runId, workflow.maxActiveRuns ?? 1, lockTtlMs)
    if (!acquired) {
      if (policy === 'queue') {
        await getQueue('workflow-runs').add('workflow-run', { ...data, runId }, { delay: 5000 })
        return
      }
      await updateRun(runId, {
        status: 'skipped',
        error: 'concurrency policy "skip": a run is already active',
        finishedAt: nowIso(),
      })
      return
    }
    holdsLock = true
  }

  const logger = new RunLogger(r, runId)
  const startedAt = nowIso()
  const startedMs = Date.now()

  const states = new Map<string, TaskState>(
    tasks.map((spec) => [spec.id, { spec, status: 'pending', output: null, attempts: 0, error: null }]),
  )

  // ── cancel watcher: one poll for the whole run, aborting every running task ──
  let canceled = false
  const aborters = new Set<AbortController>()
  const cancelPoll = setInterval(() => {
    void r
      .exists(cancelKey(runId))
      .then((hit) => {
        if (hit !== 1 || canceled) return
        canceled = true
        for (const a of aborters) a.abort()
      })
      .catch(() => {})
  }, 500)

  const finish = async (status: 'success' | 'error' | 'canceled', output: unknown, error: string | null) => {
    const durationMs = Date.now() - startedMs
    const capped = capOutput(output)
    if (capped.truncated) logger.log('system', `output truncated to ${config.WORKFLOW_MAX_OUTPUT_BYTES} bytes`)
    const steps = rollupSteps(tasks, states)
    // W6 SLA — "late" is a separate fact from "failed": a run that produced the
    // right answer four hours after it was needed is still a problem, and one
    // that failed fast is not an SLA breach. Both are recorded, neither implies
    // the other.
    const slaBreached = checkSla(workflow, tasks, states, durationMs, status, logger)
    const outputRef = await archiveRun(workflow, runId, status, steps, logger.lines, capped.value, durationMs)
    await updateRun(runId, {
      status,
      startedAt,
      finishedAt: nowIso(),
      durationMs,
      steps,
      output: capped.value,
      outputRef,
      error,
      slaBreached,
    })
    logger.status({ runId, status, durationMs, slaBreached })
    if (slaBreached) {
      emitEvent({
        workspaceId: workflow.workspaceId,
        kind: 'workflow.sla_breached',
        resourceType: 'workflow',
        resourceId: workflow.id,
        payload: {
          runId,
          workflowName: workflow.name,
          durationMs,
          expectedDurationMs: workflow.expectedDurationMs,
          status,
        },
      })
    }
    // W6 cross-workflow dependency: whoever subscribed to this workflow runs now,
    // carrying this run's interval — no sensor, no poll, no guessed cadence.
    if (!dryRun) {
      await triggerDependentWorkflows(r, workflow, runId, status, interval, logger).catch((err) =>
        log.warn({ err: (err as Error).message, runId }, 'dependent workflow fan-out failed'),
      )
    }
    if (status === 'error' && workflow.createdBy) {
      await notifyUser(r, workflow.createdBy, {
        kind: 'workflow.run_failed',
        workflowId: workflow.id,
        workflowName: workflow.name,
        runId,
        error,
      }).catch(() => {})
    }
  }

  try {
    await updateRun(runId, { status: 'running', startedAt })
    logger.status({ runId, status: 'running' })
    const attempt = data.attempt ?? 0
    logger.log('system', `run started (trigger: ${dryRun ? 'dry_run' : trigger}${attempt > 0 ? `, retry ${attempt}` : ''})`)
    logger.log('system', `graph: ${tasks.length} task${tasks.length === 1 ? '' : 's'}, up to ${workflow.maxParallelTasks} in parallel`)

    // ── retry seeding: reuse the successful upstream outputs of a prior run ──
    if (data.retryOfRunId) {
      await seedFromPriorRun({
        priorRunId: data.retryOfRunId,
        fromTaskId: data.fromTaskId ?? null,
        workflow,
        runId,
        tasks,
        states,
        logger,
      })
    }

    const failFast = { hit: false }
    const inflight = new Map<string, Promise<void>>()

    /**
     * W6 — `maxParallelTasks` bounds WORK, not WAITING. A sensor sitting on a
     * poke loop for six hours, or a subworkflow waiting on a child run, consumes
     * no CPU and no connector capacity; counting them against the parallelism
     * would mean a graph with four sensors could not run anything at all under
     * the default bound of four.
     */
    const workingCount = (): number =>
      [...inflight.keys()].filter((id) => !isWaitingKind(states.get(id)!.spec.run.kind)).length

    for (;;) {
      resolvePropagation(states, canceled || failFast.hit)

      if (canceled) break

      const ready = [...states.values()].filter(
        (st) => st.status === 'pending' && st.spec.needs.every((n) => isTerminal(states.get(n)?.status ?? 'success')),
      )

      for (const st of ready) {
        if (!isWaitingKind(st.spec.run.kind) && workingCount() >= workflow.maxParallelTasks) continue
        // `when` is evaluated at dispatch time, against the outputs that exist now
        if (st.spec.when) {
          let pass: boolean
          try {
            pass = evaluateWhen(
              st.spec.when,
              whenScope(workflow, runId, startedAt, trigger, dryRun, data.ctx, states, interval),
            )
          } catch (err) {
            const message =
              err instanceof WhenError ? `invalid when expression: ${err.message}` : errShape(err).message
            st.status = 'error'
            st.error = { message }
            st.startedAt = nowIso()
            st.finishedAt = st.startedAt
            logger.log('stderr', message, st.spec.id)
            await writeTaskRun(workflow, runId, st, 1)
            logger.task({ taskId: st.spec.id, status: 'error', error: message })
            continue
          }
          if (!pass) {
            st.status = 'skipped'
            st.startedAt = nowIso()
            st.finishedAt = st.startedAt
            logger.log('system', `task "${st.spec.id}" skipped: when "${st.spec.when}" is false`, st.spec.id)
            await writeTaskRun(workflow, runId, st, 0)
            logger.task({ taskId: st.spec.id, status: 'skipped' })
            continue
          }
        }

        st.status = 'running'
        logger.task({ taskId: st.spec.id, status: 'running' })
        const promise = runTaskWithRetries({
          state: st,
          workflow,
          runId,
          runStartedAt: startedAt,
          trigger: dryRun ? 'dry_run' : trigger,
          dryRun,
          payload: data.ctx ?? null,
          interval,
          states,
          logger,
          aborters,
          isCanceled: () => canceled,
          failFast,
        })
          .catch((err) => {
            // defensive: runTaskWithRetries already funnels failures into state
            st.status = 'error'
            st.error = errShape(err)
          })
          .finally(() => {
            inflight.delete(st.spec.id)
          })
        inflight.set(st.spec.id, promise)
      }

      if (inflight.size === 0) {
        const stillPending = [...states.values()].some((st) => !isTerminal(st.status))
        if (!stillPending) break
        // nothing running and nothing ready: propagation above will settle the
        // remainder on the next pass, and cannot loop forever (the DAG is acyclic)
        const before = [...states.values()].filter((st) => isTerminal(st.status)).length
        resolvePropagation(states, canceled || failFast.hit)
        const after = [...states.values()].filter((st) => isTerminal(st.status)).length
        if (after === before) {
          for (const st of states.values()) if (!isTerminal(st.status)) st.status = 'upstream_failed'
          break
        }
        continue
      }

      await Promise.race([...inflight.values()])
    }

    await Promise.allSettled([...inflight.values()])
    resolvePropagation(states, canceled || failFast.hit)

    // any task left pending because the run was canceled is recorded as such
    for (const st of states.values()) {
      if (isTerminal(st.status)) continue
      st.status = 'canceled'
      st.startedAt ??= nowIso()
      st.finishedAt = nowIso()
      await writeTaskRun(workflow, runId, st, 0)
    }

    if (canceled) {
      return await finish('canceled', runOutput(tasks, states), 'canceled')
    }

    const failed = [...states.values()].find((st) => st.status === 'error')
    if (failed) {
      return await finish(
        'error',
        runOutput(tasks, states),
        `task "${failed.spec.id}" failed: ${failed.error?.message ?? 'unknown error'}`,
      )
    }
    const blocked = [...states.values()].find((st) => st.status === 'upstream_failed')
    if (blocked) {
      return await finish('error', runOutput(tasks, states), `task "${blocked.spec.id}" was blocked by an upstream failure`)
    }

    await finish('success', runOutput(tasks, states), null)
  } finally {
    clearInterval(cancelPoll)
    // W4: the slot is this run's own entry, so releasing it can never take
    // another run's slot with it — which the single-key lock could
    if (holdsLock) await releaseRunSlot(r, workflow.id, runId)
    await r.del(cancelKey(runId)).catch(() => {})
  }
}

/**
 * Settle everything whose fate is decided by its upstreams:
 *  - an upstream failure blocks descendants as `upstream_failed` — they are NOT
 *    errors of their own, which is what makes a retry able to skip them
 *  - `onFailure: "continue"` lets descendants run past a failed upstream
 *  - a skipped upstream propagates the skip (Airflow's all_success rule), except
 *    for a dry-run action, which skipped only its delivery
 */
function resolvePropagation(states: Map<string, TaskState>, aborting: boolean): void {
  for (;;) {
    let changed = false
    for (const st of states.values()) {
      if (st.status !== 'pending') continue
      const needs = st.spec.needs.map((id) => states.get(id)).filter((s): s is TaskState => Boolean(s))
      if (needs.some((n) => !isTerminal(n.status))) continue

      const blocking = needs.filter(
        (n) =>
          (n.status === 'error' || n.status === 'upstream_failed' || n.status === 'canceled') &&
          n.spec.onFailure !== 'continue',
      )
      if (blocking.length > 0) {
        st.status = 'upstream_failed'
        st.startedAt ??= nowIso()
        st.finishedAt = nowIso()
        changed = true
        continue
      }
      const skipped = needs.filter((n) => n.status === 'skipped' && !n.dryRunSkipped)
      if (skipped.length > 0) {
        st.status = 'skipped'
        st.startedAt ??= nowIso()
        st.finishedAt = nowIso()
        changed = true
        continue
      }
      if (aborting) {
        st.status = 'canceled'
        st.startedAt ??= nowIso()
        st.finishedAt = nowIso()
        changed = true
      }
    }
    if (!changed) return
  }
}

interface RunTaskArgs {
  state: TaskState
  workflow: WorkflowRow
  runId: string
  runStartedAt: string
  trigger: string
  dryRun: boolean
  payload: unknown
  /** W6 — the run's logical interval, handed to every task */
  interval: LogicalInterval | null
  states: Map<string, TaskState>
  logger: RunLogger
  aborters: Set<AbortController>
  isCanceled: () => boolean
  failFast: { hit: boolean }
}

/**
 * WORKFLOW_DAG W4 — a task node in the graph is one instance, or N.
 *
 * An unmapped task behaves exactly as it did in W1: one attempt loop, one state.
 * A `mapOver` task expands into N instances that run with their OWN concurrency
 * bound, each with its own retries, its own pool slot and its own task-run rows,
 * and the task's state becomes the rollup — which is what makes
 * "process yesterday's 200 partitions, 8 at a time, retry the 3 that failed"
 * a policy rather than 200 workflows.
 */
async function runTaskWithRetries(args: RunTaskArgs): Promise<void> {
  const { state, workflow, logger } = args
  const spec = state.spec
  state.startedAt = nowIso()

  if (!spec.mapOver) {
    const outcome = await runInstance(args, null, null)
    applyOutcome(state, outcome)
    return
  }

  let items: unknown[]
  try {
    items = await resolveMapItems(spec, args.states, logger)
  } catch (err) {
    state.status = 'error'
    state.error = errShape(err)
    state.finishedAt = nowIso()
    logger.log('stderr', `mapOver: ${state.error.message}`, spec.id)
    logger.task({ taskId: spec.id, status: 'error', error: state.error.message })
    return
  }

  if (items.length === 0) {
    // nothing to fan out over is not a failure — it is an empty batch, and the
    // descendants should see an empty array rather than an upstream_failed cone
    state.status = 'success'
    state.output = []
    state.rowCount = 0
    state.instances = { total: 0, success: 0, failed: 0, skipped: 0 }
    state.finishedAt = nowIso()
    logger.log('system', `task "${spec.id}" mapped over 0 items — nothing to run`, spec.id)
    await writeTaskRun(workflow, args.runId, state, 0)
    logger.task({ taskId: spec.id, status: 'success', instances: state.instances })
    return
  }

  const limit = Math.max(1, spec.mapOver.maxConcurrent ?? workflow.maxParallelTasks)
  logger.log('system', `task "${spec.id}" fans out over ${items.length} items, ${limit} at a time`, spec.id)

  const outcomes: InstanceOutcome[] = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++
      if (index >= items.length) return
      if (args.isCanceled()) {
        outcomes[index] = {
          mapIndex: index,
          status: 'canceled',
          output: null,
          outputRef: null,
          error: { message: 'run canceled' },
          attempts: 0,
        }
        continue
      }
      outcomes[index] = await runInstance(args, index, items[index])
    }
  })
  await Promise.all(workers)

  const settled = outcomes.filter(Boolean)
  const failed = settled.filter((o) => o.status === 'error' || o.status === 'canceled').length
  const succeeded = settled.filter((o) => o.status === 'success').length
  const skipped = settled.filter((o) => o.status === 'skipped').length
  state.instances = { total: items.length, success: succeeded, failed, skipped }
  state.output = settled.map((o) => o.output)
  state.outputRef = null
  state.rowCount = settled.reduce((sum, o) => sum + (o.rowCount ?? 0), 0)
  state.attempts = Math.max(1, ...settled.map((o) => o.attempts))
  state.finishedAt = nowIso()

  // blast radius: `tolerate` says how much of the batch may fail before the TASK
  // has failed. Absent, any failure fails it — the W1 rule, unchanged.
  const failedPercent = items.length === 0 ? 0 : (failed / items.length) * 100
  const allowed = spec.tolerate?.maxFailedPercent ?? 0
  if (failed > 0 && failedPercent <= allowed) {
    state.status = 'success'
    state.error = null
    logger.log(
      'system',
      `task "${spec.id}": ${succeeded}/${items.length} ok, ${failed} failed (${failedPercent.toFixed(1)}% ≤ tolerated ${allowed}%)`,
      spec.id,
    )
  } else if (failed > 0) {
    state.status = 'error'
    state.error = {
      message: `${failed}/${items.length} mapped instances failed (${failedPercent.toFixed(1)}% > tolerated ${allowed}%): ${
        settled.find((o) => o.error)?.error?.message ?? 'unknown error'
      }`,
    }
    if (spec.onFailure === 'fail-fast') {
      args.failFast.hit = true
      logger.log('system', `fail-fast: task "${spec.id}" aborts the run`, spec.id)
      for (const a of args.aborters) a.abort()
    }
  } else {
    state.status = 'success'
    state.error = null
    logger.log('system', `task "${spec.id}": ${succeeded}/${items.length} instances ok`, spec.id)
  }
  logger.task({
    taskId: spec.id,
    status: state.status,
    instances: state.instances,
    ...(state.error ? { error: state.error.message } : {}),
  })
}

/** Copy a single (unmapped) instance's outcome onto the task state. */
function applyOutcome(state: TaskState, outcome: InstanceOutcome): void {
  state.status = outcome.status
  state.output = outcome.output
  state.outputRef = outcome.outputRef
  state.error = outcome.error
  state.preview = outcome.preview
  state.rowCount = outcome.rowCount
  state.attempts = outcome.attempts
  state.dryRunSkipped = outcome.dryRunSkipped
  state.finishedAt = nowIso()
}

/**
 * The items a mapped task fans out over: an upstream array, or the rows of an
 * upstream DataRef (W3) — which is what makes "map over the 40 M rows I just
 * spilled" work without materializing them in the scheduler.
 */
async function resolveMapItems(
  spec: TaskSpec,
  states: Map<string, TaskState>,
  logger: RunLogger,
): Promise<unknown[]> {
  const from = spec.mapOver!.from ?? (spec.needs.length === 1 ? spec.needs[0] : undefined)
  if (!from) {
    throw new Error('mapOver.from is required when a task has zero or several upstream tasks')
  }
  const upstream = states.get(from)
  if (!upstream) throw new Error(`mapOver.from references unknown task "${from}"`)

  let value: unknown = upstream.output
  for (const segment of (spec.mapOver!.path ?? '').split('.').filter(Boolean)) {
    value = (value as Record<string, unknown> | null)?.[segment]
  }

  const maxItems = spec.mapOver!.maxItems
  const ref = asDataRef(value) ?? (spec.mapOver!.path ? null : upstream.outputRef)
  if (ref) {
    const page = await readDataset(ref, { limit: maxItems })
    if (page.truncated) {
      logger.log('stderr', `mapOver capped at ${maxItems} items — the dataset has more`, spec.id)
    }
    return page.rows
  }
  if (!Array.isArray(value)) {
    throw new Error(
      `mapOver expects "${from}"${spec.mapOver!.path ? `.${spec.mapOver!.path}` : ''} to be an array or a dataset, got ${
        value === null || value === undefined ? 'null' : typeof value
      }`,
    )
  }
  if (value.length > maxItems) {
    logger.log('stderr', `mapOver capped at ${maxItems} of ${value.length} items`, spec.id)
    return value.slice(0, maxItems)
  }
  return value
}

/**
 * One instance: pool admission, then the attempt loop. Everything here used to be
 * the body of `runTaskWithRetries`; W4 gave it a `mapIndex` and a pool slot, W5
 * gave it an executor other than "this process".
 */
async function runInstance(args: RunTaskArgs, mapIndex: number | null, item: unknown): Promise<InstanceOutcome> {
  const { state, workflow, runId, logger } = args
  const spec = state.spec
  const retries = spec.retries ?? workflow.retries ?? 0
  const backoffSeconds = spec.retryBackoffSeconds ?? workflow.backoffSeconds ?? 0
  const ref: ExecutorRef = resolveExecutorRef(spec)
  const executor = executorFor(ref)

  const { rows, inputs, input, inputRefs } = taskInputs(spec, args.states)
  const outcome: InstanceOutcome = {
    mapIndex,
    status: 'running',
    output: null,
    outputRef: null,
    error: null,
    attempts: 0,
  }

  /**
   * W6 — a sensor takes its pool slot PER POKE, not for the whole wait. Holding
   * a warehouse connection for the six hours you spend asking whether a file
   * arrived is precisely the thing a pool exists to prevent, so the sensor gets a
   * `withPoolSlot` bracket instead of the long-held lease below.
   */
  const perPokePool = spec.run.kind === 'sensor' && spec.pool ? spec.pool : null
  const withPoolSlot = perPokePool
    ? async <T,>(fn: () => Promise<T>): Promise<T> => {
        const slot = await acquireSlot({
          redis: redis(),
          workspaceId: workflow.workspaceId,
          name: perPokePool,
          isCanceled: args.isCanceled,
        })
        if (!slot) throw new Error(`canceled while waiting for a slot in pool "${perPokePool}"`)
        try {
          return await fn()
        } finally {
          await slot.release()
        }
      }
    : undefined

  // ── W4 pool admission: hold `scheduled` until a slot frees ──
  let lease: PoolLease | null = null
  if (spec.pool && !perPokePool) {
    const label = mapIndex === null ? `"${spec.id}"` : `"${spec.id}"[${mapIndex}]`
    const placeholder = await insertTaskRun(workflow, runId, spec, 1, nowIso(), inputRefs, {
      mapIndex,
      status: 'scheduled',
      executor: ref,
    })
    logger.task({ taskId: spec.id, status: 'scheduled', mapIndex, pool: spec.pool })
    try {
      lease = await acquireSlot({
        redis: redis(),
        workspaceId: workflow.workspaceId,
        name: spec.pool,
        isCanceled: args.isCanceled,
        onWait: (slots) => logger.log('system', `task ${label} waiting for a slot in pool "${spec.pool}" (${slots})`, spec.id),
      })
    } catch (err) {
      // an unknown pool is a configuration error, not a queue wait
      await completeTaskRun(placeholder, nowIso(), {
        status: 'error',
        error: errShape(err).message,
        durationMs: 0,
      })
      outcome.status = 'error'
      outcome.error = errShape(err)
      logger.log('stderr', `task ${label}: ${outcome.error.message}`, spec.id)
      return outcome
    }
    await completeTaskRun(placeholder, nowIso(), { status: 'canceled', durationMs: 0, silent: true })
    if (!lease) {
      outcome.status = 'canceled'
      outcome.error = { message: 'canceled while waiting for a pool slot' }
      return outcome
    }
  }

  try {
    return await runAttempts({
      args,
      spec,
      ref,
      executor,
      mapIndex,
      item,
      rows,
      inputs,
      input,
      inputRefs,
      retries,
      backoffSeconds,
      outcome,
      withPoolSlot,
    })
  } finally {
    await lease?.release()
  }
}

interface AttemptArgs {
  args: RunTaskArgs
  spec: TaskSpec
  ref: ExecutorRef
  executor: { run: (ctx: TaskContext, ref: ExecutorRef) => Promise<TaskResult> }
  mapIndex: number | null
  item: unknown
  rows: unknown[]
  inputs: Record<string, unknown>
  input: unknown
  inputRefs: Record<string, DataRef>
  retries: number
  backoffSeconds: number
  outcome: InstanceOutcome
  /** W6 — sensors only: take the pool slot around each poke rather than holding it */
  withPoolSlot?: <T>(fn: () => Promise<T>) => Promise<T>
}

async function runAttempts(a: AttemptArgs): Promise<InstanceOutcome> {
  const { args, spec, ref, executor, mapIndex, item, rows, inputs, input, inputRefs, retries, backoffSeconds, outcome } = a
  const { workflow, runId, logger } = args
  const label = mapIndex === null ? `"${spec.id}"` : `"${spec.id}"[${mapIndex}]`

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    outcome.attempts = attempt
    if (args.isCanceled()) break

    const abort = new AbortController()
    args.aborters.add(abort)
    const startedAt = nowIso()
    const startedMs = Date.now()
    const taskRunId = await insertTaskRun(workflow, runId, spec, attempt, startedAt, inputRefs, {
      mapIndex,
      executor: ref,
    })

    const ctx: TaskContext = {
      workspaceId: workflow.workspaceId,
      workflow,
      runId,
      spec,
      attempt,
      mapIndex,
      item,
      dryRun: args.dryRun,
      inputs,
      inputRefs,
      rows,
      input,
      trigger: args.trigger,
      runStartedAt: args.runStartedAt,
      interval: args.interval,
      payload: args.payload,
      timeoutMs: taskTimeout(spec),
      log: (stream, line) => logger.log(stream, line, spec.id),
      signal: abort.signal,
      withPoolSlot: a.withPoolSlot,
    }

    try {
      const result: TaskResult = await executor.run(ctx, ref)
      // W3: over the inline cap the payload goes to object storage before the
      // row is written, and the value handed downstream becomes the ref
      const persisted = await persistTaskOutput(workflow, runId, spec, attempt, result, logger, mapIndex)
      outcome.output = persisted.value
      outcome.outputRef = persisted.ref
      outcome.preview = result.preview
      outcome.rowCount = result.rowCount
      outcome.dryRunSkipped = result.dryRunSkipped
      // W6: two shapes of "skipped" reach here and they are NOT the same. A dry
      // run skipped a side effect and descendants must still run (pass-through);
      // a sensor that timed out soft means the branch does not apply, and the
      // skip propagates like a false `when`.
      outcome.status = result.skipped || result.dryRunSkipped ? 'skipped' : 'success'
      outcome.error = null
      await completeTaskRun(taskRunId, startedAt, {
        status: outcome.status,
        output: persisted.inline,
        outputRef: persisted.ref,
        durationMs: Date.now() - startedMs,
      })
      logger.task({
        taskId: spec.id,
        status: outcome.status,
        attempt,
        mapIndex,
        durationMs: Date.now() - startedMs,
      })
      return outcome
    } catch (err) {
      const shape = errShape(err)
      const wasCanceled =
        args.isCanceled() || (err instanceof SandboxError && err.kind === 'canceled') || abort.signal.aborted
      outcome.error = shape
      if (wasCanceled) {
        outcome.status = 'canceled'
        await completeTaskRun(taskRunId, startedAt, {
          status: 'canceled',
          error: shape.message,
          durationMs: Date.now() - startedMs,
        })
        logger.log('stderr', `task ${label} canceled`, spec.id)
        logger.task({ taskId: spec.id, status: 'canceled', attempt, mapIndex })
        return outcome
      }
      const willRetry = attempt <= retries
      await completeTaskRun(taskRunId, startedAt, {
        status: 'error',
        error: shape.message,
        durationMs: Date.now() - startedMs,
      })
      logger.log('stderr', `task ${label} failed (attempt ${attempt}/${retries + 1}): ${shape.message}`, spec.id)
      logger.task({
        taskId: spec.id,
        status: willRetry ? 'running' : 'error',
        attempt,
        mapIndex,
        error: shape.message,
      })
      if (!willRetry) {
        outcome.status = 'error'
        // fail-fast on an unmapped task aborts the run here; a mapped task decides
        // after the whole batch settles, because `tolerate` may forgive this one
        if (spec.onFailure === 'fail-fast' && mapIndex === null) {
          args.failFast.hit = true
          logger.log('system', `fail-fast: task "${spec.id}" aborts the run`, spec.id)
          for (const a of args.aborters) a.abort()
        }
        return outcome
      }
      const delayMs = Math.min(backoffSeconds * 1000, MAX_RETRY_SLEEP_MS)
      if (delayMs > 0) {
        logger.log('system', `retrying task ${label} in ${Math.round(delayMs / 1000)}s`, spec.id)
        await sleepUnlessCanceled(delayMs, args.isCanceled)
      }
    } finally {
      args.aborters.delete(abort)
    }
  }

  if (outcome.status === 'running') outcome.status = 'canceled'
  return outcome
}

async function sleepUnlessCanceled(ms: number, isCanceled: () => boolean): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (isCanceled()) return
    await new Promise((res) => setTimeout(res, Math.min(500, deadline - Date.now())))
  }
}

/**
 * What a task receives. One upstream ⇒ its output verbatim (this is what keeps a
 * compiled legacy workflow byte-identical); several ⇒ the outputs keyed by task
 * id, with `rows` the concatenation of the array-shaped ones.
 */
function taskInputs(
  spec: TaskSpec,
  states: Map<string, TaskState>,
): { rows: unknown[]; inputs: Record<string, unknown>; input: unknown; inputRefs: Record<string, DataRef> } {
  const inputs: Record<string, unknown> = {}
  const inputRefs: Record<string, DataRef> = {}
  for (const need of spec.needs) {
    const upstream = states.get(need)
    inputs[need] = upstream?.output ?? null
    // W3: a spilled upstream is a ref on both channels — `inputs` so `when` and
    // templates still see something addressable, `inputRefs` so a script can
    // stream it without materializing it
    const ref = upstream?.outputRef ?? asDataRef(upstream?.output)
    if (ref) inputRefs[need] = ref
  }

  const values = spec.needs.map((need) => inputs[need])
  const rows = values.flatMap((v) => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]))
  const input = spec.needs.length === 1 ? values[0] : spec.needs.length === 0 ? null : inputs
  return { rows, inputs, input, inputRefs }
}

/** Scope for `when`: `run.*`, `workflow.*`, `ctx.*` (trigger payload) and `tasks.<id>` outputs. */
function whenScope(
  workflow: WorkflowRow,
  runId: string,
  startedAt: string,
  trigger: string,
  dryRun: boolean,
  payload: unknown,
  states: Map<string, TaskState>,
  interval: LogicalInterval | null,
): Record<string, unknown> {
  const tasks: Record<string, unknown> = {}
  for (const [id, st] of states) tasks[id] = st.output
  return {
    // W6 — the interval is on `run` so a guard can read it:
    // `run.interval.start >= "2026-01-01"` is a legal `when` expression
    run: { id: runId, trigger: dryRun ? 'dry_run' : trigger, startedAt, interval },
    workflow: { id: workflow.id, name: workflow.name, slug: workflow.slug },
    ctx: payload,
    tasks,
  }
}

// ── W6: logical time, catchup, SLA and cross-workflow dependency ──────────────

/** Read back the interval admission wrote, so every path agrees on one window. */
async function loadRunInterval(runId: string): Promise<LogicalInterval | null> {
  const [row] = await db
    .select({
      start: workflowRuns.logicalIntervalStart,
      end: workflowRuns.logicalIntervalEnd,
    })
    .from(workflowRuns)
    .where(eq(workflowRuns.id, runId))
    .limit(1)
  if (!row?.start || !row.end) return null
  return { start: row.start, end: row.end }
}

/**
 * Catchup. The gap is measured from the newest interval this workflow has
 * already covered to the one the current tick is running — everything in between
 * is a missed window, and it is repaired through a backfill so the repair is
 * throttled, visible and cancellable rather than a burst of enqueues.
 */
async function catchUp(r: Redis, workflow: WorkflowRow, currentRunId: string): Promise<void> {
  const current = await loadRunInterval(currentRunId)
  if (!current) return

  const [last] = await db
    .select({ end: workflowRuns.logicalIntervalEnd })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.workflowId, workflow.id),
        eq(workflowRuns.workspaceId, workflow.workspaceId),
        lt(workflowRuns.logicalIntervalEnd, current.end),
      ),
    )
    .orderBy(desc(workflowRuns.logicalIntervalEnd))
    .limit(1)

  // no history at all is not a gap: catchup on a brand new workflow would mean
  // "run every interval since the epoch", which nobody means by turning it on
  if (!last?.end || last.end >= current.start) return

  const { createBackfill } = await import('./backfills.js')
  const created = await createBackfill(
    r,
    workflow,
    {
      from: last.end,
      to: current.start,
      maxParallel: workflow.maxActiveRuns ?? 1,
      newestFirst: false,
      skipExisting: true,
      dryRun: false,
    },
    workflow.createdBy,
  ).catch(() => null)

  if (created) {
    log.info(
      { workflowId: workflow.id, backfillId: created.backfill.id, runs: created.plan.intervals.length },
      'catchup backfill created',
    )
  }
}

/**
 * SLA. Distinct from a timeout on purpose: a timeout KILLS the work, an SLA only
 * records that it was late. The run-level flag is what the `workflow` alert
 * condition counts, which is how a breach reaches notifications and Auto-Fix
 * without a second alerting engine.
 */
function checkSla(
  workflow: WorkflowRow,
  tasks: TaskSpec[],
  states: Map<string, TaskState>,
  durationMs: number,
  status: string,
  logger: RunLogger,
): boolean {
  let breached = false

  for (const spec of tasks) {
    if (!spec.expectedDurationMs) continue
    const st = states.get(spec.id)
    if (!st?.startedAt || !st.finishedAt || st.status !== 'success') continue
    const taskMs = new Date(st.finishedAt).getTime() - new Date(st.startedAt).getTime()
    if (taskMs > spec.expectedDurationMs) {
      breached = true
      logger.log(
        'stderr',
        `SLA: task "${spec.id}" took ${Math.round(taskMs / 1000)}s, expected under ${Math.round(spec.expectedDurationMs / 1000)}s`,
        spec.id,
      )
    }
  }

  // a canceled run was not "late", it was stopped — flagging it would make the
  // breach count meaningless the first time anyone cancels a long job
  if (status !== 'canceled' && workflow.expectedDurationMs && durationMs > workflow.expectedDurationMs) {
    breached = true
    logger.log(
      'stderr',
      `SLA: run took ${Math.round(durationMs / 1000)}s, expected under ${Math.round(workflow.expectedDurationMs / 1000)}s`,
    )
  }
  return breached
}

/**
 * Cross-workflow dependency (Airflow's ExternalTaskSensor, inverted). Workflows
 * whose trigger names this one fire the moment it settles, inheriting its logical
 * interval — so "build the report once the ETL for that day succeeded" is exact
 * during a backfill, where a time-based sensor would match the wrong day.
 */
async function triggerDependentWorkflows(
  r: Redis,
  upstream: WorkflowRow,
  runId: string,
  status: 'success' | 'error' | 'canceled',
  interval: LogicalInterval | null,
  logger: RunLogger,
): Promise<void> {
  const rows = await db
    .select()
    .from(workflowsTable)
    .where(and(eq(workflowsTable.workspaceId, upstream.workspaceId), eq(workflowsTable.status, 'active')))

  for (const row of rows) {
    const trigger = row.trigger as StoredTrigger
    if (trigger.type !== 'workflow' || trigger.workflowId !== upstream.id) continue
    if (row.id === upstream.id) continue // a workflow triggering itself is a loop, not a dependency
    const wants =
      trigger.on === 'any' ||
      (trigger.on === 'success' && status === 'success') ||
      (trigger.on === 'failure' && status === 'error')
    if (!wants) continue

    const enqueued = await enqueueWorkflowRun(r, row, {
      trigger: 'workflow',
      interval,
      ctx: {
        upstreamWorkflowId: upstream.id,
        upstreamWorkflowName: upstream.name,
        upstreamRunId: runId,
        status,
        interval,
      },
    }).catch((err) => {
      log.warn({ err: (err as Error).message, workflowId: row.id }, 'dependent workflow enqueue failed')
      return null
    })
    if (enqueued) {
      logger.log('system', `triggered dependent workflow "${row.name}" (run ${enqueued.runId})`)
    }
  }
}

/** The run's output: the leaf task's, or a map when the graph has several leaves. */
function runOutput(tasks: TaskSpec[], states: Map<string, TaskState>): unknown {
  const leaves = leafTaskIds(tasks)
  if (leaves.length === 1) return states.get(leaves[0]!)?.output ?? null
  const out: Record<string, unknown> = {}
  for (const id of leaves) out[id] = states.get(id)?.output ?? null
  return out
}

/** `steps` stays the run's public shape — a rollup of the task states in graph order. */
function rollupSteps(tasks: TaskSpec[], states: Map<string, TaskState>): StepRecord[] {
  return tasks.map((spec) => {
    const st = states.get(spec.id)!
    const step: StepRecord = {
      name: spec.id,
      status: st.status,
      startedAt: st.startedAt ?? '',
      finishedAt: st.finishedAt ?? '',
    }
    if (st.rowCount !== undefined) step.inputSummary = { rowCount: st.rowCount }
    if (st.error) step.error = st.error
    if (st.preview) step.preview = st.preview
    if (st.attempts > 1) step.attempts = st.attempts
    if (st.reusedFromRunId) step.reusedFromRunId = st.reusedFromRunId
    if (st.instances) step.instances = st.instances
    const ref = resolveExecutorRef(spec)
    if (ref.kind !== 'inline') step.executor = describeRef(ref)
    return step
  })
}

// ── task run rows ────────────────────────────────────────────────────────────

async function insertTaskRun(
  workflow: WorkflowRow,
  runId: string,
  spec: TaskSpec,
  attempt: number,
  startedAt: string,
  inputRefs: Record<string, DataRef> = {},
  opts: { mapIndex?: number | null; status?: TaskStatus; executor?: ExecutorRef } = {},
): Promise<string | null> {
  try {
    const [row] = await db
      .insert(workflowTaskRuns)
      .values({
        runId,
        workflowId: workflow.id,
        workspaceId: workflow.workspaceId,
        taskId: spec.id,
        // W4 — null unless the task is mapped; the instances view keys on it
        mapIndex: opts.mapIndex ?? null,
        attempt,
        status: opts.status ?? 'running',
        // W5 — the resolved ExecutorRef, so a run says WHERE each attempt ran
        executor: opts.executor ?? { kind: 'inline' },
        // W3 lineage: which datasets this attempt consumed
        inputRefs: Object.keys(inputRefs).length > 0 ? inputRefs : null,
        startedAt,
      })
      .returning({ id: workflowTaskRuns.id })
    return row?.id ?? null
  } catch (err) {
    // task-run bookkeeping must never take the run down with it
    log.warn({ err: (err as Error).message, runId, taskId: spec.id }, 'task run insert failed')
    return null
  }
}

async function completeTaskRun(
  taskRunId: string | null,
  startedAt: string,
  patch: {
    status: TaskStatus
    output?: unknown
    outputRef?: DataRef | null
    error?: string
    durationMs: number
    /** the pool placeholder row is deleted rather than settled — it never ran */
    silent?: boolean
  },
): Promise<void> {
  if (!taskRunId) return
  if (patch.silent) {
    await db
      .delete(workflowTaskRuns)
      .where(eq(workflowTaskRuns.id, taskRunId))
      .catch((err) => log.warn({ err: (err as Error).message, taskRunId }, 'task run delete failed'))
    return
  }
  await db
    .update(workflowTaskRuns)
    .set({
      status: patch.status,
      output: patch.output ?? null,
      outputRef: patch.outputRef ?? null,
      error: patch.error ?? null,
      startedAt,
      finishedAt: nowIso(),
      durationMs: patch.durationMs,
    })
    .where(eq(workflowTaskRuns.id, taskRunId))
    .catch((err) => {
      log.warn({ err: (err as Error).message, taskRunId }, 'task run update failed')
    })
}

/** One completed row for a task that never executed (skipped / blocked / reused). */
async function writeTaskRun(
  workflow: WorkflowRow,
  runId: string,
  state: TaskState,
  attempt: number,
): Promise<void> {
  try {
    await db.insert(workflowTaskRuns).values({
      runId,
      workflowId: workflow.id,
      workspaceId: workflow.workspaceId,
      taskId: state.spec.id,
      attempt,
      status: state.status,
      output: capOutput(state.output).value,
      outputRef: state.outputRef ?? null,
      error: state.error?.message ?? null,
      reusedFromRunId: state.reusedFromRunId ?? null,
      startedAt: state.startedAt ?? nowIso(),
      finishedAt: state.finishedAt ?? nowIso(),
      durationMs: 0,
    })
  } catch (err) {
    log.warn({ err: (err as Error).message, runId, taskId: state.spec.id }, 'task run write failed')
  }
}

/**
 * Retry semantics (W1's headline feature): re-running a failed task must not
 * re-run everything above it. The prior run's successful task outputs are read
 * back and seeded into this run; only `fromTaskId` (or, absent that, every task
 * that did not succeed) and its descendants execute again.
 *
 * W3 removed this phase's worst edge: a seeded output that spilled to object
 * storage is re-read in full (or handed down as a ref when it is larger than
 * WORKFLOW_MAX_MATERIALIZE_BYTES), so a retry no longer feeds the next task a
 * `__truncated` marker. A payload stored before W3 — or stored while object
 * storage was down — still comes back truncated, and the log still says so.
 */
async function seedFromPriorRun(args: {
  priorRunId: string
  fromTaskId: string | null
  workflow: WorkflowRow
  runId: string
  tasks: TaskSpec[]
  states: Map<string, TaskState>
  logger: RunLogger
}): Promise<void> {
  const { priorRunId, fromTaskId, workflow, runId, tasks, states, logger } = args
  const prior = await db
    .select()
    .from(workflowTaskRuns)
    .where(and(eq(workflowTaskRuns.runId, priorRunId), eq(workflowTaskRuns.workspaceId, workflow.workspaceId)))
    .orderBy(asc(workflowTaskRuns.createdAt))

  // W2: a task marked success/skipped by hand counts as settled. That is what
  // makes "mark success, then retry" resolve a run whose failure was operational
  // rather than a code bug — the marked task is reused, its descendants re-run.
  const isManual = (row: (typeof prior)[number]): boolean =>
    (row.executor as { kind?: string } | null)?.kind === 'manual'
  const settled = new Map<string, (typeof prior)[number]>()
  for (const row of prior) {
    if (row.status === 'success' || (row.status === 'skipped' && isManual(row))) settled.set(row.taskId, row)
  }

  const rerunRoots = fromTaskId ? [fromTaskId] : tasks.filter((t) => !settled.has(t.id)).map((t) => t.id)
  const rerun = descendantsOf(tasks, rerunRoots)

  for (const spec of tasks) {
    if (rerun.has(spec.id)) continue
    const row = settled.get(spec.id)
    if (!row) continue
    const st = states.get(spec.id)!
    st.status = row.status === 'skipped' ? 'skipped' : 'success'
    st.output = row.output
    st.reusedFromRunId = priorRunId
    st.startedAt = row.startedAt ?? nowIso()
    st.finishedAt = row.finishedAt ?? nowIso()
    st.attempts = 0

    // W3: a spilled output comes back in full. Small enough to hold, it is read
    // back into memory so the downstream task sees exactly what it saw the first
    // time; too large, the ref itself is handed down and the task streams it.
    const ref = asDataRef(row.outputRef) ?? asDataRef(row.output)
    let note = ''
    if (ref) {
      st.outputRef = ref
      const materialized = await materializeRef(ref).catch(() => null)
      if (materialized) {
        st.output = materialized
        note = ` (${materialized.length} rows re-read from ${ref.uri})`
      } else {
        st.output = { __dataref: ref }
        note = ` (output stays in ${ref.uri} — too large to re-read, downstream must stream it)`
      }
    }
    const truncated =
      !ref && row.output !== null && typeof row.output === 'object' && '__truncated' in (row.output as object)
    const how = isManual(row) ? `marked ${row.status} by hand in run ${priorRunId}` : `reused from run ${priorRunId}`
    logger.log(
      truncated ? 'stderr' : 'system',
      `task "${spec.id}" ${how}${note}${truncated ? ' (output was truncated when stored — downstream sees the preview only)' : ''}`,
      spec.id,
    )
    await writeTaskRun(workflow, runId, st, 0)
    logger.task({ taskId: spec.id, status: st.status, reusedFromRunId: priorRunId })
  }
}
