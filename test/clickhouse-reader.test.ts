import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * docs/CLICKHOUSE.md C4 — the ClickHouse reader. The SQL is the thing under test, so every case
 * runs against a REAL ClickHouse (docker-compose `clickhouse`) and skips, loudly, when none
 * answers. Documents are written through the C3 writer (the path production uses) and read back
 * through the primitives, with the answers the Elasticsearch reader gives for the same documents.
 */

const URL = process.env.CLICKHOUSE_TEST_URL ?? 'http://localhost:8123'
const DB = 'telemetry_c4_test'

Object.assign(process.env, {
  CLICKHOUSE_URL: URL,
  CLICKHOUSE_DATABASE: DB,
  CLICKHOUSE_ADMIN_PASSWORD: process.env.CLICKHOUSE_TEST_ADMIN_PASSWORD ?? 'ibrahim-ch-admin',
  CLICKHOUSE_WRITER_USER: 'c4_test_writer',
  CLICKHOUSE_WRITER_PASSWORD: 'writer-secret',
  CLICKHOUSE_READER_USER: 'c4_test_reader',
  CLICKHOUSE_READER_PASSWORD: 'reader-secret',
  CLICKHOUSE_COLD_AFTER: '3d',
  TELEMETRY_RETENTION_LOGS: '30d',
  TELEMETRY_RETENTION_TRACES: '14d',
  TELEMETRY_RETENTION_METRICS: '90d',
  EVENTS_RETENTION: '',
  TELEMETRY_QUERY_MAX_ROWS: '10000',
})

const reachable = await fetch(`${URL}/ping`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false)
if (!reachable) console.warn(`clickhouse-reader: no ClickHouse at ${URL} — run \`docker compose up -d clickhouse\`; live cases skipped`)

const { textTokens, asciiLower, compileScope } = await import('../src/telemetry-store/clickhouse/sql.js')
const { isoOut, project } = await import('../src/telemetry-store/clickhouse/fields.js')

