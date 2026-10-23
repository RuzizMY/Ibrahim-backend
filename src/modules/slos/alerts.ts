import type { SloAlertQuery } from '../alerts/schemas.js'
import { parseDuration } from '../alerts/schemas.js'
import { burnRate, loadSlo, measureWindows, summarizeBudget } from './service.js'

const DAY_MS = 24 * 3_600_000

/**
 * P4 — the scalar a `slo` alert condition compares. Both checks throw on a window with
 * no events, so the evaluator records an eval error and keeps the rule's state: a
 * scraper that stopped is not a healthy budget, and not a burning one either.
 */
export async function evaluateSloCheck(workspaceId: string, query: SloAlertQuery): Promise<number> {
  const slo = await loadSlo(workspaceId, query.sloId)
  if (query.check === 'budget-remaining') {
    const [whole] = await measureWindows(slo, [slo.windowDays * DAY_MS])
    const { remainingPct } = summarizeBudget(whole!, slo.objectivePct)
    if (remainingPct === null) throw new Error(`no events for SLO "${slo.name}" in its ${slo.windowDays}d window`)
    return remainingPct
  }
  const labels = query.shortWindow ? [query.longWindow, query.shortWindow] : [query.longWindow]
  const counts = await measureWindows(slo, labels.map(parseDuration))
  const rates = counts.map((c, i) => {
    const rate = burnRate(c, slo.objectivePct)
    if (rate === null) throw new Error(`no events for SLO "${slo.name}" in the last ${labels[i]}`)
    return rate
  })
  // multi-window: breaching ">" the threshold on the lower rate means both windows breach
  return Math.min(...rates)
}
