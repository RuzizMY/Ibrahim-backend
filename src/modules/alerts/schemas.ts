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
 *  - `pod-status` counts pods that carry one of the named status words NOW, or
 *    whose container last died of one. The second half is what makes OOMKilled
 *    visible at all: the kubelet restarts the container at once, so the pod's
 *    own status reads Running or CrashLoopBackOff and only `lastState` still
 *    says why. Like `pod-restarts` it is not a rate — the pod is counted until
 *    it is replaced.
 */
export const K8S_ALERT_CHECKS = [
  'cluster-unreachable',
  'node-not-ready',
  'crashloop',
  'pod-status',
  'pod-restarts',
  'pods-pending',
  'replicas-unavailable',
  'pvc-unbound',
  'cert-expiry',
  'version-below',
] as const
export type K8sAlertCheck = (typeof K8S_ALERT_CHECKS)[number]

/**
 * What `pod-status` looks for when a rule names nothing. `Error` is left out on
 * purpose: matched against a container's last termination it would count every
 * pod that ever exited non-zero and came back, which is `pod-restarts`' job.
 */
export const K8S_DEFAULT_POD_STATUSES = [
  'ImagePullBackOff',
  'ErrImagePull',
  'InvalidImageName',
  'CreateContainerConfigError',
  'OOMKilled',
  'Evicted',
] as const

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
  /** `pod-status`: the status words counted, exactly as the reader spells them */
  statuses: z
    .array(z.string().min(1).max(64))
    .min(1)
    .max(20)
    .default([...K8S_DEFAULT_POD_STATUSES]),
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
 * K6_TESTING L3 — a condition over performance test runs.
 *
 * `run-failure` counts runs in `window` that failed, crossed a threshold or
 * timed out (omit `testId` to watch every test). The other three read the
 * LATEST run with a result and need the test named: `p95` in milliseconds,
 * `error-rate` in percent, `regression` as p95 against the test's baseline, in
 * percent (+50 = half again as slow). See `loadtests/alerts.ts` for why those
 * three take no window.
 */
export const LOADTEST_ALERT_CHECKS = ['run-failure', 'p95', 'error-rate', 'regression'] as const
export type LoadTestAlertCheck = (typeof LOADTEST_ALERT_CHECKS)[number]

const loadTestQuerySchema = z.object({
  /** reads the platform's own run rows, so it carries no data source */
  kind: z.literal('loadtest'),
  check: z.enum(LOADTEST_ALERT_CHECKS),
  testId: z.string().uuid().optional(),
  /** `run-failure` only: how far back the count looks */
  window: durationField.default('24h'),
})
export type LoadTestAlertQuery = z.infer<typeof loadTestQuerySchema>

/**
 * docs/CI.md — a condition over CI health, computed by the same functions the
 * `/ci` page draws from (`ci-insights/analysis.ts`), over `pipeline_runs` in
 * `window`. One more own-store kind, the way `loadtest` was added.
 *
 * - `success-rate` — % of finished executions that passed (canceled excluded); compare with `<`
 * - `failures` — failed executions; 0 is a real answer
 * - `unhealthy-jobs` — jobs whose verdict is one of `health` (broken / flaky by default)
 * - `p95-queue` — seconds a run waited for a runner, p95
 * - `duration-regression` — median job duration against the previous window of equal length, in %
 *
 * A rate, percentile or change over a window with nothing to measure THROWS:
 * the evaluator reads that as "no answer", never as a pass.
 */
export const CI_ALERT_CHECKS = ['success-rate', 'failures', 'unhealthy-jobs', 'p95-queue', 'duration-regression'] as const
export type CiAlertCheck = (typeof CI_ALERT_CHECKS)[number]
export const CI_ALERT_HEALTH = ['broken', 'flaky', 'degraded', 'possible_flake'] as const
/** the CI health page reads at most 90 days, and so does a rule */
export const MAX_CI_ALERT_WINDOW = '2160h'

