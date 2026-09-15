import { esClient } from '../../events/index.js'
import { METRIC_INDEX } from '../observe/service.js'
import { TRACE_READ_INDEX } from '../telemetry/store.js'
import type { CanaryAnalysisConfig } from './schemas.js'

/**
 * PLAN_11 R3 §27 — metric-based canary analysis.
 *
 * A health probe answers "is it up". That is not the question a canary is
 * asking. A release that returns 500 to a fifth of its callers is up; a release
 * that got four times slower is up. This reads the telemetry PLAN_7 already
 * collects and judges the hold window against the window before the deploy, so
 * the canary can roll back on being *wrong* rather than only on being *down*.
 *
 * No new store and no second TSDB: `ibrahim-traces` first, because a server span
 * is a request and carries both the outcome and the duration; the shipped
 * `requests`/`errors`/`latency` metric keys as the fallback for a service that
 * ships metrics but no traces.
 */

export interface CanaryObservation {
  /** requests seen in the window — the number `minSamples` is compared against */
  samples: number
  errors: number
  errorRatePct: number
  /** null when the source cannot report a latency distribution */
  latencyP95Ms: number | null
  source: 'traces' | 'metrics' | 'none'
}

export const emptyObservation = (): CanaryObservation => ({
  samples: 0,
  errors: 0,
  errorRatePct: 0,
  latencyP95Ms: null,
  source: 'none',
})

export interface ObserveWindow {
  workspaceId: string
  /** telemetry service name — the deployable service's slug unless overridden */
  service: string
  environment?: string | null
  from: Date
  to: Date
}

interface TraceAggs {
  errors?: { doc_count: number }
  latency?: { values?: Record<string, number | null> }
}

/**
 * Server spans only. A client span is this service calling something else, and
 * counting those would let a noisy dependency fail our canary — or, worse, let a
 * chatty outbound loop supply the samples a real request count never reached.
 */
async function observeTraces(window: ObserveWindow): Promise<CanaryObservation | null> {
  try {
    const res = await esClient.search({
      index: TRACE_READ_INDEX,
      size: 0,
      track_total_hits: true,
      query: {
        bool: {
          filter: [
            { term: { workspaceId: window.workspaceId } },
            { term: { 'service.name': window.service } },
            ...(window.environment ? [{ term: { environment: window.environment } }] : []),
            { terms: { kind: ['server', 'SERVER', 'SPAN_KIND_SERVER', 'consumer', 'CONSUMER'] } },
            { range: { '@timestamp': { gte: window.from.toISOString(), lte: window.to.toISOString() } } },
          ],
        },
      },
      aggregations: {
        errors: { filter: { term: { status: 'error' } } },
        latency: { percentiles: { field: 'durationMs', percents: [95] } },
      },
    })
    const samples = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
    if (samples === 0) return null
    const aggs = res.aggregations as unknown as TraceAggs
    const errors = aggs.errors?.doc_count ?? 0
    const p95 = aggs.latency?.values?.['95.0'] ?? null
    return {
      samples,
      errors,
      errorRatePct: (errors / samples) * 100,
      latencyP95Ms: typeof p95 === 'number' && Number.isFinite(p95) ? p95 : null,
      source: 'traces',
    }
  } catch {
    // ES unreachable is not "no errors" — the caller must see this as no data
    return null
  }
}

interface MetricAggs {
  requests?: { v?: { value: number | null } }
  errors?: { v?: { value: number | null } }
  latency?: { p?: { values?: Record<string, number | null> } }
}

/**
 * The shipped reserved keys, summed over the window. `requests`/`errors` are
 * counters sampled per scrape, so a sum over the window is the closest thing to
 * a request count this source can give.
 */
async function observeMetrics(window: ObserveWindow): Promise<CanaryObservation | null> {
  try {
    const res = await esClient.search({
      index: METRIC_INDEX,
      size: 0,
      query: {
        bool: {
          filter: [
            { term: { workspaceId: window.workspaceId } },
            { term: { 'labels.service': window.service } },
            ...(window.environment ? [{ term: { 'labels.environment': window.environment } }] : []),
            { range: { '@timestamp': { gte: window.from.toISOString(), lte: window.to.toISOString() } } },
          ],
        },
      },
      aggregations: {
        requests: { filter: { term: { metric: 'requests' } }, aggregations: { v: { sum: { field: 'value' } } } },
        errors: { filter: { term: { metric: 'errors' } }, aggregations: { v: { sum: { field: 'value' } } } },
        latency: {
          filter: { term: { metric: 'latency' } },
          aggregations: { p: { percentiles: { field: 'value', percents: [95] } } },
        },
      },
    })
    const aggs = res.aggregations as unknown as MetricAggs
    const samples = Math.round(aggs.requests?.v?.value ?? 0)
    if (samples <= 0) return null
    const errors = Math.round(aggs.errors?.v?.value ?? 0)
    const p95 = aggs.latency?.p?.values?.['95.0'] ?? null
    return {
      samples,
      errors,
      errorRatePct: (errors / samples) * 100,
      latencyP95Ms: typeof p95 === 'number' && Number.isFinite(p95) ? p95 : null,
      source: 'metrics',
    }
  } catch {
    return null
  }
}

