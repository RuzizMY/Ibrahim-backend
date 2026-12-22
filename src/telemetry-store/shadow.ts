import { pino } from 'pino'
import { config } from '../config.js'
import type {
  AggregateQuery,
  AggregateResult,
  Bucket,
  Hit,
  MeasureValue,
  Measure,
  Scope,
  SearchPage,
  SearchResult,
  Signal,
  TelemetryReader,
  TelemetryWriter,
  TraceGroup,
  ValueCount,
} from './types.js'

const log = pino({ name: 'telemetry-store-shadow', level: config.LOG_LEVEL })

/**
 * docs/CLICKHOUSE.md §7.2 — shadow reads. The Elasticsearch answer is what the caller gets; on a
 * sampled share of calls the SAME primitive also runs on ClickHouse, AFTER the ES answer is
 * returned (it never delays a response and its failure never reaches the caller), and the two
 * are compared under the tolerances below. Each comparison is a
 * `telemetry.store.shadow{signal, primitive, outcome}` metric point; a mismatch also logs a
 * sampled diff, which is what explains a mismatch class before cutover.
 */

export type ShadowOutcome = 'match' | 'mismatch' | 'ch_error' | 'skipped'
export type Primitive = 'search' | 'histogram' | 'topValues' | 'aggregate' | 'byId' | 'trace' | 'traceGroups' | 'arrival' | 'sampledKeys'

export interface Verdict {
  equal: boolean
  /** why not, in one line — the diff that is logged */
  diff?: string
}

// ---- tolerances --------------------------------------------------------------------------------

/** within `rel` of the larger, or within `abs` — the ±2 for a bucket landing either side of lag */
export const close = (a: number, b: number, rel: number, abs = 0): boolean => Math.abs(a - b) <= Math.max(abs, rel * Math.max(Math.abs(a), Math.abs(b)))

const COUNT_REL = 0.005
const COUNT_ABS = 2

/** §7.2's per-function tolerance: TDigest on both sides with different compression; HLL vs HLL */
const relFor = (m: Measure | undefined): number => (m?.fn === 'percentile' ? 0.05 : m?.fn === 'uniq' ? 0.03 : COUNT_REL)

const ok: Verdict = { equal: true }
const no = (diff: string): Verdict => ({ equal: false, diff })

function measureEqual(name: string, m: Measure | undefined, a: MeasureValue, b: MeasureValue): Verdict {
  if (a === null || b === null) {
    // "no answer" on one side and 0 on the other is the same thing for a sum over nothing
    if ((a === null && (b === null || b === 0)) || (b === null && a === 0)) return ok
    return no(`${name}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`)
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return close(a, b, relFor(m), m?.fn === 'count' || m?.fn === 'valueCount' ? COUNT_ABS : 0) ? ok : no(`${name}: ${a} vs ${b}`)
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (m?.fn === 'values') {
      const sa = [...(a as string[])].sort().join('|')
      const sb = [...(b as string[])].sort().join('|')
      return sa === sb ? ok : no(`${name}: [${sa}] vs [${sb}]`)
    }
    return JSON.stringify(a) === JSON.stringify(b) ? ok : no(`${name}: docs differ`)
  }
  return a === b ? ok : no(`${name}: ${String(a)} vs ${String(b)}`)
}

export function compareSearch(es: SearchResult, ch: SearchResult, page: SearchPage): Verdict {
  const timeSorted = !page.sorts?.length || (page.sorts.length === 1 && page.sorts[0]!.field === '@timestamp')
  if (timeSorted) {
    const a = new Set(es.items.map((h) => h.id))
    const b = new Set(ch.items.map((h) => h.id))
    const missing = [...a].filter((id) => !b.has(id))
    const extra = [...b].filter((id) => !a.has(id))
    if (missing.length || extra.length) return no(`page ids: ${missing.length} only in es, ${extra.length} only in clickhouse`)
  }
  return close(es.total, ch.total, COUNT_REL, COUNT_ABS) ? ok : no(`total: ${es.total} vs ${ch.total}`)
}

