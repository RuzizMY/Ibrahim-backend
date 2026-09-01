import { z } from 'zod'
import { telemetryFilterSchema } from '../telemetry/schemas.js'

/**
 * §9.1 entity shapes (plan 07 task 1). Durations are compact strings ("30s",
 * "5m", "1h") parsed by parseDuration(); evaluateEvery drives the repeatable
 * eval job, forDuration is the continuous-breach window before `active`.
 */

const DURATION_RE = /^(\d+)(s|m|h)$/

const DURATION_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 }

export function parseDuration(raw: string): number {
  const match = DURATION_RE.exec(raw)
  if (!match) throw new Error(`invalid duration "${raw}" — expected e.g. "30s", "5m", "1h"`)
  return Number(match[1]) * DURATION_MS[match[2]!]!
}

const durationField = z.string().regex(DURATION_RE, 'expected a duration like "30s", "5m" or "1h"')

/** How a metric condition collapses its lookback window into one scalar.
 * `count` is the sample count, not a value statistic. */
export const METRIC_CONDITION_AGGS = ['avg', 'sum', 'min', 'max', 'last', 'p95', 'count'] as const
export type MetricConditionAgg = (typeof METRIC_CONDITION_AGGS)[number]

/** Mirrors the observe module's metric-key regex — also an ES agg name. */
const METRIC_KEY_RE = /^[a-z][a-z0-9_]*$/

/**
 * PLAN_5 K3 — Kubernetes-native checks. Each one collapses to a COUNT OF
 * OFFENDING OBJECTS, so every k8s rule reads the same way: `> 0` means "any",
 * `> 3` means "more than a few", and the operator/threshold half of the rule
 * keeps working exactly as it does for a metric or an ES count. That is what
 * lets these be new rows in the existing table instead of a second engine.
 *
 * Naming is deliberately literal about what is measured:
 *  - `pod-restarts` counts pods whose CUMULATIVE restarts crossed a bar. It is
 *    not a rate — the resource cache holds one sample, not a series.
 *  - `pvc-unbound` counts PVCs that are not Bound. Fill level needs kubelet
 *    volume stats, which the platform does not collect yet (K7).
 *  - `version-below` is the EOL check, expressed as a floor the fleet must meet
 *    rather than a hardcoded EOL calendar that goes stale.
 */
export const K8S_ALERT_CHECKS = [
  'cluster-unreachable',
  'node-not-ready',
  'crashloop',
  'pod-restarts',
  'pods-pending',
  'replicas-unavailable',
  'pvc-unbound',
  'cert-expiry',
  'version-below',
] as const
export type K8sAlertCheck = (typeof K8S_ALERT_CHECKS)[number]

const k8sQuerySchema = z.object({
  /**
   * Reads the platform's own Kubernetes state — cluster health snapshots and the
   * resource cache — so a rule over 100 clusters is one database query, not 100
   * API-server calls per evaluation. No data source is involved, same as `metric`.
   */
  kind: z.literal('k8s'),
  check: z.enum(K8S_ALERT_CHECKS),
  /** omit for every cluster in the workspace */
  clusterId: z.string().uuid().optional(),
  /** exact name or a single-`*` glob, matching the k8s role-binding convention */
  namespace: z.string().max(253).optional(),
  /** object labels, `app=web,tier=frontend`; a bare `key` matches on presence */
  labelSelector: z.string().max(1000).optional(),
  /** `pod-restarts`: the cumulative restart count a pod must reach to be counted */
  minRestarts: z.number().int().min(1).max(10_000).default(5),
  /** `cert-expiry`: certificates expiring inside this window are counted */
  withinDays: z.number().int().min(1).max(365).default(14),
  /** `version-below`: the floor, e.g. "1.28" — clusters under it are counted */
  minVersion: z
    .string()
    .max(20)
    .regex(/^v?\d+\.\d+(\.\d+)?$/, 'expected a version like "1.28" or "v1.28.3"')
    .optional(),
})
export type K8sAlertQuery = z.infer<typeof k8sQuerySchema>

