import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import { serializeVizData } from '../visualizations/service.js'
import { embedOptionsSchema, effectiveEmbedFilters, verifyEmbedToken } from './embed.js'
import { filterValueSchema, panelDataBodySchema, type DashboardFilterDef, type VariableDef } from './schemas.js'
import { loadViz } from '../visualizations/service.js'
import { compilePages, filterOptions, loadDashboard, panelData, type DashboardRow } from './service.js'
import { servedDashboard } from './versions.js'
import type { PanelDef } from './schemas.js'

/**
 * PLAN_12 D4 §18 — the embed door.
 *
 * Root-mounted, no session: the SIGNATURE is the capability, and it was made by
 * a host application that already authenticated its own viewer. Read-only, and
 * scoped to exactly the dashboard the embed names.
 *
 * The whole point of the phase lives in `effectiveEmbedFilters`: a viewer's
 * filter values are merged UNDER the token's and the embed's, so an embed can
 * be narrowed at mint time and never widened from inside the iframe. That is
 * what makes it safe to put in someone else's customer's browser.
 */

const tokenBodySchema = panelDataBodySchema.extend({
  token: z.string().min(16).max(8192),
})

const tokenQuerySchema = z.object({ token: z.string().min(16).max(8192) })

const valuesBodySchema = z.object({
  token: z.string().min(16).max(8192),
  filters: z.record(z.string().max(64), filterValueSchema).default({}),
})

/**
 * What an embedded viewer is allowed to know. The dashboard's name, its pages
 * and its panels — never a variable's source query, never a filter's dataset or
 * column. Same reasoning as the share-link serializer: the reader operates the
 * controls, the server keeps the bindings.
 */
/**
 * A panel, reduced to what DRAWS it.
 *
 * An embedded viewer is somebody else's customer, so they are handed the shape
 * of the chart and nothing about where it comes from: no dataset id, no query
 * model, no custom SQL. A saved visualization is resolved here rather than
 * fetched by the frame, because fetching it would need a session the frame does
 * not have and must not be given one.
 */
export async function serializePanel(workspaceId: string, panel: PanelDef) {
  const source = panel.vizId
    ? await loadViz(workspaceId, panel.vizId).catch(() => null)
    : (panel.inline ?? null)
  const config = (source as { config?: unknown } | null)?.config ?? {}
  return {
    id: panel.id,
    title: panel.title,
    layout: panel.layout,
    locked: panel.locked,
    timeOverride: panel.timeOverride,
    display: source
      ? {
          type: (source as { type?: string }).type ?? 'bar',
          xKey: (source as { xKey?: string }).xKey ?? '',
          seriesKeys: (source as { seriesKeys?: string[] }).seriesKeys ?? [],
          compare: (source as { compare?: string }).compare ?? 'overlay',
          graph: (source as { graph?: unknown }).graph ?? null,
          config,
          /** whether the panel can be paged — never the model that makes it so */
          pageable: !!(source as { query?: unknown }).query,
        }
      : null,
  }
}

const serializeEmbedded = (
  row: DashboardRow,
  pages: Array<{ id: string; name: string; order: number; panels: unknown[] }>,
  options: z.infer<typeof embedOptionsSchema>,
  locked: string[],
) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  variables: (row.variables as VariableDef[]).map((v) => ({
    name: v.name,
    label: v.label,
    defaultValue: v.defaultValue ?? null,
    values: v.source.type === 'static' ? v.source.values : [],
  })),
  pages,
  filters: ((row.filters as DashboardFilterDef[]) ?? []).map((filter) => ({
    id: filter.id,
    label: filter.label,
    kind: filter.kind,
    scope: filter.scope,
    defaultValue: filter.defaultValue ?? null,
    required: filter.required,
    min: filter.min,
    max: filter.max,
    step: filter.step,
    /** pinned by the token or by the embed — the control renders read-only */
    locked: locked.includes(filter.id),
  })),
  refreshInterval: row.refreshInterval,
  timeRange: row.timeRange,
  /** white-label chrome (§18) */
  options,
})

export async function embedDashboardRoutes(app: FastifyInstance): Promise<void> {
  // An embed is loaded by every viewer of the host's page, so the limit is
  // higher than the share link's while still bounding a hostile loop.
  const rateLimited = { config: { rateLimit: { max: 300, timeWindow: '1 minute' } } }

  app.get('/embed/dashboards', rateLimited, async (req) => {
    const { token } = tokenQuerySchema.parse(req.query)
    const { embed, claims } = await verifyEmbedToken(token)
    const dashboard = await servedDashboard(await loadDashboard(embed.workspaceId, embed.dashboardId))
    const options = embedOptionsSchema.parse(embed.options ?? {})
    const { locked } = effectiveEmbedFilters(embed, claims, {})
    const pages = await Promise.all(
      compilePages(dashboard).map(async (page) => ({
        ...page,
        panels: await Promise.all(page.panels.map((panel) => serializePanel(embed.workspaceId, panel))),
      })),
    )
    return serializeEmbedded(dashboard, pages, options, locked)
  })

  app.post('/embed/dashboards/panels/:panelId/data', rateLimited, async (req) => {
    const { panelId } = req.params as { panelId: string }
    const body = tokenBodySchema.parse(req.body ?? {})
    const { embed, claims } = await verifyEmbedToken(body.token)
    const dashboard = await servedDashboard(await loadDashboard(embed.workspaceId, embed.dashboardId))
    // Pinned values are applied here, not trusted from the request: the frame
    // may ask for anything, and what it gets is what the token allows.
    const { filters } = effectiveEmbedFilters(embed, claims, body.filters)
    const result = await panelData(app.redis, embed.workspaceId, dashboard, panelId, body.variables, {
      timeRange: body.timeRange,
      page: body.page,
      filters,
      crossFilters: body.crossFilters,
      drill: body.drill,
      // PLAN_12 D5 — the embed is the subject, and the token's `rls` claim
      // supplies VALUES to whatever policy names it. One embed can therefore
      // serve a hundred of the host's customers off one policy, and a token
      // minted without the claim it needs is refused rather than shown
      // everything.
      security: { userId: null, role: null, embedId: embed.id, claims: claims.rls },
    })
    return serializeVizData(result)
  })

  /**
   * A pinned filter's options are not served: the viewer cannot change it, so
   * listing the values it could have taken only tells them about rows the embed
   * exists to keep out of view.
   */
  app.post('/embed/dashboards/filters/:filterId/values', rateLimited, async (req) => {
    const { filterId } = req.params as { filterId: string }
    const body = valuesBodySchema.parse(req.body ?? {})
    const { embed, claims } = await verifyEmbedToken(body.token)
    const dashboard = await servedDashboard(await loadDashboard(embed.workspaceId, embed.dashboardId))
    const { locked } = effectiveEmbedFilters(embed, claims, {})
    if (locked.includes(filterId)) throw errors.forbidden('This filter is pinned by the embed')
    const def = ((dashboard.filters as DashboardFilterDef[]) ?? []).find((f) => f.id === filterId)
    if (!def) throw errors.notFound('filter', filterId)
    return filterOptions(app.redis, embed.workspaceId, def, {
      userId: null,
      role: null,
      embedId: embed.id,
      claims: claims.rls,
    })
  })
}
