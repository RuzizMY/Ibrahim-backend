import type { estypes } from '@elastic/elasticsearch'
import { esClient } from '../../events/index.js'
import { buildQuery, searchOrInvalidQuery } from './search.js'
import { LOG_READ_INDEX, TRACE_READ_INDEX } from './store.js'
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
 * The query half is assembled by `buildQuery`, the same function `/logs` and
 * `/traces` search through, so a rule created from a log search evaluates the
 * search the person was actually looking at — `workspaceId` is stamped there and
 * is never taken from the rule.
 */

/** Window bounds as ISO instants. `now` is resolved once so both ends agree. */
function windowRange(window: string): { from: string; to: string } {
  const now = Date.now()
  return { from: new Date(now - parseDuration(window)).toISOString(), to: new Date(now).toISOString() }
}

function totalOf(res: { hits: { total?: estypes.SearchTotalHits | number } }): number {
  const total = res.hits.total
  return typeof total === 'number' ? total : (total?.value ?? 0)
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
export async function evaluateLogsCheck(workspaceId: string, query: LogsAlertQuery): Promise<number> {
  const { from, to } = windowRange(query.window)
  const esQuery = buildQuery({ workspaceId, q: query.q, filters: query.filters, from, to })

  if (query.agg === 'count') {
    const res = await searchOrInvalidQuery(
      () =>
        esClient.search({
          index: LOG_READ_INDEX,
          size: 0,
          // an exact count past 10k costs a full scan; a rule whose threshold sits
          // above that should be counting something narrower
          track_total_hits: 10_000,
          query: esQuery,
          ignore_unavailable: true,
        }),
      query.q,
    )
    return totalOf(res)
  }

  const res = await searchOrInvalidQuery(
    () =>
      esClient.search({
        index: LOG_READ_INDEX,
        size: 0,
        query: esQuery,
        ignore_unavailable: true,
        aggregations: { v: { cardinality: { field: query.field! } } },
      }),
    query.q,
  )
  return (res.aggregations?.v as { value?: number } | undefined)?.value ?? 0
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
export async function evaluateTracesCheck(workspaceId: string, query: TracesAlertQuery): Promise<number> {
  const { from, to } = windowRange(query.window)
  const filters = [...(query.filters ?? [])]
  if (query.service) filters.push({ field: 'service.name', op: 'eq', value: query.service })
  if (query.operation) filters.push({ field: 'name', op: 'eq', value: query.operation })
  if (query.spanKind) filters.push({ field: 'kind', op: 'eq', value: query.spanKind })

  const esQuery = buildQuery({ workspaceId, q: query.q, filters, from, to })

  const aggregations: Record<string, estypes.AggregationsAggregationContainer> =
    query.check === 'error-spans' || query.check === 'span-count'
      ? {}
      : query.check === 'error-rate'
        ? { errors: { filter: { term: { status: 'error' } } } }
        : query.check === 'trace-count'
          ? { v: { cardinality: { field: 'trace_id' } } }
          : query.check === 'latency-avg'
            ? { v: { avg: { field: 'durationMs' } } }
            : { v: { percentiles: { field: 'durationMs', percents: [query.check === 'latency-p99' ? 99 : 95] } } }

  const res = await searchOrInvalidQuery(
    () =>
      esClient.search({
        index: TRACE_READ_INDEX,
        size: 0,
        track_total_hits: 10_000,
        query:
          query.check === 'error-spans'
            ? { bool: { filter: [esQuery, { term: { status: 'error' } }] } }
            : esQuery,
        ignore_unavailable: true,
        ...(Object.keys(aggregations).length > 0 ? { aggregations } : {}),
      }),
    query.q,
  )

  const matched = totalOf(res)

  // counts are valid at zero — "no spans arrived" is itself a signal
  if (query.check === 'error-spans' || query.check === 'span-count') return matched
  if (query.check === 'trace-count') return (res.aggregations?.v as { value?: number } | undefined)?.value ?? 0

  if (query.check === 'error-rate') {
    // a rate over nothing is not 0% — it is unknown, and reporting 0 would mean a
    // service that stopped serving entirely looks perfectly healthy
    if (matched === 0) throw new Error(`no spans matched in the last ${query.window}`)
    const errors = (res.aggregations?.errors as { doc_count?: number } | undefined)?.doc_count ?? 0
    return (errors / matched) * 100
  }

  if (matched === 0) throw new Error(`no spans matched in the last ${query.window}`)
  const agg = res.aggregations?.v as { value?: number | null; values?: Record<string, number | null> } | undefined
  const raw = query.check === 'latency-avg' ? agg?.value : (Object.values(agg?.values ?? {})[0] ?? null)
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error(`${query.check} produced no value in the last ${query.window}`)
  }
  return raw
}
