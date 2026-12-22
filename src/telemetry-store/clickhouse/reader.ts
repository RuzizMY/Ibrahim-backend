import { ClickHouseError, type ClickHouseSettings } from '@clickhouse/client'
import { config } from '../../config.js'
import { clickhouse, readBreaker, readerSettings } from '../../lib/clickhouse.js'
import { AppError, errors } from '../../lib/errors.js'
import { resolveRange } from '../time.js'
import type {
  AggregateQuery,
  AggregateResult,
  Bucket,
  Dimension,
  Field,
  Hit,
  Measure,
  MeasureValue,
  Row,
  Scope,
  SearchPage,
  SearchResult,
  Signal,
  Sort,
  TelemetryFilter,
  TelemetryReader,
  TraceGroup,
  ValueCount,
} from '../types.js'
import { DOC_COLUMNS, docFromRow, isMapField, isoOut, Params, physical, project, tableOf, TIME_COLUMN } from './fields.js'
import { andAll, compileScope, filtersSql, instant } from './sql.js'

/**
 * docs/CLICKHOUSE.md C4 — `TelemetryReader` on ClickHouse. Every primitive answers in the shape
 * the Elasticsearch reader answers in (`es/reader.ts`), so the routing in `routing.ts` can put
 * either behind `telemetryReader` and no caller — and no frontend type — can tell.
 *
 * Rules every statement follows (§4.6): the workspace predicate first (and `SQL_workspace_id`
 * for the row policy, so a compiler bug still cannot cross tenants), every value bound, and a
 * guarded read carries `max_execution_time` + `max_rows_to_read` with `break` overflow, which is
 * how a ceiling becomes `timedOut` / `partial` instead of an error.
 */

type R = Record<string, unknown>

// ---- running a statement -----------------------------------------------------------------------

interface Ran<T> {
  rows: T[]
  timedOut: boolean
  partial: boolean
}

interface Summary {
  read_rows?: string
  elapsed_ns?: string
}

const OUTPUT: ClickHouseSettings = {
  output_format_json_quote_64bit_integers: 0,
  output_format_json_quote_64bit_floats: 0,
  output_format_json_quote_denormals: 1,
  date_time_output_format: 'iso',
}

const TIMEOUT_CODES = new Set(['159', '160', '209'])

function translate(err: unknown): never {
  if (err instanceof AppError) throw err
  if (err instanceof ClickHouseError && TIMEOUT_CODES.has(String(err.code))) {
    throw new AppError('query_timeout', 'The telemetry store did not answer in time — narrow the range or the query', 504)
  }
  throw err
}

/** Exported for tests: the ONE path a reader statement takes to the server. */
export async function runSelect<T = R>(workspaceId: string, query: string, params: Params, guarded = false): Promise<Ran<T>> {
  const maxS = Math.max(1, Math.ceil(config.TELEMETRY_QUERY_TIMEOUT_MS / 1000))
  const settings = readerSettings(workspaceId, {
    ...OUTPUT,
    ...(guarded
      ? {
          max_execution_time: maxS,
          max_rows_to_read: String(config.TELEMETRY_QUERY_MAX_ROWS),
          // the summary header is only final when the server waits for the end of the query
          wait_end_of_query: 1,
        }
      : {}),
  } as ClickHouseSettings)
  try {
    return await readBreaker().exec(async () => {
      const rs = await clickhouse('reader').query({ query, query_params: params.values, format: 'JSONEachRow', clickhouse_settings: settings })
      const rows = await rs.json<T>()
      let timedOut = false
      let partial = false
      if (guarded) {
        const raw = rs.response_headers['x-clickhouse-summary']
        try {
          const s = JSON.parse(String(Array.isArray(raw) ? raw[0] : (raw ?? '{}'))) as Summary
          timedOut = Number(s.elapsed_ns ?? 0) >= maxS * 0.95e9
          partial = timedOut || Number(s.read_rows ?? 0) >= config.TELEMETRY_QUERY_MAX_ROWS
        } catch {
          // no summary: nothing to say about it
        }
      }
      return { rows, timedOut, partial }
    })
  } catch (err) {
    translate(err)
  }
}

const withWarnings = (warnings: string[]): { warnings?: string[] } => (warnings.length ? { warnings } : {})

const merge = (...rs: Array<{ timedOut: boolean; partial: boolean }>) => ({
  timedOut: rs.some((r) => r.timedOut),
  partial: rs.some((r) => r.partial),
})

