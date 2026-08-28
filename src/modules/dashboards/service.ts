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
import { runTabularQuery, type TabularResult } from '../datasets/service.js'
import { vizData, loadViz, type VizQuerySpec } from '../visualizations/service.js'
import { writeAudit } from '../../lib/audit.js'
import { requireMemberRole } from '../../plugins/auth.js'
import type { CreateDashboardInput, PanelDef, VariableDef } from './schemas.js'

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

/**
 * The one place a dashboard row is created. The HTTP route and the assistant's
 * approved `createDashboard` action both come through here, so the reference
 * check and the role gate cannot be true for one caller and skipped for the other.
 */
export async function createDashboard(ctx: ActorContext, input: CreateDashboardInput): Promise<DashboardRow> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  await validatePanelRefs(ctx.workspaceId, input.panels)
  const [row] = await db
    .insert(dashboards)
    .values({ ...input, workspaceId: ctx.workspaceId, createdBy: ctx.userId })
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

export async function loadDashboard(workspaceId: string, id: string): Promise<DashboardRow> {
  const [row] = await db
    .select()
    .from(dashboards)
    .where(and(eq(dashboards.id, id), eq(dashboards.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('dashboard', id)
  return row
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

/** §10.2 per-panel data — one panel, one bounded query (§23: 10s → 504). */
export async function panelData(
  redis: Redis,
  workspaceId: string,
  dashboard: DashboardRow,
  panelId: string,
  provided: Record<string, unknown>,
  timeRange?: DataTimeRange,
): Promise<TabularResult> {
  const panels = dashboard.panels as PanelDef[]
  const panel = panels.find((p) => p.id === panelId)
  if (!panel) throw errors.notFound('panel', panelId)

  const compute = (async (): Promise<TabularResult> => {
    const viz: VizQuerySpec = panel.vizId ? await loadViz(workspaceId, panel.vizId) : (panel.inline as VizQuerySpec)
    const variables = await resolveVariables(workspaceId, dashboard.variables as VariableDef[], provided)
    return vizData(redis, workspaceId, viz, variables, timeRange)
  })()

  return withTimeout(
    compute,
    config.PANEL_TIMEOUT_MS,
    () => new AppError('panel_timeout', `Panel did not respond within ${config.PANEL_TIMEOUT_MS}ms`, 504),
  )
}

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
