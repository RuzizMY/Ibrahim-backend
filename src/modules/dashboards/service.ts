import { randomBytes } from 'node:crypto'
import type { Redis } from 'ioredis'
import { and, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { dashboards } from '../../db/schema/dashboards.js'
import { esClient } from '../../events/index.js'
import { AppError, errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import { canonicalName, normalizeVariables, type Variables } from '../datasets/interpolate.js'
import type { DataTimeRange } from '../datasets/schemas.js'
import { runTabularQuery } from '../datasets/service.js'
import {
  vizData,
  loadViz,
  type VizPageOptions,
  type VizQuerySpec,
  type VizResult,
} from '../visualizations/service.js'
import { writeAudit } from '../../lib/audit.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { runAnalyticsQuery } from '../analytics/execute.js'
import { listPolicies, type SecurityContext } from '../analytics/policy.js'
import { analyticsQuerySchema } from '../analytics/schemas.js'
import { requireDashboardAccess } from './access.js'
import { resolveDashboardFilters, toClickFilters } from './filters.js'
import { patchDashboardSchema } from './schemas.js'
import type {
  CreateDashboardInput,
  DashboardFilterDef,
  FilterKind,
  DashboardPageDef,
  FilterValue,
  PanelDef,
  VariableDef,
} from './schemas.js'

/**
 * Dashboards (§10.1–10.2) — panels resolve data individually so the UI loads
 * them in parallel (NFR 7.1); each panel is bounded by PANEL_TIMEOUT_MS (§23)
 * so one slow source never blocks the rest.
 */

export type DashboardRow = typeof dashboards.$inferSelect

/**
 * Who is doing this, for a service function reachable from outside the request
 * lifecycle (PLAN_9 N6). The role is re-read from the database rather than passed
 * in — a caller that can hand us a role can hand us the wrong one.
 */
export interface ActorContext {
  workspaceId: string
  userId: string
  ip?: string
}

/** Panels may reference a visualization; a dashboard pointing at a deleted one is a 404 at render. */
export async function validatePanelRefs(workspaceId: string, panels: PanelDef[]): Promise<void> {
  for (const panel of panels) {
    if (panel.vizId) await loadViz(workspaceId, panel.vizId)
  }
}

// ── PLAN_12 D3 — pages (§14) ────────────────────────────────────────────────

export const DEFAULT_PAGE_ID = 'overview'

/**
 * The dashboard's pages, whatever shape the row is in. A row written before D3
 * has an empty `pages` and its panels in `panels`; it is COMPILED here into one
 * page named "Overview" and never migrated — the WORKFLOW_DAG precedent, and
 * the reason no backfill exists for this column.
 */
export function compilePages(row: Pick<DashboardRow, 'panels' | 'pages'>): DashboardPageDef[] {
  const stored = (row.pages as DashboardPageDef[] | null) ?? []
  if (stored.length > 0) return [...stored].sort((a, b) => a.order - b.order)
  return [{ id: DEFAULT_PAGE_ID, name: 'Overview', order: 0, panels: (row.panels as PanelDef[]) ?? [] }]
}

/**
 * `dashboards.panels` stays the FLATTENED view of the pages: derived on write,
 * never read back. A client that predates pages still renders every panel, and
 * there is still exactly one place a panel's definition lives.
 */
export function flattenPages(pages: DashboardPageDef[]): PanelDef[] {
  return pages.flatMap((page) => page.panels)
}

/**
 * Keep `panels` in step with `pages` on the way in. Only ever runs in this
 * direction: pages are the truth, panels is the projection. A write that sends
 * only `panels` (an older client, or the assistant's create-dashboard action)
 * is left exactly as it was, so nothing has to learn about pages to keep working.
 */
export function withDerivedPanels<T extends { pages?: DashboardPageDef[]; panels?: PanelDef[] }>(
  input: T,
): T {
  if (!input.pages || input.pages.length === 0) return input
  return { ...input, panels: flattenPages(input.pages) }
}

/** Find a panel by id across every page, and say which page it sits on. */
export function findPanel(
  pages: DashboardPageDef[],
  panelId: string,
): { panel: PanelDef; pageId: string } | null {
  for (const page of pages) {
    const panel = page.panels.find((p) => p.id === panelId)
    if (panel) return { panel, pageId: page.id }
  }
  return null
}

/**
 * The one place a dashboard row is created. The HTTP route and the assistant's
 * approved `createDashboard` action both come through here, so the reference
 * check and the role gate cannot be true for one caller and skipped for the other.
 */
export async function createDashboard(ctx: ActorContext, input: CreateDashboardInput): Promise<DashboardRow> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  const values = withDerivedPanels(input)
  await validatePanelRefs(ctx.workspaceId, values.panels ?? input.panels)
  const [row] = await db
    .insert(dashboards)
    .values({ ...input, ...values, workspaceId: ctx.workspaceId, createdBy: ctx.userId })
    .returning()
  if (!row) throw errors.internal('dashboard insert failed')
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'dashboard.create',
    resourceType: 'dashboard',
    resourceId: row.id,
    metadata: { name: row.name },
    ip: ctx.ip,
  })
  return row
}

