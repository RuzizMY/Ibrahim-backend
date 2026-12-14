import { LOG_INDEX, TRACE_INDEX, telemetryReader, type Bucket, type Scope, type Signal } from '../../telemetry-store/index.js'
import type { LogSearchInput, TelemetryFilter } from './schemas.js'

/**
 * PLAN_7 T2 — the read side of the telemetry store.
 *
 * Two rules hold for everything in this file:
 *
 *   1. **`workspaceId` is added here, in the service layer, not by the caller.**
 *      No route accepts an index name and no route accepts a raw query body, so
 *      there is no shape a client can send that reaches another tenant's documents.
 *
 *   2. **The API is structured, not Elasticsearch DSL.** `{ q, filters, sorts, from,
 *      to }` is storage-agnostic on purpose (D1): a dedicated trace store could be
 *      swapped in behind these functions without the frontend noticing.
 *
 * DATADOG_IMPLT_2 O7: the search / histogram / facet runners are signal-generic, so the
 * events explorer (`events.ts`) runs through the same filter builder, sort rules and
 * bucket shape as `/logs` rather than a copy of them. Every call carries the query-guard
 * timeouts, and a partial answer is reported as `timedOut`.
 *
 * docs/CLICKHOUSE.md C1: the queries themselves live in the telemetry store
 * (`src/telemetry-store/`); this file says WHAT the explorers ask, not how a store answers.
 */

/** The §4 fields every telemetry document carries, for the field list and the UI. */
const LOG_FIELDS = [
  '@timestamp',
  'severity',
  'body',
  'source',
  'sourceId',
  'sourcePath',
  'service.name',
  'service.version',
  'environment',
  'host.name',
  'container.name',
  'container.image',
  'k8s.cluster.name',
  'k8s.namespace.name',
  'k8s.pod.name',
  'k8s.container.name',
  'nodeId',
  'appId',
  'trace_id',
  'span_id',
  'late',
] as const

/**
 * Facet axes — the questions an operator actually asks of a log stream. Order is display
 * order in the `/logs` "Filter by" panel: the app first, then where it ran, then how it
 * got here.
 */
export const FACET_FIELDS = [
  'service.name',
  'severity',
  'nodeId',
  // how the line arrived (file / journald / docker / kubernetes / otlp) — the only axis
  // that tells a Direct-OTLP app's lines apart, since those carry no sourceId
  'source',
  // the configured log source (LogSourceEditor name) — the axis that splits a node
  // running several tails, where service.name may be shared or absent
  'sourceId',
  'host.name',
  'container.name',
  'k8s.namespace.name',
] as const

export const MAX_HITS = 500
const MAX_HISTOGRAM_BUCKETS = 400

// ---- signal-generic runners --------------------------------------------------------------

export interface LogHit {
  id: string
  source: Record<string, unknown>
}

export type HistogramBucketOut = Bucket

export interface ReadTarget {
  signal: Signal
}

const scopeOf = (
  target: ReadTarget,
  workspaceId: string,
  input: Pick<LogSearchInput, 'q' | 'filters' | 'from' | 'to'> & { anyOf?: TelemetryFilter[][] },
): Scope => ({
  signal: target.signal,
  workspaceId,
  q: input.q,
  filters: input.filters,
  ...(input.anyOf?.length ? { anyOf: input.anyOf } : {}),
  from: input.from,
  to: input.to,
})

export async function searchIndex(
  target: ReadTarget,
  workspaceId: string,
  input: LogSearchInput,
): Promise<{ items: LogHit[]; total: number; took: number; timedOut: boolean; partial: boolean; warnings?: string[] }> {
  return telemetryReader.search(scopeOf(target, workspaceId, input), {
    sorts: input.sorts,
    offset: input.offset,
    limit: Math.min(input.limit, MAX_HITS),
    // an exact count past 10k costs a full scan for a number nobody reads
    // precisely; the UI shows "10,000+" from `total` clamped by the store itself
    countLimit: 10_000,
    guarded: true,
  })
}

/**
 * Date histogram over the same query. Returned in the shipped ES-proxy shape
 * (`{ key, key_as_string, doc_count }`) so the Discover histogram parser is
 * literally the same code for every driver.
 */
export async function histogramIndex(
  target: ReadTarget,
  workspaceId: string,
  input: LogSearchInput & { interval: string },
): Promise<{ items: HistogramBucketOut[]; timedOut: boolean; partial: boolean; warnings?: string[] }> {
  const res = await telemetryReader.histogram(scopeOf(target, workspaceId, input), { interval: input.interval })
  return { ...res, items: res.items.slice(0, MAX_HISTOGRAM_BUCKETS) }
}