const ciQuerySchema = z.object({
  /** reads the platform's own run rows, so it carries no data source */
  kind: z.literal('ci'),
  check: z.enum(CI_ALERT_CHECKS),
  /** the pipeline (an application's project); omit for every pipeline in the workspace */
  projectId: z.string().uuid().optional(),
  /** one job inside `projectId` — job ids repeat across pipelines, so it needs the project */
  jobId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/)
    .optional(),
  branch: z.string().min(1).max(200).optional(),
  window: durationField.default('24h'),
  /** `unhealthy-jobs` only: which verdicts count */
  health: z.array(z.enum(CI_ALERT_HEALTH)).min(1).max(4).default(['broken', 'flaky']),
})
export type CiAlertQuery = z.infer<typeof ciQuerySchema>

/**
 * docs/BARE_HOST.md BK — a condition over host backups (the platform's own run rows).
 *
 * - `hours-since-success` — the oldest "last good backup" among the matching enabled
 *   policies, in hours; a policy that never succeeded counts from when it was made
 * - `failed-runs` — failed runs in `window`
 *
 * No matching enabled policy throws: no answer, never a pass.
 */
export const BACKUP_ALERT_CHECKS = ['hours-since-success', 'failed-runs'] as const
const backupQuerySchema = z.object({
  kind: z.literal('backup'),
  check: z.enum(BACKUP_ALERT_CHECKS),
  policyId: z.string().uuid().optional(),
  nodeId: z.string().uuid().optional(),
  window: durationField.default('24h'),
})
export type BackupAlertQuery = z.infer<typeof backupQuerySchema>

/**
 * A condition over application deployments — the deploy runner's own rows
 * (`deployments`), so like `ci` it carries no data source. Every check is a
 * COUNT, so `> 0` reads as "any":
 *
 * - `failed` — deployments that finished `failed` or `unhealthy` inside `window`
 * - `rolled-back` — deployments that were rolled back inside `window`
 * - `stuck` — deployments still `pending`/`in_progress` after `stuckMinutes`
 *   (no window: one that hangs is counted until it ends)
 *
 * `appId` narrows to one application's deploy service; an application that has
 * never deployed has no deployments and answers 0, which is the truth.
 */
export const DEPLOY_ALERT_CHECKS = ['failed', 'rolled-back', 'stuck'] as const
export type DeployAlertCheck = (typeof DEPLOY_ALERT_CHECKS)[number]

const deployQuerySchema = z.object({
  kind: z.literal('deploy'),
  check: z.enum(DEPLOY_ALERT_CHECKS),
  /** an application; omit for every deployment in the workspace */
  appId: z.string().uuid().optional(),
  /** the environment slot; omit for every environment */
  environment: z.enum(['dev', 'staging', 'production']).optional(),
  /** `failed` / `rolled-back`: how far back the count looks */
  window: durationField.default('1h'),
  /** `stuck`: minutes a deployment may run before it counts */
  stuckMinutes: z.number().int().min(5).max(1440).default(30),
})
export type DeployAlertQuery = z.infer<typeof deployQuerySchema>

/**
 * docs/ANALYTICS.md R5 — a condition over real-user monitoring (`ibrahim-rum*`) for ONE
 * application. Own store, so no data source; the application is required because a RUM
 * rate across every app in a workspace would average a busy shop with an idle admin page.
 *
 * - `error-rate` — % of sessions in `window` that saw an error (0–100). Fewer than
 *   `minSessions` sessions THROWS: two sessions and one error is not "50% of users".
 * - `errors` — error events in `window`; 0 is a real answer
 * - `vital-p75` — p75 of `vital` in `window` (ms; CLS is unitless). No samples throws.
 * - `sessions-drop` — how far sessions fell against the window before, in % (+60 = 60%
 *   fewer). "Traffic dropped after the deploy" is an ops question. An empty previous
 *   window throws: there is nothing to have dropped from.
 *
 * `env` / `version` are RUM's own free-text values (what the snippet's `data-env` /
 * `data-version` said), the same filters the Real users screens offer.
 */
export const RUM_ALERT_CHECKS = ['error-rate', 'errors', 'vital-p75', 'sessions-drop'] as const
export type RumAlertCheck = (typeof RUM_ALERT_CHECKS)[number]
export const RUM_ALERT_VITALS = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'] as const
/** RUM reads are capped at 30 days; `sessions-drop` reads two windows, so one is at most a day */
export const MAX_RUM_ALERT_WINDOW = '24h'