export function compareBuckets(es: Bucket[], ch: Bucket[]): Verdict {
  const b = new Map(ch.map((x) => [x.key, x.doc_count]))
  if (es.length !== ch.length) return no(`bucket count: ${es.length} vs ${ch.length}`)
  for (const x of es) {
    const other = b.get(x.key)
    if (other === undefined) return no(`bucket ${x.key} only in es`)
    if (!close(x.doc_count, other, COUNT_REL, COUNT_ABS)) return no(`bucket ${x.key}: ${x.doc_count} vs ${other}`)
  }
  return ok
}

export function compareTopValues(es: Record<string, ValueCount[]>, ch: Record<string, ValueCount[]>): Verdict {
  for (const [field, a] of Object.entries(es)) {
    const b = ch[field] ?? []
    // §7.2: the top k ≤ 10 in the same order; past that, ties in a long tail are noise
    const k = Math.min(10, a.length)
    for (let i = 0; i < k; i++) {
      if (b[i]?.value !== a[i]!.value) return no(`${field}[${i}]: ${a[i]!.value} vs ${b[i]?.value ?? '∅'}`)
      if (!close(a[i]!.count, b[i]!.count, COUNT_REL, COUNT_ABS)) return no(`${field}=${a[i]!.value}: ${a[i]!.count} vs ${b[i]!.count}`)
    }
  }
  return ok
}

export function compareAggregate(es: AggregateResult, ch: AggregateResult, q: AggregateQuery): Verdict {
  const keyOf = (r: AggregateResult['rows'][number]) => JSON.stringify([r.key, r.bucket ?? null])
  const b = new Map(ch.rows.map((r) => [keyOf(r), r]))
  if (es.rows.length !== ch.rows.length) return no(`rows: ${es.rows.length} vs ${ch.rows.length}`)
  for (const r of es.rows) {
    const other = b.get(keyOf(r))
    if (!other) return no(`row ${keyOf(r)} only in es`)
    if (!close(r.count, other.count, COUNT_REL, COUNT_ABS)) return no(`row ${keyOf(r)} count: ${r.count} vs ${other.count}`)
    for (const [name, v] of Object.entries(r.values)) {
      const verdict = measureEqual(name, q.measures[name], v, other.values[name] ?? null)
      if (!verdict.equal) return no(`row ${keyOf(r)} ${verdict.diff}`)
    }
  }
  return ok
}

const spanKey = (s: Record<string, unknown>) => `${String(s.span_id ?? '')}`

export function compareSpans(es: Array<Record<string, unknown>>, ch: Array<Record<string, unknown>>): Verdict {
  const a = es.map(spanKey).sort().join(',')
  const b = ch.map(spanKey).sort().join(',')
  return a === b ? ok : no(`span sets differ (${es.length} vs ${ch.length})`)
}

export function compareTraceGroups(es: { items: TraceGroup[] }, ch: { items: TraceGroup[] }): Verdict {
  const a = es.items.map((t) => t.traceId)
  const b = new Map(ch.items.map((t) => [t.traceId, t]))
  for (const t of es.items) {
    const o = b.get(t.traceId)
    if (!o) return no(`trace ${t.traceId} only in es`)
    if (!close(t.spanCount, o.spanCount, COUNT_REL, COUNT_ABS)) return no(`trace ${t.traceId} spans: ${t.spanCount} vs ${o.spanCount}`)
    if ((t.errorCount > 0) !== (o.errorCount > 0)) return no(`trace ${t.traceId} errors: ${t.errorCount} vs ${o.errorCount}`)
  }
  return a.length === ch.items.length ? ok : no(`traces: ${a.length} vs ${ch.items.length}`)
}

// ---- the shadow reader -------------------------------------------------------------------------

export interface ShadowDeps {
  /** where the comparison metric goes — the ES-side writer (the store being measured is not trusted with it) */
  emit: TelemetryWriter['emit']
  sample?: () => number
  random?: () => number
  /** test seam: called once a comparison finished */
  onCompared?: (r: { signal: Signal; primitive: Primitive; outcome: ShadowOutcome; diff?: string }) => void
}

/**
 * Wrap `es` so that, for the signals `shadowed(signal)` names, a sample of calls is replayed on
 * `ch`. The returned reader is otherwise exactly `es`.
 */
