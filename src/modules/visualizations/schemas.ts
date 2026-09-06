import { z } from 'zod'
import { dataTimeRangeSchema, variablesSchema } from '../datasets/schemas.js'
import {
  analyticsTimeRangeSchema,
  filterSchema,
  granularities,
  queryDimensionSchema,
  queryMetricSchema,
  FIELD_KEY_RE,
  MAX_DIMENSIONS,
  MAX_METRICS,
  MAX_ROW_LIMIT,
} from '../analytics/schemas.js'

// §10.1 Visualization = frontend VizConfig, matched exactly.
//
// PLAN_12 D2 extends it in two directions that stay separate on purpose:
//   `query`  — the D0 analytics model: WHAT is asked, compiled by one planner.
//   `config` — §11 presentation: HOW it is drawn.
// A panel that mixes the two is how "the dashboard JSON fully reconstructs the
// dashboard" (§37) stops being true.

/** recharts-rendered forms — everything `ChartRenderer` draws. */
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
  'combo',
] as const

/** D2 panel forms that are not charts but still read a query. */
export const PANEL_TYPES = ['kpi', 'gauge', 'table', 'pivot', 'leaderboard'] as const

/** D2 furniture — no dataset, no query, no data path. */
export const STATIC_TYPES = ['text', 'image', 'divider', 'iframe'] as const

/**
 * A panel that reads the PLATFORM rather than a dataset: monitored services,
 * applications, workflow runs, support cases. It names no dataset and no data
 * source, because the thing it reads is this product — the panel asks the same
 * module APIs the dedicated screens ask, with the caller's own identity, so it
 * can never widen what a reader could already open. One type, not eight: which
 * rollup it draws lives in `config.platform.panel`, so a ninth panel is a
 * frontend entry and never a migration.
 */
export const PLATFORM_TYPES = ['platform'] as const

export const VIZ_TYPES = [...CHART_TYPES, ...PANEL_TYPES, ...STATIC_TYPES, ...PLATFORM_TYPES] as const

export type VizType = (typeof VIZ_TYPES)[number]

const STATIC_TYPE_SET = new Set<string>(STATIC_TYPES)
const SELF_SOURCED_TYPE_SET = new Set<string>([...STATIC_TYPES, ...PLATFORM_TYPES])

/** A static panel resolves no data; everything else does. */
export const isStaticVizType = (type: string): boolean => STATIC_TYPE_SET.has(type)

/**
 * Types the panel-data path never runs for: furniture draws itself, and a
 * platform panel fetches its own module API. Both are stored `queryMode:
 * 'static'` — "this panel resolves nothing through the planner".
 */
export const isSelfSourcedVizType = (type: string): boolean => SELF_SOURCED_TYPE_SET.has(type)

/** The rollups a `platform` panel can draw. Mirrored by the frontend registry. */
export const PLATFORM_PANELS = [
  'service-health',
  'service-focus',
  'app-installs',
  'deployments',
  'workflow-runs',
  'workflow-kpis',
  'support-inbox',
  'support-sla',
  // Applications, Fleet Agents and Kubernetes. The two `*-metrics` rollups read
  // ONE entity's series and carry its id in the config beside the panel name —
  // the id is the panel's own scope, not something a request supplies, which is
  // D3's "a request carries values, never structure" applied to a rollup.
  'app-health',
  'app-metrics',
  'fleet-nodes',
  'fleet-metrics',
  'k8s-clusters',
] as const

export type PlatformPanelId = (typeof PLATFORM_PANELS)[number]

export const graphMappingSchema = z.object({
  sourceKey: z.string().min(1).max(255),
  targetKey: z.string().min(1).max(255),
  labelKey: z.string().min(1).max(255).optional(),
  valueKey: z.string().min(1).max(255).optional(),
})

// ── §11 per-chart configuration ─────────────────────────────────────────────
//
// Every block is optional and every default is today's behaviour, so a stored
// visualization with no `config` renders exactly as it did before D2.

const fieldKey = z.string().regex(FIELD_KEY_RE)
const cssColor = z.string().max(64)

