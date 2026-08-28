import { z } from 'zod'
import { dataTimeRangeSchema, variablesSchema } from '../datasets/schemas.js'

// §10.1 Visualization = frontend VizConfig, matched exactly.

export const CHART_TYPES = [
  'line',
  'area',
  'bar',
  'stacked-bar',
  'pie',
  'donut',
  'scatter',
  'radar',
  'radial',
  'treemap',
  'funnel',
  'heatmap',
  'graph',
] as const

export const graphMappingSchema = z.object({
  sourceKey: z.string().min(1).max(255),
  targetKey: z.string().min(1).max(255),
  labelKey: z.string().min(1).max(255).optional(),
  valueKey: z.string().min(1).max(255).optional(),
})

export const vizConfigBaseSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).default(''),
  type: z.enum(CHART_TYPES),
  queryMode: z.enum(['dataset', 'custom']),
  datasetId: z.string().uuid().optional(),
  sourceId: z.string().uuid().optional(),
  customQuery: z.string().min(1).max(20_000).optional(),
  xKey: z.string().max(255).default(''),
  seriesKeys: z.array(z.string().min(1).max(255)).max(50).default([]),
  compare: z.enum(['overlay', 'side-by-side', 'normalized']).default('overlay'),
  graph: graphMappingSchema.nullable().default(null),
})

export type VizConfig = z.infer<typeof vizConfigBaseSchema>

type QueryModeFields = { queryMode: 'dataset' | 'custom'; datasetId?: string | null; sourceId?: string | null; customQuery?: string | null }

/** queryMode=dataset needs datasetId; queryMode=custom needs sourceId + customQuery. */
export function queryModeError(viz: QueryModeFields): string | null {
  if (viz.queryMode === 'dataset' && !viz.datasetId) return 'datasetId is required when queryMode is "dataset"'
  if (viz.queryMode === 'custom' && (!viz.sourceId || !viz.customQuery)) {
    return 'sourceId and customQuery are required when queryMode is "custom"'
  }
  return null
}

export const createVizSchema = vizConfigBaseSchema.superRefine((viz, ctx) => {
  const err = queryModeError(viz)
  if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err })
})

export const patchVizSchema = vizConfigBaseSchema.partial()

export const vizDataBodySchema = z.object({
  variables: variablesSchema.default({}),
  timeRange: dataTimeRangeSchema.optional(),
})