describe('needles match what the text index stores (§5.3)', () => {
  it('lowers ASCII only, as `lower()` does, and splits like splitByNonAlpha', () => {
    expect(asciiLower('Über CONNECTION')).toBe('Über connection')
    expect(textTokens('Dial tcp: Connection REFUSED user_id=42')).toEqual(['dial', 'tcp', 'connection', 'refused', 'user', 'id', '42'])
    expect(textTokens('café ÜBER')).toEqual(['café', 'Über'])
    expect(textTokens('---')).toEqual([])
  })

  it('every value is bound: a hostile value never reaches the SQL text', () => {
    const c = compileScope({
      signal: 'logs',
      workspaceId: "ws' OR 1=1 --",
      q: `service.name:"x' OR '1'='1" attributes.k'\\)\\ OR\\ 1:v`,
      filters: [{ field: "attributes.a'b", op: 'eq', value: "'; DROP TABLE logs; --" }],
    })
    expect(c.where).not.toMatch(/DROP|OR 1=1|'1'='1/)
    expect(Object.values(c.params.values)).toContain("'; DROP TABLE logs; --")
  })

  it('timestamps read back at millisecond precision; projection keeps dotted keys and object paths', () => {
    expect(isoOut('2026-11-10T01:02:03.123000000Z')).toBe('2026-11-10T01:02:03.123Z')
    expect(isoOut('2026-11-10T01:02:03.000000000Z')).toBe('2026-11-10T01:02:03.000Z')
    expect(isoOut('2026-11-10T01:02:03.123456789Z')).toBe('2026-11-10T01:02:03.123456789Z')
    expect(project({ 'service.name': 'a', attributes: { 'http.route': '/x', other: 1 }, body: 'b' }, ['service.name', 'attributes.http.route'])).toEqual({
      'service.name': 'a',
      attributes: { 'http.route': '/x' },
    })
  })
})

describe.skipIf(!reachable)('ClickHouse reader (live)', async () => {
  const { bootstrapTelemetryStore, WORKSPACE_POLICY, ADMIN_POLICY } = await import('../src/clickhouse/bootstrap.js')
  const { clickhouse, closeClickHouse, readerSettings } = await import('../src/lib/clickhouse.js')
  const { clickhouseWriter } = await import('../src/telemetry-store/clickhouse/writer.js')
  const { clickhouseReader: r } = await import('../src/telemetry-store/clickhouse/reader.js')
  const { Params } = await import('../src/telemetry-store/clickhouse/fields.js')

  const WS = 'ws_c4_a'
  const OTHER = 'ws_c4_b'
  const ID = (n: number) => `019a6e5c-0000-7000-8000-${String(n).padStart(12, '0')}`
  // an EVEN minute, ~20 minutes ago — inside the first widening window. Even, because the 2m
  // buckets below are epoch-aligned: on an odd minute every expected bucket shifts by one step
  const T0 = Math.floor((Date.now() - 20 * 60_000) / 120_000) * 120_000
  const at = (ms: number) => new Date(T0 + ms).toISOString()
  const FROM = new Date(T0 - 24 * 3_600_000).toISOString()
  const TO = new Date(T0 + 30 * 60_000).toISOString()
  const scope = (signal: 'logs' | 'traces' | 'metrics' | 'events', extra: Record<string, unknown> = {}) =>
    ({ signal, workspaceId: WS, from: FROM, to: TO, ...extra }) as never

  const logs = [
    { id: ID(1), '@timestamp': at(0), workspaceId: WS, 'service.name': 'payments', severity: 'ERROR', body: 'dial tcp: Connection REFUSED', trace_id: 'a'.repeat(32), attributes: { 'http.status_code': 502, 'k8s.pod.label.app': 'pay' } },
    { id: ID(2), '@timestamp': at(1_000), workspaceId: WS, 'service.name': 'payments', severity: 'INFO', body: 'connection ok to Über host', attributes: { 'http.status_code': 200 } },
    { id: ID(3), '@timestamp': at(2_000), workspaceId: WS, 'service.name': 'billing', severity: 'WARN', body: 'retrying request timeout', attributes: { 'http.status_code': 1000 } },
    { id: ID(4), '@timestamp': at(3_000), workspaceId: WS, 'service.name': 'billing', severity: 'ERROR', body: 'refused connection by peer', attributes: {} },
    // three hours older: only the wider windows reach it
    { id: ID(5), '@timestamp': new Date(T0 - 3 * 3_600_000).toISOString(), workspaceId: WS, 'service.name': 'payments', severity: 'INFO', body: 'old line', attributes: {} },
    // another tenant, same service, same words
    { id: ID(6), '@timestamp': at(500), workspaceId: OTHER, 'service.name': 'payments', severity: 'ERROR', body: 'dial tcp: connection refused', attributes: {} },
  ]
  const span = (n: number, trace: string, extra: Record<string, unknown>) => ({
    id: ID(100 + n),
    '@timestamp': at(n * 10),
    startTime: at(n * 10),
    endTime: at(n * 10 + 5),
    workspaceId: WS,
    trace_id: trace,
    span_id: `s${n}`,
    kind: 'server',
    status: 'ok',
    name: 'GET /pay',
    'service.name': 'payments',
    durationMs: 5,
    attributes: {},
    ...extra,
  })
  const T1 = '1'.repeat(32)
  const T2 = '2'.repeat(32)
  const spans = [
    span(1, T1, { durationMs: 100, endTime: at(110) }),
    span(2, T1, { parent_span_id: 's1', kind: 'client', name: 'SELECT', 'service.name': 'db', durationMs: 40 }),
    span(3, T1, { parent_span_id: 's1', status: 'error', statusMessage: 'Deadline exceeded', name: 'POST /charge', durationMs: 60 }),
    span(4, T2, { durationMs: 7 }),
  ]
  const metrics = [10, 20, 30, 40].map((v, i) => ({ id: ID(200 + i), '@timestamp': at(i * 60_000), workspaceId: WS, serviceId: 'svc1', metric: 'latency', value: v, labels: { route: i % 2 ? '/b' : '/a' } }))
  metrics.push({ id: ID(210), '@timestamp': at(0), workspaceId: WS, serviceId: 'svc1', metric: 'requests', value: 5, labels: { route: '/a' } })
  const eventShaped = { id: ID(220), '@timestamp': at(0), workspaceId: WS, kind: 'model.predict', resourceType: 'model', resourceId: 'm1', durationMs: 12.5, status: 'ok' }
  const events = [
    { id: ID(300), '@timestamp': at(0), workspaceId: WS, kind: 'node.agent_connected', resourceType: 'node', resourceId: 'n1', actor: 'system', payload: { serviceId: 'svc1', n: 3 } },
    { id: ID(301), '@timestamp': at(1_000), workspaceId: WS, kind: 'node.host_reboot', resourceType: 'node', resourceId: 'n2', actor: 'system', payload: {} },
  ]

  const cleanup = async () => {
    const admin = clickhouse('admin')
    for (const q of [
      `DROP ROW POLICY IF EXISTS ${WORKSPACE_POLICY} ON ${DB}.*`,
      `DROP ROW POLICY IF EXISTS ${ADMIN_POLICY} ON ${DB}.*`,
      `DROP DATABASE IF EXISTS ${DB} SYNC`,
      'DROP USER IF EXISTS c4_test_writer',
      'DROP USER IF EXISTS c4_test_reader',
    ])
      await admin.command({ query: q })
  }

  beforeAll(async () => {
    await cleanup()
    const res = await bootstrapTelemetryStore()
    expect(res.ok).toBe(true)
    await clickhouseWriter.write('logs', logs)
    await clickhouseWriter.write('traces', spans)
    await clickhouseWriter.write('metrics', [...metrics, eventShaped])
    await clickhouseWriter.write('events', events)
  }, 60_000)

  afterAll(async () => {
    await cleanup().catch(() => {})
    await closeClickHouse()
  })

  const ids = (res: { items: Array<{ id: string }> }) => res.items.map((h) => h.id)

  describe('search', () => {
    it('newest first, the tenant only, through the widening window down to the old line', async () => {
      const res = await r.search(scope('logs'), { limit: 10, guarded: true })
      expect(ids(res)).toEqual([ID(4), ID(3), ID(2), ID(1), ID(5)])
      expect(res.total).toBe(5)
      expect(res.timedOut).toBe(false)
      expect(res.items[0]!.source).toMatchObject({ '@timestamp': at(3_000), workspaceId: WS, 'service.name': 'billing', severity: 'ERROR', body: 'refused connection by peer' })
      expect(res.items[0]!.source).not.toHaveProperty('id')
    })

    it('offset, explicit sorts, the capped total and field projection', async () => {
      expect(ids(await r.search(scope('logs'), { limit: 2, offset: 1 }))).toEqual([ID(3), ID(2)])
      expect(ids(await r.search(scope('logs'), { limit: 2, sorts: [{ field: '@timestamp', direction: 'asc' }] }))).toEqual([ID(5), ID(1)])
      const capped = await r.search(scope('logs'), { limit: 1, countLimit: 3 })
      expect(capped.total).toBe(3)
      const projected = await r.search(scope('logs'), { limit: 1, fields: ['body', 'attributes.http.status_code'] })
      // an empty object contributes nothing to a projection (ES `_source` filtering does the same)
      expect(projected.items[0]!.source).toEqual({ body: 'refused connection by peer' })
      const withAttr = await r.search(scope('logs', { q: 'dial' }), { limit: 1, fields: ['attributes.http.status_code'] })
      expect(withAttr.items[0]!.source).toEqual({ attributes: { 'http.status_code': '502' } })
      // attribute leaves come back as strings, the ES `flattened` rule (§12 C4 parity point)
      const first = await r.search(scope('logs', { filters: [{ field: 'severity', op: 'eq', value: 'ERROR' }], q: 'dial' }), { limit: 1 })
      expect(first.items[0]!.source.attributes).toEqual({ 'http.status_code': '502', 'k8s.pod.label.app': 'pay' })
    })

    it('reads an event-shaped metric point back with its typed fields', async () => {
      const res = await r.search(scope('metrics', { filters: [{ field: 'kind', op: 'eq', value: 'model.predict' }] }), { limit: 5 })
      expect(res.items[0]!.source).toMatchObject({ kind: 'model.predict', resourceId: 'm1', durationMs: 12.5, status: 'ok' })
    })
  })

  describe('IQL (§5.1 → §5.3)', () => {
    const q = async (text: string, signal: 'logs' | 'traces' | 'events' = 'logs') =>
      ids(await r.search(scope(signal, { q: text }), { limit: 20 })).sort()

    it('free text is every token, case-insensitive, and a phrase is adjacent tokens', async () => {
      expect(await q('connection refused')).toEqual([ID(1), ID(4)])
      expect(await q('CONNECTION')).toEqual([ID(1), ID(2), ID(4)])
      expect(await q('"connection refused"')).toEqual([ID(1)])
      expect(await q('"tcp connection"')).toEqual([ID(1)])
      expect(await q('Über')).toEqual([ID(2)])
    })

    it('fields, boolean logic, prefix, contains, ranges and presence', async () => {
      expect(await q('service.name:billing')).toEqual([ID(3), ID(4)])
      expect(await q('service.name:(billing OR nope) AND NOT severity:WARN')).toEqual([ID(4)])
      expect(await q('-service.name:payments')).toEqual([ID(3), ID(4)])
      expect(await q('service.name:pay*')).toEqual([ID(1), ID(2), ID(5)])
      expect(await q('body:refus*')).toEqual([ID(1), ID(4)])
      expect(await q('k8s.pod.label.app:pay')).toEqual([ID(1)])
      // numeric on a map leaf: 1000 > 500 (ES `flattened` would compare strings)
      expect(await q('attributes.http.status_code:>500')).toEqual([ID(1), ID(3)])
      expect(await q('attributes.http.status_code:[200 TO 502]')).toEqual([ID(1), ID(2)])
      expect(await q('_exists_:trace_id')).toEqual([ID(1)])
      expect(await q('NOT _exists_:attributes.http.status_code')).toEqual([ID(4), ID(5)])
    })

    it('contains is answered and flagged as a slow path', async () => {
      const res = await r.search(scope('logs', { q: 'service.name:*ill*' }), { limit: 5 })
      expect(ids(res).sort()).toEqual([ID(3), ID(4)])
      expect(res.warnings).toEqual(['contains_unindexed:service.name'])
    })

    it('traces search name + statusMessage; events their identity fields', async () => {
      expect(await q('deadline', 'traces')).toEqual([ID(103)])
      expect(await q('durationMs:>=60', 'traces')).toEqual([ID(101), ID(103)])
      expect(await q('node.host_reboot', 'events')).toEqual([ID(301)])
      expect(await q('payload.serviceId:svc1', 'events')).toEqual([ID(300)])
    })

    it('a refused query is a 400 naming the reason and position, never zero hits', async () => {
      await expect(r.search(scope('logs', { q: 'body:conn~' }), { limit: 1 })).rejects.toMatchObject({ code: 'invalid_query', details: { reason: 'fuzzy_unsupported' } })
      await expect(r.search(scope('logs', { q: 'trace_id:*abc*' }), { limit: 1 })).rejects.toMatchObject({ details: { reason: 'leading_wildcard_on_id' } })
      await expect(r.search(scope('logs', { q: 'nope:x' }), { limit: 1 })).rejects.toMatchObject({ details: { reason: 'unknown_field' } })
    })
  })

  describe('structured filters', () => {
    const f = async (filters: unknown[], signal: 'logs' | 'traces' = 'logs') => ids(await r.search(scope(signal, { filters }), { limit: 20 })).sort()

    it('every op with the ES meaning', async () => {
      expect(await f([{ field: 'severity', op: 'neq', value: 'ERROR' }])).toEqual([ID(2), ID(3), ID(5)])
      expect(await f([{ field: 'severity', op: 'in', value: 'WARN, INFO' }])).toEqual([ID(2), ID(3), ID(5)])
      expect(await f([{ field: 'service.name', op: 'like', value: 'ill' }])).toEqual([ID(3), ID(4)])
      expect(await f([{ field: 'service.name', op: 'like', value: 'ILL' }])).toEqual([])
      expect(await f([{ field: 'service.name', op: 'ilike', value: 'ILL' }])).toEqual([ID(3), ID(4)])
      // on full text, eq and like are a phrase (`match_phrase`)
      expect(await f([{ field: 'body', op: 'eq', value: 'connection refused' }])).toEqual([ID(1)])
      expect(await f([{ field: 'trace_id', op: 'exists' }])).toEqual([ID(1)])
      expect(await f([{ field: 'trace_id', op: 'missing' }])).toEqual([ID(2), ID(3), ID(4), ID(5)])
      expect(await f([{ field: 'durationMs', op: 'gt', value: '50' }], 'traces')).toEqual([ID(101), ID(103)])
      expect(await f([{ field: 'durationMs', op: 'eq', value: 'fast' }], 'traces')).toEqual([])
    })

    it('anyOf: at least one group; every group empty matches nothing', async () => {
      const res = await r.search(scope('logs', { anyOf: [[{ field: 'severity', op: 'eq', value: 'WARN' }], [{ field: 'service.name', op: 'eq', value: 'payments' }, { field: 'severity', op: 'eq', value: 'ERROR' }]] }), { limit: 10 })
      expect(ids(res).sort()).toEqual([ID(1), ID(3)])
      expect((await r.search(scope('logs', { anyOf: [[{ field: 'x', op: 'in', value: '' }]] }), { limit: 10 })).items).toEqual([])
    })
  })

  describe('histogram, facets, aggregate', () => {
    it('histogram has every bucket in the range, empty ones included, in the ES bucket shape', async () => {
      const from = new Date(T0 - 60_000).toISOString()
      const to = new Date(T0 + 2 * 60_000 - 1).toISOString()
      const res = await r.histogram(scope('logs', { from, to }), { interval: '1m' })
      expect(res.items).toEqual([
        { key: T0 - 60_000, key_as_string: new Date(T0 - 60_000).toISOString(), doc_count: 0 },
        { key: T0, key_as_string: new Date(T0).toISOString(), doc_count: 4 },
        { key: T0 + 60_000, key_as_string: new Date(T0 + 60_000).toISOString(), doc_count: 0 },
      ])
    })

    it('topValues: by count then key, documents without the field left out unless `missing` names a bucket', async () => {
      const res = await r.topValues(scope('logs'), ['service.name', 'trace_id'], { 'service.name': 5, trace_id: 5 })
      expect(res.items['service.name']).toEqual([
        { value: 'payments', count: 3 },
        { value: 'billing', count: 2 },
      ])
      expect(res.items.trace_id).toEqual([{ value: 'a'.repeat(32), count: 1 }])
      const missing = await r.topValues(scope('logs'), ['trace_id'], 5, { missing: '(none)' })
      expect(missing.items.trace_id![0]).toEqual({ value: '(none)', count: 4 })
    })

    it('measures with ES semantics: empty sum 0, empty avg null, ratio, percentile, uniq, values, docs', async () => {
      const res = await r.aggregate(scope('metrics', { filters: [{ field: 'serviceId', op: 'eq', value: 'svc1' }] }), {
        measures: {
          n: { fn: 'count' },
          lat: { fn: 'count', where: [{ field: 'metric', op: 'eq', value: 'latency' }] },
          share: { fn: 'ratio', where: [{ field: 'metric', op: 'eq', value: 'latency' }] },
          avg: { fn: 'avg', field: 'value', where: [{ field: 'metric', op: 'eq', value: 'latency' }] },
          sum: { fn: 'sum', field: 'value' },
          none: { fn: 'sum', field: 'value', where: [{ field: 'metric', op: 'eq', value: 'nope' }] },
          noneAvg: { fn: 'avg', field: 'value', where: [{ field: 'metric', op: 'eq', value: 'nope' }] },
          max: { fn: 'max', field: 'value' },
          p50: { fn: 'percentile', field: 'value', p: 50, where: [{ field: 'metric', op: 'eq', value: 'latency' }] },
          routes: { fn: 'uniq', field: 'labels.route' },
          vals: { fn: 'values', field: 'metric', size: 5 },
          last: { fn: 'docs', fields: ['value', 'metric'], size: 1 },
          lastTwo: { fn: 'docs', fields: ['value'], size: 2, sort: [{ field: 'value', direction: 'asc' }] },
        },
      })
      expect(res.rows).toHaveLength(1)
      const v = res.rows[0]!.values
      expect(res.rows[0]!.count).toBe(5)
      expect(v).toMatchObject({ n: 5, lat: 4, share: 0.8, avg: 25, sum: 105, none: 0, noneAvg: null, max: 40, routes: 2 })
      expect(v.p50 as number).toBeGreaterThanOrEqual(20)
      expect(v.p50 as number).toBeLessThanOrEqual(30)
      expect(v.vals).toEqual(['latency', 'requests'])
      expect(v.last).toEqual([{ value: 40, metric: 'latency' }])
      expect(v.lastTwo).toEqual([{ value: 5 }, { value: 10 }])
    })

    it('an event-shaped point aggregates its numeric field (extra_num) and groups on `.keyword` spellings', async () => {
      const res = await r.aggregate(scope('metrics', { filters: [{ field: 'kind', op: 'eq', value: 'model.predict' }] }), {
        by: [{ kind: 'terms', field: 'status.keyword', size: 5 }],
        measures: { p95: { fn: 'percentile', field: 'durationMs', p: 95 }, avg: { fn: 'avg', field: 'durationMs' } },
      })
      expect(res.rows).toEqual([{ key: { 'status.keyword': 'ok' }, count: 1, values: { p95: 12.5, avg: 12.5 } }])
    })

    it('terms ordered by a measure; time buckets with an offset and bounds; terms × time nested', async () => {
      const byAvg = await r.aggregate(scope('metrics', { filters: [{ field: 'metric', op: 'eq', value: 'latency' }] }), {
        by: [{ kind: 'terms', field: 'labels.route', size: 1, order: { by: 'avg', direction: 'desc' } }],
        measures: { avg: { fn: 'avg', field: 'value' } },
      })
      expect(byAvg.rows).toEqual([{ key: { 'labels.route': '/b' }, count: 2, values: { avg: 30 } }])

      const timed = await r.aggregate(scope('metrics', { filters: [{ field: 'metric', op: 'eq', value: 'latency' }] }), {
        by: [{ kind: 'time', every: '2m', offset: '60000ms', bounds: { min: T0 - 60_000, max: T0 + 4 * 60_000 } }],
        measures: { sum: { fn: 'sum', field: 'value' }, avg: { fn: 'avg', field: 'value' } },
      })
      // buckets start at offset + n·2m: [T0−1m, T0+1m) holds 10, [T0+1m, T0+3m) 20+30, [T0+3m, …) 40
      expect(timed.rows.map((x) => [x.bucket! - T0, x.count, x.values.sum, x.values.avg])).toEqual([
        [-60_000, 1, 10, 10],
        [60_000, 2, 50, 25],
        [180_000, 1, 40, 40],
      ])

      const nested = await r.aggregate(scope('metrics', { filters: [{ field: 'metric', op: 'eq', value: 'latency' }] }), {
        by: [
          { kind: 'terms', field: 'labels.route', size: 5 },
          { kind: 'time', every: '2m', bounds: { min: T0, max: T0 + 2 * 60_000 } },
        ],
        measures: {},
      })
      expect(nested.rows.map((x) => [x.key['labels.route'], x.bucket! - T0, x.count])).toEqual([
        ['/a', 0, 1],
        ['/a', 120_000, 1],
        ['/b', 0, 1],
        ['/b', 120_000, 1],
      ])
    })
  })

  describe('documents, traces, probes', () => {
    it('byId is tenant-checked: another workspace’s id is the same null as an unknown one', async () => {
      expect((await r.byId('logs', WS, ID(1)))?.source.body).toBe('dial tcp: Connection REFUSED')
      expect(await r.byId('logs', WS, ID(6))).toBeNull()
      expect(await r.byId('logs', WS, 'not-a-uuid')).toBeNull()
    })

    it('trace reads its window from trace_index, oldest first', async () => {
      const t = await r.trace(WS, T1, 100)
      expect(t.total).toBe(3)
      expect(t.spans.map((s) => s.span_id)).toEqual(['s1', 's2', 's3'])
      expect(t.spans[0]).toMatchObject({ startTime: at(10), endTime: at(110), durationMs: 100, kind: 'server' })
      expect(await r.trace(OTHER, T1, 100)).toEqual({ spans: [], total: 0 })
    })

    it('traceGroups: newest trace first, the parentless span as root, services and errors', async () => {
      const g = await r.traceGroups(scope('traces'), 10)
      expect(g.distinct).toBe(2)
      expect(g.items.map((x) => x.traceId)).toEqual([T2, T1])
      expect(g.items[1]).toMatchObject({ spanCount: 3, errorCount: 1, start: at(10), end: at(110), root: { 'service.name': 'payments', name: 'GET /pay', startTime: at(10) } })
      expect(g.items[1]!.services.sort()).toEqual(['db', 'payments'])
    })

    it('arrival stops at the first match; sampledKeys lists map keys', async () => {
      expect(await r.arrival(scope('logs', { filters: [{ field: 'service.name', op: 'eq', value: 'billing' }] }))).toBe(true)
      expect(await r.arrival(scope('logs', { filters: [{ field: 'service.name', op: 'eq', value: 'nope' }] }))).toBe(false)
      expect(await r.sampledKeys({ signal: 'logs', workspaceId: WS } as never, 'attributes')).toEqual(['attributes.http.status_code', 'attributes.k8s.pod.label.app'])
      expect(await r.sampledKeys({ signal: 'events', workspaceId: WS } as never, 'payload')).toEqual(['payload.n', 'payload.serviceId'])
    })
  })

  describe('tenancy (§3) and the guard (§8.3)', () => {
    it('the row policy holds when a compiled predicate is missing, and an unset workspace reads nothing', async () => {
      const reader = clickhouse('reader')
      const rows = await reader
        .query({ query: 'SELECT DISTINCT workspace_id AS w FROM logs', format: 'JSONEachRow', clickhouse_settings: readerSettings(WS) })
        .then((x) => x.json<{ w: string }>())
      expect(rows).toEqual([{ w: WS }])
      await expect(reader.query({ query: 'SELECT count() FROM logs', format: 'JSONEachRow' }).then((x) => x.json())).rejects.toThrow()
    })

    it('a scan past TELEMETRY_QUERY_MAX_ROWS stops and answers partial, not an error', async () => {
      await clickhouse('admin').command({
        query: `INSERT INTO ${DB}.logs (workspace_id, timestamp, id, service_name, severity, body, retention_s)
                SELECT 'ws_c4_big', now64(9) - toIntervalSecond(number % 600), generateUUIDv7(), 'bulk', 'INFO', concat('line ', toString(number)), 0
                FROM numbers(60000)`,
      })
      const big = { signal: 'logs', workspaceId: 'ws_c4_big', from: 'now-1h', to: 'now', q: 'body:*line*' } as never
      const res = await r.search(big, { limit: 5, guarded: true })
      expect(res.partial).toBe(true)
      const full = await r.aggregate(big, { measures: {} })
      expect(full.rows[0]!.count).toBe(60000)
    })

    it('EXPLAIN: text index, trace-id bloom filter and primary key serve their query forms (§7.1)', async () => {
      const explain = async (s: Record<string, unknown>) => {
        const c = compileScope({ signal: 'logs', workspaceId: WS, from: FROM, to: TO, ...s } as never, new Params())
        const res = await clickhouse('admin').query({
          query: `EXPLAIN indexes = 1 SELECT count() FROM ${DB}.logs WHERE ${c.where}`,
          query_params: c.params.values,
          format: 'TabSeparatedRaw',
        })
        return res.text()
      }
      expect(await explain({ q: 'connection refused' })).toContain('idx_body_text')
      expect(await explain({ q: '"connection refused"' })).toContain('idx_body_text')
      expect(await explain({ filters: [{ field: 'trace_id', op: 'eq', value: 'a'.repeat(32) }] })).toContain('idx_trace_id')
      const pk = await explain({ filters: [{ field: 'service.name', op: 'eq', value: 'billing' }] })
      expect(pk).toMatch(/PrimaryKey[\s\S]*service_name/)
    })
  })
})
