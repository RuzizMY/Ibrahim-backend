import { describe, expect, it } from 'vitest'
import type { TelemetryReader } from '../src/telemetry-store/types.js'

/**
 * docs/CLICKHOUSE.md C4 — read routing (§2.2) and shadow reads (§7.2), with fake stores: what is
 * under test is which store answers, that the caller always gets Elasticsearch's answer in shadow
 * mode, and how a comparison decides "equal".
 */

const { assertWriteModes, routedReader } = await import('../src/telemetry-store/clickhouse/routing.js')
const { close, compareAggregate, compareBuckets, compareSearch, compareTopValues, shadowReader } = await import('../src/telemetry-store/shadow.js')

type Modes = Record<'logs' | 'traces' | 'metrics' | 'events', string>
const modes = (m: Partial<Modes>) => ({ logs: 'es', traces: 'es', metrics: 'es', events: 'es', ...m }) as never

describe('read/write pairs (§2.2)', () => {
  it('refuses a reader of a store nobody writes, and a writer nobody reads', () => {
    expect(() => assertWriteModes(modes({ traces: 'dual' }), true, modes({ traces: 'shadow' }))).not.toThrow()
    expect(() => assertWriteModes(modes({ traces: 'dual' }), true, modes({ traces: 'clickhouse' }))).not.toThrow()
    expect(() => assertWriteModes(modes({ traces: 'clickhouse' }), true, modes({ traces: 'clickhouse' }))).not.toThrow()
    expect(() => assertWriteModes(modes({}), true, modes({ logs: 'clickhouse' }))).toThrow(/READ_LOGS=clickhouse with TELEMETRY_WRITE_LOGS=es/)
    expect(() => assertWriteModes(modes({}), true, modes({ logs: 'shadow' }))).toThrow(/needs TELEMETRY_WRITE_LOGS=dual/)
    expect(() => assertWriteModes(modes({ logs: 'clickhouse' }), true, modes({ logs: 'shadow' }))).toThrow(/needs TELEMETRY_WRITE_LOGS=dual/)
    expect(() => assertWriteModes(modes({ events: 'clickhouse' }), true, modes({}))).toThrow(/WRITE_EVENTS=clickhouse with TELEMETRY_READ_EVENTS=es/)
    expect(() => assertWriteModes(modes({ metrics: 'dual' }), false, modes({ metrics: 'shadow' }))).toThrow(/CLICKHOUSE_URL is blank/)
  })
})

const fakeReader = (tag: string, calls: string[], over: Partial<TelemetryReader> = {}): TelemetryReader => ({
  search: async (s) => {
    calls.push(`${tag}:search:${s.signal}`)
    return { items: [{ id: '1', source: { tag } }], total: 1, took: 1, timedOut: false, partial: false }
  },
  histogram: async () => ({ items: [], timedOut: false, partial: false }),
  topValues: async () => ({ items: {}, timedOut: false, partial: false }),
  aggregate: async () => ({ rows: [], timedOut: false, partial: false }),
  sampledKeys: async () => [],
  byId: async () => null,
  trace: async () => {
    calls.push(`${tag}:trace`)
    return { spans: [], total: 0 }
  },
  traceGroups: async () => ({ items: [], distinct: 0, timedOut: false, partial: false }),
  arrival: async () => false,
  ...over,
})

const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 5))
}