/**
 * Add panels to the bottom of a dashboard's first page, as one edit.
 *
 * Reachable outside the request lifecycle (the assistant's `addDashboardPanels`),
 * so it gates itself the way the PATCH route does: the caller's workspace role is
 * re-read, the dashboard's own grants must allow `edit`, and the resulting pages go
 * back through `patchDashboardSchema` — a panel this function writes is one the
 * HTTP API would have accepted, unique ids included.
 */
export async function appendDashboardPanels(
  ctx: ActorContext,
  dashboardId: string,
  // validated below by `patchDashboardSchema`, so the input shape stays loose
  panels: Array<{ id: string; layout: PanelDef['layout'] } & Record<string, unknown>>,
): Promise<DashboardRow> {
  const role = await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  const existing = await loadDashboard(ctx.workspaceId, dashboardId)
  await requireDashboardAccess(existing, { workspaceId: ctx.workspaceId, userId: ctx.userId, role }, 'edit')

  const pages = compilePages(existing)
  const [first, ...rest] = pages
  const target = first ?? { id: DEFAULT_PAGE_ID, name: 'Overview', order: 0, panels: [] }
  // stack under whatever is already there, so nobody's arrangement moves
  const bottom = target.panels.reduce((max, panel) => Math.max(max, panel.layout.y + panel.layout.h), 0)
  const placed = panels.map((panel) => ({ ...panel, layout: { ...panel.layout, y: panel.layout.y + bottom } }))

  const body = patchDashboardSchema.parse({ pages: [{ ...target, panels: [...target.panels, ...placed] }, ...rest] })
  const values = withDerivedPanels(body)
  await validatePanelRefs(ctx.workspaceId, values.panels ?? [])
  const [row] = await db
    .update(dashboards)
    .set(values)
    .where(and(eq(dashboards.id, dashboardId), eq(dashboards.workspaceId, ctx.workspaceId)))
    .returning()
  if (!row) throw errors.notFound('dashboard', dashboardId)
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'dashboard.update',
    resourceType: 'dashboard',
    resourceId: dashboardId,
    metadata: { fields: ['pages'], panelsAdded: panels.length },
    ip: ctx.ip,
  })
  return row
}

export async function loadDashboard(workspaceId: string, id: string): Promise<DashboardRow> {
  const [row] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('dashboard', id)
  return row
}

/**
 * PLAN_12 D5 — a public share link has no subject, so no policy can be
 * evaluated for it. A dataset carrying a policy is therefore REFUSED on this
 * path rather than served unrestricted: a link that quietly ignored row
 * security would make the whole phase decorative. The answer for an audience
 * outside the workspace is a signed embed (D4), which does carry a subject.
 */
export async function assertShareable(workspaceId: string, datasetId: string | null): Promise<void> {
  if (!datasetId) return
  const policies = await listPolicies(workspaceId, datasetId)
  if (policies.length > 0) {
    throw errors.forbidden(
      'This panel reads a dataset with row-level policies, which a public share link cannot evaluate — use a signed embed',
    )
  }
}

/** Share-token lookup — the token IS the capability, no session/workspace header (§10.2). */
export async function loadDashboardByToken(token: string): Promise<DashboardRow> {
  const [row] = await db.select().from(dashboards).where(eq(dashboards.shareToken, token)).limit(1)
  if (!row) throw errors.notFound('dashboard')
  return row
}

export const newShareToken = (): string => randomBytes(24).toString('base64url')

/**
 * §10.2 variable resolution: request values win, then defaultValue, then the
 * first static value, then the first distinct value of a query-sourced
 * variable (first column of its result).
 */
