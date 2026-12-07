import type { Redis } from 'ioredis'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules, alerts } from '../../db/schema/alerts.js'
import { telemetryReader, type Measure } from '../../telemetry-store/index.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import { evaluateK8sCheck } from '../k8s/alerts.js'
import { evaluateWorkflowCheck } from '../workflows/alerts.js'
import { evaluateLoadTestCheck } from '../loadtests/alerts.js'
import { evaluateCiCheck } from '../ci-insights/alerts.js'
import { evaluateBackupCheck } from '../backups/service.js'
import { evaluateDeployCheck } from '../deployments/alerts.js'
import { evaluateRumCheck } from '../rum/alerts.js'
import { evaluateSloCheck } from '../slos/alerts.js'
import { evaluateLogsCheck, evaluateTracesCheck } from '../telemetry/alerts.js'
import { registerRecentAlertsProvider } from '../overview/registry.js'
import { queryProxy } from '../query-proxy/service.js'
import { createRedis } from '../../redis.js'
import { runAnalyticsQuery } from '../analytics/execute.js'
import { analyticsQuerySchema } from '../analytics/schemas.js'
import {
  parseDuration,
  type AlertChannel,
  type AlertCondition,
  type AlertEscalation,
  type CompositeAlertQuery,
  type Operator,
  type RuleEvalState,
} from './schemas.js'

/**
 * The analytics result cache lives in Redis, and an alert may be evaluated by
 * the worker, by a route or by the remediation runner. One lazy connection per
 * process, the pattern the evaluator and the workflow runner already use.
 */
let analyticsRedis: Redis | null = null
function alertRedis(): Redis {
  if (!analyticsRedis) analyticsRedis = createRedis('alert-analytics')
  return analyticsRedis
}

export function closeAlertAnalytics(): void {
  analyticsRedis?.disconnect()
  analyticsRedis = null
}

export type AlertRuleRow = typeof alertRules.$inferSelect
export type AlertRow = typeof alerts.$inferSelect

