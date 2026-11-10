import type { Signal } from '../types.js'
import { TABLE } from './rows.js'

/**
 * docs/CLICKHOUSE.md §2.1 — LOGICAL field → physical ClickHouse expression, per signal: the read
 * side's half of `rows.ts`, and the only place a column name appears on it. Nothing above the
 * store learns a column, so a caller asking for `service.name` or `attributes.http.status_code`
 * gets the same answer from either backend.
 *
 * Every value a caller supplies — a map key included — is BOUND (`Params`), never spliced: the
 * expressions built here contain only our own column names and placeholders.
 */

/** How a field compares. `map` and `json` leaves are strings (the ES `flattened` rule). */
export type FieldKind = 'string' | 'number' | 'time' | 'bool'

export interface Physical {
  kind: FieldKind
  /** the value expression */
  expr: string
  /** the "this document has the field" predicate (ES `exists`) */
  present: string
  /** a numeric reading of the field, Nullable — what sum/avg/percentile aggregate */
  numeric: string
  /** a map or JSON leaf (ES `flattened` / dynamic object): string values, numeric on demand */
  leaf: boolean
  /** full text with a text index (`body`, `statusMessage`, `payload`) */
  text: boolean
  /** the time column itself — the one every range and bucket reads */
  isTimestamp: boolean
}

/** Bound parameters for one statement. Names are positional, so a statement is deterministic. */
export class Params {
  readonly values: Record<string, unknown> = {}
  private n = 0
  bind(value: unknown, type: string): string {
    const name = `p${this.n++}`
    this.values[name] = value
    return `{${name}:${type}}`
  }
}

interface ColumnDef {
  col: string
  kind: FieldKind
  /** Nullable column — presence is `isNotNull` rather than `!= ''` */
  nullable?: boolean
  text?: boolean
}

const STR = (col: string): ColumnDef => ({ col, kind: 'string' })

const IDENTITY: Record<string, ColumnDef> = {
  nodeId: STR('node_id'),
  appId: STR('app_id'),
  environment: STR('environment'),
  'service.name': STR('service_name'),
  'service.version': STR('service_version'),
  'host.name': STR('host_name'),
  'container.name': STR('container_name'),
  'container.image': STR('container_image'),
  'k8s.cluster.name': STR('k8s_cluster'),
  'k8s.namespace.name': STR('k8s_namespace'),
  'k8s.pod.name': STR('k8s_pod'),
  'k8s.container.name': STR('k8s_container'),
}

const COMMON: Record<string, ColumnDef> = {
  '@timestamp': { col: 'timestamp', kind: 'time' },
  workspaceId: STR('workspace_id'),
  id: { col: 'toString(id)', kind: 'string' },
}

const COLUMNS: Record<Signal, Record<string, ColumnDef>> = {
  logs: {
    ...COMMON,
    ...IDENTITY,
    severity: STR('severity'),
    body: { col: 'body', kind: 'string', text: true },
    source: STR('source'),
    sourceId: STR('source_id'),
    sourcePath: STR('source_path'),
    trace_id: STR('trace_id'),
    span_id: STR('span_id'),
    late: { col: 'late', kind: 'bool' },
  },
  traces: {
    ...COMMON,
    ...IDENTITY,
    trace_id: STR('trace_id'),
    span_id: STR('span_id'),
    parent_span_id: STR('parent_span_id'),
    name: STR('name'),
    kind: STR('kind'),
    status: STR('status'),
    statusMessage: { col: 'status_message', kind: 'string', text: true },
    startTime: { col: 'start_time', kind: 'time' },
    endTime: { col: 'end_time', kind: 'time' },
    durationMs: { col: 'duration_ms', kind: 'number' },
    late: { col: 'late', kind: 'bool' },
  },
  metrics: {
    ...COMMON,
    serviceId: STR('service_id'),
    metric: STR('metric'),
    value: { col: 'value', kind: 'number', nullable: true },
    kind: STR('kind'),
    resourceType: STR('resource_type'),
    resourceId: STR('resource_id'),
    actor: STR('actor'),
  },
  events: {
    ...COMMON,
    kind: STR('kind'),
    resourceType: STR('resource_type'),
    resourceId: STR('resource_id'),
    actor: STR('actor'),
  },
}

/** the open map per signal (`attributes.x`, `labels.x`, `payload.x`) and how it is stored */
const MAPS: Record<Signal, { prefix: string; col: string; json?: boolean }> = {
  logs: { prefix: 'attributes', col: 'attributes' },
  traces: { prefix: 'attributes', col: 'attributes' },
  metrics: { prefix: 'labels', col: 'labels' },
  events: { prefix: 'payload', col: 'payload', json: true },
}

/** `k8s.pod.label.x` is stored under `attributes` (IQL alias, iql/fields.ts) */
const ALIASES: Partial<Record<Signal, Array<{ logical: string; stored: string }>>> = {
  logs: [{ logical: 'k8s.pod.label.', stored: 'k8s.pod.label.' }],
  traces: [{ logical: 'k8s.pod.label.', stored: 'k8s.pod.label.' }],
}