// ---- durations ---------------------------------------------------------------------------------

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

/** an ES fixed interval / offset (`30s`, `5m`, `-1234ms`) → ms */
export function durationMs(v: string): number {
  const m = /^(-?\d+)(ms|s|m|h|d|w)$/.exec(v.trim())
  if (!m) throw errors.badRequest('invalid_interval', `"${v}" is not an interval like 30s, 5m or 1h`)
  return Number(m[1]) * UNIT_MS[m[2]!]!
}

const epochMs = (v: number | string): number => (typeof v === 'number' ? v : Date.parse(instant(v)))

/** ES `date_histogram`: key = floor((t − offset) / step) · step + offset, in epoch ms */
const bucketExpr = (stepMs: number, offsetMs: number): string =>
  `(intDiv(toUnixTimestamp64Milli(${TIME_COLUMN}) - ${offsetMs}, ${stepMs}) * ${stepMs} + ${offsetMs})`

const bucketOf = (t: number, stepMs: number, offsetMs: number): number => Math.floor((t - offsetMs) / stepMs) * stepMs + offsetMs

// ---- sorting -----------------------------------------------------------------------------------

/** ES refuses to sort by a map; so does this store, by dropping the key the way `sortClause` does */
function orderBy(signal: Signal, sorts: Sort[] | undefined, p: Params): string {
  const usable = (sorts ?? []).filter((s) => !isMapField(signal, s.field))
  if (usable.length === 0) return `${TIME_COLUMN} DESC, id DESC`
  return [...usable.map((s) => `${physical(signal, s.field, p).expr} ${s.direction === 'asc' ? 'ASC' : 'DESC'}`), 'id DESC'].join(', ')
}

const isDefaultSort = (sorts: Sort[] | undefined, signal: Signal): boolean => {
  const usable = (sorts ?? []).filter((s) => !isMapField(signal, s.field))
  return usable.length === 0 || (usable.length === 1 && usable[0]!.field === '@timestamp' && usable[0]!.direction === 'desc')
}

/** §4.1 — newest first without reading the whole range: these widths from `to`, then everything */
const WINDOWS_MS = [15 * 60_000, 3_600_000, 6 * 3_600_000, 24 * 3_600_000]

// ---- aggregate compilation ---------------------------------------------------------------------

