import { z } from 'zod'
import { config } from '../../config.js'
import { listDropRules, readCardinality, readUsage, telemetryLimits } from '../telemetry/guards.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * DATADOG_IMPLT_2 O2 × PLAN_9 — the ingest guards, in the model's hands
 * (`docs/AI_ASSISTANT_TOOLS.md` §10.3 Wave 3).
 *
 * Wave 1 and 2 answered "why is this host down". This is the same question one layer up and
 * for the data rather than the machine: **"why are my logs missing"** — the second most-asked
 * telemetry question, and the one the assistant could only shrug at. Every counter behind the
 * answer already ships; nothing read them.
 *
 * The distinction this file exists to preserve is `TELEMETRY_ENFORCE_LIMITS`. In release 1 the
 * guards COUNT and do not refuse: an over-limit batch is admitted and tallied as `wouldRefuse`.
 * A model told "you are over quota" without being told which of those two worlds it is in would
 * report data as dropped that is sitting in Elasticsearch — so `enforced` rides on every answer,
 * `refused` and `wouldRefuse` are never summed, and the tool says in words what each means.
 *
 * Reads only, and deliberately so in a stronger sense than elsewhere: limits have **no write
 * route at all** (O2 — a workspace admin raising their own quota would make the quota a
 * suggestion), so there is nothing here for an approval flow to wrap even if one wanted it.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

/** `{ value: null }` is unlimited, which is not the same as `0` and must not print as one. */
const limitOut = (limit: { value: number | null; source: 'workspace' | 'default' }) => ({
  limit: limit.value,
  unlimited: limit.value === null,
  source: limit.source,
})

const sum = (counts: Partial<Record<string, Partial<Record<string, number>>>> | undefined): number => {
  let total = 0
  for (const bySignal of Object.values(counts ?? {})) {
    for (const value of Object.values(bySignal ?? {})) total += value ?? 0
  }
  return total
}

// ---- usage ---------------------------------------------------------------------------------

const getIngestUsageInput = z.object({ days: z.coerce.number().int().min(1).max(7).optional() })

const getIngestUsage: AssistantTool<z.infer<typeof getIngestUsageInput>> = {
  name: 'getIngestUsage',
  description:
    'How much telemetry this workspace sent per day — bytes and record counts split by logs, traces and metrics — against the limits it is allowed, ' +
    'plus every batch the guards refused or would have refused, by reason (daily byte quota, or the per-second rate buckets). ' +
    'This is the tool for "why are my logs missing" and "why did ingest start failing": a workspace over its quota is refused with ' +
    'ingest_quota_exceeded until UTC midnight, and a workspace over a rate bucket is refused with ingest_rate_limited and a Retry-After. ' +
    'Check this before blaming a collector — a refused batch never reaches the log store, so the logs look absent rather than late.',
  risk: 'read',
  input: getIngestUsageInput,
  parameters: objectSchema({
    days: { type: 'integer', minimum: 1, maximum: 7, description: 'how many days back, today first (default 2)' },
  }),
  async run(ctx: ToolContext, input) {
    const days = input.days ?? 2
    const [limits, usage] = await Promise.all([
      // fresh: the answer should be what ingest will enforce next, not a cached copy
      telemetryLimits(ctx.workspaceId, { fresh: true }),
      readUsage(ctx.workspaceId, days),
    ])
    const today = usage[0]
    const quota = limits.bytesPerDay.value
    return {
      /**
       * The field the rest of the answer means nothing without. False = the guards counted and
       * ADMITTED the batch; the data is stored, and `wouldRefuse` is a forecast of what would be
       * lost once an operator turns enforcement on.
       */
      enforced: config.TELEMETRY_ENFORCE_LIMITS,
      limits: {
        bytesPerDay: limitOut(limits.bytesPerDay),
        recordsPerSecond: limitOut(limits.recordsPerSecond),
        bytesPerSecond: limitOut(limits.bytesPerSecond),
        metricSeriesPerDay: limitOut(limits.metricSeriesPerDay),
        logRetentionTier: limits.logRetentionTier,
      },
      today: today
        ? {
            day: today.day,
            bytes: today.bytes,
            // the number an operator is actually asking for, and one a model should never
            // compute itself from two others
            quotaUsedPercent: quota ? Math.round((today.bytes / quota) * 1000) / 10 : null,
            refusals: sum(today.refused),
            wouldRefuse: sum(today.wouldRefuse),
          }
        : null,
      days: usage.map((day) => ({
        day: day.day,
        bytes: day.bytes,
        signals: day.signals,
        // kept as separate objects on purpose — adding them would report admitted data as lost
        refused: day.refused,
        wouldRefuse: day.wouldRefuse,
      })),
      note: config.TELEMETRY_ENFORCE_LIMITS
        ? 'Enforcement is ON: anything under "refused" was rejected at ingest and is not stored. A quota refusal clears at UTC midnight; a rate refusal clears within seconds.'
        : 'Enforcement is OFF on this deployment: nothing was actually rejected. "wouldRefuse" is what these limits WOULD have cost — do not report that data as missing, it was stored.',
      limitsNote:
        'Limits have no write route: a workspace cannot raise its own. Changing one is an operator action on the deployment.',
    }
  },
  cite: () => [{ kind: 'metric', label: 'telemetry ingest usage', href: '/settings?tab=telemetry' }],
}