export function shadowReader(es: TelemetryReader, ch: TelemetryReader, shadowed: (signal: Signal) => boolean, deps: ShadowDeps): TelemetryReader {
  const sample = deps.sample ?? (() => config.TELEMETRY_SHADOW_SAMPLE)
  const random = deps.random ?? Math.random

  const record = (signal: Signal, workspaceId: string, primitive: Primitive, outcome: ShadowOutcome, diff?: string): void => {
    deps.emit('metrics', {
      '@timestamp': new Date().toISOString(),
      workspaceId,
      serviceId: 'telemetry-store',
      metric: 'telemetry.store.shadow',
      value: 1,
      labels: { kind: 'telemetry-store', signal, primitive, outcome },
    })
    if (outcome === 'mismatch' || outcome === 'ch_error') log.info({ signal, primitive, outcome, workspaceId, diff }, 'telemetry store shadow: ClickHouse differs')
    deps.onCompared?.({ signal, primitive, outcome, ...(diff ? { diff } : {}) })
  }

  /** serve `esCall`; maybe replay on ClickHouse once it has answered */
  function shadow<T>(
    signal: Signal,
    workspaceId: string,
    primitive: Primitive,
    esCall: () => Promise<T>,
    chCall: () => Promise<T>,
    compare: (a: T, b: T) => Verdict,
  ): Promise<T> {
    const result = esCall()
    if (!shadowed(signal) || random() >= sample()) return result
    result.then(
      (a) => {
        // a microtask later, so the caller's continuation runs first
        setImmediate(() => {
          chCall().then(
            (b) => {
              const v = compare(a, b)
              record(signal, workspaceId, primitive, v.equal ? 'match' : 'mismatch', v.diff)
            },
            (err: Error & { code?: string; statusCode?: number }) => {
              // a query only ClickHouse refuses is IQL's lint-mode fallback ES ran; not a store difference
              const skipped = err.code === 'invalid_query' || err.statusCode === 400
              record(signal, workspaceId, primitive, skipped ? 'skipped' : 'ch_error', err.message)
            },
          )
        })
      },
      () => {
        // ES failed: the caller sees that; there is nothing to compare against
      },
    )
    return result
  }

  return {
    search: (s, page) => shadow(s.signal, s.workspaceId, 'search', () => es.search(s, page), () => ch.search(s, page), (a, b) => compareSearch(a, b, page)),
    histogram: (s, opts) => shadow(s.signal, s.workspaceId, 'histogram', () => es.histogram(s, opts), () => ch.histogram(s, opts), (a, b) => compareBuckets(a.items, b.items)),
    topValues: (s, fields, size, opts) =>
      shadow(s.signal, s.workspaceId, 'topValues', () => es.topValues(s, fields, size, opts), () => ch.topValues(s, fields, size, opts), (a, b) => compareTopValues(a.items, b.items)),
    aggregate: (s, q) => shadow(s.signal, s.workspaceId, 'aggregate', () => es.aggregate(s, q), () => ch.aggregate(s, q), (a, b) => compareAggregate(a, b, q)),
    sampledKeys: (s, field) => es.sampledKeys(s, field),
    byId: (signal, workspaceId, id) =>
      shadow(
        signal,
        workspaceId,
        'byId',
        () => es.byId(signal, workspaceId, id),
        () => ch.byId(signal, workspaceId, id),
        (a: Hit | null, b: Hit | null) => ((a === null) === (b === null) ? ok : no(`found in ${a ? 'es' : 'clickhouse'} only`)),
      ),
    trace: (workspaceId, traceId, limit) =>
      shadow('traces', workspaceId, 'trace', () => es.trace(workspaceId, traceId, limit), () => ch.trace(workspaceId, traceId, limit), (a, b) => compareSpans(a.spans, b.spans)),
    traceGroups: (s, limit) => shadow('traces', s.workspaceId, 'traceGroups', () => es.traceGroups(s, limit), () => ch.traceGroups(s, limit), compareTraceGroups),
    arrival: (s) => shadow(s.signal, s.workspaceId, 'arrival', () => es.arrival(s), () => ch.arrival(s), (a, b) => (a === b ? ok : no(`${a} vs ${b}`))),
  }
}
