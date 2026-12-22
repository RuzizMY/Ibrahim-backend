import type { CheckSummary, EngineSnapshot, LatencyStats, RunSummary, StepSummary, ThresholdResult } from './engine.js'

/**
 * K6_TESTING L4 — one result out of several load generators.
 *
 * Everything here is pure. What can be added is added: requests, iterations,
 * bytes, checks. What is a ratio is weighted by what it is a ratio OF: the
 * failure share and the mean latency by requests. Min and max are min and max.
 *
 * A percentile does not add, and no arithmetic on three p95s gives the p95 of
 * the three together. Two honest answers exist and this file uses both:
 *
 *   - the users' own histograms (the L2 window lines), merged across every
 *     generator. A real percentile of the whole run, read from 10%-wide buckets.
 *   - where there are no histograms (script mode), the LARGEST figure any one
 *     generator reported. If 95% of each generator's requests were under its own
 *     p95, then 95% of all of them were under the largest of those — so the true
 *     figure is at or below it. An upper bound, and labelled as one.
 */

/** upper bound in ms → requests at or under it (and over the previous bound) */
export type Histogram = Map<number, number>

export function addToHistogram(into: Histogram, buckets: Array<[number, number]>): void {
  for (const [upper, count] of buckets) into.set(upper, (into.get(upper) ?? 0) + count)
}

/** The upper bound of the bucket the q-th request falls in. Null for an empty histogram. */
export function histogramQuantile(histogram: Histogram, q: number): number | null {
  const buckets = [...histogram.entries()].sort((a, b) => a[0] - b[0])
  const total = buckets.reduce((sum, [, count]) => sum + count, 0)
  if (total === 0) return null
  let cumulative = 0
  for (const [upper, count] of buckets) {
    cumulative += count
    if (cumulative >= q * total) return upper
  }
  return buckets.at(-1)![0]
}

/** Weights → the fraction of the run each generator carries. */
export function sharesOf(weights: number[]): number[] {
  const total = weights.reduce((sum, w) => sum + w, 0)
  return weights.map((w) => (total > 0 ? w / total : 0))
}

/**
 * Whether a profile is large enough to be cut this way. A generator whose slice
 * rounds to no virtual user would start, do nothing and report an empty result,
 * and the run would read as "three generators" when two carried it.
 */
export function splitProblem(maxVus: number, weights: number[]): string | null {
  if (weights.length <= 1) return null
  const smallest = Math.min(...sharesOf(weights))
  if (maxVus * smallest >= 1) return null
  return `${maxVus} virtual user${maxVus === 1 ? '' : 's'} cannot be spread across ${weights.length} load generators with these weights — the smallest share would get none. Use fewer generators, or more users.`
}

/**
 * The live counters of every generator as one. Each input is cumulative, so the
 * output is too, and the same interval arithmetic that charts one generator
 * charts the sum. `p95Ms` is the largest reported: an upper bound on the run's.
 */
export function mergeSnapshots(parts: Array<EngineSnapshot | null>): EngineSnapshot | null {
  const live = parts.filter((p): p is EngineSnapshot => p !== null)
  if (live.length === 0) return null
  if (live.length === 1 && parts.length === 1) return live[0]!
  const requests = live.reduce((sum, p) => sum + p.requests, 0)
  const p95s = live.map((p) => p.p95Ms).filter((v): v is number => v !== null)
  return {
    vus: live.reduce((sum, p) => sum + p.vus, 0),
    requests,
    failedRate: requests > 0 ? live.reduce((sum, p) => sum + p.failedRate * p.requests, 0) / requests : 0,
    avgMs: requests > 0 ? live.reduce((sum, p) => sum + p.avgMs * p.requests, 0) / requests : 0,
    p95Ms: p95s.length > 0 ? Math.max(...p95s) : null,
  }
}

const present = (values: Array<number | null>): number[] => values.filter((v): v is number => v !== null)

function mergeLatency(parts: Array<{ stats: LatencyStats; requests: number }>, histogram: Histogram | null): LatencyStats {
  const weighted = parts.filter((p) => p.stats.avg !== null && p.requests > 0)
  const weight = weighted.reduce((sum, p) => sum + p.requests, 0)
  const mins = present(parts.map((p) => p.stats.min))
  const maxes = present(parts.map((p) => p.stats.max))
  const min = mins.length > 0 ? Math.min(...mins) : null
  const max = maxes.length > 0 ? Math.max(...maxes) : null
  const quantile = (q: number, key: 'med' | 'p90' | 'p95' | 'p99'): number | null => {
    const fromHistogram = histogram ? histogramQuantile(histogram, q) : null
    if (fromHistogram !== null) {
      // a bucket's upper bound can overshoot the slowest request there was; the exact max is known
      return max !== null ? Math.min(fromHistogram, max) : fromHistogram
    }
    const reported = present(parts.map((p) => p.stats[key]))
    return reported.length > 0 ? Math.max(...reported) : null
  }
  return {
    avg: weight > 0 ? weighted.reduce((sum, p) => sum + p.stats.avg! * p.requests, 0) / weight : null,
    min,
    med: quantile(0.5, 'med'),
    max,
    p90: quantile(0.9, 'p90'),
    p95: quantile(0.95, 'p95'),
    p99: quantile(0.99, 'p99'),
  }
}

