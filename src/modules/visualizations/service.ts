import type { Redis } from 'ioredis'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { visualizations } from '../../db/schema/dashboards.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import type { DataTimeRange } from '../datasets/schemas.js'
import { loadDataset, runDataset, runTabularQuery, type TabularResult } from '../datasets/service.js'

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
  queryMode: 'dataset' | 'custom'
  datasetId?: string | null
  sourceId?: string | null
  customQuery?: string | null
}

/** §10.2 `POST /visualizations/:id/data` and per-panel data share this path. */
export async function vizData(
  redis: Redis,
  workspaceId: string,
  viz: VizQuerySpec,
  variables: Record<string, unknown>,
  timeRange?: DataTimeRange,
): Promise<TabularResult> {
  if (viz.queryMode === 'dataset') {
    if (!viz.datasetId) throw errors.badRequest('invalid_visualization', 'visualization has no datasetId')
    const dataset = await loadDataset(workspaceId, viz.datasetId)
    const result = await runDataset(redis, workspaceId, dataset, variables, { timeRange })
    return { fields: result.fields, rows: result.rows, elapsedMs: result.elapsedMs }
  }
  if (!viz.sourceId || !viz.customQuery) {
    throw errors.badRequest('invalid_visualization', 'visualization has no sourceId/customQuery')
  }
  return runTabularQuery(workspaceId, viz.sourceId, viz.customQuery, variables, { timeRange })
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