/** Traces preferred, metrics as the fallback, `none` when neither said anything. */
export async function observe(window: ObserveWindow): Promise<CanaryObservation> {
  return (await observeTraces(window)) ?? (await observeMetrics(window)) ?? emptyObservation()
}

// ---- the verdict --------------------------------------------------------------------

export type CanaryOutcome = 'pass' | 'fail' | 'inconclusive'

export interface CanaryVerdict {
  outcome: CanaryOutcome
  reason: string
  observed: CanaryObservation
  baseline: CanaryObservation | null
  /** every rule that was checked, so the UI can show the bar beside the number */
  checks: Array<{ name: string; value: number | null; limit: number | null; ok: boolean }>
}

const round = (value: number): number => Math.round(value * 100) / 100

/**
 * Pure: everything that decides a canary's fate, with no clock and no cluster.
 *
 * The absolute ceilings and the baseline comparisons are both optional and both
 * apply when set — a service that already sits at 4% errors should not sail
 * through a 5% ceiling while doubling to 8%, and a service that has never been
 * deployed before has no baseline and is judged on the ceilings alone.
 */
export function judge(
  observed: CanaryObservation,
  baseline: CanaryObservation | null,
  cfg: CanaryAnalysisConfig,
): CanaryVerdict {
  const checks: CanaryVerdict['checks'] = []

  if (observed.samples < cfg.minSamples) {
    return {
      outcome: 'inconclusive',
      reason:
        observed.samples === 0
          ? 'no requests observed in the hold window — nothing to judge'
          : `only ${observed.samples} request(s) in the hold window, ${cfg.minSamples} needed to judge`,
      observed,
      baseline,
      checks,
    }
  }

  const fail = (reason: string): CanaryVerdict => ({ outcome: 'fail', reason, observed, baseline, checks })

  checks.push({
    name: 'error rate',
    value: round(observed.errorRatePct),
    limit: cfg.maxErrorRatePct,
    ok: observed.errorRatePct <= cfg.maxErrorRatePct,
  })
  if (observed.errorRatePct > cfg.maxErrorRatePct) {
    return fail(`error rate ${round(observed.errorRatePct)}% is over the ${cfg.maxErrorRatePct}% limit`)
  }

  if (cfg.maxLatencyP95Ms !== null && observed.latencyP95Ms !== null) {
    checks.push({
      name: 'p95 latency',
      value: round(observed.latencyP95Ms),
      limit: cfg.maxLatencyP95Ms,
      ok: observed.latencyP95Ms <= cfg.maxLatencyP95Ms,
    })
    if (observed.latencyP95Ms > cfg.maxLatencyP95Ms) {
      return fail(`p95 latency ${round(observed.latencyP95Ms)}ms is over the ${cfg.maxLatencyP95Ms}ms limit`)
    }
  }

  // baseline comparisons — skipped silently when there is no baseline to compare
  // against, because "we have never run this before" is not a regression
  if (baseline && baseline.samples >= cfg.minSamples) {
    if (cfg.maxErrorRateIncreasePct !== null) {
      const increase = observed.errorRatePct - baseline.errorRatePct
      checks.push({
        name: 'error rate increase',
        value: round(increase),
        limit: cfg.maxErrorRateIncreasePct,
        ok: increase <= cfg.maxErrorRateIncreasePct,
      })
      if (increase > cfg.maxErrorRateIncreasePct) {
        return fail(
          `error rate rose ${round(increase)} points over the previous ${round(baseline.errorRatePct)}%, past the ${cfg.maxErrorRateIncreasePct}-point limit`,
        )
      }
    }
    if (cfg.maxLatencyIncreasePct !== null && observed.latencyP95Ms !== null && baseline.latencyP95Ms) {
      const increase = ((observed.latencyP95Ms - baseline.latencyP95Ms) / baseline.latencyP95Ms) * 100
      checks.push({
        name: 'p95 latency increase',
        value: round(increase),
        limit: cfg.maxLatencyIncreasePct,
        ok: increase <= cfg.maxLatencyIncreasePct,
      })
      if (increase > cfg.maxLatencyIncreasePct) {
        return fail(
          `p95 latency rose ${round(increase)}% over the previous ${round(baseline.latencyP95Ms)}ms, past the ${cfg.maxLatencyIncreasePct}% limit`,
        )
      }
    }
  }

  return {
    outcome: 'pass',
    reason: `${observed.samples} requests, ${round(observed.errorRatePct)}% errors${
      observed.latencyP95Ms !== null ? `, p95 ${round(observed.latencyP95Ms)}ms` : ''
    }`,
    observed,
    baseline,
    checks,
  }
}

export const describeObservation = (o: CanaryObservation): string =>
  o.source === 'none'
    ? 'no telemetry'
    : `${o.samples} req · ${round(o.errorRatePct)}% errors${o.latencyP95Ms !== null ? ` · p95 ${round(o.latencyP95Ms)}ms` : ''} (${o.source})`
