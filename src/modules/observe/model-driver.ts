import { esClient, exactFilter } from '../../events/index.js'
import type { MetricPoint, ScrapeContext } from './drivers.js'
import { MODEL_METRIC_FIELDS, type MetricDef, type MetricKey, type ModelMetricField } from './schemas.js'

/**
 * The `model` scrape driver — a registered model's call traffic as normalized
 * metric points.
 *
 * Nothing here collects anything new. `/models/:id/predict` writes one
 * `model.predict` document per call, an assistant turn writes one
 * `assistant.message` document naming the model that answered it, and a workflow
 * `model` task writes one `model.workflow_call`; all three already
 * carry `status` and `durationMs`, which is what made `modelStats` possible in the
 * first place. This driver runs the same aggregation on the interval window and
 * emits the result as points, so a model becomes an ordinary Observe service
 * rather than a second thing to look at.
 *
 * It deliberately re-derives the numbers instead of importing `modelStats`: that
 * function is fixed at 24 hours and returns a summary shape, while a scrape tick
 * needs exactly one interval and the raw parts.
 */

export interface ModelScrapeSpec {
  modelId: string
  /** the interval, so consecutive ticks tile the timeline without double-counting */
  windowSeconds: number
}

interface ModelAggs {
  errors?: { doc_count?: number }
  latency?: { values?: Record<string, number | null> }
  latencyAvg?: { value?: number | null }
  byKind?: { buckets?: Array<{ key: string; doc_count: number }> }
}

export async function runModelScrape(
  ctx: ScrapeContext,
  spec: ModelScrapeSpec,
  entries: Array<[MetricKey, MetricDef]>,
): Promise<MetricPoint[]> {
  const res = await esClient.search({
    index: 'ibrahim-metrics*',
    size: 0,
    track_total_hits: true,
    query: {
      bool: {
        filter: [
          exactFilter('workspaceId', ctx.workspaceId),
          { range: { '@timestamp': { gte: `now-${spec.windowSeconds}s`, lte: 'now' } } },
          {
            bool: {
              minimum_should_match: 1,
              should: [
                { bool: { filter: [exactFilter('kind', 'model.predict'), exactFilter('resourceId', spec.modelId)] } },
                { bool: { filter: [exactFilter('kind', 'assistant.message'), exactFilter('modelId', spec.modelId)] } },
                {
                  bool: {
                    filter: [exactFilter('kind', 'model.workflow_call'), exactFilter('resourceId', spec.modelId)],
                  },
                },
              ],
            },
          },
        ],
      },
    },
    aggregations: {
      errors: { filter: { range: { status: { gte: 400 } } } },
      latency: { percentiles: { field: 'durationMs', percents: [95] } },
      latencyAvg: { avg: { field: 'durationMs' } },
      byKind: { terms: { field: 'kind', size: 5 } },
    },
  })

  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  const aggs = res.aggregations as unknown as ModelAggs | undefined
  const finite = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const errorCount = aggs?.errors?.doc_count ?? 0
  const kindCount = (kind: string): number =>
    aggs?.byKind?.buckets?.find((bucket) => bucket.key === kind)?.doc_count ?? 0

  const values: Record<ModelMetricField, number> = {
    'model.calls': total,
    'model.errors': errorCount,
    'model.error_rate': total > 0 ? Math.round((errorCount / total) * 10_000) / 100 : 0,
    'model.latency_ms': Math.round(finite(aggs?.latency?.values?.['95.0'])),
    'model.latency_avg_ms': Math.round(finite(aggs?.latencyAvg?.value)),
    'model.predict_calls': kindCount('model.predict'),
    'model.assistant_calls': kindCount('assistant.message'),
    'model.workflow_calls': kindCount('model.workflow_call'),
  }

  const points: MetricPoint[] = []
  for (const [metric, def] of entries) {
    // a zero is a measurement here, not a gap: an idle model has to write points or
    // its uptime denominator disappears and the silence reads as downtime
    if (def.expr in MODEL_METRIC_FIELDS) {
      points.push({ metric, value: values[def.expr as ModelMetricField], labels: {} })
    }
  }
  return points
}
