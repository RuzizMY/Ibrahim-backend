import { z } from 'zod'
import { variablesSchema } from '../datasets/schemas.js'

/**
 * PLAN_12 D0 — the analytics query model (§7).
 *
 * A chart never sends SQL. It sends this object, the planner resolves every
 * name against the dataset's semantic layer, and one compiler per dialect emits
 * a parameterized statement. Anything not expressible here cannot be asked for,
 * which is the point: the same validation runs for a hand-built chart, an
 * AI-generated one and a scheduled digest.
 */

export const FIELD_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_.]{0,127}$/

export const semanticAggs = ['sum', 'count', 'count_distinct', 'avg', 'min', 'max', 'median', 'percentile'] as const
export type SemanticAgg = (typeof semanticAggs)[number]

export const semanticTypes = [
  'text',
  'number',
  'currency',
  'percentage',
  'date',
  'datetime',
  'boolean',
  'geo',
  'email',
  'phone',
  'id',
] as const
export type SemanticType = (typeof semanticTypes)[number]

export const granularities = ['hour', 'day', 'week', 'month', 'quarter', 'year'] as const
export type Granularity = (typeof granularities)[number]

export const filterOperators = [
  'equals',
  'not_equals',
  'in',
  'not_in',
  'contains',
  'starts_with',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'is_null',
  'is_not_null',
  'relative_date',
] as const
export type FilterOperator = (typeof filterOperators)[number]

/** Operators taking no value at all — a value supplied with them is a mistake, not a hint. */
export const NO_VALUE_OPERATORS: FilterOperator[] = ['is_null', 'is_not_null']

const scalar = z.union([z.string().max(1000), z.number(), z.boolean()])

export const filterSchema = z.object({
  field: z.string().regex(FIELD_KEY_RE),
  operator: z.enum(filterOperators),
  value: z.union([scalar, z.array(scalar).max(200)]).optional(),
})

export type AnalyticsFilter = z.infer<typeof filterSchema>

export const formatSchema = z
  .object({
    currency: z.string().max(8).optional(),
    decimals: z.number().int().min(0).max(10).optional(),
    unit: z.string().max(16).optional(),
    prefix: z.string().max(16).optional(),
    suffix: z.string().max(16).optional(),
    dateFormat: z.string().max(32).optional(),
    compact: z.boolean().optional(),
  })
  .strict()

// ── Semantic field CRUD ─────────────────────────────────────────────────────

export const createSemanticFieldSchema = z
  .object({
    key: z.string().regex(FIELD_KEY_RE),
    label: z.string().min(1).max(255),
    description: z.string().max(2000).default(''),
    kind: z.enum(['dimension', 'metric']),
    /** column name or calculated expression — validated by `expr.ts` */
    expression: z.string().min(1).max(2000),
    agg: z.enum(semanticAggs).optional(),
    percentile: z.number().gt(0).lt(1).optional(),
    semanticType: z.enum(semanticTypes).default('text'),
    format: formatSchema.nullable().default(null),
    sensitive: z.boolean().default(false),
    hidden: z.boolean().default(false),
  })
  .refine((v) => v.kind !== 'metric' || v.agg !== undefined, {
    message: 'a metric must declare an aggregation',
    path: ['agg'],
  })
  .refine((v) => v.agg !== 'percentile' || v.percentile !== undefined, {
    message: 'agg=percentile requires a percentile between 0 and 1',
    path: ['percentile'],
  })

export const patchSemanticFieldSchema = z
  .object({
    key: z.string().regex(FIELD_KEY_RE).optional(),
    label: z.string().min(1).max(255).optional(),
    description: z.string().max(2000).optional(),
    kind: z.enum(['dimension', 'metric']).optional(),
    expression: z.string().min(1).max(2000).optional(),
    agg: z.enum(semanticAggs).nullable().optional(),
    percentile: z.number().gt(0).lt(1).nullable().optional(),
    semanticType: z.enum(semanticTypes).optional(),
    format: formatSchema.nullable().optional(),
    sensitive: z.boolean().optional(),
    hidden: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'empty patch' })

// ── Joins ───────────────────────────────────────────────────────────────────

