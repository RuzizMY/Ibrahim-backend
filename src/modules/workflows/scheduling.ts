import { and, eq } from 'drizzle-orm'
import { isModuleEnabled } from '../../lib/enabled-modules.js'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflows, workflowRuns } from '../../db/schema/workflows.js'
import { getQueue } from '../../queue/index.js'
import { workflowInterval, type LogicalInterval } from './intervals.js'
import type { StoredTrigger } from './schemas.js'
import { ensureRunPartitions, type WorkflowRow } from './service.js'

const log = pino({ name: 'workflow-scheduler', level: config.LOG_LEVEL })

/**
 * Trigger → BullMQ job-scheduler sync (plan 06 task 2). DB is the source of
 * truth: create/update/enable upserts, disable/delete removes, and the
 * scheduler-leader reconcile repairs drift on boot.
 */

const schedulerId = (workflowId: string) => `workflow:${workflowId}`

/**
 * WORKFLOW_DAG W3 §10 — "S3 artifacts grow unbounded". Every spilled dataset
 * carries an `expires_at`; this hourly tick is what acts on it. Sized before the
 * feature shipped rather than deferred.
 */
const DATASET_SWEEP_ID = 'workflow-dataset-sweep'

async function syncDatasetSweep(): Promise<void> {
  await getQueue('workflow-dataset-sweep').upsertJobScheduler(
    DATASET_SWEEP_ID,
    { every: 3_600_000 },
    {
      name: 'workflow-dataset-sweep',
      data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() } },
    },
  )
}

export async function syncWorkflowSchedule(workflow: WorkflowRow): Promise<void> {
  const trigger = workflow.trigger as StoredTrigger
  const scheduled = workflow.status === 'active' && (trigger.type === 'schedule' || trigger.type === 'interval')
  if (!scheduled) {
    await removeWorkflowSchedule(workflow.id)
    return
  }
  await getQueue('workflow-runs').upsertJobScheduler(
    schedulerId(workflow.id),
    trigger.type === 'schedule'
      ? { pattern: trigger.cron, tz: trigger.timezone }
      : { every: trigger.everySeconds * 1000 },
    {
      name: 'workflow-run',
      data: {
        meta: { workspaceId: workflow.workspaceId, enqueuedAt: new Date().toISOString() },
        workflowId: workflow.id,
        trigger: trigger.type,
      },
    },
  )
}

export async function removeWorkflowSchedule(workflowId: string): Promise<void> {
  await getQueue('workflow-runs').removeJobScheduler(schedulerId(workflowId))
}

/** Scheduler-leader reconcile (§2.1): repair repeatable jobs + run partitions. */
export async function reconcileWorkflowSchedulers(): Promise<void> {
  await ensureRunPartitions().catch((err) => log.warn({ err: (err as Error).message }, 'partition ensure failed'))
  await syncDatasetSweep().catch((err) => log.warn({ err: (err as Error).message }, 'dataset sweep schedule failed'))
  const rows = await db.select().from(workflows)
  const wanted = new Set(
    rows
      .filter((w) => {
        const t = w.trigger as StoredTrigger
        return w.status === 'active' && (t.type === 'schedule' || t.type === 'interval')
      })
      .map((w) => schedulerId(w.id)),
  )
  const queue = getQueue('workflow-runs')
  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key.startsWith('workflow:') && !wanted.has(scheduler.key)) {
      await queue.removeJobScheduler(scheduler.key)
    }
  }
  for (const row of rows) await syncWorkflowSchedule(row)
  log.info({ workflows: rows.length, scheduled: wanted.size }, 'workflow schedulers reconciled')
}

/**
 * Redis record of the runs in flight for a workflow — concurrency policies key
 * off it (§8.1).
 *
 * W4 turned this from a single string lock into a sorted set of run ids scored by
 * lease expiry, because capacity is `max_active_runs` now and not the literal 1.
 * Same crash safety as before: a worker that dies leaves its entry behind and the
 * score sweeps it, rather than wedging the workflow until someone clears a key.
 */
