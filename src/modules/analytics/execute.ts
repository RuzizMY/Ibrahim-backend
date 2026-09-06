import { createHash, randomUUID } from 'node:crypto'
import type { Redis } from 'ioredis'
import { emitEvent, esClient } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { loadSource } from '../data-sources/service.js'
import { loadFileRows } from '../datasets/source.js'
import { datasetSourceOf, loadDataset } from '../datasets/service.js'
import { queryProxy } from '../query-proxy/service.js'
import { compileEs, flattenEs } from './es.js'
import { loadCatalog, planFields, planQuery, type QueryPlan } from './plan.js'
import type { PolicyEffect, SecurityContext } from './policy.js'
import { executeOverRows } from './rows.js'
import { compileSql, type SqlDialect } from './sql.js'
import type { AnalyticsQuery } from './schemas.js'

/**
 * PLAN_12 D0 — execution (§7, §8).
 *
 * One entry point for every analytic read: plan → compile → `query-proxy` →
 * normalize. Caching, the execution log and the metric all live here, so a
 * dashboard panel, a preview, a scheduled digest and (later) an AI-generated
 * chart are all the same code path with the same bounds.
 */

export interface AnalyticsResult {
  queryId: string
  fields: ReturnType<typeof planFields>
  rows: Array<Record<string, unknown>>
  rowCount: number
  truncated: boolean
  elapsedMs: number
  fromCache: boolean
  /** the compiled statement, returned only when the caller asks to explain */
  sql?: string
}

export interface ExecuteOptions {
  /** attribution for the execution log */
  userId?: string | null
  dashboardId?: string | null
  panelId?: string | null
  /** hard row cap below the model's own limit — preview uses it */
  maxRows?: number
  /** include the compiled statement in the response (editor "show SQL") */
  explain?: boolean
  now?: Date
  /**
   * PLAN_12 D5 — who is asking. The planner appends this caller's row
   * restriction and refuses their masked fields. Absent means no policy is
   * applied, so every call site that HAS a caller must pass one; the ones that
   * do not are internal and already run inside a caller's own request.
   */
  security?: SecurityContext | null
}

const SQL_DIALECTS: Record<string, SqlDialect> = { postgresql: 'postgresql', mysql: 'mysql' }

/**
 * Cache key hashes the whole model plus the dataset's current query text, so
 * editing either rotates the key and stale rows are never served.
 *
 * PLAN_12 D5 — and the caller's RESOLVED restriction, because two people asking
 * the identical question are entitled to different rows. Hashing the effect
 * rather than the user id keeps the cache shared between everyone a policy
 * treats the same way, which is the whole workspace when there are no policies.
 */
function cacheKey(
  workspaceId: string,
  query: AnalyticsQuery,
  /** the dataset's whole source object — a file's sheet or delimiter rotates the key too */
  datasetQuery: unknown,
  policy: PolicyEffect,
): string {
  const scope =
    policy.applied.length === 0
      ? null
      : { filters: policy.filters, masked: [...policy.masked].sort(), maskSensitive: policy.maskSensitive }
  const hash = createHash('sha256').update(JSON.stringify({ query, datasetQuery, scope })).digest('hex')
  return `analytics:${workspaceId}:${query.datasetId}:${hash}`
}

function recordExecution(entry: {
  workspaceId: string
  queryId: string
  datasetId: string
  dashboardId?: string | null
  panelId?: string | null
  userId?: string | null
  elapsedMs: number
  rows: number
  truncated: boolean
  fromCache: boolean
  status: number
  error?: string | null
  /** PLAN_12 D5 — which dataset policies restricted this run */
  policies?: string[]
}): void {
  // §8's execution log. The event store already carries this platform's
  // high-volume records — a Postgres table per chart render would not survive
  // one busy dashboard.
  emitEvent({
    workspaceId: entry.workspaceId,
    kind: 'analytics.query',
    resourceType: 'dataset',
    resourceId: entry.datasetId,
    actor: entry.userId ?? undefined,
    payload: {
      queryId: entry.queryId,
      dashboardId: entry.dashboardId ?? null,
      panelId: entry.panelId ?? null,
      elapsedMs: entry.elapsedMs,
      rows: entry.rows,
      truncated: entry.truncated,
      fromCache: entry.fromCache,
      status: entry.status,
      error: entry.error ?? null,
      policies: entry.policies ?? [],
    },
  })
  void esClient
    .index({
      index: 'ibrahim-metrics',
      op_type: 'create',
      document: {
        '@timestamp': new Date().toISOString(),
        kind: 'analytics.query',
        resourceType: 'dataset',
        resourceId: entry.datasetId,
        workspaceId: entry.workspaceId,
        service: { name: 'ibrahim-analytics' },
        metric: 'latency',
        value: entry.elapsedMs,
        status: entry.status,
        rows: entry.rows,
        fromCache: entry.fromCache,
        dashboardId: entry.dashboardId ?? null,
      },
    })
    .catch(() => {})
}

/**
 * Load the queries the plan's joins point at. A join across two data sources is
 * refused: a single statement cannot span two connections, and pulling both
 * sides into the API to join them in memory is the "load the whole dataset into
 * the app" failure §28 exists to prevent.
 */
async function loadJoinQueries(workspaceId: string, plan: QueryPlan): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const join of plan.joins) {
    const target = await loadDataset(workspaceId, join.targetDatasetId)
    if (!target.sourceId || !plan.dataset.sourceId || target.sourceId !== plan.dataset.sourceId) {
      throw errors.badRequest(
        'cross_source_join',
        `join ${join.alias} points at a dataset on a different data source; joins must stay inside one source`,
      )
    }
    out.set(join.alias, target.query)
  }
  return out
}

