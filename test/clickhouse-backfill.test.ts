import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * docs/CLICKHOUSE.md C6 — `telemetry:backfill-metrics`. The orchestration (cursor, resume,
 * dedup near T, throttle, refusals) runs over fakes; the ClickHouse reads it depends on
 * (existing ids, per-day counts, disks) run against a REAL ClickHouse and the ES scan against the
 * platform ES, each skipping loudly when its node does not answer.
 */

const URL = process.env.CLICKHOUSE_TEST_URL ?? 'http://localhost:8123'
const DB = 'telemetry_c6_test'

Object.assign(process.env, {
  CLICKHOUSE_URL: URL,
  CLICKHOUSE_DATABASE: DB,
  CLICKHOUSE_ADMIN_PASSWORD: process.env.CLICKHOUSE_TEST_ADMIN_PASSWORD ?? 'ibrahim-ch-admin',
  CLICKHOUSE_WRITER_USER: 'c6_test_writer',
  CLICKHOUSE_WRITER_PASSWORD: 'writer-secret',
  CLICKHOUSE_READER_USER: 'c6_test_reader',
  CLICKHOUSE_READER_PASSWORD: 'reader-secret',
  CLICKHOUSE_COLD_AFTER: '3d',
  TELEMETRY_RETENTION_METRICS: '90d',
  TELEMETRY_WRITE_METRICS: 'dual',
})

const chUp = await fetch(`${URL}/ping`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false)
if (!chUp) console.warn(`clickhouse-backfill: no ClickHouse at ${URL} — live ClickHouse cases skipped`)

const bf = await import('../src/telemetry-store/clickhouse/backfill.js')
type State = import('../src/telemetry-store/clickhouse/backfill.js').BackfillState
type Hit = import('../src/telemetry-store/es/scan.js').ScanHit
type Opts = import('../src/telemetry-store/es/scan.js').ScanOptions

const NOW = Date.parse('2026-11-12T12:00:00Z')
const T = new Date('2026-11-12T08:00:00Z')

/** An in-memory `ibrahim-metrics`: sorted by ts, honouring the scan's cursor contract. */
function fakeIndex(hits: Hit[]) {
  const sorted = [...hits].sort((a, b) => a.ts - b.ts)
  const scans: Opts[] = []
  async function* scan(o: Opts): AsyncGenerator<Hit[]> {
    scans.push(o)
    const start = o.after ? Math.max(o.after.ts, o.from) : o.from
    const skip = new Set(o.after?.idsAtTs ?? [])
    const rows = sorted.filter((h) => h.ts >= start && h.ts < o.to && !(h.ts === o.after?.ts && skip.has(h._id)))
    for (let i = 0; i < rows.length; i += o.pageSize) yield rows.slice(i, i + o.pageSize)
  }
  return { scan, scans }
}

function fakeClickHouse() {
  const rows = new Map<string, Record<string, unknown>>()
  const tokens: string[] = []
  const checks: number[] = []
  return {
    rows,
    tokens,
    checks,
    write: async (_s: 'metrics', docs: Array<Record<string, unknown>>, o: { dedupToken: string }) => {
      tokens.push(o.dedupToken)
      for (const d of docs) rows.set(d.id as string, d)
      return { indexed: docs.length, failed: 0 }
    },
    existingIds: async (ids: string[]) => {
      checks.push(ids.length)
      return new Set(ids.filter((id) => rows.has(id)))
    },
  }
}

function memStore() {
  let saved: State | null = null
  return { get: async () => (saved ? (structuredClone(saved) as State) : null), set: async (s: State) => void (saved = structuredClone(s)), peek: () => saved }
}

const hit = (n: number, ts: number, extra: Record<string, unknown> = {}): Hit => ({
  _id: `es-${n}`,
  ts,
  source: { '@timestamp': new Date(ts).toISOString(), workspaceId: 'ws', serviceId: 's1', metric: 'requests', value: n, ...extra },
})

const deps = (idx: ReturnType<typeof fakeIndex>, ch: ReturnType<typeof fakeClickHouse>, store = memStore()) => ({
  scan: idx.scan,
  write: ch.write,
  existingIds: ch.existingIds,
  reject: async () => {},
  store,
  now: () => NOW,
  sleep: async () => {},
})