const numberFormatSchema = z
  .object({
    decimals: z.number().int().min(0).max(10).optional(),
    currency: z.string().max(8).optional(),
    unit: z.string().max(16).optional(),
    prefix: z.string().max(16).optional(),
    suffix: z.string().max(16).optional(),
    compact: z.boolean().optional(),
    percent: z.boolean().optional(),
  })
  .strict()

const thresholdSchema = z.object({
  value: z.number(),
  color: z.enum(['ok', 'warning', 'critical']),
  label: z.string().max(64).optional(),
})

export const vizPanelConfigSchema = z
  .object({
    subtitle: z.string().max(500).optional(),
    /** the panel's own title is on the panel; this hides the chart's copy of it */
    hideTitle: z.boolean().optional(),
    legend: z.object({ show: z.boolean().optional(), position: z.enum(['bottom', 'right']).optional() }).strict().optional(),
    axis: z
      .object({
        xLabel: z.string().max(120).optional(),
        yLabel: z.string().max(120).optional(),
        hideX: z.boolean().optional(),
        hideY: z.boolean().optional(),
        yMin: z.number().optional(),
        yMax: z.number().optional(),
      })
      .strict()
      .optional(),
    labels: z.object({ show: z.boolean().optional() }).strict().optional(),
    tooltip: z.object({ show: z.boolean().optional() }).strict().optional(),
    grid: z.object({ show: z.boolean().optional() }).strict().optional(),
    /** overrides the CVD-safe slot palette; empty ⇒ the theme's ramp */
    colors: z.array(cssColor).max(12).optional(),
    /** number formatting applied where the field's own `format` says nothing */
    format: numberFormatSchema.optional(),

    kpi: z
      .object({
        metric: fieldKey.optional(),
        /** the dimension whose last two buckets make "vs previous" */
        compareTo: z.enum(['none', 'previous']).optional(),
        target: z.number().optional(),
        sparkline: z.boolean().optional(),
        invertDelta: z.boolean().optional(),
      })
      .strict()
      .optional(),
    gauge: z
      .object({
        metric: fieldKey.optional(),
        min: z.number().optional(),
        max: z.number().optional(),
        thresholds: z.array(thresholdSchema).max(4).optional(),
      })
      .strict()
      .optional(),
    table: z
      .object({
        /** column order; empty ⇒ every field the query returned, in its order */
        columns: z.array(fieldKey).max(64).optional(),
        pageSize: z.number().int().min(5).max(500).optional(),
        striped: z.boolean().optional(),
        wrap: z.boolean().optional(),
      })
      .strict()
      .optional(),
    pivot: z
      .object({
        rowField: fieldKey.optional(),
        columnField: fieldKey.optional(),
        metric: fieldKey.optional(),
        showTotals: z.boolean().optional(),
      })
      .strict()
      .optional(),
    leaderboard: z
      .object({
        labelField: fieldKey.optional(),
        metric: fieldKey.optional(),
        showBars: z.boolean().optional(),
        showRank: z.boolean().optional(),
      })
      .strict()
      .optional(),
    combo: z
      .object({
        barKeys: z.array(fieldKey).max(12).optional(),
        lineKeys: z.array(fieldKey).max(12).optional(),
        /** plotted against the right-hand axis */
        rightAxisKeys: z.array(fieldKey).max(12).optional(),
      })
      .strict()
      .optional(),

    /**
     * PLAN_12 D3 §15 — the drill path this panel offers, outermost first.
     * A level is a field, optionally at a granularity, so one hierarchy covers
     * both `country → state → city` and `year → quarter → month` (the same
     * column, bucketed differently). The panel-data request names a LEVEL
     * INDEX, never a field, so a reader can only walk the path stored here.
     */
    drill: z
      .object({
        levels: z
          .array(z.object({ field: fieldKey, granularity: z.enum(granularities).optional() }))
          .max(8)
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * PLAN_12 D3 §16 — what clicking a mark does. `url` must be https and is
     * opened in a new tab: nothing in a dashboard config may cause a
     * same-origin navigation to an address its author chose.
     */
    interaction: z
      .object({
        onClick: z.enum(['none', 'filter', 'drill', 'page', 'dashboard', 'url']).optional(),
        targetPageId: z.string().max(64).optional(),
        targetDashboardId: z.string().uuid().optional(),
        url: z.string().url().max(2000).refine((u) => u.startsWith('https://'), 'link URLs must be https').optional(),
        /** which panels this one's cross-filters reach */
        emit: z.union([z.literal('all'), z.literal('none'), z.array(z.string().max(64)).max(64)]).optional(),
        /** false ⇒ this panel ignores everyone else's cross-filters */
        receive: z.boolean().optional(),
      })
      .strict()
      .optional(),

    /** static types — text is rendered as plain text, never as HTML */
    text: z.object({ body: z.string().max(20_000).optional(), align: z.enum(['left', 'center']).optional() }).strict().optional(),
    image: z.object({ url: z.string().url().max(2000).optional(), alt: z.string().max(255).optional(), fit: z.enum(['contain', 'cover']).optional() }).strict().optional(),
    divider: z.object({ label: z.string().max(120).optional() }).strict().optional(),
    /** an iframe URL must be https — a dashboard config may not embed anything else */
    iframe: z.object({ url: z.string().url().max(2000).refine((u) => u.startsWith('https://'), 'iframe URLs must be https').optional() }).strict().optional(),

    /**
     * A `platform` panel: WHICH rollup, and how far back it looks. The panel id
     * is an enum rather than free text because it names a renderer the frontend
     * ships — an unknown value would store a panel nothing can draw.
     */
    platform: z
      .object({
        panel: z.enum(PLATFORM_PANELS),
        range: z.enum(['15m', '1h', '6h', '24h', '7d']).optional(),
        /**
         * What the rollup is pinned to, when it reads one entity rather than
         * the fleet. Each is optional and each rollup reads at most one: unset,
         * the panel picks a sensible subject itself (the worst service, the
         * first node) rather than refusing to draw.
         */
        serviceId: z.string().uuid().optional(),
        appId: z.string().uuid().optional(),
        nodeId: z.string().uuid().optional(),
        clusterId: z.string().uuid().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type VizPanelConfig = z.infer<typeof vizPanelConfigSchema>

/**
 * PLAN_12 D3 — reading ONE key out of a config that may have been written by a
 * newer client. `vizPanelConfigSchema` is strict on the write path, where an
 * unknown key is a mistake; on the read path a strict parse would make an
 * unrelated new key disable drilling, so the drill hierarchy is picked out on
 * its own and everything else passes through untouched.
 */
export const drillConfigSchema = z
  .object({
    drill: z
      .object({
        levels: z
          .array(z.object({ field: fieldKey, granularity: z.enum(granularities).optional() }))
          .max(8)
          .optional(),
      })
      .optional(),
  })
  .passthrough()

// ── the embedded query model ────────────────────────────────────────────────

/**
 * D0's `AnalyticsQuery` minus `datasetId` (the column beside it) and minus
 * `variables` (those arrive per request, from the dashboard). Stored on the viz
 * so a KPI, a table or an aggregated chart asks the planner a question instead
 * of charting whatever the dataset's raw query happened to return.
 */
export const vizQueryModelSchema = z
  .object({
    dimensions: z.array(queryDimensionSchema).max(MAX_DIMENSIONS).default([]),
    metrics: z.array(queryMetricSchema).max(MAX_METRICS).default([]),
    filters: z.array(filterSchema).max(50).default([]),
    orderBy: z
      .array(z.object({ key: fieldKey, direction: z.enum(['asc', 'desc']).default('desc') }))
      .max(8)
      .default([]),
    limit: z.number().int().min(1).max(MAX_ROW_LIMIT).optional(),
    offset: z.number().int().min(0).max(100_000).optional(),
    timeRange: analyticsTimeRangeSchema.optional(),
  })
  .refine((q) => q.dimensions.length + q.metrics.length > 0, {
    message: 'a query model must select at least one dimension or metric',
  })

export type VizQueryModel = z.infer<typeof vizQueryModelSchema>

// ── the visualization itself ────────────────────────────────────────────────

export const vizConfigBaseSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).default(''),
  type: z.enum(VIZ_TYPES),
  queryMode: z.enum(['dataset', 'custom', 'static']),
  datasetId: z.string().uuid().optional(),
  sourceId: z.string().uuid().optional(),
  customQuery: z.string().min(1).max(20_000).optional(),
  xKey: z.string().max(255).default(''),
  seriesKeys: z.array(z.string().min(1).max(255)).max(50).default([]),
  compare: z.enum(['overlay', 'side-by-side', 'normalized']).default('overlay'),
  graph: graphMappingSchema.nullable().default(null),
  config: vizPanelConfigSchema.default({}),
  query: vizQueryModelSchema.nullable().default(null),
})

export type VizConfig = z.infer<typeof vizConfigBaseSchema>

type QueryModeFields = {
  type?: string
  queryMode: 'dataset' | 'custom' | 'static'
  datasetId?: string | null
  sourceId?: string | null
  customQuery?: string | null
  query?: unknown
}

/**
 * queryMode=dataset needs datasetId; queryMode=custom needs sourceId +
 * customQuery; queryMode=static needs neither and is the ONLY mode a
 * self-sourced type may take — a text panel pointed at a dataset would be a
 * panel whose stored shape says it reads data it will never draw, and a
 * platform panel pointed at one would claim a source it never asks.
 */
export function queryModeError(viz: QueryModeFields): string | null {
  const selfSourced = viz.type !== undefined && isSelfSourcedVizType(viz.type)
  if (selfSourced !== (viz.queryMode === 'static')) {
    return selfSourced
      ? 'a text/image/divider/iframe/platform panel must use queryMode "static"'
      : 'queryMode "static" is only valid for a text, image, divider, iframe or platform panel'
  }
  if (viz.queryMode === 'static') {
    if (viz.query) return 'a static panel cannot carry a query model'
    if (viz.datasetId || viz.sourceId || viz.customQuery) {
      return 'a static panel carries no dataset, data source or query'
    }
    return null
  }
  if (viz.queryMode === 'dataset' && !viz.datasetId) return 'datasetId is required when queryMode is "dataset"'
  if (viz.queryMode === 'custom' && (!viz.sourceId || !viz.customQuery)) {
    return 'sourceId and customQuery are required when queryMode is "custom"'
  }
  // The planner resolves names against a dataset's semantic layer; a custom
  // query has none, so there is nothing for a query model to be checked against.
  if (viz.queryMode === 'custom' && viz.query) {
    return 'a query model needs a dataset — a custom query has no semantic layer to resolve against'
  }
  return null
}

export const createVizSchema = vizConfigBaseSchema.superRefine((viz, ctx) => {
  const err = queryModeError(viz)
  if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err })
  // A platform panel with no `config.platform.panel` names no rollup, so
  // nothing could draw it. Refused at write time rather than stored blank.
  if (viz.type === 'platform' && !viz.config?.platform?.panel) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['config', 'platform', 'panel'],
      message: 'a platform panel must name which rollup it draws',
    })
  }
})

export const patchVizSchema = vizConfigBaseSchema.partial()

/**
 * PLAN_12 D2 — paging/sort a caller may apply to a panel that carries a query
 * model. It never introduces a column: the keys must already be selected, and a
 * panel without a model refuses the request rather than pretending it paged.
 */
export const vizPageSchema = z.object({
  limit: z.number().int().min(1).max(MAX_ROW_LIMIT).optional(),
  offset: z.number().int().min(0).max(100_000).optional(),
  orderBy: z
    .array(z.object({ key: fieldKey, direction: z.enum(['asc', 'desc']).default('desc') }))
    .max(4)
    .optional(),
})

export const vizDataBodySchema = z.object({
  variables: variablesSchema.default({}),
  timeRange: dataTimeRangeSchema.optional(),
  page: vizPageSchema.optional(),
})
