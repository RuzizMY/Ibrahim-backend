import { and, asc, eq, gte, sql } from 'drizzle-orm'
import type { V1Node, V1Pod } from '@kubernetes/client-node'
import { db } from '../../db/index.js'
import { k8sCapacityDaily } from '../../db/schema/k8s.js'
import { parseCpu, parseMemory, podRequests, poolOf } from './nodepools.js'
import type { ClusterRow } from './service.js'

/**
 * docs/KUBE.md "Capacity forecast, not only current capacity".
 *
 * The health probe already lists every node and pod each minute, so it folds
 * them into per-pool totals (`poolSamples`, pure) and upserts one row per
 * cluster · pool · UTC day keeping the PEAK requests (`recordCapacity`). The
 * forecast is a least-squares line through those daily peaks — requests, not
 * usage, because requests are what decide whether the next copy fits.
 *
 * What it refuses to do: forecast from fewer than three days, call a flat or
 * shrinking trend a deadline, or report a date when the fit explains little of
 * the movement — those read as `confidence: low` with the reason said.
 */

export interface PoolSample {
  pool: string
  nodes: number
  cpuAllocatable: number
  memoryAllocatable: number
  cpuRequested: number
  memoryRequested: number
  podsPending: number
}

/** Fold one probe's nodes + pods into per-pool totals. Finished pods hold no requests. */
export function poolSamples(nodes: V1Node[], pods: V1Pod[]): PoolSample[] {
  const poolByNode = new Map<string, string>()
  const out = new Map<string, PoolSample>()
  const sample = (pool: string): PoolSample => {
    let s = out.get(pool)
    if (!s) {
      s = { pool, nodes: 0, cpuAllocatable: 0, memoryAllocatable: 0, cpuRequested: 0, memoryRequested: 0, podsPending: 0 }
      out.set(pool, s)
    }
    return s
  }
  for (const node of nodes) {
    const pool = poolOf(node.metadata?.labels ?? {}).name
    poolByNode.set(node.metadata?.name ?? '', pool)
    const s = sample(pool)
    s.nodes += 1
    s.cpuAllocatable += parseCpu(node.status?.allocatable?.cpu)
    s.memoryAllocatable += parseMemory(node.status?.allocatable?.memory)
  }
  let pendingUnplaced = 0
  for (const pod of pods) {
    const phase = pod.status?.phase
    if (phase === 'Succeeded' || phase === 'Failed') continue
    const node = pod.spec?.nodeName
    if (!node) {
      if (phase === 'Pending') pendingUnplaced += 1
      continue
    }
    const pool = poolByNode.get(node)
    if (!pool) continue
    const req = podRequests(pod.spec)
    const s = sample(pool)
    s.cpuRequested += req.cpu
    s.memoryRequested += req.memory
    if (phase === 'Pending') s.podsPending += 1
  }
  // a pod no machine took belongs to no pool yet — it is the cluster's pressure, counted once
  if (pendingUnplaced > 0) {
    const all = [...out.values()]
    const target = all.sort((a, b) => b.nodes - a.nodes)[0]
    if (target) target.podsPending += pendingUnplaced
  }
  return [...out.values()]
}

/** Upsert today's row per pool, keeping the day's peak requests and the latest allocatable. */
export async function recordCapacity(cluster: Pick<ClusterRow, 'id' | 'workspaceId'>, samples: PoolSample[], now = new Date()): Promise<void> {
  if (samples.length === 0) return
  const day = now.toISOString().slice(0, 10)
  for (const s of samples) {
    await db
      .insert(k8sCapacityDaily)
      .values({
        workspaceId: cluster.workspaceId,
        clusterId: cluster.id,
        day,
        pool: s.pool,
        nodes: s.nodes,
        cpuAllocatable: s.cpuAllocatable,
        memoryAllocatable: s.memoryAllocatable,
        cpuRequestedPeak: s.cpuRequested,
        memoryRequestedPeak: s.memoryRequested,
        podsPendingPeak: s.podsPending,
        samples: 1,
      })
      .onConflictDoUpdate({
        target: [k8sCapacityDaily.clusterId, k8sCapacityDaily.day, k8sCapacityDaily.pool],
        set: {
          nodes: s.nodes,
          cpuAllocatable: s.cpuAllocatable,
          memoryAllocatable: s.memoryAllocatable,
          cpuRequestedPeak: sql`GREATEST(${k8sCapacityDaily.cpuRequestedPeak}, ${s.cpuRequested})`,
          memoryRequestedPeak: sql`GREATEST(${k8sCapacityDaily.memoryRequestedPeak}, ${s.memoryRequested})`,
          podsPendingPeak: sql`GREATEST(${k8sCapacityDaily.podsPendingPeak}, ${s.podsPending})`,
          samples: sql`${k8sCapacityDaily.samples} + 1`,
          updatedAt: now.toISOString(),
        },
      })
  }
}