interface CompiledMeasure {
  name: string
  /** SELECT expressions this measure needs, aliased `m<i>…` */
  select: string[]
  /** the SQL alias a terms `order` on this measure sorts by (ES's order path) */
  orderAlias: string
  read(row: R, count: number): MeasureValue
  empty: MeasureValue
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function compileMeasure(signal: Signal, name: string, m: Measure, i: number, p: Params): CompiledMeasure {
  const id = `m${i}`
  const where = 'where' in m && m.where?.length ? filtersSql(signal, m.where as TelemetryFilter[], p) : undefined
  const cond = (extra?: string): string => andAll([where, extra].filter((x): x is string => !!x))
  switch (m.fn) {
    case 'count':
      if (!where) return { name, select: [], orderAlias: '__c', read: (_r, c) => c, empty: 0 }
      return { name, select: [`countIf(${cond()}) AS ${id}`], orderAlias: id, read: (r) => Number(r[id] ?? 0), empty: 0 }
    case 'ratio':
      // ES orders a ratio by its filtered count (`m0>_count`), so the order alias is the count
      return {
        name,
        select: [`countIf(${cond()}) AS ${id}`],
        orderAlias: id,
        read: (r, c) => (c > 0 ? Number(r[id] ?? 0) / c : null),
        empty: null,
      }
    case 'sum':
    case 'avg':
    case 'min':
    case 'max': {
      const f = physical(signal, m.field, p)
      // sum of nothing is 0 in ES; avg/min/max of nothing is null
      const fn = m.fn === 'sum' ? 'sumIf' : `${m.fn}OrNullIf`
      return {
        name,
        select: [`${fn}(${f.numeric}, ${cond(`isNotNull(${f.numeric})`)}) AS ${id}`],
        orderAlias: id,
        read: (r) => finite(r[id]) ?? (m.fn === 'sum' ? 0 : null),
        empty: m.fn === 'sum' ? 0 : null,
      }
    }
    case 'uniq':
    case 'valueCount': {
      const f = physical(signal, m.field, p)
      const agg = m.fn === 'uniq' ? `uniqIf(${f.expr}, ${cond(f.present)})` : `countIf(${cond(f.present)})`
      return { name, select: [`${agg} AS ${id}`], orderAlias: id, read: (r) => Number(r[id] ?? 0), empty: 0 }
    }
    case 'percentile': {
      const f = physical(signal, m.field, p)
      const level = p.bind(Math.min(1, Math.max(0, m.p / 100)), 'Float64')
      return {
        name,
        select: [`quantileTDigestIf(${level})(${f.numeric}, ${cond(`isNotNull(${f.numeric})`)}) AS ${id}`],
        orderAlias: id,
        read: (r) => finite(r[id]),
        empty: null,
      }
    }
    case 'values': {
      const f = physical(signal, m.field, p)
      const size = Math.max(1, Math.min(10_000, Math.floor(m.size)))
      return {
        name,
        select: [`topKIf(${size})(toString(${f.expr}), ${cond(f.present)}) AS ${id}`],
        orderAlias: '__c',
        read: (r) => ((r[id] as unknown[]) ?? []).map(String),
        empty: [],
      }
    }
    case 'docs': {
      const size = Math.max(1, Math.min(100, Math.floor(m.size ?? 1)))
      const fields = m.fields.map((f) => physical(signal, f, p))
      // each projected field travels with its own presence, so an absent one is left out (ES `_source`)
      const tuple = `tuple(${fields.map((f) => `${f.present}, ${f.expr}`).join(', ')})`
      const sorts = m.sort?.length ? m.sort : [{ field: '@timestamp', direction: 'desc' as const }]
      const keys = sorts.map((s) => {
        const f = physical(signal, s.field, p)
        if (f.kind !== 'time' && f.kind !== 'number') {
          throw errors.badRequest('unsupported_sort', `a "docs" measure can only sort by a number or a time, not ${s.field}`)
        }
        const k = f.kind === 'time' ? `toUnixTimestamp64Nano(${f.expr})` : `ifNull(${f.numeric}, 0)`
        return s.direction === 'desc' ? `-${k}` : k
      })
      const select =
        size === 1
          ? `if(countIf(${cond()}) = 0, [], [argMinIf(${tuple}, tuple(${keys.join(', ')}), ${cond()})]) AS ${id}`
          : `arrayMap(x -> x.2, groupArraySortedIf(${size})(tuple(tuple(${keys.join(', ')}), ${tuple}), ${cond()})) AS ${id}`
      return {
        name,
        select: [select],
        orderAlias: '__c',
        read: (r) =>
          ((r[id] as unknown[][]) ?? []).map((t) => {
            const doc: R = {}
            m.fields.forEach((name, j) => {
              const present = t[j * 2]
              if (present === true || present === 1) doc[name] = fields[j]!.kind === 'time' ? isoOut(t[j * 2 + 1]) : t[j * 2 + 1]
            })
            return doc
          }),
        empty: [],
      }
    }
  }
}

const readValues = (row: R, count: number, measures: CompiledMeasure[]): Record<string, MeasureValue> =>
  Object.fromEntries(measures.map((m) => [m.name, m.read(row, count)]))

const emptyValues = (measures: CompiledMeasure[]): Record<string, MeasureValue> =>
  Object.fromEntries(measures.map((m) => [m.name, m.empty]))

interface CompiledDim {
  dim: Dimension
  alias: string
  /** the key expression */
  key: string
  /** extra WHERE: a terms level drops documents without the field unless `missing` names a bucket */
  where?: string
  stepMs?: number
  offsetMs?: number
}

function compileDim(signal: Signal, d: Dimension, i: number, p: Params): CompiledDim {
  const alias = `d${i}`
  if (d.kind === 'time') {
    const stepMs = durationMs(d.every)
    const offsetMs = d.offset ? durationMs(d.offset) : 0
    return { dim: d, alias, key: bucketExpr(stepMs, offsetMs), stepMs, offsetMs }
  }
  const f = physical(signal, d.field, p)
  if (d.missing !== undefined) return { dim: d, alias, key: `if(${f.present}, toString(${f.expr}), ${p.bind(d.missing, 'String')})` }
  return { dim: d, alias, key: `toString(${f.expr})`, where: f.present }
}

/** the buckets a time level must show: `bounds` (ES extended_bounds) or the span of what exists */
function fillKeys(d: CompiledDim, seen: number[]): number[] {
  const t = d.dim as Extract<Dimension, { kind: 'time' }>
  const minCount = t.minCount ?? (t.bounds ? 0 : 1)
  if (minCount > 0) return []
  const step = d.stepMs!
  const off = d.offsetMs!
  const lows = [...seen]
  const highs = [...seen]
  if (t.bounds) {
    lows.push(bucketOf(epochMs(t.bounds.min), step, off))
    highs.push(bucketOf(epochMs(t.bounds.max), step, off))
  }
  if (!lows.length) return []
  const lo = Math.min(...lows)
  const hi = Math.max(...highs)
  const out: number[] = []
  // a pathological bounds/interval pair must not allocate the heap away
  for (let k = lo; k <= hi && out.length < 100_000; k += step) out.push(k)
  return out
}

function rowKey(dims: CompiledDim[], r: R): Omit<Row, 'count' | 'values'> {
  const out: Omit<Row, 'count' | 'values'> = { key: {} }
  for (const d of dims) {
    if (d.dim.kind === 'time') {
      const k = Number(r[d.alias])
      out.bucket = k
      out.bucketAsString = new Date(k).toISOString()
    } else {
      out.key[d.dim.field] = String(r[d.alias])
    }
  }
  return out
}

function compareRows(a: { count: number; values: R; keyv: string }, b: typeof a, order: { by: string; direction: 'asc' | 'desc' } | undefined): number {
  const dir = order?.direction === 'asc' ? 1 : -1
  if (!order || order.by === 'count') return a.count !== b.count ? (a.count - b.count) * dir : a.keyv < b.keyv ? -1 : a.keyv > b.keyv ? 1 : 0
  if (order.by === 'key') return (a.keyv < b.keyv ? -1 : a.keyv > b.keyv ? 1 : 0) * (order.direction === 'asc' ? 1 : -1)
  const av = Number(a.values[order.by] ?? 0)
  const bv = Number(b.values[order.by] ?? 0)
  return av !== bv ? (av - bv) * dir : a.keyv < b.keyv ? -1 : 1
}

/**
 * Nested levels (ES nests aggregations; SQL groups once): group by every level in SQL, then apply
 * each level's size, order and fill here, outermost first. A parent's count is the sum of its
 * leaves' counts — exact, because the leaves partition it.
 */
function nest(dims: CompiledDim[], measures: CompiledMeasure[], flat: R[], presorted = false): Row[] {
  const out: Row[] = []
  const walk = (level: number, rows: R[], acc: Omit<Row, 'count' | 'values'>): void => {
    const d = dims[level]!
    const groups = new Map<string, R[]>()
    for (const r of rows) {
      const k = String(r[d.alias])
      const g = groups.get(k)
      if (g) g.push(r)
      else groups.set(k, [r])
    }
    const last = level === dims.length - 1
    let entries = [...groups.entries()].map(([keyv, rs]) => {
      const count = rs.reduce((n, r) => n + Number(r.__c ?? 0), 0)
      return { keyv, rs, count, values: last ? readValues(rs[0]!, count, measures) : {} }
    })
    if (d.dim.kind === 'time') {
      for (const k of fillKeys(d, entries.map((e) => Number(e.keyv)))) {
        if (!groups.has(String(k))) entries.push({ keyv: String(k), rs: [], count: 0, values: last ? emptyValues(measures) : {} })
      }
      entries.sort((a, b) => Number(a.keyv) - Number(b.keyv))
      const minCount = d.dim.minCount ?? (d.dim.bounds ? 0 : 1)
      entries = entries.filter((e) => e.count >= minCount)
    } else {
      entries = entries.filter((e) => e.count >= (d.dim.kind === 'terms' ? (d.dim.minCount ?? 1) : 1))
      // a single terms level was ordered and cut by the database (incl. ES's order-by-filtered-count)
      if (!presorted) entries.sort((a, b) => compareRows(a, b, d.dim.kind === 'terms' ? d.dim.order : undefined))
      entries = entries.slice(0, d.dim.size)
    }
    for (const e of entries) {
      const next = rowKey([d], { [d.alias]: e.keyv })
      const key = { ...acc, ...next, key: { ...acc.key, ...next.key } }
      if (last) out.push({ ...key, count: e.count, values: e.values })
      else walk(level + 1, e.rs, key)
    }
  }
  walk(0, flat, { key: {} })
  return out
}

// ---- the reader --------------------------------------------------------------------------------

const FROM = (signal: Signal) => tableOf(signal)

export const clickhouseReader: TelemetryReader = {
  async search(s: Scope, page: SearchPage): Promise<SearchResult> {
    const started = Date.now()
    const scope = resolveRange(s)
    const limit = Math.max(0, page.limit)
    const offset = Math.max(0, page.offset ?? 0)
    const want = limit + offset

    const countQuery = (): Promise<Ran<{ n: number }>> => {
      const c = compileScope(scope)
      const cap = page.countLimit === true ? null : (page.countLimit ?? 10_000)
      // "10,000+": a precise count past the cap is a full scan nobody reads (§4.6)
      const q =
        cap === null
          ? `SELECT count() AS n FROM ${FROM(s.signal)} WHERE ${c.where}`
          : `SELECT least(count(), ${Math.floor(cap)}) AS n FROM (SELECT 1 FROM ${FROM(s.signal)} WHERE ${c.where} LIMIT ${Math.floor(cap)})`
      return runSelect<{ n: number }>(s.workspaceId, q, c.params, page.guarded)
    }

    const pageQuery = (fromIso: string | undefined): Promise<Ran<R>> => {
      const c = compileScope(fromIso ? { ...scope, from: fromIso } : scope)
      const q = `SELECT ${DOC_COLUMNS[s.signal]} FROM ${FROM(s.signal)} WHERE ${c.where} ORDER BY ${orderBy(s.signal, page.sorts, c.params)} LIMIT ${want}`
      return runSelect<R>(s.workspaceId, q, c.params, page.guarded)
    }

    const warnings = compileScope(scope).warnings
    const total = countQuery()
    let ran: Ran<R> = { rows: [], timedOut: false, partial: false }
    if (want > 0) {
      const toMs = scope.to ? Date.parse(instant(scope.to)) : Date.now()
      const fromMs = scope.from ? Date.parse(instant(scope.from)) : null
      const widen = isDefaultSort(page.sorts, s.signal) && Number.isFinite(toMs)
      const steps = widen ? WINDOWS_MS.filter((w) => fromMs === null || toMs - w > fromMs) : []
      for (const w of steps) {
        ran = await pageQuery(new Date(toMs - w).toISOString())
        if (ran.rows.length >= want || ran.timedOut) break
      }
      if (ran.rows.length < want && !ran.timedOut) ran = await pageQuery(undefined)
    }
    const counted = await total
    const items: Hit[] = ran.rows.slice(offset).map((r) => {
      const doc = docFromRow(s.signal, r)
      const { id, ...source } = doc
      return { id: String(id), source: page.fields ? project(source, page.fields) : source }
    })
    return {
      items,
      total: Number(counted.rows[0]?.n ?? 0),
      took: Date.now() - started,
      ...merge(ran, counted),
      ...withWarnings(warnings),
    }
  },

  async histogram(s: Scope, opts: { interval: string }) {
    const scope = resolveRange(s)
    const res = await this.aggregate(scope, {
      by: [
        {
          kind: 'time',
          every: opts.interval,
          minCount: 0,
          ...(scope.from && scope.to ? { bounds: { min: scope.from, max: scope.to } } : {}),
        },
      ],
      measures: {},
      guarded: true,
    })
    const items: Bucket[] = res.rows.map((r) => ({ key: r.bucket!, key_as_string: r.bucketAsString, doc_count: r.count }))
    return { items, timedOut: res.timedOut, partial: res.partial, ...withWarnings(res.warnings ?? []) }
  },

  async topValues(s: Scope, fields: readonly Field[], size: number | Record<Field, number>, opts = {}) {
    const scope = resolveRange(s)
    const warnings = compileScope(scope).warnings
    const results = await Promise.all(
      fields.map(async (field) => {
        const c = compileScope(scope)
        const f = physical(s.signal, field, c.params)
        const n = Math.max(1, Math.floor(typeof size === 'number' ? size : (size[field] ?? 10)))
        const key = opts.missing !== undefined ? `if(${f.present}, toString(${f.expr}), ${c.params.bind(opts.missing, 'String')})` : `toString(${f.expr})`
        const where = opts.missing !== undefined ? c.where : andAll([c.where, f.present])
        const q = `SELECT ${key} AS v, count() AS c FROM ${FROM(s.signal)} WHERE ${where} GROUP BY v ORDER BY c DESC, v ASC LIMIT ${n}`
        return [field, await runSelect<{ v: string; c: number }>(s.workspaceId, q, c.params, opts.guarded)] as const
      }),
    )
    const items: Record<string, ValueCount[]> = {}
    for (const [field, ran] of results) items[field] = ran.rows.map((r) => ({ value: String(r.v), count: Number(r.c) }))
    return { items, ...merge(...results.map(([, r]) => r)), ...withWarnings(warnings) }
  },

  async aggregate(s: Scope, q: AggregateQuery): Promise<AggregateResult> {
    const c = compileScope(s)
    const p = c.params
    const measures = Object.entries(q.measures).map(([name, m], i) => compileMeasure(s.signal, name, m, i, p))
    const dims = (q.by ?? []).map((d, i) => compileDim(s.signal, d, i, p))
    const selects = [...dims.map((d) => `${d.key} AS ${d.alias}`), 'count() AS __c', ...measures.flatMap((m) => m.select)]
    const where = andAll([c.where, ...dims.flatMap((d) => (d.where ? [d.where] : []))])

    if (dims.length === 0) {
      const ran = await runSelect<R>(s.workspaceId, `SELECT ${selects.join(', ')} FROM ${FROM(s.signal)} WHERE ${where}`, p, q.guarded)
      const row = ran.rows[0] ?? {}
      const raw = Number(row.__c ?? 0)
      const count = q.countLimit !== undefined ? Math.min(raw, q.countLimit) : raw
      return { rows: [{ key: {}, count, values: readValues(row, raw, measures) }], ...merge(ran), ...withWarnings(c.warnings) }
    }

    const group = `GROUP BY ${dims.map((d) => d.alias).join(', ')}`
    let sql = `SELECT ${selects.join(', ')} FROM ${FROM(s.signal)} WHERE ${where} ${group}`
    if (dims.length === 1 && dims[0]!.dim.kind === 'terms') {
      // one terms level: size, order and min count belong to the database
      const d = dims[0]!.dim as Extract<Dimension, { kind: 'terms' }>
      const dir = d.order?.direction === 'asc' ? 'ASC' : 'DESC'
      const by =
        !d.order || d.order.by === 'count'
          ? `__c ${dir}, d0 ASC`
          : d.order.by === 'key'
            ? `d0 ${d.order.direction === 'asc' ? 'ASC' : 'DESC'}`
            : `${measures.find((m) => m.name === d.order!.by)?.orderAlias ?? '__c'} ${dir}, d0 ASC`
      sql += ` HAVING __c >= ${Math.max(1, d.minCount ?? 1)} ORDER BY ${by} LIMIT ${Math.max(1, Math.floor(d.size))}`
    } else if (dims.every((d) => d.dim.kind === 'time')) {
      sql += ` ORDER BY ${dims.map((d) => d.alias).join(', ')}`
    } else {
      // nested with a terms level: every group comes back; bound it the way ES bounds buckets
      sql += ` LIMIT 65536`
    }
    const ran = await runSelect<R>(s.workspaceId, sql, p, q.guarded)
    const presorted = dims.length === 1 && dims[0]!.dim.kind === 'terms'
    return { rows: nest(dims, measures, ran.rows, presorted), ...merge(ran), ...withWarnings(c.warnings) }
  },

  async sampledKeys(s: Scope, field: Field): Promise<string[]> {
    const map = field === 'payload' ? 'JSONExtractKeys(payload)' : `mapKeys(${field === 'labels' ? 'labels' : 'attributes'})`
    const allowed = (s.signal === 'events' && field === 'payload') || (s.signal === 'metrics' && field === 'labels') || ((s.signal === 'logs' || s.signal === 'traces') && field === 'attributes')
    if (!allowed) return []
    const keys = new Set<string>()
    // the 50 newest documents, like the ES reader — looked for in a widening window, not the whole store
    for (const hours of [1, 24, 24 * 7]) {
      try {
        const c = compileScope({ ...s, q: undefined, from: new Date(Date.now() - hours * 3_600_000).toISOString(), to: undefined })
        const ran = await runSelect<{ k: string[] }>(
          s.workspaceId,
          `SELECT ${map} AS k FROM ${FROM(s.signal)} WHERE ${c.where} ORDER BY ${TIME_COLUMN} DESC LIMIT 50`,
          c.params,
          true,
        )
        for (const r of ran.rows) for (const k of r.k ?? []) keys.add(`${field}.${k}`)
        if (ran.rows.length >= 50) break
      } catch {
        break
      }
    }
    return [...keys].sort()
  },

  async byId(signal: Signal, workspaceId: string, id: string): Promise<Hit | null> {
    const p = new Params()
    const q = `SELECT ${DOC_COLUMNS[signal]} FROM ${FROM(signal)} WHERE workspace_id = ${p.bind(workspaceId, 'String')} AND id = toUUIDOrNull(${p.bind(id, 'String')}) LIMIT 1`
    const ran = await runSelect<R>(workspaceId, q, p, true)
    const row = ran.rows[0]
    if (!row) return null
    const { id: docId, ...source } = docFromRow(signal, row)
    return { id: String(docId ?? id), source }
  },

  /** §4.2 — the trace's [start, finish] window from `trace_index`, then its spans inside it */
  async trace(workspaceId: string, traceId: string, limit: number) {
    const p = new Params()
    const ws = p.bind(workspaceId, 'String')
    const t = p.bind(traceId, 'String')
    const win = await runSelect<{ s: string | null; f: string | null }>(
      workspaceId,
      `SELECT min(start) AS s, max(finish) AS f FROM trace_index WHERE workspace_id = ${ws} AND trace_id = ${t} HAVING count() > 0`,
      p,
      true,
    )
    const w = win.rows[0]
    if (!w?.s) return { spans: [], total: 0 }
    const q = new Params()
    const where = `workspace_id = ${q.bind(workspaceId, 'String')} AND trace_id = ${q.bind(traceId, 'String')} AND ${TIME_COLUMN} BETWEEN parseDateTime64BestEffort(${q.bind(String(w.s), 'String')}, 9, 'UTC') AND parseDateTime64BestEffort(${q.bind(String(w.f), 'String')}, 9, 'UTC')`
    const [spans, total] = await Promise.all([
      runSelect<R>(workspaceId, `SELECT ${DOC_COLUMNS.traces} FROM spans WHERE ${where} ORDER BY start_time ASC, id ASC LIMIT ${Math.max(0, Math.floor(limit))}`, q, true),
      runSelect<{ n: number }>(workspaceId, `SELECT count() AS n FROM spans WHERE ${where}`, q, true),
    ])
    return {
      spans: spans.rows.map((r) => {
        const { id: _id, ...doc } = docFromRow('traces', r)
        return doc
      }),
      total: Number(total.rows[0]?.n ?? spans.rows.length),
    }
  },

  async traceGroups(s: Scope, limit: number) {
    const scope: Scope = { ...s, signal: 'traces' }
    const c = compileScope(scope)
    const n = Math.max(1, Math.floor(limit))
    const groups = `SELECT trace_id, count() AS c, min(start_time) AS s, max(end_time) AS e, countIf(status = 'error') AS errs,
        topKIf(10)(service_name, service_name != '') AS svcs,
        argMin(tuple(service_name, name, start_time), tuple(parent_span_id != '', parent_span_id, start_time)) AS root
      FROM spans WHERE ${c.where} AND trace_id != '' GROUP BY trace_id ORDER BY s DESC LIMIT ${n}`
    const distinct = `SELECT uniq(trace_id) AS n FROM spans WHERE ${c.where} AND trace_id != ''`
    const [g, d] = await Promise.all([
      runSelect<{ trace_id: string; c: number; s: string; e: string; errs: number; svcs: string[]; root: [string, string, string] }>(s.workspaceId, groups, c.params, true),
      runSelect<{ n: number }>(s.workspaceId, distinct, c.params, true),
    ])
    const items: TraceGroup[] = g.rows.map((r) => {
      const root: R = {}
      if (r.root) {
        if (r.root[0]) root['service.name'] = r.root[0]
        root.name = r.root[1]
        root.startTime = isoOut(r.root[2])
      }
      return {
        traceId: r.trace_id,
        spanCount: Number(r.c),
        start: isoOut(r.s),
        end: isoOut(r.e),
        errorCount: Number(r.errs),
        services: r.svcs ?? [],
        root: r.root ? root : null,
      }
    })
    return { items, distinct: Number(d.rows[0]?.n ?? items.length), ...merge(g, d), ...withWarnings(c.warnings) }
  },

  async arrival(s: Scope): Promise<boolean> {
    const c = compileScope(s)
    const ran = await runSelect(s.workspaceId, `SELECT 1 AS x FROM ${FROM(s.signal)} WHERE ${c.where} LIMIT 1`, c.params, true)
    return ran.rows.length > 0
  },
}