export const activeLockKey = (workflowId: string) => `wf:active:${workflowId}`

/** Drop expired entries, then count what is genuinely still running. */
export async function activeRunCount(redis: Redis, workflowId: string): Promise<number> {
  const key = activeLockKey(workflowId)
  await redis.zremrangebyscore(key, '-inf', Date.now()).catch(() => {})
  return redis.zcard(key).catch(() => 0)
}

/** Take a slot for this run; false when the workflow is already at capacity. */
export async function claimRunSlot(
  redis: Redis,
  workflowId: string,
  runId: string,
  capacity: number,
  ttlMs: number,
): Promise<boolean> {
  const key = activeLockKey(workflowId)
  const now = Date.now()
  await redis.zremrangebyscore(key, '-inf', now).catch(() => {})
  if ((await redis.zcard(key)) >= capacity) return false
  await redis.zadd(key, now + ttlMs, runId)
  // two claimers can pass the check at once; the one that is not inside the
  // capacity window by rank gives its slot straight back
  const rank = await redis.zrank(key, runId)
  if (rank !== null && rank >= capacity) {
    await redis.zrem(key, runId)
    return false
  }
  await redis.pexpire(key, ttlMs * 2)
  return true
}

export async function releaseRunSlot(redis: Redis, workflowId: string, runId: string): Promise<void> {
  await redis.zrem(activeLockKey(workflowId), runId).catch(() => {})
}
/** Cooperative cancel flag checked between steps + polled by sandboxes. */
export const cancelKey = (runId: string) => `wf:cancel:${runId}`

export type RunTrigger =
  | 'schedule'
  | 'interval'
  | 'webhook'
  | 'alert'
  | 'manual'
  | 'dry_run'
  /** W6 — expanded from a backfill window */
  | 'backfill'
  /** W6 — an upstream workflow's run settled */
  | 'workflow'
  /** W6 — called by a parent run's subworkflow task */
  | 'subworkflow'
  /** PLAN_10 Phase 5 — a support domain event (case/message/SLA/diagnostic) */
  | 'support'

export interface EnqueueOptions {
  trigger: RunTrigger
  dryRun?: boolean
  ctx?: unknown
  /** W1 resume — reuse this run's successful task outputs instead of re-running them */
  retryOfRunId?: string
  /** W1 resume — re-run from this task down; absent means "everything that did not succeed" */
  fromTaskId?: string
  /**
   * W6 — the window of data this run covers. Absent means "derive it from the
   * trigger at admission"; explicit means a backfill, a retry or a subworkflow
   * is pinning the window rather than taking today's.
   */
  interval?: LogicalInterval | null
  /** W6 subworkflow lineage */
  parentRunId?: string
  parentTaskId?: string
  /** W6 — the backfill this run belongs to */
  backfillId?: string
  /**
   * W6 backfill — create the run row without enqueuing the job. The backfill
   * dispatcher releases them a few at a time, which is what `maxParallel` means.
   */
  deferDispatch?: boolean
}

/**
 * Concurrency admission (§8.1) + run-row creation, shared by the API enqueue
 * path and the runner's scheduled-job path. `skip` drops overlapping runs
 * (recorded `skipped`), `queue` keeps at most one run queued behind the
 * active one. Dry-runs bypass concurrency — they never hold the lock.
 */