describe('backfill ids', () => {
  it('keeps a UUID _id (C1 writes the document id there) and derives a stable v8 UUID otherwise', () => {
    const v7 = '019a6e5c-0000-7000-8000-000000000001'
    expect(bf.backfillId({ _id: v7, source: {} })).toBe(v7)
    const a = bf.backfillId({ _id: 'Xk3pQ5IBc9', source: {} })
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(bf.backfillId({ _id: 'Xk3pQ5IBc9', source: {} })).toBe(a)
    expect(bf.backfillId({ _id: 'Xk3pQ5IBc8', source: {} })).not.toBe(a)
  })

  it('the cursor accumulates every id seen at the same millisecond', () => {
    const c1 = bf.advanceCursor(null, [hit(1, 10), hit(2, 20), hit(3, 20)])
    expect(c1).toEqual({ ts: 20, idsAtTs: ['es-2', 'es-3'] })
    expect(bf.advanceCursor(c1, [hit(4, 20)])).toEqual({ ts: 20, idsAtTs: ['es-2', 'es-3', 'es-4'] })
    expect(bf.advanceCursor(c1, [hit(5, 30)])).toEqual({ ts: 30, idsAtTs: ['es-5'] })
  })
})

describe('backfillMetrics (fakes)', () => {
  const day = 86_400_000
  const old = (n: number) => hit(n, NOW - 100 * day + n) // past the 90 d retention
  const live = (n: number, ts: number) => hit(n, ts)

  it('copies [now − retention, T), every row once, stops at T and skips rows past retention', async () => {
    const idx = fakeIndex([old(1), ...Array.from({ length: 25 }, (_, i) => live(i + 10, NOW - 10 * day + i * 60_000)), live(99, T.getTime()), live(98, T.getTime() + 1)])
    const ch = fakeClickHouse()
    const s = await bf.backfillMetrics({ to: T, pageSize: 10, rate: 0 }, deps(idx, ch))
    expect(s.doneAt).toBeDefined()
    expect(s).toMatchObject({ pages: 3, read: 25, written: 25, skippedExisting: 0, rejected: 0 })
    expect(ch.rows.size).toBe(25)
    expect(idx.scans[0]).toMatchObject({ from: NOW - 90 * day, to: T.getTime() })
    // retention is stamped by the writer; the doc keeps its own fields plus the id
    expect([...ch.rows.values()][0]).toMatchObject({ metric: 'requests', id: bf.backfillId(hit(10, 0)) })
    expect(new Set(ch.tokens).size).toBe(3)
  })

  it('a finished run is not repeated', async () => {
    const idx = fakeIndex([live(1, NOW - day)])
    const ch = fakeClickHouse()
    const store = memStore()
    await bf.backfillMetrics({ to: T, rate: 0 }, deps(idx, ch, store))
    const again = await bf.backfillMetrics({ to: T, rate: 0 }, deps(idx, ch, store))
    expect(again.written).toBe(1)
    expect(idx.scans).toHaveLength(1)
  })

  it('resumes after an interruption, including inside a run of identical timestamps, without duplicates', async () => {
    const ts = NOW - 5 * day
    const hits = Array.from({ length: 30 }, (_, i) => live(i, ts + Math.floor(i / 12))) // 12 points share each ms
    const idx = fakeIndex(hits)
    const ch = fakeClickHouse()
    const store = memStore()
    const ac = new AbortController()
    let pages = 0
    const first = await bf.backfillMetrics(
      { to: T, pageSize: 5, rate: 0, signal: ac.signal, onPage: () => void (++pages === 2 && ac.abort()) },
      deps(idx, ch, store),
    )
    expect(first.doneAt).toBeUndefined()
    expect(first.cursor).toEqual({ ts, idsAtTs: Array.from({ length: 10 }, (_, i) => `es-${i}`) })
    const second = await bf.backfillMetrics({ to: T, pageSize: 5, rate: 0 }, deps(idx, ch, store))
    expect(second.doneAt).toBeDefined()
    expect(second.read).toBe(30)
    expect(ch.rows.size).toBe(30)
    // the first page after a resume is checked against ClickHouse — and only that one, this far from T
    expect(ch.checks).toEqual([5])
  })

  it('a crash after an insert but before its cursor was saved writes nothing twice', async () => {
    const hits = Array.from({ length: 10 }, (_, i) => live(i, NOW - 5 * day + i))
    const idx = fakeIndex(hits)
    const ch = fakeClickHouse()
    const store = memStore()
    // the first set (the run's initial state) works; the next one (page one's cursor) dies
    let sets = 0
    const crashing = { ...store, set: async (s: State) => (sets++ === 0 ? store.set(s) : Promise.reject(new Error('redis gone'))) }
    await expect(bf.backfillMetrics({ to: T, pageSize: 5, rate: 0 }, deps(idx, ch, crashing))).rejects.toThrow(/redis gone/)
    expect(ch.rows.size).toBe(5)
    expect(store.peek()?.cursor).toBeNull()
    const s = await bf.backfillMetrics({ to: T, pageSize: 5, rate: 0 }, deps(idx, ch, store))
    expect(s).toMatchObject({ skippedExisting: 5, written: 5, read: 10 })
    expect(ch.rows.size).toBe(10)
  })

  it('--restart ignores the cursor and checks every page', async () => {
    const idx = fakeIndex(Array.from({ length: 10 }, (_, i) => live(i, NOW - 5 * day + i)))
    const ch = fakeClickHouse()
    const store = memStore()
    await bf.backfillMetrics({ to: T, pageSize: 5, rate: 0 }, deps(idx, ch, store))
    const s = await bf.backfillMetrics({ to: T, pageSize: 5, rate: 0, restart: true }, deps(idx, ch, store))
    expect(s).toMatchObject({ written: 0, skippedExisting: 10 })
    expect(ch.rows.size).toBe(10)
  })

  it('pages near T are checked, so a late point the live dual write already copied is skipped', async () => {
    const near = T.getTime() - 10 * 60_000
    const idx = fakeIndex([live(1, NOW - 5 * day), live(2, near), live(3, near + 1)])
    const ch = fakeClickHouse()
    ch.rows.set(bf.backfillId(live(2, near)), {})
    const s = await bf.backfillMetrics({ to: T, pageSize: 1, rate: 0 }, deps(idx, ch))
    expect(s).toMatchObject({ written: 2, skippedExisting: 1 })
    expect(ch.checks).toEqual([1, 1])
  })

  it('throttles to the requested rate', async () => {
    const idx = fakeIndex(Array.from({ length: 40 }, (_, i) => live(i, NOW - 5 * day + i)))
    const ch = fakeClickHouse()
    let clock = NOW
    const slept: number[] = []
    await bf.backfillMetrics(
      { to: T, pageSize: 10, rate: 20 },
      { ...deps(idx, ch), now: () => clock, sleep: async (ms: number) => void (slept.push(ms), (clock += ms)) },
    )
    // 10 rows at 20 rows/s is half a second per page
    expect(slept).toEqual([500, 500, 500, 500])
  })

  it('parks rows ClickHouse refuses one by one and keeps going', async () => {
    const idx = fakeIndex([live(1, NOW - day), live(2, NOW - day + 1)])
    const parked: unknown[] = []
    const s = await bf.backfillMetrics(
      { to: T, rate: 0 },
      {
        ...deps(idx, fakeClickHouse()),
        write: async (_s, docs) => ({ indexed: docs.length - 1, failed: 1, firstError: 'clickhouse 27: bad', rejected: [{ doc: docs[0]!, error: 'clickhouse 27: bad' }] }),
        reject: async (r) => void parked.push(...r),
      },
    )
    expect(s).toMatchObject({ written: 1, rejected: 1, firstError: 'clickhouse 27: bad' })
    expect(parked).toHaveLength(1)
    expect(s.doneAt).toBeDefined()
  })

  it('refuses a T in the future, a T older than retention, and running without dual write', async () => {
    const d = deps(fakeIndex([]), fakeClickHouse())
    await expect(bf.backfillMetrics({ to: new Date(NOW + 1000) }, d)).rejects.toThrow(/future/)
    await expect(bf.backfillMetrics({ to: new Date(NOW - 91 * day) }, d)).rejects.toThrow(/older than the metric retention/)
    const { config } = await import('../src/config.js')
    const was = config.TELEMETRY_WRITE_METRICS
    ;(config as { TELEMETRY_WRITE_METRICS: string }).TELEMETRY_WRITE_METRICS = 'es'
    try {
      await expect(bf.backfillMetrics({ to: T }, d)).rejects.toThrow(/start dual write first/)
    } finally {
      ;(config as { TELEMETRY_WRITE_METRICS: string }).TELEMETRY_WRITE_METRICS = was
    }
  })
})