/**
 * WORKFLOW_DAG W6 — orchestration checks.
 *
 * Every one collapses to a COUNT OF OFFENDING RUNS in a lookback window, the
 * same shape the k8s checks use, so `> 0` means "any" and the operator/threshold
 * half of a rule keeps working unchanged. That is what makes an SLA breach a row
 * in the existing table rather than a second alerting engine: the notification
 * fan-out, escalation timer, silencing and the Auto-Fix policy fan-out are all
 * already attached to `fireAlert`, and none of them had to learn what a workflow
 * is.
 */
export const WORKFLOW_ALERT_CHECKS = [
  /** runs that finished later than the workflow's expectedDurationMs */
  'sla-breach',
  /** runs that ended in `error` */
  'run-failure',
  /** runs still `running` past the SLA — the job that hung rather than failed */
  'run-stuck',
  /** intervals in the window with no run at all — the schedule that silently stopped */
  'missed-interval',
] as const
export type WorkflowAlertCheck = (typeof WORKFLOW_ALERT_CHECKS)[number]

const workflowQuerySchema = z.object({
  /**
   * Reads the platform's own run history, so like `metric` and `k8s` it carries
   * no data source.
   */
  kind: z.literal('workflow'),
  check: z.enum(WORKFLOW_ALERT_CHECKS),
  /** omit to watch every workflow in the workspace */
  workflowId: z.string().uuid().optional(),
  /** how far back the count looks */
  window: durationField.default('1h'),
})
export type WorkflowAlertQuery = z.infer<typeof workflowQuerySchema>

/**
 * PLAN_7 × alerts — a condition over the logs the platform collected itself.
 *
 * The query half is `{ q, filters }`, the SAME structured shape `/logs` searches
 * with, so "alert on this search" is the search, not a translation of it. Like
 * `metric`/`k8s`/`workflow` it reads our own store, so it carries no data source
 * — an `es` condition against a customer's cluster is a different thing and stays.
 */
export const LOG_ALERT_AGGS = ['count', 'distinct'] as const
export type LogAlertAgg = (typeof LOG_ALERT_AGGS)[number]

const logsQuerySchema = z.object({
  kind: z.literal('logs'),
  /** query-bar text, `body` is the default field — same parser as the explorer */
  q: z.string().max(4000).optional(),
  filters: z.array(telemetryFilterSchema).max(30).default([]),
  /** `count` = matching lines; `distinct` = approximate cardinality of `field` */
  agg: z.enum(LOG_ALERT_AGGS).default('count'),
  /** required by `distinct` — e.g. "host.name", "service.name", "trace_id" */
  field: z.string().min(1).max(200).optional(),
  /** how far back the count looks */
  window: durationField.default('5m'),
})
export type LogsAlertQuery = z.infer<typeof logsQuerySchema>

/**
 * PLAN_7 × alerts — a condition over collected traces.
 *
 * Every check but `trace-count` is measured over SPANS, which is what we store;
 * the names say so rather than implying a trace-level join the evaluator cannot
 * do. `kind: 'server'` is how a rule says "our service is failing" instead of
 * "something we call is failing".
 */
export const TRACE_ALERT_CHECKS = [
  'error-spans',
  'error-rate',
  'latency-p95',
  'latency-p99',
  'latency-avg',
  'span-count',
  'trace-count',
] as const
export type TraceAlertCheck = (typeof TRACE_ALERT_CHECKS)[number]

export const TRACE_SPAN_KINDS = ['server', 'client', 'internal', 'producer', 'consumer'] as const

const tracesQuerySchema = z.object({
  kind: z.literal('traces'),
  check: z.enum(TRACE_ALERT_CHECKS),
  q: z.string().max(4000).optional(),
  filters: z.array(telemetryFilterSchema).max(30).default([]),
  /** `service.name` — omit to watch every service that reports spans */
  service: z.string().max(200).optional(),
  /** span `name`, e.g. "POST /pay" */
  operation: z.string().max(400).optional(),
  /** span kind; omit to measure every span that matched */
  spanKind: z.enum(TRACE_SPAN_KINDS).optional(),
  window: durationField.default('15m'),
})
export type TracesAlertQuery = z.infer<typeof tracesQuerySchema>

