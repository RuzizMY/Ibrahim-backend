import { and, count, eq, gte, isNotNull, lt, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { workflowRuns, workflows } from '../../db/schema/workflows.js'
import { parseDuration, type WorkflowAlertQuery } from '../alerts/schemas.js'
import { enumerateIntervals } from './intervals.js'
import type { StoredTrigger } from './schemas.js'

/**
 * WORKFLOW_DAG W6 — orchestration alert checks.
 *
 * The SLA half of W6 lands here rather than in a new notifier: a breach becomes
 * a COUNT the shipped alert evaluator compares against a threshold, which means
 * it inherits notifications, escalation, silencing, acknowledgement and the
 * Auto-Fix policy fan-out for free. "Fires through the shipped Alerts module"
 * was the requirement; this is what makes it literally true instead of a second
 * path that looks similar.
 *
 * Every check answers with a number of offending RUNS (or intervals), so a rule
 * reads the same way as every other rule in the product: `> 0` is "any".
 */
export async function evaluateWorkflowCheck(workspaceId: string, query: WorkflowAlertQuery): Promise<number> {
  const since = new Date(Date.now() - parseDuration(query.window)).toISOString()

  switch (query.check) {
    case 'sla-breach':
      return countRuns(workspaceId, query.workflowId, [
        gte(workflowRuns.createdAt, since),
        eq(workflowRuns.slaBreached, true),
      ])

    case 'run-failure':
      return countRuns(workspaceId, query.workflowId, [
        gte(workflowRuns.createdAt, since),
        eq(workflowRuns.status, 'error'),
      ])

    /**
     * A hung run is invisible to `sla-breach`: that flag is written when a run
     * FINISHES, and the whole failure mode here is that it never does. So this
     * one measures elapsed time against the SLA on a run that is still going.
     */
    case 'run-stuck':
      return countStuck(workspaceId, query.workflowId)

    case 'missed-interval':
      return countMissedIntervals(workspaceId, query.workflowId, since)
  }
}

type Cond = ReturnType<typeof eq>

async function countRuns(workspaceId: string, workflowId: string | undefined, extra: Cond[]): Promise<number> {
  const conds = [eq(workflowRuns.workspaceId, workspaceId), ...extra]
  if (workflowId) conds.push(eq(workflowRuns.workflowId, workflowId))
  const [row] = await db
    .select({ n: count() })
    .from(workflowRuns)
    .where(and(...conds))
  return Number(row?.n ?? 0)
}

async function countStuck(workspaceId: string, workflowId: string | undefined): Promise<number> {
  const conds = [
    eq(workflows.workspaceId, workspaceId),
    eq(workflowRuns.status, 'running'),
    isNotNull(workflows.expectedDurationMs),
    isNotNull(workflowRuns.startedAt),
    // elapsed already past the SLA — computed in SQL so a workspace with 10k
    // live runs is still one query
    sql`extract(epoch from (now() - ${workflowRuns.startedAt})) * 1000 > ${workflows.expectedDurationMs}`,
  ]
  if (workflowId) conds.push(eq(workflowRuns.workflowId, workflowId))
  const [row] = await db
    .select({ n: count() })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
    .where(and(...conds))
  return Number(row?.n ?? 0)
}

/**
 * Intervals in the window that never got a run. This is the check for the
 * failure nothing else catches: a schedule that stopped firing produces no
 * failed run, no late run and no alert — just silence, until someone notices the
 * table is a week stale.
 */
async function countMissedIntervals(
  workspaceId: string,
  workflowId: string | undefined,
  since: string,
): Promise<number> {
  const rows = await db
    .select()
    .from(workflows)
    .where(
      and(
        eq(workflows.workspaceId, workspaceId),
        eq(workflows.status, 'active'),
        ...(workflowId ? [eq(workflows.id, workflowId)] : []),
      ),
    )

  const now = new Date()
  let missed = 0
  for (const workflow of rows) {
    const trigger = workflow.trigger as StoredTrigger
    if (trigger.type !== 'schedule' && trigger.type !== 'interval') continue

    let expected: Array<{ start: string; end: string }>
    try {
      expected = enumerateIntervals(trigger, new Date(since), now, 500).intervals
    } catch {
      continue
    }
    if (expected.length === 0) continue

    // The most recent interval has legitimately not run yet — the run for a
    // window fires AT its end, so counting it would make every healthy hourly
    // workflow permanently one interval behind.
    const candidates = expected.slice(0, -1)
    if (candidates.length === 0) continue

    const covered = await db
      .select({ end: workflowRuns.logicalIntervalEnd })
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.workflowId, workflow.id),
          eq(workflowRuns.workspaceId, workspaceId),
          gte(workflowRuns.logicalIntervalEnd, candidates[0]!.end),
          lt(workflowRuns.logicalIntervalEnd, expected[expected.length - 1]!.end),
        ),
      )
    const seen = new Set(covered.map((c) => c.end))
    missed += candidates.filter((i) => !seen.has(i.end)).length
  }
  return missed
}
