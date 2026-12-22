import { telemetryReader, type Measure, type TelemetryReader } from '../../telemetry-store/index.js'
import type { LogsAlertQuery, TracesAlertQuery } from '../alerts/schemas.js'
import { parseDuration } from '../alerts/schemas.js'

/**
 * PLAN_7 × alerts — alert conditions over the telemetry the platform collects
 * itself (`ibrahim-logs`, `ibrahim-traces`).
 *
 * Same contract as the `metric`, `k8s` and `workflow` checks: read state we
 * already own, collapse it to ONE scalar, and let the shipped operator/threshold
 * half of a rule decide. That is what keeps "alert when ERROR lines from the
 * payment service pass 20 in 5 minutes" a row in `alert_rules` rather than a
 * second alerting engine — the notification fan-out, escalation timer, silencing
 * and Auto-Fix triggers are all already attached to `fireAlert`.
 *
 * The query half is the same store scope `/logs` and `/traces` search through, so a rule created from a log search evaluates the
 * search the person was actually looking at — `workspaceId` is stamped there and
 * is never taken from the rule.
 */

/**
 * The window held nothing a rate or a latency can be computed over. That is an ANSWER about the
 * data ("no spans arrived"), not a failure of the store, which is why the alert-state shadow
 * (docs/CLICKHOUSE.md C7) compares it as a state rather than counting it as a ClickHouse error.
 */
export class NoAnswerError extends Error {}

/** Window bounds as ISO instants. `now` is resolved once so both ends agree. */
function windowRange(window: string): { from: string; to: string } {
  const now = Date.now()
  return { from: new Date(now - parseDuration(window)).toISOString(), to: new Date(now).toISOString() }
}

/**
 * A log condition. `count` is the matching document count in the window and is a
 * valid answer at zero — "the error lines stopped" and "nothing is logging at all"
 * are both things worth alerting on, so unlike a metric agg this never throws for
 * an empty window.
 *
 * `distinct` is an ES `cardinality`, i.e. approximate above ~40k values. That is
 * the right trade for "more than 50 hosts logged this" and the wrong one for an
 * exact accounting, so it is named for what it is.
 */
export async function evaluateLogsCheck(workspaceId: string, query: LogsAlertQuery, reader: TelemetryReader = telemetryReader): Promise<number> {
  const { from, to } = windowRange(query.window)
  const scope = { signal: 'logs' as const, workspaceId, q: query.q, filters: query.filters, from, to }

  if (query.agg === 'count') {
    // an exact count past 10k costs a full scan; a rule whose threshold sits
    // above that should be counting something narrower
    const res = await reader.aggregate(scope, { measures: {}, countLimit: 10_000 })
    return res.rows[0]?.count ?? 0
  }

  const res = await reader.aggregate(scope, { measures: { v: { fn: 'uniq', field: query.field! } } })
  return (res.rows[0]?.values.v as number | null) ?? 0
}

/**
 * A trace condition. Everything here is measured over SPANS in the window, with
 * one exception named for itself (`trace-count`), because a span is the document
 * we store and pretending otherwise would make the number silently wrong:
 * a trace-level statistic needs a join Elasticsearch cannot do inside an alert
 * evaluation.
 *
 * `kind` exists because a client span is us calling someone else. Counting those
 * as our errors or our latency lets a noisy dependency fire our alert, so a rule
 * that means "our service is failing" says `kind: 'server'`.
 */
export async function evaluateTracesCheck(workspaceId: string, query: TracesAlertQuery, reader: TelemetryReader = telemetryReader): Promise<number> {
  const { from, to } = windowRange(query.window)
  const filters = [...(query.filters ?? [])]
  if (query.service) filters.push({ field: 'service.name', op: 'eq', value: query.service })
  if (query.operation) filters.push({ field: 'name', op: 'eq', value: query.operation })
  if (query.spanKind) filters.push({ field: 'kind', op: 'eq', value: query.spanKind })

  if (query.check === 'error-spans') filters.push({ field: 'status', op: 'eq', value: 'error' })
  const scope = { signal: 'traces' as const, workspaceId, q: query.q, filters, from, to }

  const measure: Measure | null =
    query.check === 'error-spans' || query.check === 'span-count'
      ? null
      : query.check === 'error-rate'
        ? { fn: 'count', where: [{ field: 'status', op: 'eq', value: 'error' }] }
        : query.check === 'trace-count'
          ? { fn: 'uniq', field: 'trace_id' }
          : query.check === 'latency-avg'
            ? { fn: 'avg', field: 'durationMs' }
            : { fn: 'percentile', field: 'durationMs', p: query.check === 'latency-p99' ? 99 : 95 }

  const res = await reader.aggregate(scope, { measures: measure ? { v: measure } : {}, countLimit: 10_000 })
  const row = res.rows[0]
  const matched = row?.count ?? 0
  const value = row?.values.v as number | null | undefined

  // counts are valid at zero — "no spans arrived" is itself a signal
  if (query.check === 'error-spans' || query.check === 'span-count') return matched
  if (query.check === 'trace-count') return value ?? 0

  if (query.check === 'error-rate') {
    // a rate over nothing is not 0% — it is unknown, and reporting 0 would mean a
    // service that stopped serving entirely looks perfectly healthy
    if (matched === 0) throw new NoAnswerError(`no spans matched in the last ${query.window}`)
    return ((value ?? 0) / matched) * 100
  }

  if (matched === 0) throw new NoAnswerError(`no spans matched in the last ${query.window}`)
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new NoAnswerError(`${query.check} produced no value in the last ${query.window}`)
  }
  return value
}
