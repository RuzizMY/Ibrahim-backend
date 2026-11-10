import { IqlError, type MatchKind } from './ast.js'

/**
 * docs/CLICKHOUSE.md §5.2 — the field capability table, as code, shared by both compilers.
 *
 * A field's CLASS decides which matches it accepts. The table is per signal and lists LOGICAL
 * names — the ones the API already speaks — so a query that compiles for Elasticsearch today
 * compiles for ClickHouse at cutover; a backend that cannot honour a row here is the bug.
 *
 * "Slow path" (contains on anything but an id) still runs: it is bounded by the query guard and
 * reported as a `contains_unindexed:<field>` warning, never refused for being slow (§5.2).
 */

export type IqlSignal = 'logs' | 'traces' | 'events'

export type FieldClass =
  /** low-cardinality identity: `service.name`, `severity`, `host.name`, `k8s.*` */
  | 'identity'
  /** high-cardinality ids: `trace_id`, `span_id` — exact or prefix, never contains */
  | 'id'
  | 'number'
  | 'time'
  | 'bool'
  /** full text: `body`, `statusMessage` */
  | 'text'
  /** an open map: `attributes.*`, `payload.*` */
  | 'map'

export interface FieldDef {
  /** the logical name as the caller wrote it (a map leaf keeps its key) */
  name: string
  cls: FieldClass
  /** what the field is stored under when that differs from `name` (`k8s.pod.label.app` → `attributes.…`) */
  stored: string
}

const IDENTITY_COMMON = [
  'nodeId',
  'appId',
  'environment',
  'service.name',
  'service.version',
  'host.name',
  'container.name',
  'container.image',
  'k8s.cluster.name',
  'k8s.namespace.name',
  'k8s.pod.name',
  'k8s.container.name',
] as const

const TELEMETRY_COMMON: Record<string, FieldClass> = {
  '@timestamp': 'time',
  ...Object.fromEntries(IDENTITY_COMMON.map((f) => [f, 'identity' as const])),
  trace_id: 'id',
  span_id: 'id',
  late: 'bool',
}

const TABLE: Record<IqlSignal, Record<string, FieldClass>> = {
  logs: {
    ...TELEMETRY_COMMON,
    severity: 'identity',
    source: 'identity',
    sourceId: 'identity',
    sourcePath: 'identity',
    body: 'text',
  },
  traces: {
    ...TELEMETRY_COMMON,
    parent_span_id: 'id',
    name: 'identity',
    kind: 'identity',
    status: 'identity',
    startTime: 'time',
    endTime: 'time',
    durationMs: 'number',
    statusMessage: 'text',
  },
  events: {
    '@timestamp': 'time',
    kind: 'identity',
    resourceType: 'identity',
    resourceId: 'identity',
    actor: 'identity',
  },
}

/** the open map per signal, and aliases that live inside it */
const MAPS: Record<IqlSignal, { prefix: string; aliases: Array<{ logical: string; stored: string }> }> = {
  logs: { prefix: 'attributes', aliases: [{ logical: 'k8s.pod.label.', stored: 'attributes.k8s.pod.label.' }] },
  traces: { prefix: 'attributes', aliases: [{ logical: 'k8s.pod.label.', stored: 'attributes.k8s.pod.label.' }] },
  events: { prefix: 'payload', aliases: [] },
}

/**
 * Where free text (`connection refused`, `"a b"`) is searched. These are today's text fields,
 * kept exactly, except traces: they were `body`, which spans do not have, so a bare word on
 * `/traces` matched nothing — the placeholder there has always promised span names.
 */
export const TEXT_FIELDS: Record<IqlSignal, string[]> = {
  logs: ['body'],
  traces: ['name', 'statusMessage'],
  events: ['kind', 'resourceType', 'resourceId', 'actor'],
}

export function knownFields(signal: IqlSignal): string[] {
  const map = MAPS[signal]
  return [...Object.keys(TABLE[signal]), `${map.prefix}.*`, ...map.aliases.map((a) => `${a.logical}*`)]
}

export function lookupField(signal: IqlSignal, name: string): FieldDef | null {
  const cls = TABLE[signal][name]
  if (cls) return { name, cls, stored: name }
  const map = MAPS[signal]
  if (name === map.prefix || (name.startsWith(`${map.prefix}.`) && name.length > map.prefix.length + 1)) {
    return { name, cls: 'map', stored: name }
  }
  for (const alias of map.aliases) {
    if (name.startsWith(alias.logical) && name.length > alias.logical.length) {
      return { name, cls: 'map', stored: alias.stored + name.slice(alias.logical.length) }
    }
  }
  return null
}

export function resolveField(signal: IqlSignal, name: string, pos: number): FieldDef {
  const def = lookupField(signal, name)
  if (def) return def
  const fields = knownFields(signal)
  throw new IqlError('unknown_field', `Unknown field "${name}" — ${signal} has: ${fields.join(', ')}`, pos, fields)
}

/** §5.2 as a predicate: may `match` be asked of a field of class `cls`? */
export function checkMatch(def: FieldDef, match: MatchKind | 'range' | 'exists', pos: number): void {
  const refuse = (what: string) => {
    throw new IqlError('operator_unsupported', `${what} is not supported on ${def.name}`, pos)
  }
  switch (def.cls) {
    case 'id':
      if (match === 'contains') {
        throw new IqlError(
          'leading_wildcard_on_id',
          `${def.name} is an id — search it exactly or by prefix (abc*), not with a leading wildcard`,
          pos,
        )
      }
      return
    case 'number':
    case 'time':
      if (match === 'prefix' || match === 'contains') refuse('A wildcard')
      return
    case 'bool':
      if (match === 'prefix' || match === 'contains' || match === 'range') refuse(match === 'range' ? 'A range' : 'A wildcard')
      return
    case 'text':
      if (match === 'range') refuse('A range')
      return
    default:
      return
  }
}

/** contains on anything is a scan bounded by the guard — said, never refused (§5.2) */
export const isSlowPath = (def: FieldDef, match: MatchKind): boolean => match === 'contains' && def.cls !== 'id'