const rumQuerySchema = z.object({
  kind: z.literal('rum'),
  check: z.enum(RUM_ALERT_CHECKS),
  appId: z.string().uuid(),
  env: z.string().min(1).max(64).optional(),
  version: z.string().min(1).max(128).optional(),
  /** `vital-p75` only */
  vital: z.enum(RUM_ALERT_VITALS).default('LCP'),
  window: durationField.default('15m'),
  /** `error-rate` only: sessions needed before a rate means anything */
  minSessions: z.number().int().min(1).max(100_000).default(20),
})
export type RumAlertQuery = z.infer<typeof rumQuerySchema>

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

/**
 * P4 — a condition over an SLO's error budget (`modules/slos`).
 *
 * `burn-rate` is how many times faster than "on budget" the SLI burned over
 * `longWindow`. With a `shortWindow` it is the multi-window form: the value is the
 * LOWER of the two burn rates, so `> 14.4` breaches only while both windows exceed
 * it — significant over the hour, and still happening now. `budget-remaining` is the
 * percent of the whole window's budget left, compared with `<`.
 *
 * A window with no events is an eval error, not a burn rate of zero, the same way an
 * empty `metric` window is.
 */
export const SLO_ALERT_CHECKS = ['burn-rate', 'budget-remaining'] as const
export type SloAlertCheck = (typeof SLO_ALERT_CHECKS)[number]

/** points live 30 days by default, so a longer burn window would read gaps as good time */
export const MAX_SLO_BURN_WINDOW = '720h'

const sloQuerySchema = z.object({
  /** reads the platform's own metric store through the SLO, so no data source */
  kind: z.literal('slo'),
  sloId: z.string().uuid(),
  check: z.enum(SLO_ALERT_CHECKS),
  /** `burn-rate` only */
  longWindow: durationField.default('1h'),
  /** `burn-rate` only: the confirming window, shorter than `longWindow` */
  shortWindow: durationField.optional(),
})
export type SloAlertQuery = z.infer<typeof sloQuerySchema>

/**
 * DATADOG_IMPLT_2 O4 — a rule over other rules. It runs no query: the value is how many
 * member rules are firing right now, read from their stored `eval_state`. `and` breaches
 * when every member fires, `or` when any does; the operator/threshold half is pinned to
 * say exactly that (see `conditionSchema`), so a composite compares like every other rule.
 */
export const COMPOSITE_OPS = ['and', 'or'] as const

const compositeQuerySchema = z.object({
  kind: z.literal('composite'),
  ruleIds: z.array(z.string().uuid()).min(2).max(20),
  op: z.enum(COMPOSITE_OPS),
})
export type CompositeAlertQuery = z.infer<typeof compositeQuerySchema>