export const createJoinSchema = z.object({
  targetDatasetId: z.string().uuid(),
  alias: z
    .string()
    .regex(/^_j[0-9]{1,2}$/, 'alias must be _j0.._j99 — the compiler owns this namespace'),
  /** `full` keeps the unmatched rows of BOTH sides — what a reconciliation reads; always answered by the broker */
  kind: z.enum(['inner', 'left', 'full']).default('left'),
  on: z
    .array(
      z.object({
        left: z.string().regex(FIELD_KEY_RE),
        right: z.string().regex(FIELD_KEY_RE),
      }),
    )
    .min(1)
    .max(8),
})

// ── The query model ─────────────────────────────────────────────────────────

export const MAX_DIMENSIONS = 8
export const MAX_METRICS = 12
export const DEFAULT_ROW_LIMIT = 500
export const MAX_ROW_LIMIT = 5000
export const PREVIEW_ROW_LIMIT = 200

export const queryDimensionSchema = z.object({
  field: z.string().regex(FIELD_KEY_RE),
  /** date/datetime only — bucket the values before grouping */
  granularity: z.enum(granularities).optional(),
  alias: z.string().regex(FIELD_KEY_RE).optional(),
})

export const queryMetricSchema = z.object({
  field: z.string().regex(FIELD_KEY_RE),
  /** overrides the field's declared aggregation */
  agg: z.enum(semanticAggs).optional(),
  percentile: z.number().gt(0).lt(1).optional(),
  alias: z.string().regex(FIELD_KEY_RE).optional(),
})

export const analyticsTimeRangeSchema = z.object({
  /** a dimension key of a date/datetime field */
  field: z.string().regex(FIELD_KEY_RE),
  /** ISO instant or a relative token: now, now-7d, now-1M */
  from: z.string().min(1).max(64).optional(),
  to: z.string().min(1).max(64).optional(),
})

export const analyticsQuerySchema = z
  .object({
    datasetId: z.string().uuid(),
    dimensions: z.array(queryDimensionSchema).max(MAX_DIMENSIONS).default([]),
    metrics: z.array(queryMetricSchema).max(MAX_METRICS).default([]),
    filters: z.array(filterSchema).max(50).default([]),
    orderBy: z
      .array(z.object({ key: z.string().regex(FIELD_KEY_RE), direction: z.enum(['asc', 'desc']).default('desc') }))
      .max(8)
      .default([]),
    limit: z.number().int().min(1).max(MAX_ROW_LIMIT).default(DEFAULT_ROW_LIMIT),
    offset: z.number().int().min(0).max(100_000).default(0),
    timeRange: analyticsTimeRangeSchema.optional(),
    /** interpolated into the dataset's own query, exactly as `POST /datasets/:id/run` does */
    variables: variablesSchema.default({}),
  })
  .refine((q) => q.dimensions.length + q.metrics.length > 0, {
    message: 'a query must select at least one dimension or metric',
  })

export type AnalyticsQuery = z.infer<typeof analyticsQuerySchema>

export const queryBodySchema = z.object({
  query: analyticsQuerySchema,
  /** recorded on the execution event so a slow dashboard is attributable */
  dashboardId: z.string().uuid().optional(),
  panelId: z.string().max(64).optional(),
})

/** Preview runs an unsaved model against a saved dataset, with a hard row cap. */
export const previewBodySchema = z.object({
  query: analyticsQuerySchema,
})

/** `POST /datasets/:id/fields/derive` — seed the semantic layer from a real result. */
export const deriveFieldsSchema = z.object({
  /** replace fields that already exist rather than skipping them */
  overwrite: z.boolean().default(false),
  variables: variablesSchema.default({}),
})

// ── PLAN_12 D6 §22 — a panel as a model proposes it ────────────────────────
// Here rather than in `ai.ts` because the assistant's `addDashboardPanels`
// needs them at module load, and `ai.ts` reaches the assistant through
// `oneshot.ts` — an import cycle that left both undefined.

/** The chart types a model may propose; anything else is drawn as a bar. */
export const CHART_TYPES = ['line', 'area', 'bar', 'stacked-bar', 'pie', 'donut', 'kpi', 'table', 'leaderboard'] as const

/** One panel as a model proposes it — also what the assistant's `addDashboardPanels` takes. */
export const modelPanelSchema = z.object({
  title: z.string().min(1).max(255),
  type: z.string().max(32),
  dimensions: z
    .array(z.object({ field: z.string().max(128), granularity: z.string().max(16).optional() }))
    .max(4)
    .default([]),
  metrics: z
    .array(z.object({ field: z.string().max(128), agg: z.string().max(32).optional() }))
    .max(6)
    .default([]),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
})

