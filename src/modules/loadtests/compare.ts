import type { RunSummary } from './engine.js'

/**
 * K6_TESTING L3 — did a run regress against its baseline?
 *
 * The same rules the run page's regression table applies
 * (`lib/loadtest-compare.ts` in the frontend), here because a pipeline gate, a
 * workflow and an alert rule decide on them with nobody looking at a table. If
 * one side changes its thresholds, the other must: a gate that fails a build
 * the page calls "same" is a gate nobody trusts.
 */

/** Latency must move by both a share AND an absolute amount: 2ms → 3ms is +50% and is noise. */
const LATENCY_SHARE = 0.1
const LATENCY_MS = 5
/** error rate is compared in percentage points, 0.005 = half a point */
const ERROR_POINTS = 0.005

export interface Regression {
  measure: string
  base: number
  now: number
  /** in the reader's words: "p95 480ms → 720ms (+50%)" */
  text: string
}

const ms = (v: number): string => (v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${Math.round(v)}ms`)
const pct = (base: number, now: number): string => (base > 0 ? ` (+${Math.round(((now - base) / base) * 100)}%)` : '')

function latency(measure: string, base: number | null, now: number | null): Regression[] {
  if (base == null || now == null) return []
  const diff = now - base
  if (diff < LATENCY_MS || diff < base * LATENCY_SHARE) return []
  return [{ measure, base, now, text: `${measure} ${ms(base)} → ${ms(now)}${pct(base, now)}` }]
}

/** Only what got WORSE. Throughput is left out: under a gate it follows from load, not from the system. */
export function regressions(base: RunSummary, now: RunSummary): Regression[] {
  const out = [...latency('p95', base.latency.p95, now.latency.p95), ...latency('p99', base.latency.p99, now.latency.p99)]
  if (now.failedRate - base.failedRate >= ERROR_POINTS) {
    out.push({
      measure: 'error rate',
      base: base.failedRate,
      now: now.failedRate,
      text: `error rate ${(base.failedRate * 100).toFixed(2)}% → ${(now.failedRate * 100).toFixed(2)}%`,
    })
  }
  const before = new Map(base.steps.map((s) => [s.name, s]))
  for (const step of now.steps) {
    const old = before.get(step.name)
    if (old) out.push(...latency(`"${step.name}" p95`, old.p95, step.p95))
  }
  return out
}

/** p95 against the baseline as a percentage: +50 = half again as slow. Null when it cannot be said. */
export function p95ChangePercent(base: RunSummary, now: RunSummary): number | null {
  const b = base.latency.p95
  const n = now.latency.p95
  return b == null || n == null || b <= 0 ? null : ((n - b) / b) * 100
}
