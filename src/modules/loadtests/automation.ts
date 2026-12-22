import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { loadTestRuns, loadTests } from '../../db/schema/loadtests.js'
import { workflows } from '../../db/schema/workflows.js'
import { workspaceMembers } from '../../db/schema/auth.js'
import { errors } from '../../lib/errors.js'
import { regressions, type Regression } from './compare.js'
import type { RunSummary, ThresholdResult } from './engine.js'
import type { RunLimits } from './schemas.js'
import { isActive, loadTestCancelKey, startRun, type LoadTestRow, type LoadTestRunRow } from './service.js'

/**
 * K6_TESTING L3 — a load test as a step in something else.
 *
 * A pipeline gate and a workflow action both need the same three things: start
 * a run through the ONE door every run uses (`startRun` — caps, production
 * confirmation, approved target, concurrency), wait for it without holding
 * anything but a poll, and turn what came back into pass or fail with a reason.
 * They share this file so the two cannot disagree about what "passed" means.
 */

const POLL_MS = 3000
/** time a run may sit in the queue before the caller gives up on it */
const QUEUE_GRACE_SECONDS = 600
/** matches the worker's own wind-down allowance, plus room to write the result */
const WIND_DOWN_SECONDS = 120

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A test by id or by its (workspace-unique) name — a pipeline file is written by a person. */
export async function resolveTest(workspaceId: string, ref: string): Promise<LoadTestRow> {
  const key = ref.trim()
  const [row] = await db
    .select()
    .from(loadTests)
    .where(and(eq(loadTests.workspaceId, workspaceId), UUID_RE.test(key) ? eq(loadTests.id, key) : eq(loadTests.name, key)))
    .limit(1)
  if (!row) throw errors.notFound('performance test', key)
  return row
}

export interface RunAndWaitInput {
  redis: Redis
  test: LoadTestRow
  userId: string | null
  trigger: string
  runnerId?: string | null
  confirmProduction?: boolean
  /** polled between waits; true stops the load and returns the cancelled run */
  shouldStop?: () => Promise<boolean>
  onStatus?: (status: string) => void
}

/**
 * Start a run and wait for it to end. Never leaves load running behind a caller
 * that stopped waiting: a stop request and our own deadline both raise the same
 * cooperative cancel flag the Stop button raises.
 */
export async function runAndWait(input: RunAndWaitInput): Promise<LoadTestRunRow> {
  const started = await startRun({
    test: input.test,
    userId: input.userId,
    runnerId: input.runnerId,
    confirmProduction: input.confirmProduction,
    trigger: input.trigger,
  })
  const limits = started.limits as RunLimits
  const deadline = Date.now() + (QUEUE_GRACE_SECONDS + limits.maxDurationSeconds + WIND_DOWN_SECONDS) * 1000
  let last = started.status
  let stopping = false
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    const [row] = await db.select().from(loadTestRuns).where(eq(loadTestRuns.id, started.id)).limit(1)
    if (!row) throw errors.notFound('performance test run', started.id)
    if (row.status !== last) {
      last = row.status
      input.onStatus?.(row.status)
    }
    if (!isActive(row.status)) return row
    if (!stopping && (Date.now() > deadline || (await input.shouldStop?.().catch(() => false)))) {
      stopping = true
      await input.redis.set(loadTestCancelKey(row.id), '1', 'EX', 3600)
      // a run nobody picked up has no worker to see the flag
      await db
        .update(loadTestRuns)
        .set({ status: 'cancelled', finishedAt: new Date().toISOString() })
        .where(and(eq(loadTestRuns.id, row.id), eq(loadTestRuns.status, 'queued')))
    }
  }
}

export interface GateVerdict {
  ok: boolean
  /** one sentence a build log or a workflow run can show */
  reason: string
  failedThresholds: string[]
  regressions: Regression[]
}

/**
 * Pass or fail, from a finished run. Pure, so the rule is testable without a
 * run: only `completed` passes — a cancelled or timed-out run produced no
 * verdict, and "no verdict" must never read as a pass.
 */
export function gateVerdict(
  run: { status: string; error: string | null; summary: unknown; thresholds: unknown },
  opts: { failOnRegression: boolean; baseline: RunSummary | null },
): GateVerdict {
  const thresholds = (run.thresholds as ThresholdResult[] | null) ?? []
  const failedThresholds = thresholds.filter((t) => !t.ok).map((t) => t.label)
  const summary = run.summary as RunSummary | null
  const found = opts.failOnRegression && opts.baseline && summary ? regressions(opts.baseline, summary) : []
  const base = { failedThresholds, regressions: found }

  if (run.status === 'threshold_failed') {
    return { ...base, ok: false, reason: `threshold crossed: ${failedThresholds.join(', ') || 'see the run'}` }
  }
  if (run.status !== 'completed') {
    return { ...base, ok: false, reason: run.error ?? `the run ended as ${run.status}, with no result to judge` }
  }
  if (opts.failOnRegression && !opts.baseline) {
    // asked to compare and given nothing to compare against: refusing is the
    // only answer that cannot be mistaken for "no regression"
    return { ...base, ok: false, reason: 'failOnRegression is set but this test has no baseline run — choose one on a run page' }
  }
  if (found.length > 0) return { ...base, ok: false, reason: `slower than the baseline: ${found.map((r) => r.text).join('; ')}` }
  return { ...base, ok: true, reason: 'every threshold held' + (opts.failOnRegression ? ' and nothing regressed against the baseline' : '') }
}

/** The baseline's summary for a test, or null. */
export async function baselineSummary(test: LoadTestRow): Promise<RunSummary | null> {
  if (!test.baselineRunId) return null
  const [row] = await db
    .select({ summary: loadTestRuns.summary })
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.id, test.baselineRunId), eq(loadTestRuns.workspaceId, test.workspaceId)))
    .limit(1)
  return (row?.summary as RunSummary | null) ?? null
}

/** What an automation records about the run it started — small enough for a step row or a task output. */
export const runDigest = (run: LoadTestRunRow) => {
  const summary = run.summary as RunSummary | null
  return {
    runId: run.id,
    number: run.number,
    status: run.status,
    requests: summary?.requests ?? null,
    p95Ms: summary?.latency.p95 ?? null,
    errorRate: summary?.failedRate ?? null,
    vusMax: summary?.vusMax ?? null,
  }
}

const MAY_RUN = new Set(['editor', 'admin', 'owner'])

/**
 * Who a workflow's load test runs as: its author, if they may still run one.
 * Re-read at run time — a schedule must not outlive the access of the person
 * who set it up (the PLAN_10 `investigate` and PLAN_12 digest precedent).
 */
export async function automationActor(workspaceId: string, workflowId: string): Promise<string> {
  const [wf] = await db
    .select({ createdBy: workflows.createdBy })
    .from(workflows)
    .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.id, workflowId)))
    .limit(1)
  if (!wf?.createdBy) {
    throw errors.badRequest('no_workflow_author', 'A performance test runs as the workflow author, and this workflow has none on record')
  }
  const [member] = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, wf.createdBy)))
    .limit(1)
  if (!member || !MAY_RUN.has(member.role)) {
    throw errors.badRequest(
      'workflow_author_cannot_run',
      'The workflow author can no longer run performance tests in this workspace (it needs the Editor role), so this workflow may not start one',
    )
  }
  return wf.createdBy
}
