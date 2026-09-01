import type { Redis } from 'ioredis'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { datasets } from '../../db/schema/dashboards.js'
import { errors } from '../../lib/errors.js'
import { runOneShotJson } from '../assistant/oneshot.js'
import { and, desc, eq } from 'drizzle-orm'
import { loadCatalog, type FieldCatalog } from './plan.js'
import type { SecurityContext } from './policy.js'
import { analyticsQuerySchema, type AnalyticsQuery } from './schemas.js'
import { runAnalyticsQuery } from './execute.js'

/**
 * PLAN_12 D6 §22/§23 — the AI surface.
 *
 * One rule decides the whole file, and it is the `enforcePipelineInvariants`
 * precedent from PLAN_11 R5: **the safety is the validator, not the prompt.**
 *
 * The model never writes SQL — §2.7 forbids it and this enforces it
 * structurally. What it returns is a dashboard shape made of D0 query models,
 * and every field reference in it is re-resolved against the CALLER's own
 * catalog (already masked by D5) before anything is stored. A model that
 * hallucinates a column produces a dropped panel and a warning, never a query.
 *
 * For insights the constraint is the reverse direction: the model is handed
 * rows the server has already run and is asked to describe them. It gets no
 * connection, no dataset id and no tool, so there is nothing for it to read
 * that is not already in front of it — and every line it produces is labelled
 * with where the number came from.
 */

// ── shared prompt material ──────────────────────────────────────────────────

/** What the model is allowed to know about a dataset: the fields, and nothing else. */
function describeCatalog(catalog: FieldCatalog, label: string): string {
  const rows = [...catalog.fields.entries()]
    .filter(([key, field]) => !catalog.masked.has(key) && !field.hidden)
    .map(([key, field]) =>
      field.kind === 'metric'
        ? `- ${key} (metric, ${field.semanticType}, default aggregation ${field.agg ?? 'sum'}) — ${field.label}`
        : `- ${key} (dimension, ${field.semanticType}) — ${field.label}`,
    )
  return `Dataset "${label}":\n${rows.join('\n')}`
}

// ── §22 dashboard generation ────────────────────────────────────────────────

const CHART_TYPES = ['line', 'area', 'bar', 'stacked-bar', 'pie', 'donut', 'kpi', 'table', 'leaderboard'] as const

/**
 * What the model may emit. Loose on purpose — a strict schema would make a
 * near-miss a hard failure, and the invariant pass below is what actually
 * decides. Note there is no place to put SQL, a dataset id or a filter on a
 * field the model invented: the shape itself is part of the constraint.
 */
const modelDashboardSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().max(2000).default(''),
  panels: z
    .array(
      z.object({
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
      }),
    )
    .min(1)
    .max(12),
})

export interface GeneratedPanel {
  id: string
  title: string
  layout: { x: number; y: number; w: number; h: number }
  inline: Record<string, unknown>
}

export interface GeneratedDashboard {
  name: string
  description: string
  pages: Array<{ id: string; name: string; order: number; panels: GeneratedPanel[] }>
  panels: GeneratedPanel[]
  tags: string[]
  variables: never[]
  filters: never[]
  refreshInterval: null
  timeRange: { type: 'relative'; value: string }
}

const GRANULARITIES = new Set(['hour', 'day', 'week', 'month', 'quarter', 'year'])
const AGGS = new Set(['sum', 'count', 'count_distinct', 'avg', 'min', 'max', 'median'])
const DATE_TYPES = new Set(['date', 'datetime'])

/**
 * Re-resolve everything the model said against what the caller may actually
 * read, and drop whatever does not survive.
 *
 * This is the load-bearing function. It runs BEFORE the dashboard schema, so a
 * panel naming a column that does not exist — or one a D5 policy masked — never
 * becomes a stored query that 400s at first render. Each drop is reported, so
 * the reviewer is told what the model got wrong rather than handed a quietly
 * smaller dashboard.
 */