export async function resolveVariables(
  workspaceId: string,
  defs: VariableDef[],
  provided: Record<string, unknown>,
): Promise<Variables> {
  const out = normalizeVariables(provided as Variables)
  for (const def of defs) {
    const name = canonicalName(def.name)
    if (name in out) continue
    if (def.defaultValue !== undefined) {
      out[name] = def.defaultValue
      continue
    }
    if (def.source.type === 'static') {
      if (def.source.values.length > 0) out[name] = def.source.values[0]!
      continue
    }
    const result = await runTabularQuery(workspaceId, def.source.sourceId, def.source.query, {}, { maxRows: 100 })
    const firstKey = result.fields[0]?.key
    const first = firstKey !== undefined ? result.rows.find((r) => r[firstKey] != null)?.[firstKey] : undefined
    if (first !== undefined) out[name] = first as Variables[string]
  }
  return out
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms)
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

export interface PanelDataOptions {
  timeRange?: DataTimeRange
  /** PLAN_12 D2 — paging/sort over the panel's query model (the table panel) */
  page?: VizPageOptions
  /** PLAN_12 D3 — { filterId: value }; the definitions come from the dashboard */
  filters?: Record<string, FilterValue>
  /** PLAN_12 D3 — a mark the reader clicked on another panel */
  crossFilters?: Array<{ field: string; value: string | number | boolean | Array<string | number> }>
  /** PLAN_12 D3 — how far this panel is drilled, and the values clicked on the way */
  drill?: { level: number; path: Array<{ field: string; value: string | number | boolean | Array<string | number> }> }
  /** attribution for the D0 execution log; absent on the share-token path */
  userId?: string | null
  /**
   * PLAN_12 D5 — who this panel is being rendered FOR. A session on the app, a
   * verified embed in an iframe. Absent means nobody was identified, which the
   * share-token path turns into a refusal rather than an exemption.
   */
  security?: SecurityContext | null
  /**
   * PLAN_12 D5 — the public share link. No subject means no policy can be
   * evaluated, so a policied dataset is refused here instead of served whole.
   */
  anonymous?: boolean
}

/** §10.2 per-panel data — one panel, one bounded query (§23: 10s → 504). */
export async function panelData(
  redis: Redis,
  workspaceId: string,
  dashboard: DashboardRow,
  panelId: string,
  provided: Record<string, unknown>,
  opts: PanelDataOptions = {},
): Promise<VizResult> {
  const pages = compilePages(dashboard)
  const found = findPanel(pages, panelId)
  if (!found) throw errors.notFound('panel', panelId)
  const { panel, pageId } = found

  const compute = (async (): Promise<VizResult> => {
    const viz: VizQuerySpec = panel.vizId ? await loadViz(workspaceId, panel.vizId) : (panel.inline as VizQuerySpec)
    if (opts.anonymous) {
      await assertShareable(workspaceId, viz.queryMode === 'dataset' ? (viz.datasetId ?? null) : null)
    }
    if (opts.page && !viz.query) {
      throw errors.badRequest('not_pageable', 'This panel has no query model to page through')
    }

    // PLAN_12 D3 — the request brought VALUES; the field, the operator and the
    // scope come from the dashboard's stored filter definitions, which is what
    // makes a filter something a crafted request cannot step around.
    const resolution = resolveDashboardFilters(
      (dashboard.filters as DashboardFilterDef[]) ?? [],
      opts.filters ?? {},
      {
        panelId,
        pageId,
        datasetId: viz.queryMode === 'dataset' ? (viz.datasetId ?? null) : null,
        hasQueryModel: !!viz.query,
      },
    )
    const extraFilters = [
      ...resolution.filters,
      ...toClickFilters(opts.crossFilters ?? []),
      ...toClickFilters(opts.drill?.path ?? []),
    ]

    const variables = await resolveVariables(workspaceId, dashboard.variables as VariableDef[], provided)
    const result = await vizData(redis, workspaceId, viz, variables, opts.timeRange, {
      page: opts.page,
      extraFilters,
      drillLevel: opts.drill?.level,
      userId: opts.userId,
      dashboardId: dashboard.id,
      panelId,
      security: opts.security,
    })
    // A panel that could not honour a filter says so. Rendering filtered and
    // unfiltered numbers side by side without a word is the failure this phase
    // exists to prevent.
    return { ...result, filtersApplied: resolution.applied, filtersSkipped: resolution.skipped }
  })()

  return withTimeout(
    compute,
    config.PANEL_TIMEOUT_MS,
    () => new AppError('panel_timeout', `Panel did not respond within ${config.PANEL_TIMEOUT_MS}ms`, 504),
  )
}

