import type { Redis } from 'ioredis'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import type { Config, Secrets } from '../data-sources/drivers.js'
import { getPool } from '../data-sources/pools.js'
import { loadSourceSecrets } from '../data-sources/service.js'
import { collectCounts, collectRecentAlerts, type OverviewCounts, type RecentAlert } from './registry.js'

/**
 * §19 overview aggregation — fan-out to every ES source in the workspace in
 * parallel, per-source timeout 2s. A slow or dead source becomes
 * `health: "red"` with a reason; it never blocks or fails the response
 * (NFR 7.3).
 */

const SOURCE_TIMEOUT_MS = 2_000
const CACHE_TTL_S = 15

type Health = 'green' | 'yellow' | 'red'

export interface OverviewResponse {
  clusters: Array<{ sourceId: string; name: string; health: Health; reason?: string }>
  aggregateHealth: Health
  totalIndices: number
  totalDocs: number
  activeNodes: number
  /** error docs / all docs over the last 24h, 0..1 */
  errorRate24h: number
  errorRateSeries: Array<{ time: string; value: number }>
  recentAlerts: RecentAlert[]
  counts: OverviewCounts
}

interface SourceStats {
  health: Health
  indices: number
  docs: number
  nodes: number
  /** hourly buckets: time → { errors, total } */
  series: Array<{ time: string; errors: number; total: number }>
  errors24h: number
  total24h: number
}

interface EsSourceRow {
  id: string
  name: string
  config: Config
}

/**
 * Error-doc convention: `level:error` on the source's default index pattern
 * (`{indexPrefix}*`) with an `@timestamp` time field. TODO: make the error
 * query configurable per workspace (§19 note) once workspace settings exist.
 */
const ERROR_QUERY = { match: { level: 'error' } }
const TIME_FIELD = '@timestamp'

/** Object indirection so tests can spy on per-source ES traffic (cache assertion). */
export const esOverview = {
  async stats(source: EsSourceRow, secrets: Secrets): Promise<SourceStats> {
    const pool = getPool(source.id, 'elasticsearch', source.config, secrets)
    if (pool.kind !== 'elasticsearch') throw new Error('not an elasticsearch source')
    const client = pool.client

    const index = `${source.config.indexPrefix ?? ''}*`
    const [cluster, errorAgg] = await Promise.all([
      client.cluster.stats(),
      client.search({
        index,
        size: 0,
        track_total_hits: true,
        query: { range: { [TIME_FIELD]: { gte: 'now-24h', lte: 'now' } } },
        aggregations: {
          series: {
            date_histogram: { field: TIME_FIELD, fixed_interval: '1h', min_doc_count: 0 },
            aggregations: { errors: { filter: ERROR_QUERY } },
          },
        },
      }),
    ])

    const buckets =
      (
        errorAgg.aggregations?.series as {
          buckets?: Array<{ key: number; key_as_string?: string; doc_count: number; errors: { doc_count: number } }>
        }
      )?.buckets ?? []
    const series = buckets.map((b) => ({
      time: b.key_as_string ?? new Date(b.key).toISOString(),
      errors: b.errors.doc_count,
      total: b.doc_count,
    }))
    const total24h =
      typeof errorAgg.hits.total === 'number' ? errorAgg.hits.total : (errorAgg.hits.total?.value ?? 0)

    return {
      health: normalizeHealth(String(cluster.status)),
      indices: cluster.indices?.count ?? 0,
      docs: cluster.indices?.docs?.count ?? 0,
      nodes: cluster.nodes?.count?.total ?? 0,
      series,
      errors24h: series.reduce((sum, b) => sum + b.errors, 0),
      total24h,
    }
  },
}

const normalizeHealth = (status: string): Health =>
  status === 'green' || status === 'yellow' || status === 'red' ? status : 'red'

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

const worstOf = (healths: Health[]): Health =>
  healths.includes('red') ? 'red' : healths.includes('yellow') ? 'yellow' : 'green'

const rate = (errors: number, total: number): number => (total > 0 ? Math.round((errors / total) * 10_000) / 10_000 : 0)

async function computeOverview(workspaceId: string): Promise<OverviewResponse> {
  const sources = await db
    .select({ id: dataSources.id, name: dataSources.name, config: dataSources.config })
    .from(dataSources)
    .where(and(eq(dataSources.workspaceId, workspaceId), eq(dataSources.type, 'elasticsearch')))

  const [results, recentAlerts, counts] = await Promise.all([
    Promise.all(
      sources.map(async (row) => {
        const source: EsSourceRow = { id: row.id, name: row.name, config: row.config as Config }
        try {
          const secrets = await loadSourceSecrets(row.id)
          const stats = await withTimeout(esOverview.stats(source, secrets), SOURCE_TIMEOUT_MS)
          return { source, stats }
        } catch (err) {
          return { source, reason: err instanceof Error ? err.message : String(err) }
        }
      }),
    ),
    collectRecentAlerts(workspaceId),
    collectCounts(workspaceId),
  ])

  const clusters = results.map(({ source, stats, reason }) =>
    stats
      ? { sourceId: source.id, name: source.name, health: stats.health }
      : { sourceId: source.id, name: source.name, health: 'red' as const, reason },
  )
  const ok = results.flatMap((r) => (r.stats ? [r.stats] : []))

  // merge per-source hourly buckets (fixed_interval aligns them on hour marks)
  const merged = new Map<string, { errors: number; total: number }>()
  for (const stats of ok) {
    for (const bucket of stats.series) {
      const slot = merged.get(bucket.time) ?? { errors: 0, total: 0 }
      slot.errors += bucket.errors
      slot.total += bucket.total
      merged.set(bucket.time, slot)
    }
  }
  const errorRateSeries = [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([time, { errors, total }]) => ({ time, value: rate(errors, total) }))

  return {
    clusters,
    aggregateHealth: worstOf(clusters.map((c) => c.health)),
    totalIndices: ok.reduce((sum, s) => sum + s.indices, 0),
    totalDocs: ok.reduce((sum, s) => sum + s.docs, 0),
    activeNodes: ok.reduce((sum, s) => sum + s.nodes, 0),
    errorRate24h: rate(
      ok.reduce((sum, s) => sum + s.errors24h, 0),
      ok.reduce((sum, s) => sum + s.total24h, 0),
    ),
    errorRateSeries,
    recentAlerts,
    counts,
  }
}

/** 15s per-workspace Redis cache (§19 poll-friendly); cache errors fall through to a live compute. */
export async function getOverview(redis: Redis, workspaceId: string): Promise<OverviewResponse> {
  const key = `overview:${workspaceId}`
  const cached = await redis.get(key).catch(() => null)
  if (cached) return JSON.parse(cached) as OverviewResponse

  const result = await computeOverview(workspaceId)
  await redis.set(key, JSON.stringify(result), 'EX', CACHE_TTL_S).catch(() => {})
  return result
}