export const conditionQuerySchema = z.discriminatedUnion('kind', [
  compositeQuerySchema,
  sloQuerySchema,
  analyticsQueryConditionSchema,
  k8sQuerySchema,
  workflowQuerySchema,
  loadTestQuerySchema,
  ciQuerySchema,
  backupQuerySchema,
  deployQuerySchema,
  rumQuerySchema,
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
export const OWN_STORE_QUERY_KINDS = ['metric', 'k8s', 'workflow', 'loadtest', 'ci', 'backup', 'deploy', 'rum', 'logs', 'traces', 'analytics', 'composite', 'slo'] as const

/**
 * O4 — the kinds whose value is a measurement on a scale, so "close to the threshold"
 * means something. k8s and workflow count offending objects (one is already the problem),
 * http extracts an arbitrary number, and a composite counts rules.
 */
export const WARNING_KINDS = ['metric', 'logs', 'traces', 'analytics', 'es', 'sql', 'slo', 'rum'] as const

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
    /**
     * O4 — a second, earlier threshold. Crossing it moves the rule to `warning` and sends
     * one `warn` notification; it never creates an alert — an alert still means "firing".
     */
    warning: z.object({ threshold: z.number().finite() }).optional(),
    /** O4 — open a support case of type `incident` when this fires (one per open incident) */
    openIncident: z.boolean().optional(),
    /**
     * TRACKER_SYNC.md §6.3 — also open a record in these trackers when the INCIDENT
     * opens. One record per incident, never per alert: a re-fire comments on it.
     * `target` absent = the connector's default target, read when the incident opens.
     */
    incidentTrackers: z
      .array(z.object({ connectorId: z.string().uuid(), target: z.record(z.unknown()).optional() }))
      .max(3)
      .optional(),
  })
  .superRefine((c, ctx) => {
    if (c.incidentTrackers?.length && !c.openIncident) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['incidentTrackers'],
        message: 'a tracker record belongs to the incident — turn on "open an incident" first',
      })
    }
    if (c.warning) {
      if (!(WARNING_KINDS as readonly string[]).includes(c.query.kind)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['warning'],
          message: `a ${c.query.kind} condition has no scale to warn on — warnings apply to ${WARNING_KINDS.join(', ')}`,
        })
      } else if (c.operator === '==' || c.operator === '!=') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['warning'],
          message: `"${c.operator}" has no direction, so no value is "before" the threshold`,
        })
      } else {
        // the warning must be reached BEFORE the threshold, or it could never be seen
        const rising = c.operator === '>' || c.operator === '>='
        const before = rising ? c.warning.threshold < c.threshold : c.warning.threshold > c.threshold
        if (!before) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['warning', 'threshold'],
            message: `with "${c.operator} ${c.threshold}" the warning threshold must be ${rising ? 'below' : 'above'} ${c.threshold}`,
          })
        }
      }
    }
    if (c.query.kind === 'composite') {
      if (new Set(c.query.ruleIds).size !== c.query.ruleIds.length) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['query', 'ruleIds'], message: 'a rule is listed twice' })
      }
      const threshold = c.query.op === 'and' ? c.query.ruleIds.length : 1
      if (c.operator !== '>=' || c.threshold !== threshold) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['threshold'],
          message: `a composite "${c.query.op}" over ${c.query.ruleIds.length} rules compares ">= ${threshold}" (rules firing)`,
        })
      }
    }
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
    // "the latest run" of no test in particular would be whichever test ran last
    if (c.query.kind === 'loadtest' && c.query.check !== 'run-failure' && !c.query.testId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'testId'],
        message: `a ${c.query.check} condition reads one test's latest run — name the test`,
      })
    }
    if (c.query.kind === 'ci') {
      if (c.query.jobId && !c.query.projectId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['query', 'projectId'],
          message: 'a job id names a job inside one pipeline — pick the application or pipeline too',
        })
      }
      if (parseDuration(c.query.window) > parseDuration(MAX_CI_ALERT_WINDOW)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['query', 'window'], message: 'a CI health window is at most 90 days' })
      }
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
    if (c.query.kind === 'slo' && c.query.check === 'burn-rate') {
      const { longWindow, shortWindow } = c.query
      if (parseDuration(longWindow) > parseDuration(MAX_SLO_BURN_WINDOW)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['query', 'longWindow'],
          message: `a burn-rate window can look back at most ${MAX_SLO_BURN_WINDOW}`,
        })
      }
      if (shortWindow && parseDuration(shortWindow) >= parseDuration(longWindow)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['query', 'shortWindow'],
          message: 'the confirming window must be shorter than the long window',
        })
      }
      // the value is the lower of two burn rates: only "both above" is what it can say
      if (c.operator !== '>' && c.operator !== '>=') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['operator'],
          message: 'a burn-rate condition alerts on burning too fast — use ">" or ">="',
        })
      }
    }
    if (c.query.kind === 'rum' && parseDuration(c.query.window) > parseDuration(MAX_RUM_ALERT_WINDOW)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['query', 'window'],
        message: `a real-user window is at most ${MAX_RUM_ALERT_WINDOW}`,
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
  /** O4 adds `warning`: past `condition.warning.threshold`, not past `threshold` */
  status?: 'ok' | 'warning' | 'pending' | 'firing'
  /** O4 — the open incident case this rule's firings append to */
  incidentCaseId?: string | null
  /** O4 — a warn notification went out since the rule was last `ok`, so it is not repeated */
  warnNotified?: boolean
  /** ISO — set when a breach streak starts, cleared on reset/fire */
  pendingSince?: string | null
  /** open alert (active|acknowledged) created by this rule */
  activeAlertId?: string | null
  lastValue?: number | null
  lastEvaluatedAt?: string | null
  lastError?: string | null
}