describe('verification', () => {
  it('flags a day outside 0.5 %, a day missing on one side, and cold placement both ways', () => {
    const es = new Map([
      ['2026-11-01', 10_000],
      ['2026-11-02', 10_000],
      ['2026-11-03', 500],
      ['2026-11-11', 100],
    ])
    const ch = new Map([
      ['2026-11-01', 10_040],
      ['2026-11-02', 10_060],
      ['2026-11-11', 100],
      ['2026-11-12', 3],
    ])
    const disks = [
      { day: '2026-11-01', disk: 's3_cold_cache', rows: 1 },
      { day: '2026-11-02', disk: 'default', rows: 1 },
      { day: '2026-11-11', disk: 's3_cold_cache', rows: 1 },
    ]
    const v = bf.compareDays(es, ch, disks, '2026-11-09')
    expect(v.days.map((d) => [d.day, d.ok])).toEqual([
      ['2026-11-01', true],
      ['2026-11-02', false],
      ['2026-11-03', false],
      ['2026-11-11', true],
      ['2026-11-12', false],
    ])
    expect(v.notYetCold).toEqual(['2026-11-02'])
    expect(v.coldTooEarly).toEqual(['2026-11-11'])
    expect(v.ok).toBe(false)
  })
})

describe.skipIf(!chUp)('ClickHouse reads the backfill depends on (live)', async () => {
  const { bootstrapTelemetryStore, WORKSPACE_POLICY, ADMIN_POLICY } = await import('../src/clickhouse/bootstrap.js')
  const { clickhouse, closeClickHouse } = await import('../src/lib/clickhouse.js')
  const { clickhouseWriter } = await import('../src/telemetry-store/clickhouse/writer.js')

  const cleanup = async () => {
    for (const q of [
      `DROP ROW POLICY IF EXISTS ${WORKSPACE_POLICY} ON ${DB}.*`,
      `DROP ROW POLICY IF EXISTS ${ADMIN_POLICY} ON ${DB}.*`,
      `DROP DATABASE IF EXISTS ${DB} SYNC`,
      'DROP USER IF EXISTS c6_test_writer',
      'DROP USER IF EXISTS c6_test_reader',
    ])
      await clickhouse('admin').command({ query: q })
  }

  beforeAll(async () => {
    await cleanup()
    expect(await bootstrapTelemetryStore()).toMatchObject({ ok: true })
  })
  afterAll(async () => {
    await cleanup().catch(() => {})
    await closeClickHouse()
  })

  const ts = (iso: string) => Date.parse(iso)
  const docs = [
    { ...hit(1, ts('2026-11-01T10:00:00Z')).source, id: bf.backfillId(hit(1, 0)) },
    { ...hit(2, ts('2026-11-01T11:00:00Z')).source, id: bf.backfillId(hit(2, 0)) },
    { ...hit(3, ts('2026-11-02T00:00:00Z')).source, id: bf.backfillId(hit(3, 0)), workspaceId: 'other' },
  ]

  it('writes a backfilled page, and a second identical insert is one copy', async () => {
    const token = bf.pageToken(docs.map((d) => d.id))
    expect(await clickhouseWriter.write('metrics', docs, { dedupToken: token })).toMatchObject({ indexed: 3, failed: 0 })
    await clickhouseWriter.write('metrics', docs, { dedupToken: token })
    const n = await clickhouse('admin').query({ query: `SELECT count() AS n FROM ${DB}.metrics`, format: 'JSONEachRow' }).then((r) => r.json<{ n: string }>())
    expect(Number(n[0]!.n)).toBe(3)
  })

  it('finds existing ids inside the page window only, across workspaces', async () => {
    const found = await bf.clickhouseExistingIds([docs[0]!.id, docs[2]!.id, bf.backfillId(hit(9, 0))], ts('2026-11-01T00:00:00Z'), ts('2026-11-02T00:00:00Z'))
    expect(found).toEqual(new Set([docs[0]!.id, docs[2]!.id]))
    const narrow = await bf.clickhouseExistingIds([docs[0]!.id, docs[2]!.id], ts('2026-11-01T09:00:00Z'), ts('2026-11-01T10:30:00Z'))
    expect(narrow).toEqual(new Set([docs[0]!.id]))
  })

  it('counts per UTC day and reports each day’s disk', async () => {
    const counts = await bf.clickhouseMetricDayCounts(ts('2026-10-01T00:00:00Z'), ts('2026-11-03T00:00:00Z'))
    expect(counts).toEqual(new Map([
      ['2026-11-01', 2],
      ['2026-11-02', 1],
    ]))
    const disks = await bf.clickhouseMetricDisks()
    expect(disks.map((d) => d.day).sort()).toEqual(['2026-11-01', '2026-11-02'])
    expect(disks.every((d) => typeof d.disk === 'string' && d.rows > 0)).toBe(true)
  })
})