// ---- forecast (pure) --------------------------------------------------------------------

export interface DailyCapacity {
  day: string
  pool: string
  nodes: number
  cpuAllocatable: number
  memoryAllocatable: number
  cpuRequestedPeak: number
  memoryRequestedPeak: number
  podsPendingPeak: number
}

export interface ResourceForecast {
  /** latest requested ÷ allocatable, 0..1+ — null when nothing is allocatable */
  share: number | null
  /** change in requests per day, in cores or bytes; null without a trend */
  slopePerDay: number | null
  /** days until requests reach 85% / 100% of today's allocatable; null = not on that path */
  daysToTight: number | null
  daysToFull: number | null
  /** fraction of the day-to-day movement the line explains */
  r2: number | null
}

export type ForecastConfidence = 'high' | 'medium' | 'low'

export interface PoolForecast {
  pool: string
  days: number
  nodes: number
  cpu: ResourceForecast
  memory: ResourceForecast
  /** the resource that runs out first */
  limiting: 'cpu' | 'memory' | null
  confidence: ForecastConfidence
  /** why the confidence is what it is */
  reason: string
  /** "apps is 82% allocated (memory) and on course to be full in about 12 days." */
  sentence: string
  podsPendingPeak: number
  history: Array<{ day: string; cpuShare: number | null; memoryShare: number | null }>
}

export const TIGHT_SHARE = 0.85
const MIN_DAYS = 3

/** Least-squares fit over (x, y). */
export function linearFit(points: Array<[number, number]>): { slope: number; intercept: number; r2: number } | null {
  const n = points.length
  if (n < 2) return null
  const mx = points.reduce((s, [x]) => s + x, 0) / n
  const my = points.reduce((s, [, y]) => s + y, 0) / n
  let sxx = 0
  let sxy = 0
  let syy = 0
  for (const [x, y] of points) {
    sxx += (x - mx) ** 2
    sxy += (x - mx) * (y - my)
    syy += (y - my) ** 2
  }
  if (sxx === 0) return null
  const slope = sxy / sxx
  const intercept = my - slope * mx
  // a perfectly flat series is perfectly explained by a flat line
  const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy)
  return { slope, intercept, r2 }
}

function forecastResource(rows: DailyCapacity[], requested: (r: DailyCapacity) => number, allocatable: (r: DailyCapacity) => number): ResourceForecast {
  const latest = rows[rows.length - 1]
  const alloc = latest ? allocatable(latest) : 0
  const share = latest && alloc > 0 ? requested(latest) / alloc : null
  if (rows.length < MIN_DAYS || alloc <= 0) return { share, slopePerDay: null, daysToTight: null, daysToFull: null, r2: null }
  const t0 = Date.parse(`${rows[0]!.day}T00:00:00Z`)
  const fit = linearFit(rows.map((r) => [(Date.parse(`${r.day}T00:00:00Z`) - t0) / 86_400_000, requested(r)]))
  if (!fit) return { share, slopePerDay: null, daysToTight: null, daysToFull: null, r2: null }
  const now = requested(latest!)
  const until = (target: number): number | null => {
    if (now >= target) return 0
    if (fit.slope <= 0) return null
    // a hair of float error must not add a whole day (3.3 / 0.3 = 11.000000000000002)
    return Math.ceil((target - now) / fit.slope - 1e-9)
  }
  return {
    share,
    slopePerDay: fit.slope,
    daysToTight: until(alloc * TIGHT_SHARE),
    daysToFull: until(alloc),
    r2: fit.r2,
  }
}

