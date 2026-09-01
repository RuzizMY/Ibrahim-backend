import { errors } from '../../lib/errors.js'
import type { Config, Secrets } from '../data-sources/drivers.js'
import { getPool } from '../data-sources/pools.js'
import { normalizeEsQuery, withTimeRange, type EsQuery, type TimeRange } from './kql.js'

/** ES proxy (§6.1) — Discover, Console, Indices, Health, histogram chart. */

interface Source {
  id: string
  type: string
  config: Config
}

function esClient(source: Source, secrets: Secrets) {
  const pool = getPool(source.id, source.type, source.config, secrets)
  if (pool.kind !== 'elasticsearch') throw errors.badRequest('wrong_source_type', 'Endpoint requires an elasticsearch source')
  return pool.client
}

export interface EsSearchRequest {
  index: string
  query?: unknown
  from?: number
  size?: number
  sort?: unknown
  timeRange?: TimeRange
  /** aggregation tree, passed through untouched (PLAN_12 D0) */
  aggs?: unknown
}

const MAX_SIZE = 10_000

/** Returns the raw ES response shape untouched — the frontend renders it as-is. */
export async function searchEs(source: Source, secrets: Secrets, req: EsSearchRequest): Promise<unknown> {
  const client = esClient(source, secrets)
  const query = withTimeRange(normalizeEsQuery(req.query), req.timeRange)
  return client.search({
    index: req.index,
    from: req.from,
    size: Math.min(req.size ?? 100, MAX_SIZE),
    ...(req.sort !== undefined ? { sort: req.sort as never } : {}),
    // PLAN_12 D0 — the analytics planner compiles group-bys to aggregations and
    // reads them back from the same response Discover already uses.
    ...(req.aggs !== undefined ? { aggregations: req.aggs as never } : {}),
    query: query as never,
  })
}

// --- console (Dev Tools passthrough) ---------------------------------------

export interface ConsoleRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  path: string
  body?: Record<string, unknown>
}

const ALLOWED_APIS = new Set(['_search', '_count', '_mapping', '_aggs'])
const ADMIN_APIS = ['_delete_by_query', '_security', '_snapshot', '_slm']

/**
 * §6.1 console policy: allowlisted read/search APIs for Editor+; everything
 * else — destructive APIs, index deletion, security/snapshots, unknown paths —
 * requires Admin (and is audit-logged by the route).
 */
export function consoleRequiresAdmin(method: string, path: string): boolean {
  const segments = path.split('?')[0]!.split('/').filter(Boolean)
  const apiSegments = segments.map((s) => s.toLowerCase())
  if (apiSegments.some((s) => ADMIN_APIS.includes(s))) return true
  if (method === 'DELETE') return true // index deletion + destructive APIs
  if (apiSegments.some((s) => ALLOWED_APIS.has(s))) return false
  if (apiSegments[0] === '_cat') return false
  if (apiSegments[0] === '_cluster' && apiSegments[1] === 'health') return false
  return true
}

/** Passthrough returning `{ status, body }` even when ES answers with an error. */
export async function consoleEs(
  source: Source,
  secrets: Secrets,
  req: ConsoleRequest,
): Promise<{ status: number; body: unknown }> {
  const client = esClient(source, secrets)
  const raw = req.path.startsWith('/') ? req.path : `/${req.path}`
  const [path, querystring] = raw.split('?', 2) as [string, string | undefined]
  try {
    const res = await client.transport.request(
      { method: req.method, path, querystring, body: req.body },
      { meta: true },
    )
    return { status: res.statusCode ?? 200, body: res.body }
  } catch (err) {
    const es = err as { meta?: { statusCode?: number; body?: unknown }; message?: string }
    if (es.meta) return { status: es.meta.statusCode ?? 500, body: es.meta.body ?? { error: es.message } }
    throw err
  }
}

// --- fields (Discover field list) -------------------------------------------

/** Flat, dotted field names from the index mapping — powers the Discover sidebar. */
export async function fieldsEs(source: Source, secrets: Secrets, index: string): Promise<string[]> {
  const client = esClient(source, secrets)
  const res = await client.fieldCaps({ index, fields: '*' })
  return Object.keys(res.fields ?? {})
    .filter((f) => !f.startsWith('_'))
    .sort()
}