// ---- cardinality ---------------------------------------------------------------------------

const getMetricCardinalityInput = z.object({ limit: z.coerce.number().int().min(1).max(50).optional() })

const getMetricCardinality: AssistantTool<z.infer<typeof getMetricCardinalityInput>> = {
  name: 'getMetricCardinality',
  description:
    'Today\'s estimated metric series count for this workspace, the metrics carrying the most of it, and which of their labels are driving it — ' +
    'a label flagged "suspect" has many distinct values and either an id-shaped name or id-shaped values, which is what makes a metric expensive. ' +
    'Use this for "why is our metric volume so high" or "which label should we drop". Cardinality only WARNS: nothing is refused on it, ' +
    'and a label is stripped at ingest only once a human saves a drop rule for it.',
  risk: 'read',
  input: getMetricCardinalityInput,
  parameters: objectSchema({
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'how many metrics to return, worst first (default 10)' },
  }),
  async run(ctx: ToolContext, input) {
    const [limits, rules] = await Promise.all([
      telemetryLimits(ctx.workspaceId, { fresh: true }),
      listDropRules(ctx.workspaceId),
    ])
    const report = await readCardinality(ctx.workspaceId, {
      limit: input.limit ?? 10,
      seriesLimit: limits.metricSeriesPerDay.value,
      rules,
    })
    return {
      day: report.day,
      estimatedSeries: report.estimate,
      limit: report.limit,
      exceeded: report.exceeded,
      trackedMetrics: report.trackedMetrics,
      // metric NAMES past the tracking cap were folded into one estimate, so the per-metric
      // list below does not add up to the total and saying so is cheaper than being wrong
      overflow: report.overflow,
      metrics: report.metrics.map((metric) => ({
        metric: metric.metric,
        series: metric.series,
        labels: metric.labels.map((label) => ({
          key: label.key,
          values: label.values,
          suspect: label.suspect,
          reason: label.reason,
          dropped: label.dropped,
          /**
           * `sample` is deliberately NOT returned. The sampled values are real label values —
           * user ids, request ids, whatever an application put in a tag — and the question
           * ("is this label id-shaped?") is already answered by `reason`. Handing arbitrary
           * customer values to a prompt to re-derive a verdict the server reached is a leak
           * with no answer attached to it.
           */
        })),
      })),
      note:
        'These are HyperLogLog estimates over today, not exact counts, and they reset at UTC midnight. Cardinality is a warning only — ' +
        'high series never refuses ingest. A suspect label is stripped at ingest only after an admin saves a drop rule at Settings → Telemetry.',
    }
  },
  cite: () => [{ kind: 'metric', label: 'metric cardinality', href: '/settings?tab=telemetry' }],
}

export const ASSISTANT_TELEMETRY_TOOLS: AssistantTool<never>[] = [
  getIngestUsage,
  getMetricCardinality,
] as unknown as AssistantTool<never>[]