export function enforceDashboardInvariants(
  raw: z.infer<typeof modelDashboardSchema>,
  ctx: { datasetId: string; catalog: FieldCatalog },
): { dashboard: GeneratedDashboard; warnings: string[] } {
  const warnings: string[] = []
  const readable = (key: string) => {
    const field = ctx.catalog.fields.get(key)
    if (!field || ctx.catalog.masked.has(key)) return null
    return field
  }

  const panels: GeneratedPanel[] = []
  let y = 0
  raw.panels.forEach((panel, index) => {
    const type = (CHART_TYPES as readonly string[]).includes(panel.type) ? panel.type : 'bar'
    if (type !== panel.type) {
      warnings.push(`Panel "${panel.title}" asked for a "${panel.type}" chart; drawing it as a bar chart.`)
    }

    const dimensions = panel.dimensions.flatMap((dimension) => {
      const field = readable(dimension.field)
      if (!field) {
        warnings.push(`Dropped "${dimension.field}" from "${panel.title}" — not a field you can read.`)
        return []
      }
      if (field.kind === 'metric') {
        warnings.push(`Dropped "${dimension.field}" from "${panel.title}" — it is a metric, not a grouping.`)
        return []
      }
      // A granularity on a non-date field is a refusal in the planner; drop it
      // here so the panel still works rather than failing at render.
      const granularity =
        dimension.granularity && GRANULARITIES.has(dimension.granularity) && DATE_TYPES.has(field.semanticType)
          ? dimension.granularity
          : undefined
      return [{ field: dimension.field, ...(granularity ? { granularity } : {}) }]
    })

    const metrics = panel.metrics.flatMap((metric) => {
      const field = readable(metric.field)
      if (!field) {
        warnings.push(`Dropped "${metric.field}" from "${panel.title}" — not a field you can read.`)
        return []
      }
      const agg = metric.agg && AGGS.has(metric.agg) ? metric.agg : (field.agg ?? undefined)
      if (field.kind === 'dimension' && !agg) {
        warnings.push(`Dropped "${metric.field}" from "${panel.title}" — it is a dimension with no aggregation.`)
        return []
      }
      return [{ field: metric.field, ...(agg ? { agg } : {}) }]
    })

    if (metrics.length === 0) {
      warnings.push(`Dropped panel "${panel.title}" — nothing measurable survived.`)
      return
    }
    if (type !== 'kpi' && dimensions.length === 0) {
      warnings.push(`Dropped panel "${panel.title}" — a ${type} chart needs something to group by.`)
      return
    }

    const wide = type === 'table' || dimensions.length > 1
    const w = type === 'kpi' ? 3 : wide ? 12 : 6
    const h = type === 'kpi' ? 3 : 7
    const x = type === 'kpi' ? (index % 4) * 3 : index % 2 === 0 || wide ? 0 : 6
    if (x === 0 && index > 0) y += h

    panels.push({
      id: `ai-${index + 1}`,
      title: panel.title,
      layout: { x, y, w, h },
      inline: {
        type,
        queryMode: 'dataset',
        datasetId: ctx.datasetId,
        xKey: dimensions[0]?.field ?? '',
        seriesKeys: metrics.map((m) => m.field),
        config: {},
        query: {
          dimensions,
          metrics,
          filters: [],
          orderBy: metrics[0] && dimensions.length > 0 ? [{ key: metrics[0].field, direction: 'desc' }] : [],
          limit: panel.limit ?? (type === 'kpi' ? 1 : 100),
        },
      },
    })
  })

  if (panels.length === 0) {
    throw errors.badRequest(
      'nothing_generated',
      'None of the proposed panels could be built from fields you can read on this dataset',
      { warnings },
    )
  }

  const pages = [{ id: 'overview', name: 'Overview', order: 0, panels }]
  return {
    dashboard: {
      name: raw.name,
      description: raw.description,
      pages,
      panels,
      tags: ['ai'],
      variables: [] as never[],
      filters: [] as never[],
      refreshInterval: null,
      timeRange: { type: 'relative' as const, value: '30d' },
    },
    warnings,
  }
}

export const generateDashboardSchema = z.object({
  datasetId: z.string().uuid(),
  prompt: z.string().min(3).max(2000),
  modelId: z.string().uuid().optional(),
})

const GENERATE_SYSTEM = `You design analytics dashboards.

You are given one dataset and the exact list of fields it exposes. Propose panels
that answer the user's question using ONLY those field keys, spelled exactly as
listed. You never write SQL, you never invent a field, and you never reference a
field that is not in the list.

Rules:
- A "dimension" groups rows. A "metric" is measured. Do not swap them.
- A granularity (day/week/month) is only valid on a date or datetime dimension.
- A "kpi" panel has metrics and no dimensions. Every other chart needs at least one dimension.
- Prefer 4 to 8 panels: one or two KPIs, a trend over time, a breakdown, a table.

Reply with ONLY a JSON object:
{"name":"...","description":"...","panels":[{"title":"...","type":"kpi|line|area|bar|stacked-bar|pie|donut|table|leaderboard","dimensions":[{"field":"...","granularity":"month"}],"metrics":[{"field":"...","agg":"sum"}],"limit":100}]}`

/**
 * §22 — propose a dashboard. Returns a REVIEWABLE definition; it stores nothing.
 * Creation stays the caller's separate, deliberate `POST /dashboards`, which is
 * also what keeps the assistant's action-request approval path in the picture
 * when the assistant is the one asking.
 */