// --- index metadata (Dashboard cards) ---------------------------------------

export interface EsIndexMeta {
  shards: number | null
  refreshInterval: string
  fieldCount: number
  lifecyclePolicy: string | null
}

/** Shards, refresh interval and mapped-field count for the dashboard cards. */
export async function indexMetaEs(source: Source, secrets: Secrets, index: string): Promise<EsIndexMeta> {
  const client = esClient(source, secrets)
  const [settings, caps] = await Promise.all([
    client.indices.getSettings({ index }),
    client.fieldCaps({ index, fields: '*' }),
  ])
  // { <indexName>: { settings: { index: { number_of_shards, refresh_interval } } } }
  const first = Object.values(settings)[0] as
    | { settings?: { index?: Record<string, unknown> } }
    | undefined
  const idx = first?.settings?.index ?? {}
  const shards = idx.number_of_shards != null ? Number(idx.number_of_shards) : null
  // ES omits refresh_interval when it is the 1s default.
  const refreshInterval = idx.refresh_interval != null ? String(idx.refresh_interval) : '1s'
  const fieldCount = Object.keys(caps.fields ?? {}).filter((f) => !f.startsWith('_')).length
  // index.lifecycle.name — present only when an ILM policy is attached.
  const lifecycle = idx.lifecycle as { name?: unknown } | undefined
  const lifecyclePolicy = lifecycle?.name != null ? String(lifecycle.name) : null
  return { shards, refreshInterval, fieldCount, lifecyclePolicy }
}

// --- index settings editor ---------------------------------------------------

export interface EsIndexSettingsView {
  index: string
  /** `.ds-` backing indices are owned by a data stream template — edits there are per-index and get lost on rollover. */
  isDataStreamBacking: boolean
  aliases: string[]
  createdAt: string | null
  uuid: string | null
  /** static — changing it needs _split / _shrink / reindex, not a settings PUT */
  numberOfShards: number | null
  numberOfReplicas: number | null
  autoExpandReplicas: string | null
  refreshInterval: string
  lifecycleName: string | null
  lifecycleRolloverAlias: string | null
  maxResultWindow: number | null
  totalFieldsLimit: number | null
  totalShardsPerNode: number | null
  translogDurability: string | null
  translogSyncInterval: string | null
  defaultPipeline: string | null
  priority: number | null
  delayedTimeout: string | null
  searchSlowlogQueryWarn: string | null
  indexingSlowlogWarn: string | null
  blocksRead: boolean
  blocksWrite: boolean
  blocksReadOnly: boolean
  blocksMetadata: boolean
}

/**
 * Dynamic settings we let the UI write, keyed by the flat ES setting name.
 * The allowlist is the security boundary: anything static (shard count, codec,
 * analysis) is unrepresentable here, so a bad payload can't wedge an index —
 * ES would reject it anyway, but we'd rather answer 400 than proxy the attempt.
 */
const SETTING_KEYS = {
  numberOfReplicas: 'index.number_of_replicas',
  autoExpandReplicas: 'index.auto_expand_replicas',
  refreshInterval: 'index.refresh_interval',
  lifecycleName: 'index.lifecycle.name',
  lifecycleRolloverAlias: 'index.lifecycle.rollover_alias',
  maxResultWindow: 'index.max_result_window',
  totalFieldsLimit: 'index.mapping.total_fields.limit',
  totalShardsPerNode: 'index.routing.allocation.total_shards_per_node',
  translogDurability: 'index.translog.durability',
  translogSyncInterval: 'index.translog.sync_interval',
  defaultPipeline: 'index.default_pipeline',
  priority: 'index.priority',
  delayedTimeout: 'index.unassigned.node_left.delayed_timeout',
  searchSlowlogQueryWarn: 'index.search.slowlog.threshold.query.warn',
  indexingSlowlogWarn: 'index.indexing.slowlog.threshold.index.warn',
  blocksRead: 'index.blocks.read',
  blocksWrite: 'index.blocks.write',
  blocksReadOnly: 'index.blocks.read_only',
  blocksMetadata: 'index.blocks.metadata',
} as const