/**
 * PLAN_12 D6 §21 — an alert over the analytics semantic layer.
 *
 * The rule IS a query model, so a threshold on "revenue this hour" is the same
 * object a chart sends and goes through the same planner, the same compiler and
 * the same read-only proxy. There is no `sourceId`: the DATASET names the
 * source, which is also why one rule cannot be pointed at a connection its
 * dataset does not use.
 *
 * Deliberately no anomaly kind. The honest version needs a baseline model, and
 * a fabricated baseline is worse than no baseline — a rule that fires on noise
 * is a rule people mute.
 */
export const analyticsQueryConditionSchema = z.object({
  kind: z.literal('analytics'),
  datasetId: z.string().uuid(),
  /** a semantic field key; the metric collapsed to the compared scalar */
  metric: z.string().min(1).max(128),
  agg: z.enum(['sum', 'count', 'count_distinct', 'avg', 'min', 'max', 'median']).optional(),
  /** structured filters, resolved by the planner like any chart's */
  filters: z
    .array(
      z.object({
        field: z.string().min(1).max(128),
        operator: z.enum([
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
        ]),
        value: z
          .union([z.string().max(1000), z.number(), z.boolean(), z.array(z.union([z.string().max(1000), z.number(), z.boolean()])).max(200)])
          .optional(),
      }),
    )
    .max(20)
    .default([]),
  /** a date/datetime field the window is measured on — required for `window` */
  timeField: z.string().min(1).max(128).optional(),
  /** lookback, applied on `timeField`; omitted ⇒ the dataset's whole result */
  window: durationField.optional(),
  /**
   * Compare against the same window one period earlier and alert on the change
   * rather than the level (§21's "percentage change"). `percent` is the signed
   * percentage change; `absolute` is the difference.
   */
  compare: z.enum(['none', 'percent', 'absolute']).default('none'),
})

export const conditionQuerySchema = z.discriminatedUnion('kind', [
  analyticsQueryConditionSchema,
  k8sQuerySchema,
  workflowQuerySchema,
  logsQuerySchema,
  tracesQuerySchema,
  z.object({
    /**
     * A metric the platform already scrapes (§11.2) — no external data source:
     * the value is aggregated out of `ibrahim-metrics` for one monitored
     * service over `window`. This is what a per-service alert rule uses.
     */
    kind: z.literal('metric'),
    serviceId: z.string().uuid(),
    /** key in the service's scrape mapping */
    metric: z.string().min(1).max(255).regex(METRIC_KEY_RE, 'metric key must match [a-z][a-z0-9_]*'),
    agg: z.enum(METRIC_CONDITION_AGGS).default('avg'),
    /** lookback collapsed to the compared scalar */
    window: durationField.default('5m'),
  }),
  z.object({
    kind: z.literal('es'),
    index: z.string().min(1).max(512),
    dsl: z.record(z.unknown()).default({ match_all: {} }),
    /** "count" → hits.total; { agg } → named aggregation's value */
    extract: z.union([z.literal('count'), z.object({ agg: z.string().min(1).max(255) })]).default('count'),
  }),
  z.object({
    kind: z.literal('sql'),
    text: z.string().min(1).max(20_000),
    /** first row, first column */
    extract: z.literal('scalar').default('scalar'),
  }),
  z.object({
    kind: z.literal('http'),
    path: z.string().max(2048).default('/'),
    extract: z.object({ jsonPath: z.string().min(1).max(1024) }),
  }),
])

/**
 * Query kinds that carry no `sourceId` of their own, and every gate that asks
 * "which data source does this rule use?" must consult this one list — `metric`
 * alone was already wrong for `k8s` and `workflow`, logs/traces made three, and
 * D6's `analytics` makes six. Most read a store the platform collected itself;
 * `analytics` reads a customer source, but names it through its DATASET, so a
 * `sourceId` beside it would be a second answer to the same question.
 */
