import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { datasets } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { createRedis } from '../../redis.js'
import { runAnalyticsQuery } from '../analytics/execute.js'
import { loadCatalog } from '../analytics/plan.js'
import type { SecurityContext } from '../analytics/policy.js'
import {
  analyticsQuerySchema,
  filterOperators,
  granularities,
  semanticAggs,
  type AnalyticsQuery,
} from '../analytics/schemas.js'
import { datasetSourceOf, loadDataset, type DatasetRow } from '../datasets/service.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * PLAN_9 × PLAN_12 — the analytics read tools (`docs/AI_ASSISTANT_TOOLS.md` Tier 1).
 *
 * The assistant was ops-only: it could say a service was slow and could not say
 * how much revenue that hour cost. `askDataset` closes that, and it does so
 * without inventing a second query path — it is the D0 planner, reached the same
 * way a dashboard panel reaches it:
 *
 *  * A **query model**, never SQL. There is nowhere in `AnalyticsQuery` to put a
 *    statement, so no prompt injection and no hallucinated column can become one;
 *    every name is resolved against the dataset's semantic layer first, and the
 *    compilers bind every caller value and quote every identifier we emit.
 *  * **D5 policies apply**, because the caller's `SecurityContext` is passed
 *    through: row filters are appended by the planner, masked fields are refused
 *    rather than dropped, and the result cache keys on the resolved policy.
 *  * The planner **refuses what it cannot express** (a granularity on a non-date
 *    field, an aggregate inside an expression, a cross-source join) instead of
 *    approximating it, and its refusal is an `AppError` — so the message reaches
 *    the model, which is the one class of failure it can correct on the next round.
 *
 * `askDataset` is deliberately shipped with `listDatasets` and `getDatasetFields`.
 * A model that cannot enumerate datasets has to guess a name, and a model that
 * cannot read the field catalog has to guess a column — both guesses land as a
 * not-found, which reads to the user as an assistant that cannot see anything.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The analytics result cache lives in Redis and a tool has no Fastify instance to
 * borrow `app.redis` from. One lazy connection per process — the pattern the
 * alert evaluator, the workflow runner and the assistant's own indexer use.
 */
let toolRedis: Redis | null = null
function analyticsRedis(): Redis {
  if (!toolRedis) toolRedis = createRedis('assistant-analytics')
  return toolRedis
}

export function closeAssistantAnalytics(): void {
  toolRedis?.disconnect()
  toolRedis = null
}

/** Who is asking, in the shape `runAnalyticsQuery` and `loadCatalog` want. */
const securityOf = (ctx: ToolContext): SecurityContext => ({ userId: ctx.userId, role: ctx.role })