const esUrl = process.env.ES_URL
const esUp = esUrl
  ? await fetch(esUrl, { signal: AbortSignal.timeout(2000) })
      .then((r) => r.ok)
      .catch(() => false)
  : false
if (!esUp) console.warn(`clickhouse-backfill: no Elasticsearch at ${esUrl ?? '(ES_URL unset)'} — live scan cases skipped`)

describe.skipIf(!esUp)('ES scan (live)', async () => {
  const { esClient } = await import('../src/telemetry-store/es/client.js')
  const { metricDayCounts, scanMetricPages } = await import('../src/telemetry-store/es/scan.js')
  const index = `c6-backfill-scan-${Date.now()}`
  const base = Date.parse('2026-11-01T00:00:00Z')

  beforeAll(async () => {
    await esClient.indices.create({ index, mappings: { properties: { '@timestamp': { type: 'date' }, value: { type: 'long' } } } })
    // 7 documents; 3 share one millisecond, to exercise the cursor's tie set
    const ts = [0, 1, 1, 1, 2, 86_400_000, 86_400_001]
    await esClient.bulk({ index, refresh: 'wait_for', operations: ts.flatMap((t, i) => [{ create: { _id: `d${i}` } }, { '@timestamp': new Date(base + t).toISOString(), value: i }]) })
  })
  afterAll(async () => {
    await esClient.indices.delete({ index }).catch(() => {})
    await esClient.close()
  })

  it('pages in timestamp order and resumes from a cursor inside a tie, exactly once each', async () => {
    const all: string[] = []
    for await (const page of scanMetricPages({ index, from: base, to: base + 2 * 86_400_000, pageSize: 2 })) all.push(...page.map((h) => h._id))
    expect(all).toHaveLength(7)
    expect(new Set(all).size).toBe(7)

    const first: Hit[] = []
    for await (const page of scanMetricPages({ index, from: base, to: base + 2 * 86_400_000, pageSize: 3 })) {
      first.push(...page)
      break
    }
    const cursor = bf.advanceCursor(null, first)
    const rest: string[] = []
    for await (const page of scanMetricPages({ index, from: base, to: base + 2 * 86_400_000, pageSize: 3, after: cursor })) rest.push(...page.map((h) => h._id))
    expect([...first.map((h) => h._id), ...rest].sort()).toEqual(all.sort())
  })

  it('stops before T (exclusive) and counts per UTC day', async () => {
    const ids: string[] = []
    for await (const page of scanMetricPages({ index, from: base, to: base + 86_400_000, pageSize: 10 })) ids.push(...page.map((h) => h._id))
    expect(ids).toHaveLength(5)
    expect(await metricDayCounts(base, base + 2 * 86_400_000, index)).toEqual(new Map([
      ['2026-11-01', 5],
      ['2026-11-02', 2],
    ]))
  })
})
