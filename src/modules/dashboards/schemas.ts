import { z } from 'zod'
import { dataTimeRangeSchema, variableValueSchema, variablesSchema } from '../datasets/schemas.js'
import { createVizSchema, vizPageSchema } from '../visualizations/schemas.js'
import { FIELD_KEY_RE } from '../analytics/schemas.js'

// §10.1 Dashboard shapes — panels/variables/timeRange jsonb validated here.

/** Frontend TimeRange — stored as-is and echoed back; panel data uses the
 * explicit { field, from, to } request shape instead (dataTimeRangeSchema). */
export const dashboardTimeRangeSchema = z.union([
  z.object({ type: z.literal('relative'), value: z.enum(['15m', '1h', '6h', '24h', '7d']) }),
  z.object({ type: z.literal('absolute'), from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) }),
])

export const variableDefSchema = z.object({
  /** "$host" per §10.1 — leading $ optional, lookups are canonicalized */
  name: z.string().regex(/^\$?[a-zA-Z_][a-zA-Z0-9_]*$/, 'variable name must be $-prefixed alphanumeric').max(64),
  label: z.string().max(255).default(''),
  source: z.discriminatedUnion('type', [
    z.object({ type: z.literal('static'), values: z.array(z.string().max(1000)).max(500) }),
    z.object({ type: z.literal('query'), sourceId: z.string().uuid(), query: z.string().min(1).max(20_000) }),
  ]),
  defaultValue: variableValueSchema.optional(),
})

export type VariableDef = z.infer<typeof variableDefSchema>

export const panelSchema = z
  .object({
    id: z.string().min(1).max(64),
    title: z.string().max(255).default(''),
    vizId: z.string().uuid().optional(),
    inline: createVizSchema.optional(),
    layout: z.object({
      x: z.number().int().min(0).max(1000),
      y: z.number().int().min(0).max(10_000),
      w: z.number().int().min(1).max(1000),
      h: z.number().int().min(1).max(1000),
    }),
    timeOverride: dashboardTimeRangeSchema.optional(),
    /** PLAN_12 D1 — a locked panel cannot be dragged or resized in the studio */
    locked: z.boolean().default(false),
  })
  .superRefine((panel, ctx) => {
    if (!panel.vizId === !panel.inline) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'panel requires exactly one of vizId or inline' })
    }
  })

export type PanelDef = z.infer<typeof panelSchema>

// ── PLAN_12 D3 — pages (§14) ────────────────────────────────────────────────

export const dashboardPageSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(255),
  order: z.number().int().min(0).max(64),
  panels: z.array(panelSchema).max(64).default([]),
})

export type DashboardPageDef = z.infer<typeof dashboardPageSchema>

// ── PLAN_12 D3 — filters (§12) ──────────────────────────────────────────────

export const FILTER_KINDS = [
  'dropdown',
  'multi_select',
  'checkbox',
  'radio',
  'search',
  'date_range',
  'number_range',
  'slider',
] as const

export type FilterKind = (typeof FILTER_KINDS)[number]

/**
 * Which panels a filter reaches. Resolved SERVER-side against the stored
 * definition, so narrowing a filter's scope is a dashboard edit and not
 * something a request can talk its way out of.
 */
export const filterScopeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('dashboard') }),
  z.object({ type: z.literal('page'), pageId: z.string().min(1).max(64) }),
  z.object({ type: z.literal('panels'), panelIds: z.array(z.string().min(1).max(64)).min(1).max(64) }),
])

export const dashboardFilterSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(255),
  kind: z.enum(FILTER_KINDS),
  /** the dataset whose semantic field this filter binds to */
  datasetId: z.string().uuid(),
  field: z.string().regex(FIELD_KEY_RE),
  scope: filterScopeSchema.default({ type: 'dashboard' }),
  /** applied when the request supplies no value for this filter */
  defaultValue: z.unknown().optional(),
  /** dropdown/radio only — no "all" option, so the default always applies */
  required: z.boolean().default(false),
  /** slider / number_range bounds shown by the control; not a query bound */
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().positive().optional(),
  /**
   * Where a list control's options come from. `distinct` asks the planner for
   * the field's distinct values, so nobody types a value list that goes stale
   * the moment a new branch opens.
   */
  valueSource: z.enum(['distinct', 'static']).default('distinct'),
  values: z.array(z.string().max(1000)).max(500).default([]),
})

export type DashboardFilterDef = z.infer<typeof dashboardFilterSchema>

