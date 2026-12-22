import { and, count, desc, eq, gte, inArray, isNotNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { loadTestRuns, loadTests } from '../../db/schema/loadtests.js'
import { parseDuration, type LoadTestAlertQuery } from '../alerts/schemas.js'
import { p95ChangePercent } from './compare.js'
import type { RunSummary } from './engine.js'

/**
 * K6_TESTING L3 — a performance test as an alert condition.
 *
 * One more query kind in the shipped alerts module, the way `workflow` and
 * `analytics` were added: no second engine, no table, no data source — it reads
 * the platform's own run rows.
 *
 * Two families of check, and the difference matters:
 *
 * - `run-failure` COUNTS runs in a window that failed, crossed a threshold or
 *   timed out. Zero is a real answer.
 * - `p95` · `error-rate` · `regression` read the LATEST run that produced a
 *   result. They take no window on purpose: a scheduled test that last ran
 *   badly is still bad an hour later, and a window would let the rule recover
 *   by itself just because time passed. When there is no such run — or, for
 *   `regression`, no baseline — the evaluation THROWS. The evaluator treats
 *   that as "no answer", which is the truth; returning 0 would be a pass.
 */

const FAILED = ['failed', 'threshold_failed', 'timeout']

export async function evaluateLoadTestCheck(workspaceId: string, query: LoadTestAlertQuery): Promise<number> {
  if (query.check === 'run-failure') {
    const since = new Date(Date.now() - parseDuration(query.window)).toISOString()
    const conds = [eq(loadTestRuns.workspaceId, workspaceId), gte(loadTestRuns.createdAt, since), inArray(loadTestRuns.status, FAILED)]
    if (query.testId) conds.push(eq(loadTestRuns.testId, query.testId))
    const [row] = await db
      .select({ n: count() })
      .from(loadTestRuns)
      .where(and(...conds))
    return Number(row?.n ?? 0)
  }

  // schema-guaranteed, re-checked: a rule written straight into the column must
  // not turn "the latest run of this test" into "the latest run of any test"
  if (!query.testId) throw new Error(`a ${query.check} check needs the test it reads`)
  const [latest] = await db
    .select({ id: loadTestRuns.id, summary: loadTestRuns.summary })
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.workspaceId, workspaceId), eq(loadTestRuns.testId, query.testId), isNotNull(loadTestRuns.summary)))
    .orderBy(desc(loadTestRuns.createdAt))
    .limit(1)
  const summary = latest?.summary as RunSummary | null | undefined
  if (!latest || !summary) throw new Error('this test has no finished run with a result yet')

  if (query.check === 'p95') {
    if (summary.latency.p95 == null) throw new Error('the latest run recorded no p95')
    return summary.latency.p95
  }
  if (query.check === 'error-rate') return summary.failedRate * 100

  const [test] = await db
    .select({ baselineRunId: loadTests.baselineRunId })
    .from(loadTests)
    .where(and(eq(loadTests.id, query.testId), eq(loadTests.workspaceId, workspaceId)))
    .limit(1)
  if (!test?.baselineRunId) throw new Error('this test has no baseline run to compare against')
  // the baseline itself is the latest run: nothing has been compared yet
  if (test.baselineRunId === latest.id) return 0
  const [base] = await db
    .select({ summary: loadTestRuns.summary })
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.id, test.baselineRunId), eq(loadTestRuns.workspaceId, workspaceId)))
    .limit(1)
  const baseline = base?.summary as RunSummary | null | undefined
  if (!baseline) throw new Error('the baseline run no longer exists')
  const change = p95ChangePercent(baseline, summary)
  if (change == null) throw new Error('p95 is missing on the baseline or on the latest run')
  return change
}