/**
 * PLAN_12 D3 §12 — what a filter control offers.
 *
 * Nobody types a value list: a list control asks the planner for the field's
 * distinct values and a range control asks it for the field's bounds, both
 * through the same executor every panel uses. A list that was typed by hand
 * goes stale the moment a new branch opens, which is why `static` exists but is
 * not the default.
 *
 * PLAN_12 D5 — the caller's policy applies here too. A distinct-value list is a
 * query like any other, and one that ignored row security would hand somebody
 * the names of exactly the branches they are not allowed to see.
 */
export async function filterOptions(
  redis: Redis,
  workspaceId: string,
  def: DashboardFilterDef,
  security?: SecurityContext | null,
): Promise<{ kind: FilterKind; values?: Array<string | number>; min?: string | number; max?: string | number }> {
  if (def.valueSource === 'static') return { kind: def.kind, values: def.values }

  const RANGE_KINDS: FilterKind[] = ['number_range', 'slider', 'date_range']
  if (RANGE_KINDS.includes(def.kind)) {
    const result = await runAnalyticsQuery(
      redis,
      workspaceId,
      analyticsQuerySchema.parse({
        datasetId: def.datasetId,
        metrics: [
          { field: def.field, agg: 'min', alias: 'lower' },
          { field: def.field, agg: 'max', alias: 'upper' },
        ],
        limit: 1,
      }),
      { security },
    )
    const row = result.rows[0] ?? {}
    return { kind: def.kind, min: row.lower as string | number, max: row.upper as string | number }
  }

  const result = await runAnalyticsQuery(
    redis,
    workspaceId,
    analyticsQuerySchema.parse({
      datasetId: def.datasetId,
      dimensions: [{ field: def.field }],
      orderBy: [{ key: def.field, direction: 'asc' }],
      limit: FILTER_OPTION_LIMIT,
    }),
    {},
  )
  return {
    kind: def.kind,
    values: result.rows
      .map((row) => row[def.field] as string | number | null)
      .filter((value): value is string | number => value !== null && value !== undefined && value !== ''),
  }
}

/** Enough for a picker; past this a search control is the honest answer, not a longer list. */
const FILTER_OPTION_LIMIT = 500

/** term/terms on both `field` and `field.keyword` — unmapped variants simply never match. */
const exactFilter = (field: string, value: string | string[]): Record<string, unknown> => ({
  bool: {
    should: [field, `${field}.keyword`].map((f) =>
      Array.isArray(value) ? { terms: { [f]: value } } : { term: { [f]: value } },
    ),
    minimum_should_match: 1,
  },
})

export interface Annotation {
  time: string
  kind: string
  resourceType: string
  resourceId: string
  payload: Record<string, unknown> | null
}

/**
 * §10.2 annotations — deployment + alert events from the event store.
 * Deployments populate after plan 10; until then this degrades to alerts-only,
 * and an unreachable event store degrades to [] (NFR 7.3).
 */
export async function listAnnotations(workspaceId: string, from: string, to: string): Promise<Annotation[]> {
  try {
    const res = await esClient.search<{
      '@timestamp': string
      kind: string
      resourceType: string
      resourceId: string
      payload?: Record<string, unknown>
    }>({
      index: 'ibrahim-events',
      size: 1000,
      sort: [{ '@timestamp': 'asc' }],
      query: {
        bool: {
          filter: [
            // exact match whether the field is keyword (data-stream template)
            // or dynamic text + .keyword (index auto-created before bootstrap)
            exactFilter('workspaceId', workspaceId),
            exactFilter('resourceType', ['alert', 'deployment']),
            { range: { '@timestamp': { gte: from, lte: to } } },
          ],
        },
      },
    })
    return res.hits.hits.flatMap((hit) => {
      const doc = hit._source
      if (!doc) return []
      return [
        {
          time: doc['@timestamp'],
          kind: doc.kind,
          resourceType: doc.resourceType,
          resourceId: doc.resourceId,
          payload: doc.payload ?? null,
        },
      ]
    })
  } catch {
    return []
  }
}

// §5.2 DELETE guard: a data source cannot be deleted while a dashboard's
// query-sourced variable references it. Module-level so it registers once.
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({ id: dashboards.id, name: dashboards.name, variables: dashboards.variables })
    .from(dashboards)
    .where(eq(dashboards.workspaceId, workspaceId))
  return rows
    .filter((r) =>
      (r.variables as VariableDef[]).some((v) => v.source.type === 'query' && v.source.sourceId === sourceId),
    )
    .map((r) => ({ type: 'dashboard', id: r.id, name: r.name }))
})