describe('routedReader', () => {
  it('each signal reads where its flag says; trace primitives follow the traces flag', async () => {
    const calls: string[] = []
    const r = routedReader(fakeReader('es', calls), fakeReader('ch', calls), () => modes({ traces: 'clickhouse' }), { emit: () => {} })
    await r.search({ signal: 'logs', workspaceId: 'w' }, { limit: 1 })
    await r.search({ signal: 'traces', workspaceId: 'w' }, { limit: 1 })
    await r.trace('w', 't', 10)
    expect(calls).toEqual(['es:search:logs', 'ch:search:traces', 'ch:trace'])
  })

  it('shadow: the caller gets the ES answer, ClickHouse runs after it, and the outcome is recorded', async () => {
    const calls: string[] = []
    const emitted: Array<Record<string, unknown>> = []
    const compared: Array<{ outcome: string }> = []
    const r = routedReader(fakeReader('es', calls), fakeReader('ch', calls), () => modes({ logs: 'shadow' }), {
      emit: (_s, doc) => emitted.push(doc),
      sample: () => 1,
      onCompared: (x) => compared.push(x),
    })
    const res = await r.search({ signal: 'logs', workspaceId: 'w' }, { limit: 1 })
    expect(res.items[0]!.source).toEqual({ tag: 'es' })
    expect(calls).toEqual(['es:search:logs'])
    await waitFor(() => compared.length > 0)
    expect(calls).toEqual(['es:search:logs', 'ch:search:logs'])
    expect(compared).toEqual([{ signal: 'logs', primitive: 'search', outcome: 'match' }])
    expect(emitted[0]).toMatchObject({ metric: 'telemetry.store.shadow', labels: { signal: 'logs', primitive: 'search', outcome: 'match' } })
  })

  it('a ClickHouse failure never reaches the caller; a query only ClickHouse refuses is `skipped`', async () => {
    const compared: Array<{ outcome: string }> = []
    const failing = (err: Error) => fakeReader('ch', [], { search: async () => Promise.reject(err) })
    const bad = Object.assign(new Error('fuzzy'), { code: 'invalid_query', statusCode: 400 })
    for (const err of [new Error('connect ECONNREFUSED'), bad]) {
      const r = shadowReader(fakeReader('es', []), failing(err), () => true, { emit: () => {}, sample: () => 1, onCompared: (x) => compared.push(x) })
      await expect(r.search({ signal: 'logs', workspaceId: 'w' }, { limit: 1 })).resolves.toMatchObject({ total: 1 })
    }
    await waitFor(() => compared.length === 2)
    expect(compared.map((c) => c.outcome)).toEqual(['ch_error', 'skipped'])
  })

  it('unsampled calls never touch ClickHouse', async () => {
    const calls: string[] = []
    const r = shadowReader(fakeReader('es', calls), fakeReader('ch', calls), () => true, { emit: () => {}, sample: () => 0.1, random: () => 0.5 })
    await r.search({ signal: 'logs', workspaceId: 'w' }, { limit: 1 })
    await new Promise((x) => setTimeout(x, 20))
    expect(calls).toEqual(['es:search:logs'])
  })
})

describe('tolerances (§7.2)', () => {
  it('relative or absolute, whichever is looser', () => {
    expect(close(1000, 1004, 0.005)).toBe(true)
    expect(close(1000, 1006, 0.005)).toBe(false)
    expect(close(3, 5, 0.005, 2)).toBe(true)
  })

  const hit = (id: string) => ({ id, source: {} })
  const res = (ids: string[], total: number) => ({ items: ids.map(hit), total, took: 0, timedOut: false, partial: false })

  it('search: same ids on a time-sorted page; any order on a field-sorted one; total within 0.5%', () => {
    expect(compareSearch(res(['a', 'b'], 1000), res(['b', 'a'], 1004), { limit: 2 }).equal).toBe(true)
    expect(compareSearch(res(['a', 'b'], 1000), res(['a', 'c'], 1000), { limit: 2 }).equal).toBe(false)
    expect(compareSearch(res(['a'], 10), res(['z'], 10), { limit: 1, sorts: [{ field: 'severity', direction: 'asc' }] }).equal).toBe(true)
    expect(compareSearch(res([], 1000), res([], 1100), { limit: 0 }).diff).toMatch(/total/)
  })

  it('histogram: same keys, counts within 0.5% or ±2', () => {
    expect(compareBuckets([{ key: 1, doc_count: 10 }], [{ key: 1, doc_count: 12 }]).equal).toBe(true)
    expect(compareBuckets([{ key: 1, doc_count: 10 }], [{ key: 1, doc_count: 13 }]).equal).toBe(false)
    expect(compareBuckets([{ key: 1, doc_count: 10 }], [{ key: 2, doc_count: 10 }]).equal).toBe(false)
  })

  it('topValues: the same top-k in the same order', () => {
    const a = { f: [{ value: 'x', count: 10 }, { value: 'y', count: 5 }] }
    expect(compareTopValues(a, { f: [{ value: 'x', count: 10 }, { value: 'y', count: 6 }] }).equal).toBe(true)
    expect(compareTopValues(a, { f: [{ value: 'y', count: 10 }, { value: 'x', count: 5 }] }).equal).toBe(false)
  })

  it('aggregate: 0.5% for counts and sums, 5% for percentiles, 3% for uniq; null ≡ empty sum', () => {
    const row = (values: Record<string, number | null>, count = 100) => ({ rows: [{ key: { s: 'a' }, count, values }], timedOut: false, partial: false })
    const q = { measures: { p: { fn: 'percentile', field: 'v', p: 95 }, u: { fn: 'uniq', field: 'x' }, s: { fn: 'sum', field: 'v' } } } as never
    expect(compareAggregate(row({ p: 100, u: 100, s: 0 }), row({ p: 104, u: 102, s: null }), q).equal).toBe(true)
    expect(compareAggregate(row({ p: 100, u: 100, s: 0 }), row({ p: 107, u: 100, s: 0 }), q).diff).toMatch(/p: 100 vs 107/)
    expect(compareAggregate(row({ p: 100, u: 100, s: 0 }), row({ p: 100, u: 104, s: 0 }), q).diff).toMatch(/u:/)
    expect(compareAggregate(row({ p: 1, u: 1, s: 1 }), row({ p: 1, u: 1, s: 1 }, 110), q).diff).toMatch(/count/)
  })
})