export async function admitRun(
  redis: Redis,
  workflow: WorkflowRow,
  opts: EnqueueOptions,
): Promise<{ runId: string; status: 'queued' | 'skipped' }> {
  const policy = (workflow.concurrency as { policy?: string } | null)?.policy ?? 'allow'
  const capacity = workflow.maxActiveRuns ?? 1
  let skipReason: string | null = null

  // ENABLED_MODULES: with `workflows` off no worker consumes workflow-runs, so a run a
  // support/alert trigger or a state machine asks for would sit on the queue forever.
  // Record it as skipped instead — the row says why, and nothing lands in Redis.
  if (!isModuleEnabled('workflows')) {
    skipReason = 'the workflows module is disabled on this deployment (ENABLED_MODULES)'
  } else if (policy !== 'allow' && !opts.dryRun) {
    // W4: "already active" became "already at capacity" — one run is just the
    // default capacity, not the only one the engine can express
    const full = (await activeRunCount(redis, workflow.id)) >= capacity
    if (full && policy === 'skip') {
      skipReason = `concurrency policy "skip": ${capacity} run${capacity === 1 ? ' is' : 's are'} already active`
    } else if (full && policy === 'queue') {
      // at most `capacity` queued behind the active ones (§8.1)
      const queued = await db.$count(
        workflowRuns,
        and(eq(workflowRuns.workflowId, workflow.id), eq(workflowRuns.status, 'queued')),
      )
      if (queued >= capacity) skipReason = `concurrency policy "queue": queue is full (max ${capacity})`
    }
  }

  // W6: the window this run is responsible for. Pinned by the caller (backfill,
  // subworkflow, retry) or derived from the trigger; null for triggers that have
  // no schedule — see intervals.ts on why that is not faked into a window.
  const interval = opts.interval !== undefined ? opts.interval : workflowInterval(workflow)

  const [run] = await db
    .insert(workflowRuns)
    .values({
      workflowId: workflow.id,
      workspaceId: workflow.workspaceId,
      status: skipReason ? 'skipped' : 'queued',
      trigger: opts.dryRun ? 'dry_run' : opts.trigger,
      logicalIntervalStart: interval?.start ?? null,
      logicalIntervalEnd: interval?.end ?? null,
      parentRunId: opts.parentRunId ?? null,
      parentTaskId: opts.parentTaskId ?? null,
      backfillId: opts.backfillId ?? null,
      // W7 — pin the definition version this run executes, so a later edit does
      // not rewrite the history of what already ran
      workflowVersion: workflow.version ?? 1,
      ...(skipReason ? { error: skipReason, finishedAt: new Date().toISOString() } : {}),
    })
    .returning()
  if (!run) throw new Error('workflow run insert failed')
  return { runId: run.id, status: skipReason ? 'skipped' : 'queued' }
}

/** API path: admit + enqueue the job carrying the runId. */
export async function enqueueWorkflowRun(
  redis: Redis,
  workflow: WorkflowRow,
  opts: EnqueueOptions,
): Promise<{ runId: string; status: 'queued' | 'skipped' }> {
  const admitted = await admitRun(redis, workflow, opts)
  if (admitted.status === 'skipped') return admitted
  // W6 backfill: the row exists and is `queued`, but the dispatcher decides when
  // it becomes a job — that is the difference between a throttled repair and 300
  // simultaneous runs
  if (opts.deferDispatch) return admitted

  await dispatchRun(workflow, admitted.runId, opts)
  return admitted
}

/** Put an already-admitted run on the queue. Shared by the API and the backfill dispatcher. */
export async function dispatchRun(
  workflow: WorkflowRow,
  runId: string,
  opts: Pick<EnqueueOptions, 'trigger' | 'dryRun' | 'ctx' | 'retryOfRunId' | 'fromTaskId'>,
): Promise<void> {
  await getQueue('workflow-runs').add('workflow-run', {
    meta: { workspaceId: workflow.workspaceId, enqueuedAt: new Date().toISOString() },
    workflowId: workflow.id,
    runId,
    trigger: opts.dryRun ? 'dry_run' : opts.trigger,
    dryRun: opts.dryRun,
    ctx: opts.ctx,
    attempt: 0,
    ...(opts.retryOfRunId ? { retryOfRunId: opts.retryOfRunId } : {}),
    ...(opts.fromTaskId ? { fromTaskId: opts.fromTaskId } : {}),
  })
}