/** Top values per facet axis, honouring the active query. One request, one agg per axis. */
export async function facetsIndex(
  target: ReadTarget,
  facetFields: readonly string[],
  workspaceId: string,
  input: LogSearchInput,
  size = 10,
): Promise<{
  items: Record<string, Array<{ value: string; count: number }>>
  timedOut: boolean
  partial: boolean
  warnings?: string[]
}> {
  return telemetryReader.topValues(scopeOf(target, workspaceId, input), facetFields, size, { missing: '—', guarded: true })
}

/**
 * "Has anything matching arrived since `from`?" — the onboarding question (`/logs`, the Add
 * data wizard, Direct OTLP). The store stops at the first match, so the cost does not grow
 * with the window; that is why this probe may look back further than a search is allowed to.
 */
export async function arrivalIndex(
  target: ReadTarget,
  workspaceId: string,
  input: { filters?: TelemetryFilter[]; from: string },
): Promise<{ received: boolean }> {
  return { received: await telemetryReader.arrival({ signal: target.signal, workspaceId, filters: input.filters, from: input.from }) }
}

/** Keys seen under a map field in recent documents, as `<field>.<key>`. */
export const sampledKeys = (target: ReadTarget, workspaceId: string, field: string): Promise<string[]> =>
  telemetryReader.sampledKeys({ signal: target.signal, workspaceId }, field)

// ---- logs ---------------------------------------------------------------------------------

const LOGS: ReadTarget = { signal: 'logs' }

export const searchLogs = (workspaceId: string, input: LogSearchInput) => searchIndex(LOGS, workspaceId, input)

export const logHistogram = (workspaceId: string, input: LogSearchInput & { interval: string }) =>
  histogramIndex(LOGS, workspaceId, input)

export const logFacets = (workspaceId: string, input: LogSearchInput, size = 10) =>
  facetsIndex(LOGS, FACET_FIELDS, workspaceId, input, size)

export const logArrival = (workspaceId: string, input: { filters?: TelemetryFilter[]; from: string }) =>
  arrivalIndex(LOGS, workspaceId, input)

/**
 * The field list, from the declared document shape rather than sampled documents — a
 * field that exists but has no recent value should still be filterable.
 *
 * `attributes` is the one exception it cannot cover: its leaves are queryable but
 * undeclared. Those are sampled from recent documents and returned alongside, flagged
 * so the caller knows the difference.
 */
export async function logFields(
  workspaceId: string,
): Promise<{ items: Array<{ name: string; type: string; sampled?: boolean }> }> {
  const mapped = LOG_FIELDS.map((name) => ({
    name,
    type: name === '@timestamp' ? 'date' : name === 'late' ? 'bool' : 'string',
  }))
  const attributeKeys = await sampledKeys(LOGS, workspaceId, 'attributes')
  return {
    items: [...mapped, ...attributeKeys.map((name) => ({ name, type: 'string', sampled: true }))],
  }
}

/**
 * One log document by its id, tenant-checked.
 *
 * PLAN_10 Phase 6 links a case to a specific line the agent was looking at, and
 * the link has to be made against the document the *server* reads — a client is
 * never trusted to describe the line it is linking. Returns null when the id is
 * unknown or belongs to another workspace: the caller cannot tell those apart,
 * which is the point.
 */
export const getLogById = (workspaceId: string, id: string): Promise<LogHit | null> =>
  telemetryReader.byId('logs', workspaceId, id)

/** Correlated logs for a trace (T3's reverse lookup, served from the log store). */
export async function logsForTrace(
  workspaceId: string,
  traceId: string,
  spanId: string | undefined,
  limit: number,
): Promise<{ items: LogHit[]; total: number }> {
  const filters: TelemetryFilter[] = [{ field: 'trace_id', op: 'eq', value: traceId }]
  if (spanId) filters.push({ field: 'span_id', op: 'eq', value: spanId })
  const res = await telemetryReader.search(
    { signal: 'logs', workspaceId, filters },
    { sorts: [{ field: '@timestamp', direction: 'asc' }], limit: Math.min(limit, MAX_HITS), guarded: true },
  )
  return { items: res.items, total: res.total }
}

export { LOG_INDEX, TRACE_INDEX }
