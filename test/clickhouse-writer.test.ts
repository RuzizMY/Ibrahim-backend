import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * docs/CLICKHOUSE.md C3 — the schema, the row mapping, the writer and dual write. The SQL is
 * the thing under test, so the live cases run against a REAL ClickHouse (docker-compose
 * `clickhouse`) and skip, loudly, when none answers. The routing cases inject fake stores.
 */

const URL = process.env.CLICKHOUSE_TEST_URL ?? 'http://localhost:8123'
const DB = 'telemetry_c3_test'

Object.assign(process.env, {
  CLICKHOUSE_URL: URL,
  CLICKHOUSE_DATABASE: DB,
  CLICKHOUSE_ADMIN_PASSWORD: process.env.CLICKHOUSE_TEST_ADMIN_PASSWORD ?? 'ibrahim-ch-admin',
  CLICKHOUSE_WRITER_USER: 'c3_test_writer',
  CLICKHOUSE_WRITER_PASSWORD: 'writer-secret',
  CLICKHOUSE_READER_USER: 'c3_test_reader',
  CLICKHOUSE_READER_PASSWORD: 'reader-secret',
  CLICKHOUSE_COLD_AFTER: '3d',
  TELEMETRY_RETENTION_LOGS: '30d',
  TELEMETRY_RETENTION_TRACES: '14d',
  TELEMETRY_RETENTION_METRICS: '90d',
  EVENTS_RETENTION: '',
  TELEMETRY_LOG_RETENTION_TIERS: '7d,30d,90d',
  CLICKHOUSE_EMIT_FLUSH_MS: '60000',
})

const lagWrites: Array<{ header: Record<string, unknown>; docs: unknown[] }> = []
vi.mock('../src/telemetry-store/clickhouse/lag.js', async (orig) => ({
  ...(await orig<typeof import('../src/telemetry-store/clickhouse/lag.js')>()),
  writeLag: async (header: Record<string, unknown>, docs: unknown[]) => {
    lagWrites.push({ header, docs })
    return 'lag-key'
  },
}))

const reachable = await fetch(`${URL}/ping`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false)
if (!reachable) console.warn(`clickhouse-writer: no ClickHouse at ${URL} — run \`docker compose up -d clickhouse\`; live cases skipped`)

const { durationToSeconds, retentionFor } = await import('../src/telemetry-store/clickhouse/retention.js')
const rows = await import('../src/telemetry-store/clickhouse/rows.js')
const { dedupTokenFor } = await import('../src/telemetry-store/clickhouse/writer.js')
const { assertWriteModes, routedWriter } = await import('../src/telemetry-store/clickhouse/routing.js')

const WS = 'ws_c3'
const ID = (n: number) => `019a6e5c-0000-7000-8000-${String(n).padStart(12, '0')}`

const logDoc = (n: number, extra: Record<string, unknown> = {}) => ({
  id: ID(n),
  '@timestamp': '2026-11-10T01:02:03.123456789Z',
  workspaceId: WS,
  nodeId: null,
  appId: 'app-1',
  'service.name': 'payments',
  'k8s.pod.name': 'payments-7d9-abc',
  severity: 'ERROR',
  body: 'dial tcp: Connection REFUSED',
  source: 'otlp',
  trace_id: 'a'.repeat(32),
  attributes: { http: { status_code: 502, retried: true }, tags: ['a', 'b'], gone: null },
  ...extra,
})

describe('retention as a column (§8.1)', () => {
  it('parses durations; blank keeps forever', () => {
    expect(durationToSeconds('30d')).toBe(2_592_000)
    expect(durationToSeconds('12h')).toBe(43_200)
    expect(durationToSeconds('90m')).toBe(5_400)
    expect(durationToSeconds('')).toBe(0)
    expect(() => durationToSeconds('1w')).toThrow()
  })

  it('a log tier stream is its own retention; an unknown tier keeps the default', () => {
    expect(retentionFor('logs')).toBe(30 * 86_400)
    expect(retentionFor('logs', 'ibrahim-logs-7d')).toBe(7 * 86_400)
    expect(retentionFor('logs', 'ibrahim-logs-5d')).toBe(30 * 86_400)
    expect(retentionFor('traces', 'ibrahim-logs-7d')).toBe(14 * 86_400)
    expect(retentionFor('events')).toBe(0)
  })
})