export const OWN_STORE_QUERY_KINDS = ['metric', 'k8s', 'workflow', 'logs', 'traces', 'analytics'] as const

export const OPERATORS = ['>', '>=', '<', '<=', '==', '!='] as const
export type Operator = (typeof OPERATORS)[number]

export const conditionSchema = z
  .object({
    /** required for es/sql/http; a `metric` condition reads the platform's own
     * metric store, so it carries no data source */
    sourceId: z.string().uuid().optional(),
    query: conditionQuerySchema,
    operator: z.enum(OPERATORS),
    threshold: z.number().finite(),
    /** must breach continuously this long before firing; "0s" fires on first breach */
    forDuration: durationField.default('0s'),
    evaluateEvery: durationField.refine((v) => parseDuration(v) >= 1_000, 'evaluateEvery must be at least 1s'),
  })
  .superRefine((c, ctx) => {
    if (!(OWN_STORE_QUERY_KINDS as readonly string[]).includes(c.query.kind) && !c.sourceId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sourceId'],
        message: `a ${c.query.kind} condition requires sourceId`,
      })
    }
    // a cardinality with no field would silently be a count of nothing
    if (c.query.kind === 'logs' && c.query.agg === 'distinct' && !c.query.field) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'field'],
        message: 'a distinct condition needs the field it counts distinct values of',
      })
    }
    // A window with nothing to measure it on would silently become "all time",
    // and a rule that quietly widens its own window is the one nobody catches.
    if (c.query.kind === 'analytics' && c.query.window && !c.query.timeField) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'timeField'],
        message: 'a window needs the date field it is measured on',
      })
    }
    if (c.query.kind === 'analytics' && c.query.compare !== 'none' && !c.query.window) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'window'],
        message: 'comparing against the previous period needs a window to compare',
      })
    }
    if (c.query.kind === 'k8s' && c.query.check === 'version-below' && !c.query.minVersion) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'minVersion'],
        message: 'the version-below check needs the version floor it compares against',
      })
    }
  })

export type AlertCondition = z.infer<typeof conditionSchema>

export const channelSchema = z.object({
  sourceId: z.string().uuid(),
  /** overrides the default message template; same {{path}} syntax as workflows */
  template: z.string().max(20_000).optional(),
})

export type AlertChannel = z.infer<typeof channelSchema>

export const escalationSchema = z.object({
  /** fractional minutes allowed — keeps short windows testable */
  afterMinutes: z.number().positive().max(1_440),
  channels: z.array(channelSchema).min(1).max(20),
})

export type AlertEscalation = z.infer<typeof escalationSchema>

export const createAlertRuleSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  severity: z.enum(['critical', 'warning', 'info']),
  enabled: z.boolean().default(true),
  condition: conditionSchema,
  channels: z.array(channelSchema).max(20).default([]),
  escalation: escalationSchema.nullable().default(null),
  labels: z.record(z.string().max(255)).default({}),
  autoResolve: z.boolean().default(true),
})

export const patchAlertRuleSchema = createAlertRuleSchema.partial()

export type CreateAlertRuleInput = z.infer<typeof createAlertRuleSchema>

export const silenceBodySchema = z.object({
  until: z.string().datetime({ offset: true }),
})

export const resolveBodySchema = z.object({ note: z.string().max(2000).optional() }).default({})

/** Evaluator-owned per-rule state (alert_rules.eval_state). */
export interface RuleEvalState {
  status?: 'ok' | 'pending' | 'firing'
  /** ISO — set when a breach streak starts, cleared on reset/fire */
  pendingSince?: string | null
  /** open alert (active|acknowledged) created by this rule */
  activeAlertId?: string | null
  lastValue?: number | null
  lastEvaluatedAt?: string | null
  lastError?: string | null
}