export const dashboardBaseSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).default(''),
  tags: z.array(z.string().min(1).max(64)).max(32).default([]),
  variables: z.array(variableDefSchema).max(32).default([]),
  panels: z.array(panelSchema).max(64).default([]),
  /** PLAN_12 D3 — empty ⇒ the legacy single-grid shape, compiled on read */
  pages: z.array(dashboardPageSchema).max(32).default([]),
  filters: z.array(dashboardFilterSchema).max(32).default([]),
  refreshInterval: z.number().int().min(5).max(24 * 3600).nullable().default(null),
  timeRange: dashboardTimeRangeSchema.default({ type: 'relative', value: '24h' }),
})

const uniquePanelsAndVariables = (
  dashboard: {
    panels?: Array<{ id: string }>
    pages?: Array<{ id: string; panels?: Array<{ id: string }> }>
    variables?: Array<{ name: string }>
    filters?: Array<{ id: string }>
  },
  ctx: z.RefinementCtx,
): void => {
  // Panel ids are unique across the WHOLE dashboard, not per page: a panel is
  // addressed by id alone on the data route, and two pages sharing one would
  // make "which panel" a question with two answers.
  const panelIds = [
    ...(dashboard.panels ?? []).map((p) => p.id),
    ...(dashboard.pages ?? []).flatMap((page) => (page.panels ?? []).map((p) => p.id)),
  ]
  if (new Set(panelIds).size !== panelIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'panel ids must be unique' })
  }
  const pageIds = (dashboard.pages ?? []).map((page) => page.id)
  if (new Set(pageIds).size !== pageIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'page ids must be unique' })
  }
  const filterIds = (dashboard.filters ?? []).map((f) => f.id)
  if (new Set(filterIds).size !== filterIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'filter ids must be unique' })
  }
  const names = (dashboard.variables ?? []).map((v) => v.name.replace(/^\$/, ''))
  if (new Set(names).size !== names.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'variable names must be unique' })
  }
}

export const createDashboardSchema = dashboardBaseSchema.superRefine(uniquePanelsAndVariables)
export type CreateDashboardInput = z.infer<typeof createDashboardSchema>

export const patchDashboardSchema = dashboardBaseSchema.partial().superRefine(uniquePanelsAndVariables)

/** A value a filter control can hold; the KIND decides which shapes are legal. */
export const filterValueSchema = z.union([
  z.string().max(1000),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string().max(1000), z.number()])).max(200),
  z.object({ from: z.union([z.string().max(64), z.number()]).optional(), to: z.union([z.string().max(64), z.number()]).optional() }),
  z.null(),
])

export type FilterValue = z.infer<typeof filterValueSchema>

/**
 * PLAN_12 D3 §13 — a cross-filter. The caller names a field and a value it
 * clicked; the planner resolves the field against the dataset's semantic layer
 * and refuses anything it does not expose, so the worst a crafted request can
 * do is filter by a column the caller could already read.
 */
export const crossFilterSchema = z.object({
  field: z.string().regex(FIELD_KEY_RE),
  value: z.union([z.string().max(1000), z.number(), z.boolean(), z.array(z.union([z.string().max(1000), z.number()])).max(50)]),
})

export const panelDataBodySchema = z.object({
  variables: variablesSchema.default({}),
  timeRange: dataTimeRangeSchema.optional(),
  /** PLAN_12 D2 — only a panel carrying a query model can be paged or re-sorted */
  page: vizPageSchema.optional(),
  /** PLAN_12 D3 — { filterId: value }; the definition is read from the dashboard */
  filters: z.record(z.string().max(64), filterValueSchema).default({}),
  crossFilters: z.array(crossFilterSchema).max(10).default([]),
  /**
   * PLAN_12 D3 §15 — how deep this panel is drilled. The caller sends a LEVEL
   * INDEX, never a field: the hierarchy is `config.drill.levels` on the stored
   * panel, so a drill can only walk a path the dashboard's author laid out.
   */
  drill: z
    .object({
      level: z.number().int().min(0).max(8).default(0),
      path: z.array(crossFilterSchema).max(8).default([]),
    })
    .optional(),
})

// ── PLAN_12 D4 — grants (§17) and embed preview tokens (§18) ────────────────

export const createGrantSchema = z.object({
  subjectType: z.enum(['user', 'workspace']),
  subjectId: z.string().uuid(),
  access: z.enum(['view', 'edit', 'admin']),
})

/**
 * What the studio's "preview this embed" button may ask for. A real host mints
 * its own tokens with its own key; this exists so nobody has to write signing
 * code before they can see whether the embed is configured correctly.
 */
export const previewTokenSchema = z.object({
  ttlSeconds: z.number().int().min(60).max(3600).default(900),
  filters: z.record(z.string().max(64), filterValueSchema).optional(),
})

export const annotationsQuerySchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
})
