import type { estypes } from '@elastic/elasticsearch'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules, alerts } from '../../db/schema/alerts.js'
import { esClient } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import { evaluateK8sCheck } from '../k8s/alerts.js'
import { evaluateWorkflowCheck } from '../workflows/alerts.js'
import { evaluateLogsCheck, evaluateTracesCheck } from '../telemetry/alerts.js'
import { METRIC_INDEX } from '../observe/service.js'
import { registerRecentAlertsProvider } from '../overview/registry.js'
import { queryProxy } from '../query-proxy/service.js'
import { parseDuration, type AlertChannel, type AlertCondition, type AlertEscalation, type Operator } from './schemas.js'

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
  const aggregations: Record<string, estypes.AggregationsAggregationContainer> =
    query.agg === 'last'
      ? { v: { top_hits: { size: 1, sort: [{ '@timestamp': { order: 'desc' } }], _source: ['value'] } } }
      : query.agg === 'p95'
        ? { v: { percentiles: { field: 'value', percents: [95] } } }
        : query.agg === 'count'
          ? {}
          : { v: { [query.agg]: { field: 'value' } } as estypes.AggregationsAggregationContainer }

  const res = await esClient.search({
    index: METRIC_INDEX,
    size: 0,
    track_total_hits: true,
    query: {
      bool: {
        filter: [
          { term: { workspaceId } },
          { term: { serviceId: query.serviceId } },
          { term: { metric: query.metric } },
          { range: { '@timestamp': { gte: new Date(from).toISOString(), lte: new Date(now).toISOString() } } },
        ],
      },
    },
    ...(Object.keys(aggregations).length > 0 ? { aggregations } : {}),
  })

  const total = res.hits.total
  const samples = typeof total === 'number' ? total : (total?.value ?? 0)
  // sample count is a valid answer at zero — "nothing arrived" is the signal
  if (query.agg === 'count') return samples
  if (samples === 0) {
    throw new Error(`no "${query.metric}" samples in the last ${query.window}`)
  }

  const agg = res.aggregations?.v as
    | { value?: number | null; values?: Record<string, number | null>; hits?: { hits?: Array<{ _source?: { value?: number } }> } }
    | undefined
  const raw =
    query.agg === 'last'
      ? agg?.hits?.hits?.[0]?._source?.value
      : query.agg === 'p95'
        ? (agg?.values?.['95.0'] ?? Object.values(agg?.values ?? {})[0])
        : agg?.value
  return toNumber(raw, `metric "${query.metric}" (${query.agg})`)
}

/** Extract the scalar the condition compares: scraped metric agg, k8s offender count, ES count / named agg, SQL first row first col, HTTP jsonPath. */
export async function extractConditionValue(workspaceId: string, condition: AlertCondition): Promise<number> {
  const { query } = condition
  if (query.kind === 'metric') return extractMetricValue(workspaceId, query)
  // PLAN_5 K3: a Kubernetes check reads the platform's own cluster health and
  // resource cache, so like `metric` it needs no data source
  if (query.kind === 'k8s') return evaluateK8sCheck(workspaceId, query)
  // WORKFLOW_DAG W6: an SLA breach, a failed run or a schedule that stopped
  // firing — all read from the platform's own run history, so no data source
  if (query.kind === 'workflow') return evaluateWorkflowCheck(workspaceId, query)
  // PLAN_7 × alerts: logs and traces we collected ourselves — the same query
  // shape `/logs` and `/traces` search with, so no data source either
  if (query.kind === 'logs') return evaluateLogsCheck(workspaceId, query)
  if (query.kind === 'traces') return evaluateTracesCheck(workspaceId, query)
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