export async function generateDashboard(
  workspaceId: string,
  input: z.infer<typeof generateDashboardSchema>,
  security: SecurityContext,
): Promise<{
  dashboard: GeneratedDashboard
  warnings: string[]
  model: { id: string; name: string } | null
  retried: boolean
}> {
  const catalog = await loadCatalog(workspaceId, input.datasetId, security)
  const readable = [...catalog.fields.keys()].filter((key) => !catalog.masked.has(key))
  if (readable.length === 0) {
    throw errors.badRequest('no_readable_fields', 'You cannot read any field on this dataset')
  }

  const answer = await runOneShotJson({
    workspaceId,
    modelId: input.modelId ?? null,
    system: GENERATE_SYSTEM,
    user: `${describeCatalog(catalog, catalog.dataset.label)}\n\nBuild a dashboard for: ${input.prompt}`,
    schema: modelDashboardSchema,
  })

  const { dashboard, warnings } = enforceDashboardInvariants(answer.data, {
    datasetId: input.datasetId,
    catalog,
  })
  return {
    dashboard,
    warnings,
    model: { id: answer.modelId, name: answer.modelName },
    retried: answer.retried,
  }
}

/** Datasets the caller can pick from when they have not named one. */
export async function suggestDatasets(workspaceId: string): Promise<Array<{ id: string; label: string }>> {
  const rows = await db
    .select({ id: datasets.id, label: datasets.label })
    .from(datasets)
    .where(eq(datasets.workspaceId, workspaceId))
    .orderBy(desc(datasets.createdAt))
    .limit(50)
  return rows
}

// ── §23 insights ────────────────────────────────────────────────────────────

export const insightsSchema = z.object({
  query: analyticsQuerySchema,
  question: z.string().max(2000).default(''),
  modelId: z.string().uuid().optional(),
})

const INSIGHT_KINDS = ['observed', 'calculated', 'interpretation'] as const

const modelInsightsSchema = z.object({
  insights: z
    .array(
      z.object({
        kind: z.enum(INSIGHT_KINDS).catch('interpretation'),
        text: z.string().min(1).max(1000),
      }),
    )
    .max(10),
})

const INSIGHT_SYSTEM = `You summarize a table of results that has ALREADY been computed.

You have no database access. Every number you mention must appear in the rows you
were given, or be arithmetic over them that you show.

Label every line with what it is:
- "observed"      a value that is literally in the rows
- "calculated"    arithmetic over the rows (a difference, a share, a rate)
- "interpretation" a judgement about what it might mean

Never present an interpretation as an observation. If the rows do not support a
claim, do not make it.

Reply with ONLY: {"insights":[{"kind":"observed","text":"..."}]}`

/** Rows are truncated before the prompt: a model asked to read 500 rows reads none of them well. */
const INSIGHT_ROW_LIMIT = 60

/**
 * §23 — describe a result the SERVER just produced.
 *
 * The query runs first, through the same planner, the same proxy and the same
 * D5 policy as any chart. The model then sees the rows and nothing else: no
 * connection, no dataset id, no tool. So the worst it can do is describe the
 * caller's own data badly — and each line says whether it is a fact, a
 * calculation or an opinion, which is the difference between an insight panel
 * and a confident-sounding guess.
 */
export async function generateInsights(
  redis: Redis,
  workspaceId: string,
  input: z.infer<typeof insightsSchema>,
  security: SecurityContext,
): Promise<{
  insights: Array<{ kind: (typeof INSIGHT_KINDS)[number]; text: string }>
  rowCount: number
  truncatedForPrompt: boolean
  fields: unknown
  model: { id: string; name: string } | null
}> {
  const result = await runAnalyticsQuery(redis, workspaceId, input.query as AnalyticsQuery, {
    userId: security.userId,
    security,
  })
  if (result.rows.length === 0) {
    // Nothing to describe is an answer, not a prompt. Asking a model to
    // summarize an empty table is how "revenue is flat" gets written about a
    // query that returned no rows at all.
    return {
      insights: [{ kind: 'observed', text: 'This query returned no rows, so there is nothing to summarize.' }],
      rowCount: 0,
      truncatedForPrompt: false,
      fields: result.fields,
      model: null,
    }
  }

  const rows = result.rows.slice(0, INSIGHT_ROW_LIMIT)
  const answer = await runOneShotJson({
    workspaceId,
    modelId: input.modelId ?? null,
    system: INSIGHT_SYSTEM,
    user: [
      input.question ? `Question: ${input.question}` : '',
      `Columns: ${result.fields.map((f) => `${f.key} (${f.kind})`).join(', ')}`,
      `Rows (${rows.length} of ${result.rows.length}):`,
      JSON.stringify(rows),
    ]
      .filter(Boolean)
      .join('\n'),
    schema: modelInsightsSchema,
  })

  return {
    insights: answer.data.insights,
    rowCount: result.rowCount,
    truncatedForPrompt: result.rows.length > rows.length,
    fields: result.fields,
    model: { id: answer.modelId, name: answer.modelName },
  }
}