const column = (d: ColumnDef): Physical => ({
  kind: d.kind,
  expr: d.col,
  present: d.nullable ? `isNotNull(${d.col})` : d.kind === 'string' ? `${d.col} != ''` : '1',
  numeric: d.kind === 'number' ? d.col : d.kind === 'time' ? `toFloat64(toUnixTimestamp64Milli(${d.col}))` : `toFloat64OrNull(toString(${d.col}))`,
  leaf: false,
  text: d.text === true,
  isTimestamp: d.col === 'timestamp',
})

const mapLeaf = (col: string, key: string, p: Params): Physical => {
  const k = p.bind(key, 'String')
  const expr = `${col}[${k}]`
  return { kind: 'string', expr, present: `mapContains(${col}, ${k})`, numeric: `toFloat64OrNull(${expr})`, leaf: true, text: false, isTimestamp: false }
}

const jsonLeaf = (col: string, path: string[], p: Params): Physical => {
  const keys = path.map((k) => p.bind(k, 'String')).join(', ')
  // a string leaf reads as itself, anything else (a number, a bool, an object) as its JSON text
  const expr = `if(JSONType(${col}, ${keys}) = 'String', JSONExtractString(${col}, ${keys}), JSONExtractRaw(${col}, ${keys}))`
  return {
    kind: 'string',
    expr,
    present: `(JSONHas(${col}, ${keys}) AND JSONType(${col}, ${keys}) != 'Null')`,
    numeric: `JSONExtract(${col}, ${keys}, 'Nullable(Float64)')`,
    leaf: true,
    text: false,
    isTimestamp: false,
  }
}

/** a top-level field no column names: `extra` (and `extra_num` on metrics, for numbers) */
const extraLeaf = (signal: Signal, key: string, p: Params): Physical => {
  const leaf = mapLeaf('extra', key, p)
  if (signal !== 'metrics') return leaf
  const k = p.bind(key, 'String')
  return { ...leaf, numeric: `if(mapContains(extra_num, ${k}), extra_num[${k}], NULL)` }
}

/** `toolName.keyword` — an ES spelling for the field itself; ClickHouse has one spelling */
const stripKeyword = (field: string): string => (field.endsWith('.keyword') ? field.slice(0, -'.keyword'.length) : field)

export function physical(signal: Signal, logical: string, p: Params): Physical {
  const field = stripKeyword(logical)
  const col = COLUMNS[signal][field]
  if (col) return column(col)
  const map = MAPS[signal]
  if (field.startsWith(`${map.prefix}.`) && field.length > map.prefix.length + 1) {
    const key = field.slice(map.prefix.length + 1)
    return map.json ? jsonLeaf(map.col, key.split('.'), p) : mapLeaf(map.col, key, p)
  }
  for (const alias of ALIASES[signal] ?? []) {
    if (field.startsWith(alias.logical) && field.length > alias.logical.length) {
      return mapLeaf(map.col, alias.stored + field.slice(alias.logical.length), p)
    }
  }
  return extraLeaf(signal, field, p)
}

/** `attributes` / `payload` as a whole — what ES refuses to sort by, and so does this store */
export const isMapField = (signal: Signal, logical: string): boolean => {
  const prefix = MAPS[signal].prefix
  return logical === prefix || logical.startsWith(`${prefix}.`)
}

export const tableOf = (signal: Signal): string => TABLE[signal]

/** The time column a range and a bucket read. Spans file a late span under `timestamp` too. */
export const TIME_COLUMN = 'timestamp'

// ---- row → document (the inverse of rows.ts) -----------------------------------------------

/**
 * ClickHouse prints DateTime64(9) with all nine digits; the normalizer wrote milliseconds. Trailing
 * zeros are trimmed back to the millisecond so a document reads as it was written.
 */
export function isoOut(v: unknown): string {
  const s = String(v ?? '')
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z?$/.exec(s)
  if (!m) return s
  let frac = (m[3] ?? '').replace(/0+$/, '')
  if (frac.length < 3) frac = frac.padEnd(3, '0')
  return `${m[1]}T${m[2]}.${frac}Z`
}

/**
 * `id` is selected as `_id`, never `AS id`: an alias named like the column SHADOWS it inside the
 * statement's WHERE and ORDER BY, so `id = toUUIDOrNull(…)` would compare a string and match nothing.
 */
const SELECT_EXTRA = (cols: string[]): string => cols.map((c) => (c === 'id' ? 'toString(id) AS _id' : c)).join(', ')

