import { z } from 'zod'
import { dataTimeRangeSchema, variableValueSchema, variablesSchema } from '../datasets/schemas.js'
import { createVizSchema } from '../visualizations/schemas.js'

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
  })
  .superRefine((panel, ctx) => {
    if (!panel.vizId === !panel.inline) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'panel requires exactly one of vizId or inline' })
    }
  })

export type PanelDef = z.infer<typeof panelSchema>

export const dashboardBaseSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).default(''),
  tags: z.array(z.string().min(1).max(64)).max(32).default([]),
  variables: z.array(variableDefSchema).max(32).default([]),
  panels: z.array(panelSchema).max(64).default([]),
  refreshInterval: z.number().int().min(5).max(24 * 3600).nullable().default(null),
  timeRange: dashboardTimeRangeSchema.default({ type: 'relative', value: '24h' }),
})

const uniquePanelsAndVariables = (
  dashboard: { panels?: Array<{ id: string }>; variables?: Array<{ name: string }> },
  ctx: z.RefinementCtx,
): void => {
  const panelIds = (dashboard.panels ?? []).map((p) => p.id)
  if (new Set(panelIds).size !== panelIds.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'panel ids must be unique' })
  }
  const names = (dashboard.variables ?? []).map((v) => v.name.replace(/^\$/, ''))
  if (new Set(names).size !== names.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'variable names must be unique' })
  }
}

export const createDashboardSchema = dashboardBaseSchema.superRefine(uniquePanelsAndVariables)
export type CreateDashboardInput = z.infer<typeof createDashboardSchema>

export const patchDashboardSchema = dashboardBaseSchema.partial().superRefine(uniquePanelsAndVariables)

export const panelDataBodySchema = z.object({
  variables: variablesSchema.default({}),
  timeRange: dataTimeRangeSchema.optional(),
})

export const annotationsQuerySchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
})

export const exportBodySchema = z.object({
  format: z.literal('png'),
})
