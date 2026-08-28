import { and, asc, count, desc, eq, gt, inArray, isNotNull, lt, ne } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflowBackfills, workflowRuns } from '../../db/schema/workflows.js'
import { errors } from '../../lib/errors.js'
import { getQueue } from '../../queue/index.js'
import { enumerateIntervals, type LogicalInterval } from './intervals.js'
import { MAX_BACKFILL_RUNS, type BackfillInput, type StoredTrigger } from './schemas.js'
import { admitRun, cancelKey, dispatchRun } from './scheduling.js'
import { loadWorkflow, type WorkflowRow } from './service.js'

const log = pino({ name: 'workflow-backfill', level: config.LOG_LEVEL })

/**
 * WORKFLOW_DAG W6 — backfill.
 *
 * "Re-run last month" is a date range, not a script. The window expands to one
 * run per logical interval, each carrying the interval it is responsible for, and
 * the backfill releases them `maxParallel` at a time.
 *
 * The throttle is the backfill's OWN, deliberately not the workflow's
 * `maxActiveRuns`: a workflow that allows one active run would serialize a
 * 300-interval repair behind live traffic for a week, and one that allows thirty
 * would let a repair stampede the warehouse the live runs are also using. So the
 * runs are created up front (visible, countable, cancellable) and DISPATCHED on
 * a tick — which is the whole reason this is a row and a queue job rather than a
 * for-loop over the run endpoint.
 */

export type BackfillRow = typeof workflowBackfills.$inferSelect

const TERMINAL_RUN_STATUSES = ['success', 'error', 'skipped', 'canceled'] as const

const nowIso = (): string => new Date().toISOString()

export interface BackfillPlan {
  intervals: LogicalInterval[]
  /** intervals dropped because a successful run already covers them */
  skipped: number
  /** the window held more intervals than the hard cap */
  truncated: boolean
}

/**
 * Expand a window into the intervals a backfill would run. Exposed on its own so
 * the UI can show "this is 312 runs" BEFORE anyone commits to 312 runs.
 */
export async function planBackfill(workflow: WorkflowRow, input: BackfillInput): Promise<BackfillPlan> {
  const trigger = workflow.trigger as StoredTrigger
  const { intervals, truncated } = enumerateIntervals(
    trigger,
    new Date(input.from),
    new Date(input.to),
    MAX_BACKFILL_RUNS,
  )
  if (intervals.length === 0) {
    throw errors.badRequest(
      'empty_backfill',
      'that window contains no scheduled interval for this workflow — widen it or check the schedule',
    )
  }
  if (!input.skipExisting) return { intervals, skipped: 0, truncated }

  // A backfill is usually a REPAIR: the intervals that already succeeded should
  // not be re-run by default, because re-running them is exactly as expensive as
  // running them was and usually pointless.
  const ends = intervals.map((i) => i.end)
  const done = await db
    .select({ end: workflowRuns.logicalIntervalEnd })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.workflowId, workflow.id),
        eq(workflowRuns.workspaceId, workflow.workspaceId),
        eq(workflowRuns.status, 'success'),
        inArray(workflowRuns.logicalIntervalEnd, ends),
      ),
    )
  const covered = new Set(done.map((d) => d.end))
  const remaining = intervals.filter((i) => !covered.has(i.end))
  return { intervals: remaining, skipped: intervals.length - remaining.length, truncated }
}

export async function createBackfill(
  redis: Redis,
  workflow: WorkflowRow,
  input: BackfillInput,
  actorId: string | null,
): Promise<{ backfill: BackfillRow; plan: BackfillPlan }> {
  const plan = await planBackfill(workflow, input)
  if (plan.intervals.length === 0) {
    throw errors.conflict(
      'nothing_to_backfill',
      `every interval in that window already has a successful run (${plan.skipped} of them) — pass skipExisting: false to re-run them anyway`,
    )
  }

  const ordered = input.newestFirst ? [...plan.intervals].reverse() : plan.intervals

  const [backfill] = await db
    .insert(workflowBackfills)
    .values({
      workspaceId: workflow.workspaceId,
      workflowId: workflow.id,
      fromTs: input.from,
      toTs: input.to,
      maxParallel: input.maxParallel,
      totalRuns: ordered.length,
      newestFirst: input.newestFirst,
      createdBy: actorId,
    })
    .returning()
  if (!backfill) throw errors.internal('backfill insert failed')

  // Every run row up front: a backfill that only materialized its runs as it went
  // could not be counted, cancelled, or resumed after a worker restart.
  for (const interval of ordered) {
    await admitRun(redis, workflow, {
      trigger: 'backfill',
      interval,
      backfillId: backfill.id,
      deferDispatch: true,
    })
  }

  await getQueue('workflow-backfills').add('workflow-backfill', {
    meta: { workspaceId: workflow.workspaceId, enqueuedAt: nowIso() },
    backfillId: backfill.id,
  })

  log.info(
    { backfillId: backfill.id, workflowId: workflow.id, runs: ordered.length, maxParallel: input.maxParallel },
    'backfill created',
  )
  return { backfill, plan: { ...plan, intervals: ordered } }
}

