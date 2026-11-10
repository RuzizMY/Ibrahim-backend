import { telemetryReader, type TelemetryFilter } from '../../telemetry-store/index.js'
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

export async function runModelScrape(
  ctx: ScrapeContext,
  spec: ModelScrapeSpec,
  entries: Array<[MetricKey, MetricDef]>,
): Promise<MetricPoint[]> {
  const eq = (field: string, value: string): TelemetryFilter => ({ field, op: 'eq', value })
  const kindIs = (kind: string): TelemetryFilter[] => [eq('kind', kind)]
  const res = await telemetryReader.aggregate(
    {
      signal: 'metrics',
      workspaceId: ctx.workspaceId,
      tolerant: true,
      from: `now-${spec.windowSeconds}s`,
      to: 'now',
      anyOf: [
        [eq('kind', 'model.predict'), eq('resourceId', spec.modelId)],
        [eq('kind', 'assistant.message'), eq('modelId', spec.modelId)],
        [eq('kind', 'model.workflow_call'), eq('resourceId', spec.modelId)],
      ],
    },
    {
      measures: {
        errors: { fn: 'count', where: [{ field: 'status', op: 'gte', value: '400' }] },
        latency: { fn: 'percentile', field: 'durationMs', p: 95 },
        latencyAvg: { fn: 'avg', field: 'durationMs' },
        // the scope admits exactly these three kinds, so a count per kind is the old top-5 terms split
        predict: { fn: 'count', where: kindIs('model.predict') },
        assistant: { fn: 'count', where: kindIs('assistant.message') },
        workflow: { fn: 'count', where: kindIs('model.workflow_call') },
      },
    },
  )

  const row = res.rows[0]
  const total = row?.count ?? 0
  const finite = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const errorCount = finite(row?.values.errors)
  const kindCount = (name: 'predict' | 'assistant' | 'workflow'): number => finite(row?.values[name])

  const values: Record<ModelMetricField, number> = {
    'model.calls': total,
    'model.errors': errorCount,
    'model.error_rate': total > 0 ? Math.round((errorCount / total) * 10_000) / 100 : 0,
    'model.latency_ms': Math.round(finite(row?.values.latency)),
    'model.latency_avg_ms': Math.round(finite(row?.values.latencyAvg)),
    'model.predict_calls': kindCount('predict'),
    'model.assistant_calls': kindCount('assistant'),
    'model.workflow_calls': kindCount('workflow'),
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
