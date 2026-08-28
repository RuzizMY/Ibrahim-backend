import type { SloConfig } from './schemas.js'

/**
 * §11.1 computed status + error budget. Inputs are the window aggregates the
 * summary agg produces. Precedence (plan 15 task 3):
 *   critical  — scrape failing, or error budget exhausted (errorRate ≥ 2× SLO)
 *   degraded  — any SLO dimension breached in the window
 *   healthy   — otherwise
 */

export type ServiceStatus = 'healthy' | 'degraded' | 'critical'
export type ErrorBudget = 'healthy' | 'burning'

export interface StatusInput {
  scrapeFailing: boolean
  errorRatePct: number
  p95LatencyMs: number
  uptimePct: number
  /** true when the window has no metric points at all — can't judge SLO */
  hasData: boolean
}

export function errorBudget(errorRatePct: number, slo: SloConfig): ErrorBudget {
  return errorRatePct > slo.errorRatePct ? 'burning' : 'healthy'
}

export function computeStatus(input: StatusInput, slo: SloConfig): ServiceStatus {
  if (input.scrapeFailing) return 'critical'
  if (!input.hasData) return 'healthy'
  // budget exhausted: burned at ≥ 2× the allowed error rate
  if (input.errorRatePct >= slo.errorRatePct * 2 && slo.errorRatePct > 0) return 'critical'
  const breached =
    input.errorRatePct > slo.errorRatePct ||
    input.p95LatencyMs > slo.p95LatencyMs ||
    input.uptimePct < slo.uptimePct
  return breached ? 'degraded' : 'healthy'
}