export interface BackfillProgress {
  total: number
  dispatched: number
  pending: number
  running: number
  success: number
  error: number
  skipped: number
  canceled: number
}

export async function backfillProgress(backfillId: string): Promise<BackfillProgress> {
  const rows = await db
    .select({ status: workflowRuns.status, n: count() })
    .from(workflowRuns)
    .where(eq(workflowRuns.backfillId, backfillId))
    .groupBy(workflowRuns.status)
  const by = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)])) as Record<string, number>
  const [backfill] = await db
    .select({ total: workflowBackfills.totalRuns, dispatched: workflowBackfills.dispatchedRuns })
    .from(workflowBackfills)
    .where(eq(workflowBackfills.id, backfillId))
    .limit(1)
  const total = backfill?.total ?? 0
  const dispatched = backfill?.dispatched ?? 0
  return {
    total,
    dispatched,
    // a `queued` row is either waiting for a worker or waiting for this backfill
    // to release it; `dispatched` is what tells the two apart
    pending: Math.max(0, total - dispatched),
    running: by.running ?? 0,
    success: by.success ?? 0,
    error: by.error ?? 0,
    skipped: by.skipped ?? 0,
    canceled: by.canceled ?? 0,
  }
}

/**
 * One dispatch tick. Releases up to `maxParallel − inFlight` runs and re-arms
 * itself while work remains. Idempotent by construction: the cursor is
 * `dispatched_runs` on the row, so two overlapping ticks release the same slice
 * at worst and the queue de-duplicates nothing — which is why the update is
 * conditional on the value it read.
 */
export async function tickBackfill(backfillId: string): Promise<{ dispatched: number; done: boolean }> {
  const [backfill] = await db.select().from(workflowBackfills).where(eq(workflowBackfills.id, backfillId)).limit(1)
  if (!backfill || backfill.status !== 'running') return { dispatched: 0, done: true }

  const workflow = await loadWorkflow(backfill.workspaceId, backfill.workflowId).catch(() => null)
  if (!workflow) {
    await db
      .update(workflowBackfills)
      .set({ status: 'canceled', finishedAt: nowIso() })
      .where(eq(workflowBackfills.id, backfillId))
    return { dispatched: 0, done: true }
  }

  const [settledRow] = await db
    .select({ n: count() })
    .from(workflowRuns)
    .where(
      and(eq(workflowRuns.backfillId, backfillId), inArray(workflowRuns.status, [...TERMINAL_RUN_STATUSES])),
    )
  const settled = Number(settledRow?.n ?? 0)
  const inFlight = Math.max(0, backfill.dispatchedRuns - settled)
  const slots = Math.max(0, backfill.maxParallel - inFlight)

  if (settled >= backfill.totalRuns) {
    await db
      .update(workflowBackfills)
      .set({ status: 'done', finishedAt: nowIso() })
      .where(eq(workflowBackfills.id, backfillId))
    log.info({ backfillId, runs: backfill.totalRuns }, 'backfill complete')
    return { dispatched: 0, done: true }
  }

  let dispatched = 0
  if (slots > 0 && backfill.dispatchedRuns < backfill.totalRuns) {
    /**
     * The cursor is the INTERVAL of the last run released, not a row offset.
     * A dispatched run leaves `queued` the moment a worker picks it up, so an
     * offset by count would skip that many *still-queued* rows and strand the
     * runs behind them — the backfill would then never reach `total` and never
     * finish. A watermark over interval order cannot skip or repeat a run,
     * because a backfill has exactly one run per interval.
     */
    const cursor = backfill.dispatchedThrough
    const ahead = backfill.newestFirst
      ? cursor
        ? lt(workflowRuns.logicalIntervalStart, cursor)
        : undefined
      : cursor
        ? gt(workflowRuns.logicalIntervalStart, cursor)
        : undefined

    const next = await db
      .select({ id: workflowRuns.id, start: workflowRuns.logicalIntervalStart })
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.backfillId, backfillId),
          eq(workflowRuns.status, 'queued'),
          ...(ahead ? [ahead] : []),
        ),
      )
      .orderBy(
        backfill.newestFirst
          ? desc(workflowRuns.logicalIntervalStart)
          : asc(workflowRuns.logicalIntervalStart),
      )
      .limit(slots)

    let watermark = cursor
    for (const run of next) {
      await dispatchRun(workflow, run.id, { trigger: 'backfill' })
      dispatched++
      watermark = run.start ?? watermark
    }
    if (dispatched > 0) {
      await db
        .update(workflowBackfills)
        .set({ dispatchedRuns: backfill.dispatchedRuns + dispatched, dispatchedThrough: watermark })
        .where(
          and(
            eq(workflowBackfills.id, backfillId),
            // conditional on what this tick read: a concurrent tick that already
            // moved the cursor wins, and this one's increment is dropped rather
            // than double-counted
            eq(workflowBackfills.dispatchedRuns, backfill.dispatchedRuns),
          ),
        )
    }
  }

  // re-arm while anything is still unsettled; the delay is the poll interval
  await getQueue('workflow-backfills').add(
    'workflow-backfill',
    { meta: { workspaceId: backfill.workspaceId, enqueuedAt: nowIso() }, backfillId },
    { delay: 5000 },
  )
  return { dispatched, done: false }
}

