import type { FastifyInstance } from 'fastify'
import { errors } from '../../lib/errors.js'
import { serializeVizData } from '../visualizations/service.js'
import { panelDataBodySchema, type DashboardFilterDef, type VariableDef } from './schemas.js'
import {
  assertShareable,
  compilePages,
  filterOptions,
  loadDashboardByToken,
  panelData,
  type DashboardRow,
} from './service.js'
import { serializePanel } from './embed-routes.js'
import { servedDashboard } from './versions.js'

/**
 * §10.2 public share-link routes — mounted at root (no /api/v1 prefix, no
 * session): the share token is the capability. Read-only: the dashboard
 * definition plus per-panel data, nothing else. Variable source queries are
 * stripped so a shared link never leaks source ids or query text.
 */

/**
 * PLAN_12 D3 — a shared filter shows what a reader needs to OPERATE it: its
 * label, its shape, its bounds and which panels it moves. What it is bound to —
 * the dataset id and the column name — stays inside, the same reasoning that
 * strips a variable's source query. The reader sends a filter id and a value;
 * the server still resolves the field.
 */
const serializeSharedFilter = (filter: DashboardFilterDef) => ({
  id: filter.id,
  label: filter.label,
  kind: filter.kind,
  scope: filter.scope,
  defaultValue: filter.defaultValue ?? null,
  required: filter.required,
  min: filter.min,
  max: filter.max,
  step: filter.step,
})

/**
 * `pages` carries each panel reduced to what DRAWS it (the embed serializer):
 * the share-link viewer has no session, so it cannot fetch a saved
 * visualization itself.
 */
const serializeShared = (row: DashboardRow, pages: unknown[]) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  tags: row.tags,
  variables: (row.variables as VariableDef[]).map((v) => ({
    name: v.name,
    label: v.label,
    defaultValue: v.defaultValue ?? null,
    values: v.source.type === 'static' ? v.source.values : [],
  })),
  panels: row.panels,
  pages,
  filters: ((row.filters as DashboardFilterDef[]) ?? []).map(serializeSharedFilter),
  refreshInterval: row.refreshInterval,
  timeRange: row.timeRange,
})

export async function sharedDashboardRoutes(app: FastifyInstance): Promise<void> {
  const rateLimited = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }

  app.get('/shared/dashboards/:token', rateLimited, async (req) => {
    const { token } = req.params as { token: string }
    // PLAN_12 D6 — a published dashboard serves its published version here.
    // Never published ⇒ the live row, so every link that works today keeps
    // working.
    const dashboard = await servedDashboard(await loadDashboardByToken(token))
    const pages = await Promise.all(
      compilePages(dashboard).map(async (page) => ({
        ...page,
        panels: await Promise.all(page.panels.map((panel) => serializePanel(dashboard.workspaceId, panel))),
      })),
    )
    return serializeShared(dashboard, pages)
  })

  app.post('/shared/dashboards/:token/panels/:panelId/data', rateLimited, async (req) => {
    const { token, panelId } = req.params as { token: string; panelId: string }
    const body = panelDataBodySchema.parse(req.body ?? {})
    const dashboard = await servedDashboard(await loadDashboardByToken(token))
    // workspace scope comes from the dashboard row itself — the token grants
    // exactly this dashboard's panels, nothing else in the workspace
    const result = await panelData(app.redis, dashboard.workspaceId, dashboard, panelId, body.variables, {
      timeRange: body.timeRange,
      page: body.page,
      filters: body.filters,
      crossFilters: body.crossFilters,
      drill: body.drill,
      anonymous: true,
    })
    return serializeVizData(result)
  })

  /**
   * A shared filter still needs its options, and they can only come from the
   * dataset behind it. The token names the dashboard, the dashboard names the
   * filter, and the filter names the field — the reader never does.
   */
  app.get('/shared/dashboards/:token/filters/:filterId/values', rateLimited, async (req) => {
    const { token, filterId } = req.params as { token: string; filterId: string }
    const dashboard = await servedDashboard(await loadDashboardByToken(token))
    const def = ((dashboard.filters as DashboardFilterDef[]) ?? []).find((f) => f.id === filterId)
    if (!def) throw errors.notFound('filter', filterId)
    // Same refusal as the panel path: a distinct-value list off a policied
    // dataset is the fastest way to learn the names a policy exists to hide.
    await assertShareable(dashboard.workspaceId, def.datasetId ?? null)
    return filterOptions(app.redis, dashboard.workspaceId, def)
  })
}