export async function runAnalyticsQuery(
  redis: Redis,
  workspaceId: string,
  query: AnalyticsQuery,
  opts: ExecuteOptions = {},
): Promise<AnalyticsResult> {
  const queryId = randomUUID()
  const started = Date.now()

  const catalog = await loadCatalog(workspaceId, query.datasetId, opts.security)
  const effective: AnalyticsQuery =
    opts.maxRows !== undefined ? { ...query, limit: Math.min(query.limit, opts.maxRows) } : query
  const plan = planQuery(effective, catalog)
  // PLAN_12 D0.2 — a dataset may have no connection at all. The source object
  // decides which of the three compilers runs; everything above this line is
  // identical for all of them, which is the point.
  const datasetSource = datasetSourceOf(catalog.dataset)
  const source = datasetSource.kind === 'connection' ? await loadSource(workspaceId, datasetSource.sourceId) : null

  const cache = catalog.dataset.cache as { ttlSeconds: number } | null
  const key = cache ? cacheKey(workspaceId, effective, datasetSource, catalog.policy) : null
  if (key) {
    const cached = await redis.get(key).catch(() => null)
    if (cached) {
      const parsed = JSON.parse(cached) as Omit<AnalyticsResult, 'queryId' | 'fromCache'>
      recordExecution({
        workspaceId,
        queryId,
        datasetId: query.datasetId,
        dashboardId: opts.dashboardId,
        panelId: opts.panelId,
        userId: opts.userId,
        elapsedMs: Date.now() - started,
        rows: parsed.rowCount,
        truncated: parsed.truncated,
        fromCache: true,
        status: 200,
        policies: catalog.policy.applied,
      })
      return { ...parsed, queryId, fromCache: true }
    }
  }

  const fields = planFields(plan)

  try {
    let result: Omit<AnalyticsResult, 'queryId' | 'fromCache'>

    if (datasetSource.kind !== 'connection') {
      // The file compiler. There is nothing underneath a file to push the
      // aggregation into, so it happens here — bounded by the row ceiling the
      // reader enforces, and refusing (joins, calculated fields) whatever it
      // cannot answer exactly.
      const data = await loadFileRows(workspaceId, datasetSource)
      const executed = executeOverRows(plan, data.rows, { now: opts.now })
      result = {
        fields,
        rows: executed.rows,
        rowCount: executed.rowCount,
        truncated: executed.truncated,
        elapsedMs: Date.now() - started,
        ...(opts.explain
          ? { sql: `aggregated in-process over ${data.rows.length} rows read from the ${datasetSource.kind} source` }
          : {}),
      }
    } else if (SQL_DIALECTS[source!.type]) {
      const dialect = SQL_DIALECTS[source!.type]!
      const joinQueries = await loadJoinQueries(workspaceId, plan)
      const compiled = compileSql(plan, dialect, { joinQueries, now: opts.now })
      const res = await queryProxy.sql.execute(workspaceId, datasetSource.sourceId, {
        query: compiled.text,
        params: compiled.params,
        maxRows: plan.limit,
      })
      result = {
        fields,
        rows: res.rows.map((row) => Object.fromEntries(res.columns.map((c, i) => [c.name, row[i]]))),
        rowCount: res.rowCount,
        truncated: res.truncated,
        elapsedMs: res.elapsedMs,
        ...(opts.explain ? { sql: compiled.text } : {}),
      }
    } else if (source!.type === 'elasticsearch') {
      const compiled = compileEs(plan)
      const raw = (await queryProxy.es.search(workspaceId, datasetSource.sourceId, compiled.request)) as {
        took?: number
        aggregations?: Record<string, unknown>
      }
      const rows = flattenEs(raw.aggregations, plan, compiled.dimensionAliases)
      result = {
        fields,
        rows,
        rowCount: rows.length,
        truncated: rows.length >= plan.limit,
        elapsedMs: raw.took ?? Date.now() - started,
        ...(opts.explain ? { sql: JSON.stringify(compiled.request) } : {}),
      }
    } else {
      throw errors.badRequest(
        'wrong_source_type',
        'Analytics queries require a postgresql, mysql or elasticsearch source',
      )
    }

    if (key && cache) {
      await redis.set(key, JSON.stringify(result), 'EX', cache.ttlSeconds).catch(() => {})
    }

    recordExecution({
      workspaceId,
      queryId,
      datasetId: query.datasetId,
      dashboardId: opts.dashboardId,
      panelId: opts.panelId,
      userId: opts.userId,
      elapsedMs: result.elapsedMs,
      rows: result.rowCount,
      truncated: result.truncated,
      fromCache: false,
      status: 200,
      policies: catalog.policy.applied,
    })

    return { ...result, queryId, fromCache: false }
  } catch (err) {
    recordExecution({
      workspaceId,
      queryId,
      datasetId: query.datasetId,
      dashboardId: opts.dashboardId,
      panelId: opts.panelId,
      userId: opts.userId,
      elapsedMs: Date.now() - started,
      rows: 0,
      truncated: false,
      fromCache: false,
      status: err instanceof Error && 'statusCode' in err ? (err as { statusCode: number }).statusCode : 500,
      error: err instanceof Error ? err.message : String(err),
      policies: catalog.policy.applied,
    })
    throw err
  }
}