/**
 * Cancel. Undispatched runs are marked canceled outright (they never started);
 * runs already in flight get the same cooperative cancel flag the API uses, so a
 * backfill stops within a task boundary instead of being killed mid-write.
 */
export async function cancelBackfill(redis: Redis, workspaceId: string, backfillId: string): Promise<BackfillRow> {
  const backfill = await loadBackfill(workspaceId, backfillId)
  if (backfill.status !== 'running') {
    throw errors.conflict('backfill_finished', `backfill is already ${backfill.status}`)
  }

  await db
    .update(workflowRuns)
    .set({ status: 'canceled', error: 'backfill canceled', finishedAt: nowIso() })
    .where(and(eq(workflowRuns.backfillId, backfillId), eq(workflowRuns.status, 'queued')))

  const live = await db
    .select({ id: workflowRuns.id })
    .from(workflowRuns)
    .where(and(eq(workflowRuns.backfillId, backfillId), eq(workflowRuns.status, 'running')))
  for (const run of live) await redis.set(cancelKey(run.id), '1', 'EX', 3600).catch(() => {})

  const [row] = await db
    .update(workflowBackfills)
    .set({ status: 'canceled', finishedAt: nowIso() })
    .where(eq(workflowBackfills.id, backfillId))
    .returning()
  return row ?? backfill
}

export async function loadBackfill(workspaceId: string, id: string): Promise<BackfillRow> {
  const [row] = await db
    .select()
    .from(workflowBackfills)
    .where(and(eq(workflowBackfills.id, id), eq(workflowBackfills.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('backfill', id)
  return row
}

export async function listBackfills(workspaceId: string, workflowId?: string, limit = 50): Promise<BackfillRow[]> {
  const conds = [eq(workflowBackfills.workspaceId, workspaceId)]
  if (workflowId) conds.push(eq(workflowBackfills.workflowId, workflowId))
  return db
    .select()
    .from(workflowBackfills)
    .where(and(...conds))
    .orderBy(desc(workflowBackfills.createdAt))
    .limit(limit)
}

/**
 * Re-arm every running backfill on boot. Without it a worker restart mid-backfill
 * would leave the remaining intervals queued forever — the tick job that would
 * have released them died with the process.
 */
export async function reconcileBackfills(): Promise<number> {
  const rows = await db
    .select({ id: workflowBackfills.id, workspaceId: workflowBackfills.workspaceId })
    .from(workflowBackfills)
    .where(eq(workflowBackfills.status, 'running'))
  for (const row of rows) {
    await getQueue('workflow-backfills')
      .add('workflow-backfill', {
        meta: { workspaceId: row.workspaceId, enqueuedAt: nowIso() },
        backfillId: row.id,
      })
      .catch(() => {})
  }
  if (rows.length > 0) log.info({ backfills: rows.length }, 'running backfills re-armed')
  return rows.length
}

/** W6 — runs of a workflow addressed by their logical interval, for the interval view. */
export async function runsForInterval(
  workspaceId: string,
  workflowId: string,
  from: string,
  to: string,
): Promise<Array<{ id: string; status: string; start: string | null; end: string | null; durationMs: number | null }>> {
  const rows = await db
    .select({
      id: workflowRuns.id,
      status: workflowRuns.status,
      start: workflowRuns.logicalIntervalStart,
      end: workflowRuns.logicalIntervalEnd,
      durationMs: workflowRuns.durationMs,
    })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.workflowId, workflowId),
        eq(workflowRuns.workspaceId, workspaceId),
        isNotNull(workflowRuns.logicalIntervalStart),
        ne(workflowRuns.status, 'skipped'),
      ),
    )
    .orderBy(asc(workflowRuns.logicalIntervalStart))
  return rows.filter((r) => r.start !== null && r.start >= from && r.start <= to)
}
