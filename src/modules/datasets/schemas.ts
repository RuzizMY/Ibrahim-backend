import { z } from 'zod'

// §10.1 Dataset shapes — jsonb columns validated here at the route layer.

export const datasetFieldSchema = z.object({
  key: z.string().min(1).max(255),
  label: z.string().min(1).max(255),
  kind: z.enum(['dimension', 'metric']),
})

export type DatasetField = z.infer<typeof datasetFieldSchema>

export const datasetCacheSchema = z.object({
  ttlSeconds: z.number().int().min(1).max(24 * 3600),
})

export const createDatasetSchema = z.object({
  label: z.string().min(1).max(255),
  sourceId: z.string().uuid(),
  query: z.string().min(1).max(20_000),
  fields: z.array(datasetFieldSchema).max(100).default([]),
  cache: datasetCacheSchema.nullable().default(null),
})

export const patchDatasetSchema = createDatasetSchema.partial()

export const variableValueSchema = z.union([
  z.string().max(1000),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string().max(1000), z.number()])).max(100),
])

export const variablesSchema = z
  .record(z.string().min(1).max(64), variableValueSchema)
  .refine((v) => Object.keys(v).length <= 32, { message: 'at most 32 variables' })

export const runBodySchema = z.object({
  variables: variablesSchema.default({}),
})

export const previewBodySchema = z.object({
  sourceId: z.string().uuid(),
  query: z.string().min(1).max(20_000),
  variables: variablesSchema.default({}),
})

/** Time range applied to ES queries as a range filter (query-proxy shape). */
export const dataTimeRangeSchema = z.object({
  field: z.string().min(1).max(255),
  from: z.string().min(1).max(64).optional(),
  to: z.string().min(1).max(64).optional(),
})

export type DataTimeRange = z.infer<typeof dataTimeRangeSchema>
