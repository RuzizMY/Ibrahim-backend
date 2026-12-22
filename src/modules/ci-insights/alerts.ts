import { parseDuration, type CiAlertQuery } from '../alerts/schemas.js'
import { jobHealth, kpis, quantile, type Execution } from './analysis.js'
import { loadRuns, type Scope } from './service.js'

/**
 * docs/CI.md — CI health as an alert condition.
 *
 * One more query kind in the shipped alerts module (`loadtest`'s precedent): no
 * second engine and no table. The numbers come from the SAME functions the `/ci`
 * page draws with, over the same `loadRuns` window, so a rule can never disagree
 * with the chart it was written from.
 *
 * Counts (`failures`, `unhealthy-jobs`) answer 0 for a quiet window — that is
 * true. A rate, a percentile or a change over nothing THROWS, because the
 * evaluator reads a throw as "no answer" and 0% success over zero runs would
 * fire a rule for a pipeline that simply did not run.
 *
 * A window past the 5,000-run read ceiling is evaluated over the newest 5,000:
 * a count is then a lower bound, which still fires a `>` rule correctly.
 */

export function scopeFor(workspaceId: string, query: CiAlertQuery, now = Date.now()): { scope: Scope; previous: Scope } {
  const len = parseDuration(query.window)
  const from = new Date(now - len).toISOString()
  const scope: Scope = {
    workspaceId,
    from,
    to: new Date(now).toISOString(),
    projectId: query.projectId,
    branch: query.branch,
  }
  return { scope, previous: { ...scope, from: new Date(now - 2 * len).toISOString(), to: from } }
}

const forJob = (list: Execution[], jobId: string | undefined) => (jobId ? list.filter((e) => e.jobId === jobId) : list)

/** Pure: the value of `query` over already-loaded executions. Exported for tests. */
export function ciCheckValue(query: CiAlertQuery, current: Execution[], previous: Execution[]): number {
  const cur = forJob(current, query.jobId)
  const prev = forJob(previous, query.jobId)
  switch (query.check) {
    case 'failures':
      return cur.filter((e) => e.status === 'error').length
    case 'success-rate': {
      const k = kpis(cur, 0)
      if (k.successRate === null) throw new Error(`no finished executions in the last ${query.window}`)
      return k.successRate * 100
    }
    case 'unhealthy-jobs': {
      const wanted = new Set<string>(query.health)
      return jobHealth(cur, prev, 0).filter((r) => wanted.has(r.health)).length
    }
    case 'p95-queue': {
      // queue time belongs to the run, counted once per run
      const perRun = new Map<string, number>()
      for (const e of cur) if (e.queueMs !== null) perRun.set(e.runId, e.queueMs)
      const p95 = quantile([...perRun.values()], 0.95)
      if (p95 === null) throw new Error(`no run started in the last ${query.window}`)
      return Math.round(p95 / 100) / 10
    }
    case 'duration-regression': {
      const median = (list: Execution[]) => quantile(list.filter((e) => e.status !== 'canceled').map((e) => e.durationMs), 0.5)
      const now = median(cur)
      const before = median(prev)
      if (now === null) throw new Error(`no finished executions in the last ${query.window}`)
      if (before === null || before <= 0) throw new Error(`no finished executions in the previous ${query.window} to compare against`)
      return Math.round(((now - before) / before) * 1000) / 10
    }
  }
}

export async function evaluateCiCheck(workspaceId: string, query: CiAlertQuery): Promise<number> {
  const { scope, previous } = scopeFor(workspaceId, query)
  const needsPrevious = query.check === 'unhealthy-jobs' || query.check === 'duration-regression'
  const [cur, prev] = await Promise.all([loadRuns(scope), needsPrevious ? loadRuns(previous) : Promise.resolve(null)])
  return ciCheckValue(query, cur.executions, prev?.executions ?? [])
}
