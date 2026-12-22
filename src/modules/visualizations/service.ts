import type { Redis } from 'ioredis'
import { and, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { visualizations } from '../../db/schema/dashboards.js'
import { cachedWithMeta, queryCacheKey } from '../../lib/cache.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import { runAnalyticsQuery } from '../analytics/execute.js'
import { analyticsQuerySchema, type AnalyticsFilter, type Granularity } from '../analytics/schemas.js'
import type { SecurityContext } from '../analytics/policy.js'
import type { DataTimeRange } from '../datasets/schemas.js'
import { datasetSourceOf, loadDataset, runDataset, runTabularQuery, type TabularResult } from '../datasets/service.js'
import { drillConfigSchema, vizQueryModelSchema, type VizQueryModel } from './schemas.js'

/** Visualizations (§10.1) — resolves data via the referenced dataset or a custom source query. */

export type VisualizationRow = typeof visualizations.$inferSelect

export async function loadViz(workspaceId: string, id: string): Promise<VisualizationRow> {
  const [row] = await db
    .select()
    .from(visualizations)
    .where(and(eq(visualizations.id, id), eq(visualizations.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('visualization', id)
  return row
}

/** The subset of a viz that data resolution needs — a stored row or a dashboard panel's inline config. */
export interface VizQuerySpec {
  type?: string
  queryMode: 'dataset' | 'custom' | 'static'
  datasetId?: string | null
  sourceId?: string | null
  customQuery?: string | null
  /** PLAN_12 D2 — an embedded D0 query model, resolved by the planner */
  query?: unknown
  /** PLAN_12 D3 — §11 config; the drill hierarchy is read out of it server-side */
  config?: unknown
}

/**
 * What a panel/visualization renders. `TabularResult` plus the facts the D0
 * executor knows and the raw path does not — a table's pager needs to know a
 * page was truncated, and a "from cache" badge is the difference between a slow
 * dashboard and a slow source.
 */
export interface VizResult extends TabularResult {
  rowCount?: number
  truncated?: boolean
  fromCache?: boolean
  queryId?: string
  /** PLAN_12 D3 — which dashboard filters reached this panel, and which did not */
  filtersApplied?: string[]
  filtersSkipped?: Array<{ filterId: string; reason: string }>
}

/**
 * One response shape for every data path. The D0 extras appear only when a
 * query model actually ran, so a caller can tell "the source returned 200 rows"
 * from "the pager stopped at 200" instead of guessing.
 */
export function serializeVizData(result: VizResult): Record<string, unknown> {
  return {
    fields: result.fields,
    rows: result.rows,
    elapsedMs: result.elapsedMs,
    ...(result.rowCount !== undefined ? { rowCount: result.rowCount } : {}),
    ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
    ...(result.fromCache !== undefined ? { fromCache: result.fromCache } : {}),
    ...(result.filtersApplied !== undefined ? { filtersApplied: result.filtersApplied } : {}),
    ...(result.filtersSkipped !== undefined ? { filtersSkipped: result.filtersSkipped } : {}),
  }
}

/** Paging/sort applied over an embedded query model (D2's table panel). */
export interface VizPageOptions {
  limit?: number
  offset?: number
  orderBy?: Array<{ key: string; direction: 'asc' | 'desc' }>
}

export interface VizDataOptions {
  page?: VizPageOptions
  /**
   * PLAN_12 D3 — predicates the SERVER resolved (dashboard filters, a
   * cross-filter click, a drill path). They are appended after the panel's own
   * filters and are never read back into the stored model.
   */
  extraFilters?: AnalyticsFilter[]
  /** PLAN_12 D3 §15 — index into the panel's stored `config.drill.levels` */
  drillLevel?: number
  /** attribution for the D0 execution log */
  userId?: string | null
  dashboardId?: string | null
  panelId?: string | null
  /** PLAN_12 D5 — the caller the planner applies row/column policy for */
  security?: SecurityContext | null
}

/** §10.2 `POST /visualizations/:id/data` and per-panel data share this path. */
export async function vizData(
  redis: Redis,
  workspaceId: string,
  viz: VizQuerySpec,
  variables: Record<string, unknown>,
  timeRange?: DataTimeRange,
  opts: VizDataOptions = {},
): Promise<VizResult> {
  if (viz.queryMode === 'static') {
    throw errors.badRequest('static_visualization', 'this panel renders no data')
  }
  if (viz.queryMode === 'dataset') {
    if (!viz.datasetId) throw errors.badRequest('invalid_visualization', 'visualization has no datasetId')

    // PLAN_12 D2 — a viz carrying a query model goes through the D0 planner:
    // one compiler, one proxy, one execution log, and the aggregation happens in
    // the database instead of in a chart component's `useMemo`.
    if (viz.query) {
      const model = vizQueryModelSchema.parse(viz.query)
      const drilled = applyDrill(model, viz.config, opts.drillLevel)
      const filtered =
        opts.extraFilters && opts.extraFilters.length > 0
          ? { ...drilled, filters: [...drilled.filters, ...opts.extraFilters] }
          : drilled
      const paged = applyPage(filtered, opts.page)
      const result = await runAnalyticsQuery(
        redis,
        workspaceId,
        analyticsQuerySchema.parse({ ...paged, datasetId: viz.datasetId, variables }),
        {
          userId: opts.userId,
          dashboardId: opts.dashboardId,
          panelId: opts.panelId,
          security: opts.security,
        },
      )
      return {
        fields: result.fields,
        rows: result.rows,
        elapsedMs: result.elapsedMs,
        rowCount: result.rowCount,
        truncated: result.truncated,
        fromCache: result.fromCache,
        queryId: result.queryId,
      }
    }

    // No query model: there is no semantic layer to resolve a field against, so
    // a filter or a drill has nowhere honest to go. Refusing beats returning
    // unfiltered rows that look filtered.
    if ((opts.extraFilters && opts.extraFilters.length > 0) || opts.drillLevel) {
      throw errors.badRequest(
        'not_filterable',
        'This panel charts its dataset\'s own result — turn on "Aggregate in the database" before filtering or drilling it',
      )
    }
    const dataset = await loadDataset(workspaceId, viz.datasetId)
    // A dataset that declares its own { ttlSeconds } keeps its own cache; one that
    // does not still gets the short shared one (P1), so a dashboard opened by ten
    // people on three replicas runs each panel once per bucket, not thirty times.
    if (dataset.cache) {
      const result = await runDataset(redis, workspaceId, dataset, variables, { timeRange })
      return { fields: result.fields, rows: result.rows, elapsedMs: result.elapsedMs }
    }
    const ttl = config.QUERY_CACHE_TTL_SECONDS
    const key = queryCacheKey(
      workspaceId,
      'viz-dataset',
      { datasetId: dataset.id, source: datasetSourceOf(dataset), fields: dataset.fields, variables },
      timeRange,
      ttl,
    )
    const { value, hit } = await cachedWithMeta(redis, key, ttl, async () => {
      const result = await runDataset(redis, workspaceId, dataset, variables, { timeRange })
      return { fields: result.fields, rows: result.rows, elapsedMs: result.elapsedMs }
    })
    return ttl > 0 ? { ...value, fromCache: hit } : value
  }
  if (!viz.sourceId || !viz.customQuery) {
    throw errors.badRequest('invalid_visualization', 'visualization has no sourceId/customQuery')
  }
  const { sourceId, customQuery } = viz
  const ttl = config.QUERY_CACHE_TTL_SECONDS
  const key = queryCacheKey(workspaceId, 'viz-custom', { sourceId, query: customQuery, variables }, timeRange, ttl)
  const { value, hit } = await cachedWithMeta(redis, key, ttl, () =>
    runTabularQuery(workspaceId, sourceId, customQuery, variables, { timeRange }),
  )
  return ttl > 0 ? { ...value, fromCache: hit } : value
}

/**
 * PLAN_12 D3 §15 — swap the model's first dimension for the level the reader
 * drilled to. The hierarchy is read from the panel's OWN stored config, and the
 * request contributes only an index: a drill can walk down the path a dashboard
 * author laid out and nowhere else. Level 0 is the panel as saved.
 */
export function applyDrill(model: VizQueryModel, config: unknown, level?: number): VizQueryModel {
  if (!level) return model
  const levels = drillLevels(config)
  const target = levels[level]
  if (!target) {
    throw errors.badRequest('no_drill_level', `This panel has no drill level ${level}`)
  }
  if (model.dimensions.length === 0) {
    throw errors.badRequest('nothing_to_drill', 'This panel groups by nothing, so there is nothing to drill into')
  }
  const [first, ...rest] = model.dimensions
  return {
    ...model,
    // The alias is dropped with the field: it named the level we just left.
    dimensions: [{ field: target.field, ...(target.granularity ? { granularity: target.granularity } : {}) }, ...rest],
    // Ordering by the old dimension would refer to a column that is gone.
    orderBy: model.orderBy.filter((order) => order.key !== (first?.alias ?? first?.field)),
  }
}

function drillLevels(config: unknown): Array<{ field: string; granularity?: Granularity }> {
  const parsed = drillConfigSchema.safeParse(config)
  return parsed.success ? (parsed.data.drill?.levels ?? []) : []
}

/**
 * A request may page and re-sort a stored model, and nothing else. Ordering is
 * restricted to a key the model already selects — the planner refuses the rest
 * anyway, and refusing here says why in terms of the panel.
 */
export function applyPage(model: VizQueryModel, page?: VizPageOptions): VizQueryModel {
  if (!page) return model
  if (page.orderBy && page.orderBy.length > 0) {
    const selectable = new Set([
      ...model.dimensions.map((d) => d.alias ?? d.field),
      ...model.metrics.map((m) => m.alias ?? m.field),
    ])
    for (const order of page.orderBy) {
      if (!selectable.has(order.key)) {
        throw errors.badRequest('unknown_sort_key', `"${order.key}" is not one of this panel's columns`)
      }
    }
  }
  return {
    ...model,
    ...(page.limit !== undefined ? { limit: page.limit } : {}),
    ...(page.offset !== undefined ? { offset: page.offset } : {}),
    ...(page.orderBy && page.orderBy.length > 0 ? { orderBy: page.orderBy } : {}),
  }
}

// §5.2 DELETE guard: a data source cannot be deleted while a custom-query
// visualization references it. Module-level so it registers once per process.
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({ id: visualizations.id, name: visualizations.name })
    .from(visualizations)
    .where(and(eq(visualizations.workspaceId, workspaceId), eq(visualizations.sourceId, sourceId)))
  return rows.map((r) => ({ type: 'visualization', id: r.id, name: r.name }))
})