export type EsIndexSettingsUpdate = Partial<{
  numberOfReplicas: number
  autoExpandReplicas: string | null
  refreshInterval: string
  lifecycleName: string | null
  lifecycleRolloverAlias: string | null
  maxResultWindow: number
  totalFieldsLimit: number
  totalShardsPerNode: number | null
  translogDurability: 'request' | 'async'
  translogSyncInterval: string
  defaultPipeline: string | null
  priority: number | null
  delayedTimeout: string
  searchSlowlogQueryWarn: string | null
  indexingSlowlogWarn: string | null
  blocksRead: boolean
  blocksWrite: boolean
  blocksReadOnly: boolean
  blocksMetadata: boolean
}>

const DURATION = /^(-1|0|\d+(?:nanos|micros|ms|s|m|h|d))$/

function flatRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function str(v: unknown): string | null {
  return v === undefined || v === null || v === '' ? null : String(v)
}

function num(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function bool(v: unknown): boolean {
  return v === true || v === 'true'
}

/**
 * Every editable setting for one index (or every index behind a pattern), read
 * flat so the field names match exactly what a PUT would write back.
 */
export async function indexSettingsEs(
  source: Source,
  secrets: Secrets,
  index: string,
): Promise<EsIndexSettingsView[]> {
  const client = esClient(source, secrets)
  const [settings, aliases] = await Promise.all([
    client.indices.getSettings({ index, flat_settings: true, include_defaults: true }),
    client.indices.getAlias({ index }).catch(() => ({}) as Record<string, unknown>),
  ])
  return Object.entries(settings).map(([name, raw]) => {
    const entry = raw as { settings?: Record<string, unknown>; defaults?: Record<string, unknown> }
    // include_defaults splits explicit values from cluster defaults; explicit wins.
    const s = { ...flatRecord(entry.defaults), ...flatRecord(entry.settings) }
    const aliasEntry = flatRecord((flatRecord(aliases)[name] as { aliases?: unknown } | undefined)?.aliases)
    const created = num(s['index.creation_date'])
    return {
      index: name,
      isDataStreamBacking: name.startsWith('.ds-'),
      aliases: Object.keys(aliasEntry),
      createdAt: created ? new Date(created).toISOString() : null,
      uuid: str(s['index.uuid']),
      numberOfShards: num(s['index.number_of_shards']),
      numberOfReplicas: num(s[SETTING_KEYS.numberOfReplicas]),
      autoExpandReplicas: str(s[SETTING_KEYS.autoExpandReplicas]),
      refreshInterval: str(s[SETTING_KEYS.refreshInterval]) ?? '1s',
      lifecycleName: str(s[SETTING_KEYS.lifecycleName]),
      lifecycleRolloverAlias: str(s[SETTING_KEYS.lifecycleRolloverAlias]),
      maxResultWindow: num(s[SETTING_KEYS.maxResultWindow]) ?? 10_000,
      totalFieldsLimit: num(s[SETTING_KEYS.totalFieldsLimit]),
      totalShardsPerNode: num(s[SETTING_KEYS.totalShardsPerNode]),
      translogDurability: str(s[SETTING_KEYS.translogDurability]),
      translogSyncInterval: str(s[SETTING_KEYS.translogSyncInterval]),
      defaultPipeline: str(s[SETTING_KEYS.defaultPipeline]),
      priority: num(s[SETTING_KEYS.priority]),
      delayedTimeout: str(s[SETTING_KEYS.delayedTimeout]),
      searchSlowlogQueryWarn: str(s[SETTING_KEYS.searchSlowlogQueryWarn]),
      indexingSlowlogWarn: str(s[SETTING_KEYS.indexingSlowlogWarn]),
      blocksRead: bool(s[SETTING_KEYS.blocksRead]),
      blocksWrite: bool(s[SETTING_KEYS.blocksWrite]),
      blocksReadOnly: bool(s[SETTING_KEYS.blocksReadOnly]),
      blocksMetadata: bool(s[SETTING_KEYS.blocksMetadata]),
    }
  })
}

function requireDuration(field: string, value: string): string {
  if (!DURATION.test(value)) {
    throw errors.badRequest('invalid_setting', `${field} must be an ES duration like "30s", "1m" or "-1"`)
  }
  return value
}

/** Translate the typed patch into the flat settings body ES expects. */
export function buildIndexSettingsBody(update: EsIndexSettingsUpdate): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  const set = (key: string, value: unknown) => {
    body[key] = value
  }

  if (update.numberOfReplicas !== undefined) set(SETTING_KEYS.numberOfReplicas, update.numberOfReplicas)
  if (update.autoExpandReplicas !== undefined) {
    // "false" turns it off; "0-1"/"0-all" are the only other legal shapes.
    const v = update.autoExpandReplicas
    if (v !== null && v !== 'false' && !/^\d+-(all|\d+)$/.test(v)) {
      throw errors.badRequest('invalid_setting', 'autoExpandReplicas must be "false", "0-1" or "0-all"')
    }
    set(SETTING_KEYS.autoExpandReplicas, v === null ? 'false' : v)
  }
  if (update.refreshInterval !== undefined) {
    set(SETTING_KEYS.refreshInterval, requireDuration('refreshInterval', update.refreshInterval))
  }
  if (update.lifecycleName !== undefined) set(SETTING_KEYS.lifecycleName, update.lifecycleName)
  if (update.lifecycleRolloverAlias !== undefined) {
    set(SETTING_KEYS.lifecycleRolloverAlias, update.lifecycleRolloverAlias)
  }
  if (update.maxResultWindow !== undefined) set(SETTING_KEYS.maxResultWindow, update.maxResultWindow)
  if (update.totalFieldsLimit !== undefined) set(SETTING_KEYS.totalFieldsLimit, update.totalFieldsLimit)
  if (update.totalShardsPerNode !== undefined) {
    set(SETTING_KEYS.totalShardsPerNode, update.totalShardsPerNode ?? -1)
  }
  if (update.translogDurability !== undefined) set(SETTING_KEYS.translogDurability, update.translogDurability)
  if (update.translogSyncInterval !== undefined) {
    set(SETTING_KEYS.translogSyncInterval, requireDuration('translogSyncInterval', update.translogSyncInterval))
  }
  if (update.defaultPipeline !== undefined) set(SETTING_KEYS.defaultPipeline, update.defaultPipeline)
  if (update.priority !== undefined) set(SETTING_KEYS.priority, update.priority)
  if (update.delayedTimeout !== undefined) {
    set(SETTING_KEYS.delayedTimeout, requireDuration('delayedTimeout', update.delayedTimeout))
  }
  if (update.searchSlowlogQueryWarn !== undefined) {
    const v = update.searchSlowlogQueryWarn
    set(SETTING_KEYS.searchSlowlogQueryWarn, v === null ? null : requireDuration('searchSlowlogQueryWarn', v))
  }
  if (update.indexingSlowlogWarn !== undefined) {
    const v = update.indexingSlowlogWarn
    set(SETTING_KEYS.indexingSlowlogWarn, v === null ? null : requireDuration('indexingSlowlogWarn', v))
  }
  if (update.blocksRead !== undefined) set(SETTING_KEYS.blocksRead, update.blocksRead)
  if (update.blocksWrite !== undefined) set(SETTING_KEYS.blocksWrite, update.blocksWrite)
  if (update.blocksReadOnly !== undefined) set(SETTING_KEYS.blocksReadOnly, update.blocksReadOnly)
  if (update.blocksMetadata !== undefined) set(SETTING_KEYS.blocksMetadata, update.blocksMetadata)

  if (Object.keys(body).length === 0) {
    throw errors.badRequest('empty_update', 'No settings to apply')
  }
  return body
}

