import { newId } from '../../lib/ids.js'
import type { Signal } from '../types.js'

/**
 * docs/CLICKHOUSE.md §6.5 — document → ClickHouse row, one function per signal. This is the only
 * place a physical column name appears on the write side; the documents are exactly what the
 * Elasticsearch writer is handed, so dual write stores ONE shape twice.
 *
 * Maps follow the ES `flattened` leaf rule, because that is what makes the migration provable:
 * nested objects become dotted keys, every leaf is a string (`true`, `42`), and `null` is no
 * leaf at all. ES indexes an array as several values under one key; a Map cannot, so an array
 * is stored as its JSON text — a parity point for C4's compiler, recorded in §12 C3.
 *
 * A top-level field no column names is not dropped: it lands in `extra` (and, on metrics,
 * numerically in `extra_num`), so C4 can still answer for it by its logical name.
 */

export type Row = Record<string, unknown>

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** The document's own id (the UUIDv7 stamped at enqueue), or a fresh one. */
export const rowId = (doc: Record<string, unknown>): string => (typeof doc.id === 'string' && UUID_RE.test(doc.id) ? doc.id : newId())

const leaf = (v: unknown): string | null => {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v)
  return JSON.stringify(v)
}

/** ES `flattened`: `{a: {b: 1}, c: [1, 2]}` → `{'a.b': '1', c: '[1,2]'}`. */
export function flattenLeaves(value: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (value === null || value === undefined) return out
  if (typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) flattenLeaves(v, prefix ? `${prefix}.${k}` : k, out)
    return out
  }
  if (!prefix) return out
  const s = leaf(value)
  if (s !== null) out[prefix] = s
  return out
}

/** The numeric leaves of the same flattening — `extra_num` on metrics. */
function numericLeaves(value: unknown, prefix = '', out: Record<string, number> = {}): Record<string, number> {
  if (value === null || value === undefined) return out
  if (typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) numericLeaves(v, prefix ? `${prefix}.${k}` : k, out)
    return out
  }
  if (prefix && typeof value === 'number' && Number.isFinite(value)) out[prefix] = value
  return out
}

function rest(doc: Record<string, unknown>, known: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(doc)) if (!known.has(k)) out[k] = v
  return out
}

const IDENTITY = {
  app_id: 'appId',
  environment: 'environment',
  service_name: 'service.name',
  service_version: 'service.version',
  host_name: 'host.name',
  container_name: 'container.name',
  container_image: 'container.image',
  k8s_cluster: 'k8s.cluster.name',
  k8s_namespace: 'k8s.namespace.name',
  k8s_pod: 'k8s.pod.name',
  k8s_container: 'k8s.container.name',
} as const

const identity = (doc: Record<string, unknown>): Row =>
  Object.fromEntries(Object.entries(IDENTITY).map(([col, field]) => [col, str(doc[field])]))

const LOG_KNOWN = new Set<string>([
  'id', '@timestamp', 'workspaceId', 'nodeId', 'severity', 'body', 'source', 'sourceId', 'sourcePath',
  'trace_id', 'span_id', 'late', 'attributes', ...Object.values(IDENTITY),
])

const SPAN_KNOWN = new Set<string>([
  'id', '@timestamp', 'workspaceId', 'nodeId', 'trace_id', 'span_id', 'parent_span_id', 'name', 'kind',
  'startTime', 'endTime', 'durationMs', 'status', 'statusMessage', 'events', 'late', 'attributes',
  ...Object.values(IDENTITY),
])

const METRIC_KNOWN = new Set<string>([
  'id', '@timestamp', 'workspaceId', 'serviceId', 'metric', 'value', 'kind', 'resourceType', 'resourceId', 'actor', 'labels',
])

const EVENT_KNOWN = new Set<string>(['id', '@timestamp', 'workspaceId', 'kind', 'resourceType', 'resourceId', 'actor', 'payload'])

export function logRow(doc: Record<string, unknown>, retentionS: number): Row {
  return {
    workspace_id: str(doc.workspaceId),
    timestamp: str(doc['@timestamp']),
    id: rowId(doc),
    node_id: str(doc.nodeId),
    ...identity(doc),
    severity: str(doc.severity),
    body: str(doc.body),
    source: str(doc.source),
    source_id: str(doc.sourceId),
    source_path: str(doc.sourcePath),
    trace_id: str(doc.trace_id),
    span_id: str(doc.span_id),
    late: doc.late === true,
    attributes: flattenLeaves(doc.attributes),
    extra: flattenLeaves(rest(doc, LOG_KNOWN)),
    retention_s: retentionS,
  }
}

export function spanRow(doc: Record<string, unknown>, retentionS: number): Row {
  const ts = str(doc['@timestamp'])
  return {
    workspace_id: str(doc.workspaceId),
    timestamp: ts,
    start_time: str(doc.startTime) || ts,
    end_time: str(doc.endTime) || str(doc.startTime) || ts,
    id: rowId(doc),
    trace_id: str(doc.trace_id),
    span_id: str(doc.span_id),
    parent_span_id: str(doc.parent_span_id),
    name: str(doc.name),
    kind: str(doc.kind),
    status: str(doc.status),
    status_message: str(doc.statusMessage),
    duration_ms: num(doc.durationMs) ?? 0,
    node_id: str(doc.nodeId),
    ...identity(doc),
    late: doc.late === true,
    attributes: flattenLeaves(doc.attributes),
    events: doc.events === undefined || doc.events === null ? '' : JSON.stringify(doc.events),
    extra: flattenLeaves(rest(doc, SPAN_KNOWN)),
    retention_s: retentionS,
  }
}

export function metricRow(doc: Record<string, unknown>, retentionS: number): Row {
  const other = rest(doc, METRIC_KNOWN)
  return {
    workspace_id: str(doc.workspaceId),
    timestamp: str(doc['@timestamp']),
    id: rowId(doc),
    service_id: str(doc.serviceId),
    metric: str(doc.metric),
    value: num(doc.value),
    kind: str(doc.kind),
    resource_type: str(doc.resourceType),
    resource_id: str(doc.resourceId),
    actor: str(doc.actor),
    labels: flattenLeaves(doc.labels),
    extra: flattenLeaves(other),
    extra_num: numericLeaves(other),
    retention_s: retentionS,
  }
}

export function eventRow(doc: Record<string, unknown>, retentionS: number): Row {
  return {
    workspace_id: str(doc.workspaceId),
    timestamp: str(doc['@timestamp']),
    id: rowId(doc),
    kind: str(doc.kind),
    resource_type: str(doc.resourceType),
    resource_id: str(doc.resourceId),
    actor: str(doc.actor),
    payload: doc.payload === undefined || doc.payload === null ? '' : JSON.stringify(doc.payload),
    extra: flattenLeaves(rest(doc, EVENT_KNOWN)),
    retention_s: retentionS,
  }
}

export const TABLE: Record<Signal, string> = { logs: 'logs', traces: 'spans', metrics: 'metrics', events: 'events' }

export const ROW: Record<Signal, (doc: Record<string, unknown>, retentionS: number) => Row> = {
  logs: logRow,
  traces: spanRow,
  metrics: metricRow,
  events: eventRow,
}