describe('row mapping (§6.5)', () => {
  it('flattens like ES `flattened`: dotted keys, string leaves, null dropped, arrays as JSON', () => {
    expect(rows.flattenLeaves({ http: { status_code: 502, ok: false }, tags: ['a', 1], gone: null })).toEqual({
      'http.status_code': '502',
      'http.ok': 'false',
      tags: '["a",1]',
    })
  })

  it('maps a log to its columns and keeps the document id', () => {
    const row = rows.logRow(logDoc(1), 2_592_000)
    expect(row).toMatchObject({
      id: ID(1),
      workspace_id: WS,
      node_id: '',
      app_id: 'app-1',
      service_name: 'payments',
      k8s_pod: 'payments-7d9-abc',
      severity: 'ERROR',
      late: false,
      attributes: { 'http.status_code': '502', 'http.retried': 'true', tags: '["a","b"]' },
      extra: {},
      retention_s: 2_592_000,
    })
  })

  it('a top-level field no column names lands in `extra`, never dropped', () => {
    expect(rows.logRow(logDoc(1, { kubernetes: { labels: { app: 'x' } } }), 0).extra).toEqual({ 'kubernetes.labels.app': 'x' })
  })

  it('an event-shaped metric point keeps its fields, numerically too', () => {
    const row = rows.metricRow(
      { '@timestamp': '2026-11-10T00:00:00Z', workspaceId: WS, kind: 'endpoint.request', resourceType: 'deployed_endpoint', resourceId: 'ep1', status: 200, durationMs: 12.5, cacheHit: false, service: { name: 'assistant' } },
      0,
    )
    expect(row).toMatchObject({ value: null, metric: '', kind: 'endpoint.request', resource_id: 'ep1' })
    expect(row.extra).toEqual({ status: '200', durationMs: '12.5', cacheHit: 'false', 'service.name': 'assistant' })
    expect(row.extra_num).toEqual({ status: 200, durationMs: 12.5 })
  })

  it('a span keeps its own start beside the coerced @timestamp', () => {
    const row = rows.spanRow(
      { '@timestamp': '2026-11-10T00:00:00Z', startTime: '2026-11-09T00:00:00Z', endTime: '2026-11-09T00:00:01Z', workspaceId: WS, trace_id: 't', span_id: 's', parent_span_id: null, name: 'GET /', kind: 'server', status: 'ok', durationMs: 1000, events: [{ name: 'e' }], attributes: {} },
      0,
    )
    expect(row).toMatchObject({ timestamp: '2026-11-10T00:00:00Z', start_time: '2026-11-09T00:00:00Z', parent_span_id: '', events: '[{"name":"e"}]' })
  })

  it('an id that is not a UUID is replaced rather than refused', () => {
    expect(rows.rowId({ id: 'not-a-uuid' })).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('the dedup token is a function of the ids, and absent without them', () => {
    expect(dedupTokenFor('logs', [logDoc(1), logDoc(2)])).toBe(dedupTokenFor('logs', [logDoc(1), logDoc(2)]))
    expect(dedupTokenFor('logs', [logDoc(1)])).not.toBe(dedupTokenFor('logs', [logDoc(2)]))
    expect(dedupTokenFor('logs', [{ body: 'x' }])).toBeUndefined()
  })
})

describe('write modes (§2.2)', () => {
  const modes = (m: Partial<Record<string, string>>) => ({ logs: 'es', traces: 'es', metrics: 'es', events: 'es', ...m }) as never

  it('refuses clickhouse-only while reads stay on ES, and any ClickHouse mode without CLICKHOUSE_URL', () => {
    expect(() => assertWriteModes(modes({}), false)).not.toThrow()
    expect(() => assertWriteModes(modes({ traces: 'dual' }), true)).not.toThrow()
    expect(() => assertWriteModes(modes({ traces: 'clickhouse' }), true)).toThrow(/TELEMETRY_WRITE_TRACES=clickhouse with TELEMETRY_READ_TRACES=es is refused/)
    expect(() => assertWriteModes(modes({ logs: 'dual' }), false)).toThrow(/CLICKHOUSE_URL is blank/)
  })

  const fakeStore = (fail?: Error) => {
    const calls: Array<{ docs: Array<Record<string, unknown>>; opts: unknown }> = []
    const emits: unknown[] = []
    return {
      calls,
      emits,
      store: {
        async write(_s: unknown, docs: Array<Record<string, unknown>>, opts: unknown) {
          calls.push({ docs, opts })
          if (fail) throw fail
          return { indexed: docs.length, failed: 0 }
        },
        emit(_s: unknown, doc: unknown) {
          emits.push(doc)
        },
        async purge() {},
      },
    }
  }

  it('es mode never touches ClickHouse', async () => {
    const es = fakeStore()
    const ch = fakeStore()
    const w = routedWriter(es.store as never, ch.store as never, () => modes({}))
    await w.write('logs', [logDoc(1)])
    w.emit('events', { kind: 'x' })
    expect(es.calls).toHaveLength(1)
    expect(es.emits).toHaveLength(1)
    expect(ch.calls).toHaveLength(0)
    expect(ch.emits).toHaveLength(0)
  })

  it('dual writes ES then ClickHouse with the SAME ids and an id-derived dedup token', async () => {
    const es = fakeStore()
    const ch = fakeStore()
    const w = routedWriter(es.store as never, ch.store as never, () => modes({ logs: 'dual' }))
    const res = await w.write('logs', [{ ...logDoc(1), id: undefined }, logDoc(2)])
    expect(res).toEqual({ indexed: 2, failed: 0 })
    const id = es.calls[0]!.docs[0]!.id
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(ch.calls[0]!.docs.map((d) => d.id)).toEqual([id, ID(2)])
    expect((ch.calls[0]!.opts as { dedupToken: string }).dedupToken).toBe(dedupTokenFor('logs', es.calls[0]!.docs))
  })

  it('dual: an ES failure fails the job and ClickHouse is not written', async () => {
    const es = fakeStore(new Error('es down'))
    const ch = fakeStore()
    const w = routedWriter(es.store as never, ch.store as never, () => modes({ logs: 'dual' }))
    await expect(w.write('logs', [logDoc(1)])).rejects.toThrow('es down')
    expect(ch.calls).toHaveLength(0)
  })

  it('dual: a ClickHouse failure is counted and parked, never surfaced to the job', async () => {
    lagWrites.length = 0
    const es = fakeStore()
    const ch = fakeStore(new Error('clickhouse down'))
    const w = routedWriter(es.store as never, ch.store as never, () => modes({ traces: 'dual' }))
    await expect(w.write('traces', [logDoc(1)], { stream: undefined })).resolves.toEqual({ indexed: 1, failed: 0 })
    expect(lagWrites).toHaveLength(1)
    expect(lagWrites[0]!.header).toMatchObject({ kind: 'failed', signal: 'traces', workspaceId: WS, error: 'clickhouse down', count: 1 })
    expect(es.emits).toContainEqual(
      expect.objectContaining({ metric: 'telemetry.store.dual_write_failed', value: 1, labels: { kind: 'telemetry-store', signal: 'traces', reason: 'failed' } }),
    )
  })

  it('dual emit sends one stamped document to both stores', () => {
    const es = fakeStore()
    const ch = fakeStore()
    routedWriter(es.store as never, ch.store as never, () => modes({ events: 'dual' })).emit('events', { kind: 'x' })
    expect(es.emits).toHaveLength(1)
    expect(ch.emits).toEqual(es.emits)
    expect((es.emits[0] as { id: string }).id).toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe.skipIf(!reachable)('ClickHouse writer (live)', async () => {
  const { bootstrapTelemetryStore, WORKSPACE_POLICY, ADMIN_POLICY } = await import('../src/clickhouse/bootstrap.js')
  const { clickhouse, closeClickHouse, readerSettings } = await import('../src/lib/clickhouse.js')
  const { clickhouseWriter, flushEmits, pendingEmits } = await import('../src/telemetry-store/clickhouse/writer.js')

  const cleanup = async () => {
    const admin = clickhouse('admin')
    for (const q of [
      `DROP ROW POLICY IF EXISTS ${WORKSPACE_POLICY} ON ${DB}.*`,
      `DROP ROW POLICY IF EXISTS ${ADMIN_POLICY} ON ${DB}.*`,
      `DROP DATABASE IF EXISTS ${DB} SYNC`,
      'DROP USER IF EXISTS c3_test_writer',
      'DROP USER IF EXISTS c3_test_reader',
    ])
      await admin.command({ query: q })
  }

  const select = async <T>(query: string, params: Record<string, unknown> = {}): Promise<T[]> =>
    clickhouse('reader')
      .query({ query, query_params: params, format: 'JSONEachRow', clickhouse_settings: readerSettings(WS) })
      .then((r) => r.json<T>())

  const count = async (table: string, where = '1') => Number((await select<{ n: string }>(`SELECT count() AS n FROM ${table} WHERE ${where}`))[0]?.n)

  beforeAll(async () => {
    await cleanup()
    const res = await bootstrapTelemetryStore()
    expect(res).toMatchObject({ ok: true, applied: ['0001', '0002', '0003', '0004'] })
  })

  afterAll(async () => {
    await cleanup().catch(() => {})
    await closeClickHouse()
  })

  it('every table is on the tiered policy with the cold move and the keep-forever delete rule', async () => {
    const ddl = await clickhouse('admin')
      .query({ query: `SELECT name, create_table_query AS q FROM system.tables WHERE database = {db:String} AND engine LIKE '%MergeTree' AND NOT startsWith(name, '_')`, query_params: { db: DB }, format: 'JSONEachRow' })
      .then((r) => r.json<{ name: string; q: string }>())
    expect(ddl.map((t) => t.name).sort()).toEqual(['events', 'logs', 'metrics', 'spans', 'trace_index'])
    for (const t of ddl) {
      expect(t.q, t.name).toContain(`storage_policy = 'tiered'`)
      expect(t.q, t.name).toContain(`toIntervalSecond(259200) TO VOLUME 'cold'`)
      expect(t.q, t.name).toMatch(/if\(retention_s = 0/)
    }
  })

  it('writes a batch, and a retried batch (same ids → same token) writes nothing twice', async () => {
    const docs = [logDoc(1), logDoc(2), logDoc(3)]
    expect(await clickhouseWriter.write('logs', docs)).toEqual({ indexed: 3, failed: 0 })
    expect(await clickhouseWriter.write('logs', docs)).toEqual({ indexed: 3, failed: 0 })
    expect(await count('logs')).toBe(3)
    const [row] = await select<Record<string, unknown>>(`SELECT toString(id) AS sid, service_name, attributes['http.status_code'] AS code, retention_s FROM logs WHERE id = {id:UUID}`, { id: ID(1) })
    expect(row).toEqual({ sid: ID(1), service_name: 'payments', code: '502', retention_s: 30 * 86_400 })
  })

  it('a log on a tier stream is stamped with the tier retention', async () => {
    await clickhouseWriter.write('logs', [logDoc(10)], { stream: 'ibrahim-logs-7d' })
    const [row] = await select<{ r: number }>(`SELECT retention_s AS r FROM logs WHERE id = {id:UUID}`, { id: ID(10) })
    expect(row?.r).toBe(7 * 86_400)
  })

  it('bisects a data error: the bad row is rejected, the rest are written', async () => {
    const docs = [logDoc(20), logDoc(21), logDoc(22, { '@timestamp': 'not a time' }), logDoc(23), logDoc(24)]
    const res = await clickhouseWriter.write('logs', docs)
    expect(res).toMatchObject({ indexed: 4, failed: 1 })
    expect(res.rejected?.[0]?.doc.id).toBe(ID(22))
    expect(res.rejected?.[0]?.error).toMatch(/^clickhouse 41:/)
    expect(await count('logs', `id IN (${[20, 21, 23, 24].map((n) => `'${ID(n)}'`).join(',')})`)).toBe(4)
    // the retry bisects to the same sub-tokens: still four rows
    await clickhouseWriter.write('logs', docs)
    expect(await count('logs', `id IN (${[20, 21, 23, 24].map((n) => `'${ID(n)}'`).join(',')})`)).toBe(4)
  })

  it('an outage is thrown, not bisected into rejections', async () => {
    const { isDataError } = await import('../src/telemetry-store/clickhouse/writer.js')
    expect(isDataError(new Error('ECONNREFUSED'))).toBe(false)
  })

  it('spans feed the trace index window', async () => {
    const span = (n: number, start: string, end: string) => ({
      id: ID(100 + n),
      '@timestamp': start,
      startTime: start,
      endTime: end,
      workspaceId: WS,
      nodeId: null,
      'service.name': 'payments',
      trace_id: 'b'.repeat(32),
      span_id: String(n).padStart(16, '0'),
      parent_span_id: n === 1 ? null : '0'.repeat(15) + '1',
      name: 'GET /pay',
      kind: 'server',
      durationMs: 5,
      status: n === 2 ? 'error' : 'ok',
      attributes: {},
    })
    await clickhouseWriter.write('traces', [span(1, '2026-11-10T00:00:00Z', '2026-11-10T00:00:02Z'), span(2, '2026-11-10T00:00:01Z', '2026-11-10T00:00:03Z')])
    const [w] = await select<{ start: string; finish: string }>(
      `SELECT toString(min(start)) AS start, toString(max(finish)) AS finish FROM trace_index WHERE trace_id = {t:String}`,
      { t: 'b'.repeat(32) },
    )
    expect(w).toEqual({ start: '2026-11-10 00:00:00.000000000', finish: '2026-11-10 00:00:03.000000000' })
  })

  it('emit buffers and flushes as one insert; events keep payload as JSON text', async () => {
    clickhouseWriter.emit('events', { '@timestamp': new Date().toISOString(), workspaceId: WS, kind: 'node.agent_connected', resourceType: 'node', resourceId: 'n1', payload: { version: '2.6.0' } })
    clickhouseWriter.emit('metrics', { '@timestamp': new Date().toISOString(), workspaceId: WS, serviceId: 'svc1', metric: 'latency', value: 12, labels: { route: '/a' } })
    expect(pendingEmits()).toBe(2)
    await flushEmits()
    expect(pendingEmits()).toBe(0)
    // wait_for_async_insert = 0: the flush returns before the rows are visible
    await expect.poll(() => count('events'), { timeout: 5000 }).toBe(1)
    const [ev] = await select<{ payload: string; r: number }>(`SELECT payload, retention_s AS r FROM events`)
    expect(ev).toEqual({ payload: '{"version":"2.6.0"}', r: 0 })
    await expect.poll(() => count('metrics', `service_id = 'svc1'`), { timeout: 5000 }).toBe(1)
  })

  it('purge deletes a service’s old metric points and nothing else', async () => {
    const point = (n: number, ts: string, serviceId: string) => ({ id: ID(200 + n), '@timestamp': ts, workspaceId: WS, serviceId, metric: 'm', value: n, labels: {} })
    await clickhouseWriter.write('metrics', [
      point(1, '2026-10-01T00:00:00Z', 'old-svc'),
      point(2, '2026-11-09T00:00:00Z', 'old-svc'),
      point(3, '2026-10-01T00:00:00Z', 'other-svc'),
    ])
    await clickhouseWriter.purge({ signal: 'metrics', workspaceId: WS, filters: [{ field: 'serviceId', op: 'eq', value: 'old-svc' }] }, '2026-11-01T00:00:00Z')
    await expect.poll(() => count('metrics', `service_id IN ('old-svc', 'other-svc')`), { timeout: 10_000 }).toBe(2)
    expect(await count('metrics', `service_id = 'old-svc'`)).toBe(1)
    await expect(clickhouseWriter.purge({ signal: 'logs', workspaceId: WS }, '2026-11-01T00:00:00Z')).rejects.toThrow(/not supported/)
    await expect(
      clickhouseWriter.purge({ signal: 'metrics', workspaceId: WS, filters: [{ field: 'labels.route', op: 'eq', value: 'x' }] }, '2026-11-01T00:00:00Z'),
    ).rejects.toThrow(/cannot filter/)
  })

  it('the writer still cannot read', async () => {
    await expect(clickhouse('writer').query({ query: 'SELECT count() FROM metrics' })).rejects.toThrow(/privileges/i)
  })
})