export async function updateIndexSettingsEs(
  source: Source,
  secrets: Secrets,
  index: string,
  update: EsIndexSettingsUpdate,
): Promise<{ acknowledged: boolean; applied: Record<string, unknown> }> {
  const client = esClient(source, secrets)
  const applied = buildIndexSettingsBody(update)
  const res = await client.indices.putSettings({ index, settings: applied as never })
  return { acknowledged: res.acknowledged !== false, applied }
}

// --- ILM policies (lifecycle dropdown) ---------------------------------------

export interface EsIlmPolicy {
  name: string
  phases: string[]
  modifiedAt: string | null
}

/** Empty list rather than an error on clusters without ILM (OpenSearch, serverless). */
export async function ilmPoliciesEs(source: Source, secrets: Secrets): Promise<EsIlmPolicy[]> {
  const client = esClient(source, secrets)
  try {
    const res = await client.ilm.getLifecycle()
    return Object.entries(res).map(([name, raw]) => {
      const entry = raw as unknown as { policy?: { phases?: Record<string, unknown> }; modified_date?: string }
      return {
        name,
        phases: Object.keys(entry.policy?.phases ?? {}),
        modifiedAt: entry.modified_date ?? null,
      }
    })
  } catch {
    return []
  }
}

// --- index actions ------------------------------------------------------------

