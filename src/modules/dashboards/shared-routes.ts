import type { FastifyInstance } from 'fastify'
import { panelDataBodySchema, type VariableDef } from './schemas.js'
import { loadDashboardByToken, panelData, type DashboardRow } from './service.js'

/**
 * §10.2 public share-link routes — mounted at root (no /api/v1 prefix, no
 * session): the share token is the capability. Read-only: the dashboard
 * definition plus per-panel data, nothing else. Variable source queries are
 * stripped so a shared link never leaks source ids or query text.
 */

const serializeShared = (row: DashboardRow) => ({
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
  refreshInterval: row.refreshInterval,
  timeRange: row.timeRange,
})

export async function sharedDashboardRoutes(app: FastifyInstance): Promise<void> {
  const rateLimited = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }

  app.get('/shared/dashboards/:token', rateLimited, async (req) => {
    const { token } = req.params as { token: string }
    return serializeShared(await loadDashboardByToken(token))
  })

  app.post('/shared/dashboards/:token/panels/:panelId/data', rateLimited, async (req) => {
    const { token, panelId } = req.params as { token: string; panelId: string }
    const body = panelDataBodySchema.parse(req.body ?? {})
    const dashboard = await loadDashboardByToken(token)
    // workspace scope comes from the dashboard row itself — the token grants
    // exactly this dashboard's panels, nothing else in the workspace
    const result = await panelData(app.redis, dashboard.workspaceId, dashboard, panelId, body.variables, body.timeRange)
    return { fields: result.fields, rows: result.rows }
  })
}