/** Datasets are labelled, not slugged — a model will say "Orders", not a uuid. */
export async function resolveDataset(ctx: ToolContext, ref: string): Promise<DatasetRow> {
  const [byLabel] = await db
    .select()
    .from(datasets)
    .where(and(eq(datasets.label, ref), eq(datasets.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (byLabel) return byLabel
  if (UUID_RE.test(ref)) return loadDataset(ctx.workspaceId, ref)
  throw errors.notFound('dataset', ref)
}

const datasetRef = { type: 'string', description: 'dataset name or id' }

const datasetCitation = (dataset: { id: string; label: string }) => [
  {
    kind: 'document' as const,
    label: dataset.label,
    href: `/datasets/${dataset.id}`,
    resourceId: dataset.id,
  },
]

// ---- list -----------------------------------------------------------------------------------

const listDatasetsInput = z.object({ limit: limitSchema })

const listDatasets: AssistantTool<z.infer<typeof listDatasetsInput>> = {
  name: 'listDatasets',
  description:
    'List the analytics datasets in this workspace — the business data (orders, signups, spend, tickets) the platform can aggregate. ' +
    'Use this first whenever the question is about numbers that are not platform telemetry, to find the exact dataset name to pass to getDatasetFields and askDataset.',
  risk: 'read',
  input: listDatasetsInput,
  parameters: objectSchema({ limit: limitField('how many datasets to return (default 20)') }),
  async run(ctx, input) {
    const rows = await db
      .select()
      .from(datasets)
      .where(eq(datasets.workspaceId, ctx.workspaceId))
      .orderBy(desc(datasets.updatedAt))
      .limit(clampLimit(input.limit))
    return {
      items: rows.map((row) => {
        const source = datasetSourceOf(row)
        return {
          id: row.id,
          name: row.label,
          // where the rows come from, never the query text or a credential
          source: source.kind,
          fields: ((row.fields as unknown[]) ?? []).length,
          cachedForSeconds: (row.cache as { ttlSeconds?: number } | null)?.ttlSeconds ?? null,
          updatedAt: row.updatedAt,
        }
      }),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? [])
      .slice(0, 5)
      .flatMap((row) => datasetCitation({ id: row.id, label: row.name })),
}

// ---- fields ---------------------------------------------------------------------------------

const getDatasetFieldsInput = z.object({ dataset: z.string().min(1).max(200) })

const getDatasetFields: AssistantTool<z.infer<typeof getDatasetFieldsInput>> = {
  name: 'getDatasetFields',
  description:
    'List the fields of one dataset: which are dimensions (group by these) and which are metrics (measure these), with the aggregation each metric uses. ' +
    'Call this before askDataset — these keys are the only names askDataset accepts.',
  risk: 'read',
  input: getDatasetFieldsInput,
  parameters: objectSchema({ dataset: datasetRef }, ['dataset']),
  async run(ctx, input) {
    const row = await resolveDataset(ctx, input.dataset)
    const catalog = await loadCatalog(ctx.workspaceId, row.id, securityOf(ctx))
    return {
      dataset: { id: row.id, label: row.label },
      // PLAN_12 D5 — a field this caller may not read is not offered as one they
      // could ask about. Stripped here AND refused by the planner, exactly as
      // `GET /datasets/:id/fields` does it.
      items: [...catalog.fields.values()]
        .filter((field) => !catalog.masked.has(field.key))
        .map((field) => ({
          key: field.key,
          label: field.label,
          kind: field.kind,
          type: field.semanticType,
          ...(field.kind === 'metric' ? { agg: field.agg } : {}),
          // hidden in the field picker, still answerable — say so rather than
          // pretending the column does not exist
          ...(field.hidden ? { hidden: true } : {}),
        })),
    }
  },
  cite: (_input, output) => datasetCitation((output as { dataset: { id: string; label: string } }).dataset),
}

// ---- ask ------------------------------------------------------------------------------------

/**
 * A small model will write `dimensions: ["country"]` as often as it writes the
 * object form, and refusing that costs a whole round to learn something the shape
 * already implies. Both forms are accepted and normalized to one.
 */
const dimensionInput = z.union([
  z.string().min(1).max(128),
  z.object({
    field: z.string().min(1).max(128),
    granularity: z.enum(granularities).optional(),
  }),
])

const metricInput = z.union([
  z.string().min(1).max(128),
  z.object({
    field: z.string().min(1).max(128),
    agg: z.enum(semanticAggs).optional(),
  }),
])

const askDatasetInput = z.object({
  dataset: z.string().min(1).max(200),
  dimensions: z.array(dimensionInput).max(8).optional(),
  metrics: z.array(metricInput).max(12).optional(),
  filters: z
    .array(
      z.object({
        field: z.string().min(1).max(128),
        operator: z.enum(filterOperators),
        value: z
          .union([z.string().max(1000), z.number(), z.boolean(), z.array(z.union([z.string().max(1000), z.number(), z.boolean()])).max(200)])
          .optional(),
      }),
    )
    .max(20)
    .optional(),
  timeRange: z
    .object({
      field: z.string().min(1).max(128),
      from: z.string().min(1).max(64).optional(),
      to: z.string().min(1).max(64).optional(),
    })
    .optional(),
  orderBy: z
    .array(z.object({ key: z.string().min(1).max(128), direction: z.enum(['asc', 'desc']).optional() }))
    .max(4)
    .optional(),
  limit: limitSchema,
})

const askDataset: AssistantTool<z.infer<typeof askDatasetInput>> = {
  name: 'askDataset',
  description:
    'Answer a business question over one dataset by aggregating it in the database: group by dimensions, measure metrics, filter, sort and limit. ' +
    'You do not write SQL — name the fields from getDatasetFields and the platform plans, compiles and runs the query. ' +
    'Example: dimensions ["country"], metrics ["revenue"], timeRange { field: "order_date", from: "now-30d" }.',
  risk: 'read',
  input: askDatasetInput,
  parameters: objectSchema(
    {
      dataset: datasetRef,
      dimensions: {
        type: 'array',
        maxItems: 8,
        description: 'fields to group by; a field name, or { field, granularity } to bucket a date',
        items: {
          oneOf: [
            { type: 'string' },
            objectSchema(
              {
                field: { type: 'string', description: 'a dimension key from getDatasetFields' },
                granularity: { type: 'string', enum: [...granularities], description: 'date/datetime fields only' },
              },
              ['field'],
            ),
          ],
        },
      },
      metrics: {
        type: 'array',
        maxItems: 12,
        description: 'fields to measure; a field name, or { field, agg } to override its declared aggregation',
        items: {
          oneOf: [
            { type: 'string' },
            objectSchema(
              {
                field: { type: 'string', description: 'a metric key from getDatasetFields' },
                agg: { type: 'string', enum: [...semanticAggs] },
              },
              ['field'],
            ),
          ],
        },
      },
      filters: {
        type: 'array',
        maxItems: 20,
        description: 'restrictions applied before aggregating',
        items: objectSchema(
          {
            field: { type: 'string' },
            operator: { type: 'string', enum: [...filterOperators] },
            value: { description: 'a value, or an array for in/not_in and between; omitted for is_null/is_not_null' },
          },
          ['field', 'operator'],
        ),
      },
      timeRange: objectSchema(
        {
          field: { type: 'string', description: 'a date or datetime field of this dataset' },
          from: { type: 'string', description: 'ISO instant or a relative token: now-7d, now-1M' },
          to: { type: 'string', description: 'defaults to now' },
        },
        ['field'],
      ),
      orderBy: {
        type: 'array',
        maxItems: 4,
        description: 'sort by a key this query already selects',
        items: objectSchema(
          { key: { type: 'string' }, direction: { type: 'string', enum: ['asc', 'desc'] } },
          ['key'],
        ),
      },
      limit: limitField('how many rows to return (default 20)'),
    },
    ['dataset'],
  ),
  async run(ctx, input) {
    const row = await resolveDataset(ctx, input.dataset)
    const limit = clampLimit(input.limit)
    // Normalized, then parsed by the SAME schema the HTTP route parses. The tool
    // owns no validation of its own: a shape this refuses is a shape a dashboard
    // panel could not save either.
    const query: AnalyticsQuery = analyticsQuerySchema.parse({
      datasetId: row.id,
      dimensions: (input.dimensions ?? []).map((d) => (typeof d === 'string' ? { field: d } : d)),
      metrics: (input.metrics ?? []).map((m) => (typeof m === 'string' ? { field: m } : m)),
      filters: input.filters ?? [],
      orderBy: (input.orderBy ?? []).map((o) => ({ key: o.key, direction: o.direction ?? 'desc' })),
      limit,
      ...(input.timeRange ? { timeRange: input.timeRange } : {}),
    })

    const result = await runAnalyticsQuery(analyticsRedis(), ctx.workspaceId, query, {
      userId: ctx.userId,
      maxRows: limit,
      security: securityOf(ctx),
    })

    return {
      dataset: { id: row.id, label: row.label },
      // the labels are what the model should use when it writes the answer out
      fields: result.fields.map((field) => ({ key: field.key, label: field.label, kind: field.kind })),
      rows: result.rows,
      rowCount: result.rowCount,
      // a truncated answer presented as a total is a wrong answer, not a partial one
      truncated: result.truncated,
      ...(result.truncated ? { note: `Only the first ${limit} rows are shown — this is not the whole result.` } : {}),
    }
  },
  cite: (_input, output) => datasetCitation((output as { dataset: { id: string; label: string } }).dataset),
}

export const ASSISTANT_ANALYTICS_TOOLS: AssistantTool<never>[] = [
  listDatasets,
  getDatasetFields,
  askDataset,
] as unknown as AssistantTool<never>[]