export type EsIndexActionKind =
  | 'refresh'
  | 'flush'
  | 'clear_cache'
  | 'forcemerge'
  | 'open'
  | 'close'
  | 'rollover'
  | 'split'
  | 'shrink'

export interface EsIndexActionRequest {
  action: EsIndexActionKind
  index: string
  /** forcemerge */
  maxNumSegments?: number
  onlyExpungeDeletes?: boolean
  /** rollover */
  alias?: string
  /** split / shrink */
  target?: string
  shards?: number
}

/** Anything that takes an index offline or rewrites its shards is admin-only. */
const ADMIN_ACTIONS = new Set<EsIndexActionKind>(['forcemerge', 'open', 'close', 'rollover', 'split', 'shrink'])
/** Wildcards are fine for a refresh; not for an operation that names one index. */
const CONCRETE_ONLY = new Set<EsIndexActionKind>(['open', 'close', 'rollover', 'split', 'shrink'])

export function indexActionRequiresAdmin(action: EsIndexActionKind): boolean {
  return ADMIN_ACTIONS.has(action)
}

export async function indexActionEs(
  source: Source,
  secrets: Secrets,
  req: EsIndexActionRequest,
): Promise<{ action: EsIndexActionKind; result: unknown }> {
  const client = esClient(source, secrets)
  const index = req.index.trim()
  if (!index) throw errors.badRequest('invalid_index', 'Index is required')
  if (CONCRETE_ONLY.has(req.action) && /[*,]/.test(index)) {
    throw errors.badRequest('invalid_index', `${req.action} needs a single concrete index, not a pattern`)
  }

  switch (req.action) {
    case 'refresh':
      return { action: req.action, result: await client.indices.refresh({ index }) }
    case 'flush':
      return { action: req.action, result: await client.indices.flush({ index }) }
    case 'clear_cache':
      return { action: req.action, result: await client.indices.clearCache({ index }) }
    case 'forcemerge':
      return {
        action: req.action,
        result: await client.indices.forcemerge({
          index,
          max_num_segments: req.maxNumSegments ?? 1,
          ...(req.onlyExpungeDeletes ? { only_expunge_deletes: true } : {}),
        }),
      }
    case 'open':
      return { action: req.action, result: await client.indices.open({ index }) }
    case 'close':
      return { action: req.action, result: await client.indices.close({ index }) }
    case 'rollover': {
      if (!req.alias) throw errors.badRequest('missing_alias', 'Rollover targets a write alias or data stream')
      return { action: req.action, result: await client.indices.rollover({ alias: req.alias }) }
    }
    case 'split':
    case 'shrink': {
      if (!req.target) throw errors.badRequest('missing_target', `${req.action} needs a target index name`)
      if (!req.shards || req.shards < 1) {
        throw errors.badRequest('invalid_shards', `${req.action} needs a positive target shard count`)
      }
      // Both require the source index to be write-blocked first; ES answers with
      // a clear 400 if it is not, and we let that message through untouched.
      const settings = { 'index.number_of_shards': req.shards, 'index.blocks.write': null }
      const result =
        req.action === 'split'
          ? await client.indices.split({ index, target: req.target, settings: settings as never })
          : await client.indices.shrink({ index, target: req.target, settings: settings as never })
      return { action: req.action, result }
    }
  }
}

// --- health -----------------------------------------------------------------

export interface EsHealth {
  status: string
  nodes: { total: number; master: number; data: number }
  activeShards: number
  relocating: number
  initializing: number
  unassigned: number
  diskUsedPct: number
  nodeStats: Array<{ id: string; name: string; cpu: number; ram: number; heap: number }>
}