const histogramSize = (histogram: Histogram | null | undefined): number =>
  histogram ? [...histogram.values()].reduce((sum, count) => sum + count, 0) : 0

export interface MergeHistograms {
  overall: Histogram
  /** by step position: the histogram of `steps[i]` */
  steps: Array<Histogram | null>
}

/** Several generators' end-of-test results → the run's. `parts` is never empty. */
export function mergeSummaries(parts: RunSummary[], histograms: MergeHistograms | null): RunSummary {
  const requests = parts.reduce((sum, p) => sum + p.requests, 0)
  const overall = histograms && histogramSize(histograms.overall) > 0 ? histograms.overall : null

  const checkItems = new Map<string, CheckSummary>()
  for (const part of parts) {
    for (const item of part.checks.items ?? []) {
      const seen = checkItems.get(item.name) ?? { name: item.name, passes: 0, fails: 0 }
      seen.passes += item.passes
      seen.fails += item.fails
      checkItems.set(item.name, seen)
    }
  }

  // every generator ran the same program, so steps line up by position — a name
  // may repeat, a position cannot
  const steps: StepSummary[] = (parts[0]?.steps ?? []).map((first, i) => {
    const slices = parts.map((p) => p.steps[i]).filter((s): s is StepSummary => s !== undefined)
    const stepRequests = slices.reduce((sum, s) => sum + s.requests, 0)
    const rated = slices.filter((s) => s.failedRate !== null && s.requests > 0)
    const ratedRequests = rated.reduce((sum, s) => sum + s.requests, 0)
    const stepHistogram = histograms?.steps[i]
    return {
      name: first.name,
      requests: stepRequests,
      failedRate: ratedRequests > 0 ? rated.reduce((sum, s) => sum + s.failedRate! * s.requests, 0) / ratedRequests : null,
      ...mergeLatency(
        slices.map((s) => ({ stats: s, requests: s.requests })),
        histogramSize(stepHistogram) > 0 ? stepHistogram! : null,
      ),
    }
  })

  return {
    durationMs: Math.max(...parts.map((p) => p.durationMs)),
    requests,
    // each generator's own rate over its own clock; they ran side by side
    rps: parts.reduce((sum, p) => sum + p.rps, 0),
    failedRate: requests > 0 ? parts.reduce((sum, p) => sum + p.failedRate * p.requests, 0) / requests : 0,
    latency: mergeLatency(
      parts.map((p) => ({ stats: p.latency, requests: p.requests })),
      overall,
    ),
    vusMax: parts.reduce((sum, p) => sum + p.vusMax, 0),
    iterations: parts.reduce((sum, p) => sum + p.iterations, 0),
    checks: {
      passes: parts.reduce((sum, p) => sum + p.checks.passes, 0),
      fails: parts.reduce((sum, p) => sum + p.checks.fails, 0),
      items: [...checkItems.values()],
    },
    dataReceivedBytes: parts.reduce((sum, p) => sum + p.dataReceivedBytes, 0),
    dataSentBytes: parts.reduce((sum, p) => sum + p.dataSentBytes, 0),
    steps,
    merged: { generators: parts.length, percentiles: overall ? 'histogram' : 'upper_bound' },
  }
}

/**
 * A threshold held by the run only if EVERY generator held it.
 *
 * For a latency figure or a rate this is sufficient, in either direction: if
 * each generator's p95 is under 500ms then so is the p95 of all of them, and
 * the same goes for "above". It is also stricter than necessary — one slow
 * generator fails a threshold the merged figure might have passed — and that is
 * the side to err on: a verdict that can only be wrong by failing.
 *
 * A threshold a generator gave no verdict for is failed, as it is for one.
 */
export function mergeThresholds(parts: ThresholdResult[][]): ThresholdResult[] {
  const labels: string[] = []
  for (const part of parts) for (const t of part) if (!labels.includes(t.label)) labels.push(t.label)
  return labels.map((label) => ({
    label,
    ok: parts.every((part) => {
      const own = part.filter((t) => t.label === label)
      return own.length > 0 && own.every((t) => t.ok)
    }),
  }))
}

/** What one generator of a distributed run was asked to carry, and how it ended. */
export interface GeneratorRecord {
  runnerId: string | null
  label: string
  /** platform · tcp · ssh · k8s */
  kind: string
  weight: number
  /** 0..1 */
  share: number
  /** pending · running · completed · threshold_failed · failed · stopped */
  status: string
  error: string | null
  /** its own end-of-test figures; null when it left no report */
  result: { requests: number; rps: number; failedRate: number; avgMs: number | null; p95Ms: number | null; vusMax: number } | null
}

export const generatorResult = (summary: RunSummary): NonNullable<GeneratorRecord['result']> => ({
  requests: summary.requests,
  rps: summary.rps,
  failedRate: summary.failedRate,
  avgMs: summary.latency.avg,
  p95Ms: summary.latency.p95,
  vusMax: summary.vusMax,
})