export async function loadRule(workspaceId: string, id: string): Promise<AlertRuleRow> {
  const [row] = await db
    .select()
    .from(alertRules)
    .where(and(eq(alertRules.id, id), eq(alertRules.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('alert rule', id)
  return row
}

export async function loadAlert(workspaceId: string, id: string): Promise<AlertRow> {
  const [row] = await db
    .select()
    .from(alerts)
    .where(and(eq(alerts.id, id), eq(alerts.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('alert', id)
  return row
}

export const isSilenced = (alert: Pick<AlertRow, 'silencedUntil'>, now = new Date()): boolean =>
  alert.silencedUntil !== null && new Date(alert.silencedUntil) > now

// ---- condition evaluation (§9.3) — via query-proxy internals, so alerts
// inherit workspace scoping, pooling and the SSRF guard for free (plan 03).

export function compareValue(value: number, operator: Operator, threshold: number): boolean {
  switch (operator) {
    case '>':
      return value > threshold
    case '>=':
      return value >= threshold
    case '<':
      return value < threshold
    case '<=':
      return value <= threshold
    case '==':
      return value === threshold
    case '!=':
      return value !== threshold
  }
}

/** Minimal jsonPath: `$.a.b.0.c` / `a.b[0].c` — pure path walk, no eval. */
export function extractJsonPath(body: unknown, jsonPath: string): unknown {
  const path = jsonPath
    .replace(/^\$\.?/, '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((p) => p.length > 0)
  let current: unknown = body
  for (const part of path) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      const idx = Number(part)
      current = Number.isInteger(idx) ? current[idx] : undefined
      continue
    }
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

const toNumber = (raw: unknown, what: string): number => {
  const value = typeof raw === 'string' ? Number(raw) : raw
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${what} did not produce a number (got ${JSON.stringify(raw) ?? 'undefined'})`)
  }
  return value
}

/**
 * Metric condition (§11.2): aggregate one monitored service's metric over the
 * lookback window straight out of `ibrahim-metrics`. No data source is involved
 * — these are points the platform scraped itself.
 *
 * An empty window throws rather than returning 0: "no samples" is not a value,
 * and the evaluator treats a throw as an eval error, not a breach (§9.3).
 */
async function extractMetricValue(
  workspaceId: string,
  query: Extract<AlertCondition['query'], { kind: 'metric' }>,
): Promise<number> {
  const now = Date.now()
  const from = now - parseDuration(query.window)
  const measures: Record<string, Measure> =
    query.agg === 'last'
      ? { v: { fn: 'docs', fields: ['value'], size: 1, sort: [{ field: '@timestamp', direction: 'desc' }] } }
      : query.agg === 'p95'
        ? { v: { fn: 'percentile', field: 'value', p: 95 } }
        : query.agg === 'count'
          ? {}
          : { v: { fn: query.agg, field: 'value' } }

  const { rows } = await telemetryReader.aggregate(
    {
      signal: 'metrics',
      workspaceId,
      filters: [
        { field: 'serviceId', op: 'eq', value: query.serviceId },
        { field: 'metric', op: 'eq', value: query.metric },
      ],
      from: new Date(from).toISOString(),
      to: new Date(now).toISOString(),
    },
    { measures },
  )

  const samples = rows[0]?.count ?? 0
  // sample count is a valid answer at zero — "nothing arrived" is the signal
  if (query.agg === 'count') return samples
  if (samples === 0) {
    throw new Error(`no "${query.metric}" samples in the last ${query.window}`)
  }

  const v = rows[0]?.values.v
  const raw = query.agg === 'last' ? (v as Array<{ value?: number }> | undefined)?.[0]?.value : v
  return toNumber(raw, `metric "${query.metric}" (${query.agg})`)
}

/** Extract the scalar the condition compares: scraped metric agg, k8s offender count, ES count / named agg, SQL first row first col, HTTP jsonPath. */

/**
 * PLAN_12 D6 §21 — collapse an analytics query model to the compared scalar.
 *
 * One metric, no dimensions, limit 1: a rule compares a number, and a grouped
 * result would leave the evaluator picking a row on the caller's behalf. The
 * window is a `timeRange` on a declared date field, so it is the planner's
 * bound parameter rather than string-built SQL.
 *
 * `compare` re-runs the SAME model over the preceding window and returns the
 * change. A comparison against an empty baseline is an EVAL ERROR, not a 100%
 * rise: the alerts module already treats a failed read as "no answer" rather
 * than as a breach, and a fabricated denominator is how a quiet source becomes
 * a page at 3am.
 */
async function evaluateAnalyticsCheck(
  workspaceId: string,
  query: Extract<AlertCondition['query'], { kind: 'analytics' }>,
): Promise<number> {
  const windowMs = query.window ? parseDuration(query.window) : 0
  const now = Date.now()

  const scalarAt = async (endMs: number): Promise<number | null> => {
    const model = analyticsQuerySchema.parse({
      datasetId: query.datasetId,
      dimensions: [],
      metrics: [{ field: query.metric, ...(query.agg ? { agg: query.agg } : {}), alias: 'value' }],
      filters: query.filters,
      ...(query.timeField && windowMs > 0
        ? {
            timeRange: {
              field: query.timeField,
              from: new Date(endMs - windowMs).toISOString(),
              to: new Date(endMs).toISOString(),
            },
          }
        : {}),
      limit: 1,
    })
    // The rule runs unrestricted by dataset policy: an alert is workspace
    // machinery with no viewer, and silently evaluating it through one person's
    // row filter would make the same rule mean different things depending on
    // who happened to create it.
    const result = await runAnalyticsQuery(alertRedis(), workspaceId, model, {})
    const raw = result.rows[0]?.value
    return raw === null || raw === undefined ? null : toNumber(raw, `metric "${query.metric}"`)
  }

  const current = await scalarAt(now)
  if (query.compare === 'none') {
    // An aggregate over no rows is genuinely 0 for a count and genuinely
    // nothing for an average; the planner returns null for the latter, and a
    // rule cannot compare nothing.
    if (current === null) throw new Error(`metric "${query.metric}" returned no value over this window`)
    return current
  }

  const previous = await scalarAt(now - windowMs)
  if (current === null || previous === null) {
    throw new Error(`not enough data to compare "${query.metric}" against the previous period`)
  }
  if (query.compare === 'absolute') return current - previous
  if (previous === 0) throw new Error(`the previous period was 0, so a percentage change is undefined`)
  return ((current - previous) / Math.abs(previous)) * 100
}

/**
 * O4 — a composite's value: how many member rules are firing, from their stored state.
 * A paused member counts as not firing (its state is frozen at whatever it last was), and
 * a member that no longer exists is an eval error rather than a silent "not firing" — an
 * `and` over a deleted rule would otherwise never fire and never say why.
 */
async function evaluateCompositeCheck(workspaceId: string, query: CompositeAlertQuery): Promise<number> {
  const rows = await db
    .select({ id: alertRules.id, enabled: alertRules.enabled, evalState: alertRules.evalState })
    .from(alertRules)
    .where(and(eq(alertRules.workspaceId, workspaceId), inArray(alertRules.id, query.ruleIds)))
  if (rows.length !== query.ruleIds.length) {
    const found = new Set(rows.map((r) => r.id))
    throw new Error(`member rule ${query.ruleIds.find((id) => !found.has(id))} no longer exists`)
  }
  return rows.filter((r) => r.enabled && (r.evalState as RuleEvalState).status === 'firing').length
}

export async function extractConditionValue(workspaceId: string, condition: AlertCondition): Promise<number> {
  const { query } = condition
  if (query.kind === 'composite') return evaluateCompositeCheck(workspaceId, query)
  if (query.kind === 'metric') return extractMetricValue(workspaceId, query)
  // PLAN_5 K3: a Kubernetes check reads the platform's own cluster health and
  // resource cache, so like `metric` it needs no data source
  if (query.kind === 'k8s') return evaluateK8sCheck(workspaceId, query)
  // WORKFLOW_DAG W6: an SLA breach, a failed run or a schedule that stopped
  // firing — all read from the platform's own run history, so no data source
  if (query.kind === 'workflow') return evaluateWorkflowCheck(workspaceId, query)
  // K6_TESTING L3: performance test runs — the platform's own rows again
  if (query.kind === 'loadtest') return evaluateLoadTestCheck(workspaceId, query)
  // docs/CI.md: CI health over pipeline runs — the same numbers `/ci` draws
  if (query.kind === 'ci') return evaluateCiCheck(workspaceId, query)
  // application deployments that failed, were rolled back or hung — the deploy runner's rows
  if (query.kind === 'deploy') return evaluateDeployCheck(workspaceId, query)
  // docs/ANALYTICS.md R5: real-user error rate, vitals and traffic for one application
  if (query.kind === 'rum') return evaluateRumCheck(workspaceId, query)
  // docs/BARE_HOST.md BK: host backups — the backup module's own run rows
  if (query.kind === 'backup')
    return evaluateBackupCheck(workspaceId, {
      check: query.check,
      policyId: query.policyId,
      nodeId: query.nodeId,
      windowMs: parseDuration(query.window),
    })
  // PLAN_7 × alerts: logs and traces we collected ourselves — the same query
  // shape `/logs` and `/traces` search with, so no data source either
  if (query.kind === 'logs') return evaluateLogsCheck(workspaceId, query)
  if (query.kind === 'traces') return evaluateTracesCheck(workspaceId, query)
  // PLAN_12 D6 §21: the rule IS a query model, planned and compiled by the same
  // analytics path a chart uses. The dataset names the source, so there is no
  // second answer to which connection this reads.
  if (query.kind === 'analytics') return evaluateAnalyticsCheck(workspaceId, query)
  // P4: an SLO's burn rate or remaining budget, out of the service's own metric points
  if (query.kind === 'slo') return evaluateSloCheck(workspaceId, query)
  // every other kind runs through the query-proxy against a data source
  const sourceId = condition.sourceId
  if (!sourceId) throw new Error(`a ${query.kind} condition requires a data source`)
  switch (query.kind) {
    case 'es': {
      // dsl is either a bare query clause or a full search body carrying `aggs`
      // (required when extract names an aggregation)
      const dsl = query.dsl as Record<string, unknown>
      const isFullBody = 'query' in dsl || 'aggs' in dsl || 'aggregations' in dsl
      const body = { size: 0, track_total_hits: true, ...(isFullBody ? dsl : { query: dsl }) }
      // console passthrough (§6.1) — searchEs has no aggs support; _search is not admin-gated
      const res = await queryProxy.es.console(workspaceId, sourceId, {
        method: 'POST',
        path: `/${query.index}/_search`,
        body,
      })
      if (res.status >= 400) throw new Error(`ES query failed: HTTP ${res.status}`)
      const payload = res.body as {
        hits?: { total?: { value?: number } | number }
        aggregations?: Record<string, { value?: unknown; doc_count?: unknown }>
      }
      if (query.extract === 'count') {
        const total = payload.hits?.total
        return toNumber(typeof total === 'number' ? total : total?.value, 'ES hit count')
      }
      const agg = payload.aggregations?.[query.extract.agg]
      if (!agg) throw new Error(`ES response has no aggregation "${query.extract.agg}"`)
      return toNumber(agg.value ?? agg.doc_count, `ES aggregation "${query.extract.agg}"`)
    }
    case 'sql': {
      const res = await queryProxy.sql.execute(workspaceId, sourceId, { query: query.text, maxRows: 1 })
      return toNumber(res.rows[0]?.[0], 'SQL scalar')
    }
    case 'http': {
      const res = await queryProxy.http.request(workspaceId, sourceId, { method: 'GET', path: query.path })
      if (res.status >= 400) throw new Error(`HTTP source returned ${res.status}`)
      return toNumber(extractJsonPath(res.body, query.extract.jsonPath), `jsonPath "${query.extract.jsonPath}"`)
    }
  }
}

// §5.2 DELETE guard: a data source cannot be deleted while an alert rule's
// condition or channels reference it. Module-level so it registers once per process.
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({
      id: alertRules.id,
      name: alertRules.name,
      condition: alertRules.condition,
      channels: alertRules.channels,
      escalation: alertRules.escalation,
    })
    .from(alertRules)
    .where(eq(alertRules.workspaceId, workspaceId))
  return rows
    .filter((r) => {
      const condition = r.condition as AlertCondition
      const channels = (r.channels ?? []) as AlertChannel[]
      const escalation = r.escalation as AlertEscalation | null
      return (
        condition.sourceId === sourceId ||
        // TRACKER_SYNC §5.1 — a tracker connector a rule opens incident records in
        (condition.incidentTrackers ?? []).some((t) => t.connectorId === sourceId) ||
        channels.some((c) => c.sourceId === sourceId) ||
        (escalation?.channels ?? []).some((c) => c.sourceId === sourceId)
      )
    })
    .map((r) => ({ type: 'alert_rule', id: r.id, name: r.name }))
})

// §19 overview: top 5 open alerts, newest first — replaces the plan-04 stub
registerRecentAlertsProvider(async (workspaceId) => {
  const rows = await db
    .select({
      id: alerts.id,
      ruleId: alerts.ruleId,
      severity: alerts.severity,
      status: alerts.status,
      triggeredAt: alerts.triggeredAt,
      name: alertRules.name,
    })
    .from(alerts)
    .innerJoin(alertRules, eq(alertRules.id, alerts.ruleId))
    .where(and(eq(alerts.workspaceId, workspaceId), inArray(alerts.status, ['active', 'acknowledged'])))
    .orderBy(desc(alerts.triggeredAt))
    .limit(5)
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    severity: r.severity,
    status: r.status,
    triggeredAt: r.triggeredAt,
  }))
})