export async function healthEs(source: Source, secrets: Secrets): Promise<EsHealth> {
  const client = esClient(source, secrets)
  const [health, stats] = await Promise.all([
    client.cluster.health(),
    client.nodes.stats({ metric: ['os', 'jvm', 'fs'] }),
  ])
  const nodes = Object.entries(stats.nodes ?? {})
  let diskTotal = 0
  let diskAvailable = 0
  let masters = 0
  const nodeStats = nodes.map(([id, n]) => {
    diskTotal += Number(n.fs?.total?.total_in_bytes ?? 0)
    diskAvailable += Number(n.fs?.total?.available_in_bytes ?? 0)
    if (n.roles?.some((r) => String(r).startsWith('master'))) masters++
    return {
      id,
      name: n.name ?? id,
      cpu: Number(n.os?.cpu?.percent ?? 0),
      ram: Number(n.os?.mem?.used_percent ?? 0),
      heap: Number(n.jvm?.mem?.heap_used_percent ?? 0),
    }
  })
  return {
    status: String(health.status).toLowerCase(),
    nodes: {
      total: health.number_of_nodes,
      master: masters,
      data: health.number_of_data_nodes,
    },
    activeShards: health.active_shards,
    relocating: health.relocating_shards,
    initializing: health.initializing_shards,
    unassigned: health.unassigned_shards,
    diskUsedPct: diskTotal > 0 ? Math.round(((diskTotal - diskAvailable) / diskTotal) * 1000) / 10 : 0,
    nodeStats,
  }
}

// --- search stats (Dashboard latency card) ----------------------------------

export interface EsSearchStats {
  queryTotal: number
  queryTimeMs: number
  avgQueryLatencyMs: number
  fetchTotal: number
  fetchTimeMs: number
  avgFetchLatencyMs: number
}

/**
 * Cluster-wide average search latency from node stats:
 *   avgQueryLatencyMs = Σ query_time_in_millis / Σ query_total
 * These counters are cumulative since node start, so this is a lifetime
 * average — not a windowed rate.
 */
export async function searchStatsEs(source: Source, secrets: Secrets): Promise<EsSearchStats> {
  const client = esClient(source, secrets)
  const stats = await client.nodes.stats({ metric: ['indices'], index_metric: ['search'] })
  let queryTotal = 0
  let queryTimeMs = 0
  let fetchTotal = 0
  let fetchTimeMs = 0
  for (const n of Object.values(stats.nodes ?? {})) {
    const search = (n as { indices?: { search?: Record<string, unknown> } }).indices?.search ?? {}
    queryTotal += Number(search.query_total ?? 0)
    queryTimeMs += Number(search.query_time_in_millis ?? 0)
    fetchTotal += Number(search.fetch_total ?? 0)
    fetchTimeMs += Number(search.fetch_time_in_millis ?? 0)
  }
  const round1 = (n: number) => Math.round(n * 10) / 10
  return {
    queryTotal,
    queryTimeMs,
    avgQueryLatencyMs: queryTotal > 0 ? round1(queryTimeMs / queryTotal) : 0,
    fetchTotal,
    fetchTimeMs,
    avgFetchLatencyMs: fetchTotal > 0 ? round1(fetchTimeMs / fetchTotal) : 0,
  }
}

// --- histogram (Discover chart) ----------------------------------------------

export interface HistogramRequest {
  index: string
  query?: unknown
  interval: string
  timeRange: TimeRange
}

export async function histogramEs(
  source: Source,
  secrets: Secrets,
  req: HistogramRequest,
): Promise<Array<{ time: string; count: number }>> {
  if (!/^\d+(ms|s|m|h|d)$/.test(req.interval)) {
    throw errors.badRequest('invalid_interval', `Invalid histogram interval "${req.interval}"`)
  }
  const client = esClient(source, secrets)
  const query = withTimeRange(normalizeEsQuery(req.query), req.timeRange) as never
  const res = await client.search({
    index: req.index,
    size: 0,
    query,
    aggregations: {
      histogram: {
        date_histogram: { field: req.timeRange.field, fixed_interval: req.interval, min_doc_count: 0 },
      },
    },
  })
  const buckets =
    (res.aggregations?.histogram as { buckets?: Array<{ key_as_string?: string; key: number; doc_count: number }> })
      ?.buckets ?? []
  return buckets.map((b) => ({ time: b.key_as_string ?? new Date(b.key).toISOString(), count: b.doc_count }))
}

export type { EsQuery }