/** The columns a document is rebuilt from. */
export const DOC_COLUMNS: Record<Signal, string> = {
  logs: SELECT_EXTRA([
    'id', 'timestamp', 'workspace_id', 'node_id', 'app_id', 'environment', 'service_name', 'service_version', 'severity', 'body',
    'source', 'source_id', 'source_path', 'trace_id', 'span_id', 'host_name', 'container_name', 'container_image', 'k8s_cluster',
    'k8s_namespace', 'k8s_pod', 'k8s_container', 'late', 'attributes', 'extra',
  ]),
  traces: SELECT_EXTRA([
    'id', 'timestamp', 'start_time', 'end_time', 'workspace_id', 'trace_id', 'span_id', 'parent_span_id', 'service_name', 'service_version',
    'name', 'kind', 'status', 'status_message', 'duration_ms', 'node_id', 'app_id', 'environment', 'host_name', 'container_name',
    'container_image', 'k8s_cluster', 'k8s_namespace', 'k8s_pod', 'k8s_container', 'late', 'attributes', 'events', 'extra',
  ]),
  metrics: SELECT_EXTRA([
    'id', 'timestamp', 'workspace_id', 'service_id', 'metric', 'value', 'kind', 'resource_type', 'resource_id', 'actor', 'labels', 'extra', 'extra_num',
  ]),
  events: SELECT_EXTRA(['id', 'timestamp', 'workspace_id', 'kind', 'resource_type', 'resource_id', 'actor', 'payload', 'extra']),
}

type R = Record<string, unknown>

const IDENTITY_OUT: Array<[string, string]> = Object.entries(IDENTITY).map(([logical, d]) => [d.col, logical])

/** set when non-empty: `rows.ts` wrote '' for an absent field, which ES never stored */
const put = (doc: R, key: string, v: unknown): void => {
  if (v !== '' && v !== null && v !== undefined) doc[key] = v
}

const parseJson = (s: unknown): unknown => {
  if (typeof s !== 'string' || s === '') return undefined
  try {
    return JSON.parse(s)
  } catch {
    return s
  }
}

/**
 * `extra` held the leaves of top-level fields no column named; on metrics a number also went to
 * `extra_num`, which is how a leaf gets its type back. Elsewhere leaves stay strings (the ES
 * `flattened` rule the maps follow — a parity point, §12 C4).
 */
function extras(doc: R, extra: unknown, extraNum?: unknown): void {
  const nums = (extraNum ?? {}) as Record<string, number>
  for (const [k, v] of Object.entries((extra ?? {}) as Record<string, string>)) {
    if (k in doc) continue
    doc[k] = k in nums ? nums[k] : v === 'true' ? true : v === 'false' ? false : v
  }
}

export function docFromRow(signal: Signal, row: R): R {
  const doc: R = { id: row._id ?? row.id, '@timestamp': isoOut(row.timestamp), workspaceId: row.workspace_id }
  switch (signal) {
    case 'logs':
    case 'traces': {
      put(doc, 'nodeId', row.node_id)
      put(doc, 'appId', row.app_id)
      for (const [col, logical] of IDENTITY_OUT) if (col !== 'node_id' && col !== 'app_id') put(doc, logical, row[col])
      put(doc, 'trace_id', row.trace_id)
      put(doc, 'span_id', row.span_id)
      if (row.late === true || row.late === 1) doc.late = true
      doc.attributes = row.attributes ?? {}
      if (signal === 'logs') {
        doc.severity = row.severity
        doc.body = row.body
        put(doc, 'source', row.source)
        put(doc, 'sourceId', row.source_id)
        put(doc, 'sourcePath', row.source_path)
      } else {
        put(doc, 'parent_span_id', row.parent_span_id)
        doc.name = row.name
        doc.kind = row.kind
        doc.status = row.status
        put(doc, 'statusMessage', row.status_message)
        doc.startTime = isoOut(row.start_time)
        doc.endTime = isoOut(row.end_time)
        doc.durationMs = row.duration_ms
        const events = parseJson(row.events)
        if (events !== undefined) doc.events = events
      }
      extras(doc, row.extra)
      return doc
    }
    case 'metrics': {
      put(doc, 'serviceId', row.service_id)
      put(doc, 'metric', row.metric)
      if (typeof row.value === 'number') doc.value = row.value
      put(doc, 'kind', row.kind)
      put(doc, 'resourceType', row.resource_type)
      put(doc, 'resourceId', row.resource_id)
      put(doc, 'actor', row.actor)
      const labels = row.labels as Record<string, string> | undefined
      if (labels && Object.keys(labels).length) doc.labels = labels
      extras(doc, row.extra, row.extra_num)
      return doc
    }
    case 'events': {
      put(doc, 'kind', row.kind)
      put(doc, 'resourceType', row.resource_type)
      put(doc, 'resourceId', row.resource_id)
      put(doc, 'actor', row.actor)
      const payload = parseJson(row.payload)
      if (payload !== undefined) doc.payload = payload
      extras(doc, row.extra)
      return doc
    }
  }
}

/**
 * ES `_source` filtering: keep the named fields. A document's keys are dotted top-level names
 * (`service.name`) or objects (`attributes`), so a path keeps either the key itself or the
 * matching part of an object under it.
 */
export function project(doc: R, fields: string[]): R {
  const out: R = {}
  for (const f of fields) {
    if (f in doc) {
      out[f] = doc[f]
      continue
    }
    const dot = f.indexOf('.')
    if (dot > 0) {
      const head = f.slice(0, dot)
      const obj = doc[head]
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rest = f.slice(dot + 1)
        const inner = project(obj as R, [rest])
        if (Object.keys(inner).length) out[head] = { ...((out[head] as R) ?? {}), ...inner }
      }
    }
  }
  return out
}
