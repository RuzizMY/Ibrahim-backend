import type { estypes } from '@elastic/elasticsearch'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { slos } from '../../db/schema/observe.js'
import { esClient } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { normalizeMapping, type ScrapeConfig } from '../observe/schemas.js'
import { METRIC_INDEX, type MonitoredServiceRow } from '../observe/service.js'
import { sliMetricKeys, type SliConfig } from './schemas.js'

export type SloRow = typeof slos.$inferSelect

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/** The burn-rate windows a status read reports — the short and long halves of every tier. */
export const STATUS_BURN_WINDOWS = { '5m': 5 * 60_000, '30m': 30 * 60_000, '1h': HOUR_MS, '6h': 6 * HOUR_MS, '72h': 72 * HOUR_MS } as const

/** Below this share of budget left the SLO reads `at-risk` — early enough to slow a rollout down. */
const AT_RISK_REMAINING_PCT = 25

export async function loadSlo(workspaceId: string, id: string): Promise<SloRow> {
  const [row] = await db
    .select()
    .from(slos)
    .where(and(eq(slos.id, id), eq(slos.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('slo', id)
  return row
}

/** An SLI over a metric nothing collects would read "no data" forever, and nobody would know why. */
export function assertSliMapped(service: MonitoredServiceRow, sli: SliConfig): void {
  const mapping = normalizeMapping((service.scrape as ScrapeConfig).mapping)
  const missing = sliMetricKeys(sli).filter((key) => !mapping[key])
  if (missing.length > 0) {
    throw errors.badRequest('unknown_metric', `service "${service.name}" does not map: ${missing.join(', ')}`)
  }
}

// ---- budget math (pure) -------------------------------------------------------------

export interface SliCounts {
  bad: number
  total: number
}

/** Share of events the objective allows to be bad: 99.9 → 0.001. */
export const allowedBadFraction = (objectivePct: number): number => 1 - objectivePct / 100

/**
 * How many times faster than "exactly on budget" the window burned. 1 spends the whole
 * budget over the SLO window; 14.4 spends a 30-day budget in about two days. Null when
 * the window holds no events — no traffic is not a burn rate of zero, it is no answer.
 */
export function burnRate(counts: SliCounts, objectivePct: number): number | null {
  if (counts.total <= 0) return null
  return Math.min(1, counts.bad / counts.total) / allowedBadFraction(objectivePct)
}

/** The burn rate that spends `budgetPct` of the budget inside `longWindowMs`. */
export function burnRateThreshold(budgetPct: number, windowDays: number, longWindowMs: number): number {
  return round(((budgetPct / 100) * windowDays * DAY_MS) / longWindowMs, 4)
}

const round = (n: number, dp = 4): number => {
  const f = 10 ** dp
  return Math.round(n * f) / f
}

export type BudgetStatus = 'healthy' | 'at-risk' | 'exhausted' | 'no-data'

export interface BudgetSummary {
  /** share of good events over the whole window, in percent */
  sliPct: number | null
  bad: number
  total: number
  allowedBadPct: number
  /** share of the budget already spent; past 100 when the SLO is broken */
  consumedPct: number | null
  remainingPct: number | null
  status: BudgetStatus
}

export function summarizeBudget(counts: SliCounts, objectivePct: number): BudgetSummary {
  const rate = burnRate(counts, objectivePct)
  const consumedPct = rate === null ? null : round(rate * 100, 2)
  const remainingPct = consumedPct === null ? null : round(100 - consumedPct, 2)
  const status: BudgetStatus =
    remainingPct === null ? 'no-data' : remainingPct <= 0 ? 'exhausted' : remainingPct < AT_RISK_REMAINING_PCT ? 'at-risk' : 'healthy'
  return {
    sliPct: counts.total > 0 ? round((1 - Math.min(1, counts.bad / counts.total)) * 100, 4) : null,
    bad: round(counts.bad),
    total: round(counts.total),
    allowedBadPct: round(100 - objectivePct, 4),
    consumedPct,
    remainingPct,
    status,
  }
}

/**
 * When the rest of the budget runs out if the current burn holds. A projection on a
 * rolling window, so it only says "at this pace": old bad events also age out.
 */
export function projectExhaustion(remainingPct: number | null, currentBurn: number | null, windowDays: number, now: number): string | null {
  if (remainingPct === null || currentBurn === null || remainingPct <= 0 || currentBurn <= 0) return null
  const msLeft = ((remainingPct / 100) * windowDays * DAY_MS) / currentBurn
  return new Date(now + msLeft).toISOString()
}

// ---- measurement (ibrahim-metrics) ----------------------------------------------------

/** Sub-aggregations that turn a set of points into `bad` and `total` for this SLI. */
function countAggs(sli: SliConfig): Record<string, estypes.AggregationsAggregationContainer> {
  if (sli.type === 'ratio') {
    return {
      bad: { filter: { term: { metric: sli.bad } }, aggregations: { v: { sum: { field: 'value' } } } },
      total: { filter: { term: { metric: sli.total } }, aggregations: { v: { sum: { field: 'value' } } } },
    }
  }
  return {
    bad: { filter: { bool: { filter: [{ term: { metric: sli.metric } }, { range: { value: { gt: sli.thresholdMs } } }] } } },
    total: { filter: { term: { metric: sli.metric } } },
  }
}

interface CountBucket {
  bad?: { doc_count?: number; v?: { value?: number | null } }
  total?: { doc_count?: number; v?: { value?: number | null } }
}

function readCounts(sli: SliConfig, bucket: CountBucket | undefined): SliCounts {
  if (sli.type === 'ratio') {
    return { bad: Math.max(0, bucket?.bad?.v?.value ?? 0), total: Math.max(0, bucket?.total?.v?.value ?? 0) }
  }
  return { bad: bucket?.bad?.doc_count ?? 0, total: bucket?.total?.doc_count ?? 0 }
}

const baseFilter = (slo: Pick<SloRow, 'workspaceId' | 'serviceId'>, sli: SliConfig, fromMs: number, toMs: number) => [
  { term: { workspaceId: slo.workspaceId } },
  { term: { serviceId: slo.serviceId } },
  { terms: { metric: sliMetricKeys(sli) } },
  { range: { '@timestamp': { gte: new Date(fromMs).toISOString(), lte: new Date(toMs).toISOString() } } },
]

/**
 * Bad and total events over several trailing windows, in ONE search: the widest window
 * bounds the query and each window is a filter inside it. A status read and a burn-rate
 * rule both need two to six windows, and six round trips per evaluation add up.
 */
export async function measureWindows(
  slo: Pick<SloRow, 'workspaceId' | 'serviceId' | 'sli'>,
  windowsMs: number[],
  now = Date.now(),
): Promise<SliCounts[]> {
  const sli = slo.sli as SliConfig
  const widest = Math.max(...windowsMs)
  const aggregations: Record<string, estypes.AggregationsAggregationContainer> = {}
  windowsMs.forEach((ms, i) => {
    aggregations[`w${i}`] = {
      filter: { range: { '@timestamp': { gte: new Date(now - ms).toISOString() } } },
      aggregations: countAggs(sli),
    }
  })
  const res = await esClient.search({
    index: METRIC_INDEX,
    size: 0,
    query: { bool: { filter: baseFilter(slo, sli, now - widest, now) } },
    aggregations,
  })
  const aggs = (res.aggregations ?? {}) as Record<string, CountBucket>
  return windowsMs.map((_, i) => readCounts(sli, aggs[`w${i}`]))
}

export interface SloStatus {
  sloId: string
  objectivePct: number
  windowDays: number
  measuredAt: string
  budget: BudgetSummary
  burnRates: Record<keyof typeof STATUS_BURN_WINDOWS, number | null>
  /** when the budget runs out at the last hour's burn rate; null when it is not burning */
  projectedExhaustionAt: string | null
}

export async function getSloStatus(slo: SloRow, now = Date.now()): Promise<SloStatus> {
  const burnKeys = Object.keys(STATUS_BURN_WINDOWS) as Array<keyof typeof STATUS_BURN_WINDOWS>
  const windows = [slo.windowDays * DAY_MS, ...burnKeys.map((k) => STATUS_BURN_WINDOWS[k])]
  const [whole, ...burns] = await measureWindows(slo, windows, now)
  const budget = summarizeBudget(whole!, slo.objectivePct)
  const burnRates = Object.fromEntries(
    burnKeys.map((k, i) => {
      const rate = burnRate(burns[i]!, slo.objectivePct)
      return [k, rate === null ? null : round(rate, 4)]
    }),
  ) as SloStatus['burnRates']
  return {
    sloId: slo.id,
    objectivePct: slo.objectivePct,
    windowDays: slo.windowDays,
    measuredAt: new Date(now).toISOString(),
    budget,
    burnRates,
    projectedExhaustionAt: projectExhaustion(budget.remainingPct, burnRates['1h'], slo.windowDays, now),
  }
}

export interface HistoryBucket {
  time: string
  bad: number
  total: number
  /** this bucket's own SLI, in percent */
  sliPct: number | null
  /** budget left counting only the window up to the end of this bucket */
  remainingPct: number | null
}

/**
 * The budget across the window, oldest first, for a burn-down chart. `remainingPct` is
 * cumulative from the window's start — so the last bucket matches the status read —
 * and an empty bucket carries the previous figure forward rather than inventing one.
 */
export async function getSloHistory(slo: SloRow, buckets: number, now = Date.now()): Promise<{ interval: string; buckets: HistoryBucket[] }> {
  const sli = slo.sli as SliConfig
  const windowMs = slo.windowDays * DAY_MS
  const intervalS = Math.max(60, Math.floor(windowMs / buckets / 1000))
  const intervalMs = intervalS * 1000
  const from = now - windowMs
  const res = await esClient.search({
    index: METRIC_INDEX,
    size: 0,
    query: { bool: { filter: baseFilter(slo, sli, from, now) } },
    aggregations: {
      h: {
        date_histogram: {
          field: '@timestamp',
          fixed_interval: `${intervalS}s`,
          // anchored on `now`, as the service summary does, so the newest bucket ends at now
          offset: `${now % intervalMs}ms`,
          min_doc_count: 0,
          extended_bounds: { min: from, max: now },
        },
        aggregations: countAggs(sli),
      },
    },
  })
  const raw = ((res.aggregations?.h as { buckets?: Array<CountBucket & { key?: number }> } | undefined)?.buckets ?? []).filter(
    (b) => typeof b.key === 'number' && b.key + intervalMs > from,
  )
  let cumBad = 0
  let cumTotal = 0
  let remaining: number | null = null
  const out = raw.map((b) => {
    const counts = readCounts(sli, b)
    cumBad += counts.bad
    cumTotal += counts.total
    if (cumTotal > 0) remaining = summarizeBudget({ bad: cumBad, total: cumTotal }, slo.objectivePct).remainingPct
    return {
      time: new Date(b.key!).toISOString(),
      bad: round(counts.bad),
      total: round(counts.total),
      sliPct: counts.total > 0 ? round((1 - Math.min(1, counts.bad / counts.total)) * 100, 4) : null,
      remainingPct: remaining,
    }
  })
  return { interval: `${intervalS}s`, buckets: out }
}