/** Forecast one pool from its daily rows (any order). */
export function forecastPool(pool: string, input: DailyCapacity[]): PoolForecast {
  const rows = input.filter((r) => r.pool === pool).sort((a, b) => a.day.localeCompare(b.day))
  const latest = rows[rows.length - 1]
  const cpu = forecastResource(rows, (r) => r.cpuRequestedPeak, (r) => r.cpuAllocatable)
  const memory = forecastResource(rows, (r) => r.memoryRequestedPeak, (r) => r.memoryAllocatable)

  const firstFull = (f: ResourceForecast) => f.daysToFull ?? Number.POSITIVE_INFINITY
  const limiting: 'cpu' | 'memory' | null =
    cpu.share == null && memory.share == null
      ? null
      : firstFull(cpu) !== firstFull(memory)
        ? firstFull(cpu) < firstFull(memory)
          ? 'cpu'
          : 'memory'
        : (cpu.share ?? 0) >= (memory.share ?? 0)
          ? 'cpu'
          : 'memory'
  const lim = limiting === 'memory' ? memory : cpu

  // a fleet that resized during the window makes "days until full of TODAY's size" shaky
  const resized = rows.some((r) => r.nodes !== latest?.nodes)
  let confidence: ForecastConfidence
  let reason: string
  if (rows.length < MIN_DAYS) {
    confidence = 'low'
    reason = `Only ${rows.length} day${rows.length === 1 ? '' : 's'} of history — a trend needs at least ${MIN_DAYS}.`
  } else if (lim.r2 == null || lim.r2 < 0.4) {
    confidence = 'low'
    reason = 'Requests move up and down more than they trend — no reliable direction.'
  } else if (rows.length < 14 || lim.r2 < 0.75 || resized) {
    confidence = 'medium'
    reason = resized
      ? 'The pool changed size during the window, so the trend is measured against a moving capacity.'
      : `${rows.length} days of history; the trend explains ${Math.round(lim.r2 * 100)}% of the movement.`
  } else {
    confidence = 'high'
    reason = `${rows.length} days of history; the trend explains ${Math.round(lim.r2 * 100)}% of the movement.`
  }

  const pct = lim.share == null ? null : Math.round(lim.share * 100)
  let sentence: string
  if (pct == null) sentence = `${pool}: no allocatable capacity was read.`
  else if (lim.daysToFull === 0) sentence = `${pool} is full (${limiting}) — new copies will wait for room.`
  else if (lim.daysToFull != null && confidence !== 'low')
    sentence = `${pool} is ${pct}% allocated (${limiting}) and on course to be full in about ${lim.daysToFull} day${lim.daysToFull === 1 ? '' : 's'}.`
  else if (lim.slopePerDay != null && lim.slopePerDay <= 0 && confidence !== 'low')
    sentence = `${pool} is ${pct}% allocated (${limiting}) and not growing.`
  else sentence = `${pool} is ${pct}% allocated (${limiting}).`

  return {
    pool,
    days: rows.length,
    nodes: latest?.nodes ?? 0,
    cpu,
    memory,
    limiting,
    confidence,
    reason,
    sentence,
    podsPendingPeak: latest?.podsPendingPeak ?? 0,
    history: rows.map((r) => ({
      day: r.day,
      cpuShare: r.cpuAllocatable > 0 ? r.cpuRequestedPeak / r.cpuAllocatable : null,
      memoryShare: r.memoryAllocatable > 0 ? r.memoryRequestedPeak / r.memoryAllocatable : null,
    })),
  }
}

export interface CapacityForecastResponse {
  clusterId: string
  windowDays: number
  pools: PoolForecast[]
  generatedAt: string
}

export async function capacityForecast(cluster: ClusterRow, windowDays: number): Promise<CapacityForecastResponse> {
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString().slice(0, 10)
  const rows = await db
    .select()
    .from(k8sCapacityDaily)
    .where(and(eq(k8sCapacityDaily.clusterId, cluster.id), gte(k8sCapacityDaily.day, since)))
    .orderBy(asc(k8sCapacityDaily.day))
  const pools = [...new Set(rows.map((r) => r.pool))]
  return {
    clusterId: cluster.id,
    windowDays,
    pools: pools
      .map((p) => forecastPool(p, rows))
      .sort((a, b) => (a.limiting ? (a[a.limiting].daysToFull ?? 1e9) : 1e9) - (b.limiting ? (b[b.limiting].daysToFull ?? 1e9) : 1e9)),
    generatedAt: new Date().toISOString(),
  }
}
