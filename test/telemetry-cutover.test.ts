import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * docs/CLICKHOUSE.md §7 — the cutover gates (C5 traces, C6 metrics, C7/C8 after). The rules are
 * pure and run over fixed inputs; the §7.4 budget probes run against a REAL ClickHouse, because
 * a probe whose query the reader refuses would be a gate that can never pass.
 */

const URL = process.env.CLICKHOUSE_TEST_URL ?? 'http://localhost:8123'
const DB = 'telemetry_cutover_test'

Object.assign(process.env, {
  CLICKHOUSE_URL: URL,
  CLICKHOUSE_DATABASE: DB,
  CLICKHOUSE_ADMIN_PASSWORD: process.env.CLICKHOUSE_TEST_ADMIN_PASSWORD ?? 'ibrahim-ch-admin',
  CLICKHOUSE_WRITER_USER: 'cut_test_writer',
  CLICKHOUSE_WRITER_PASSWORD: 'writer-secret',
  CLICKHOUSE_READER_USER: 'cut_test_reader',
  CLICKHOUSE_READER_PASSWORD: 'reader-secret',
  CLICKHOUSE_COLD_AFTER: '3d',
  TELEMETRY_RETENTION_LOGS: '30d',
  TELEMETRY_RETENTION_TRACES: '14d',
  TELEMETRY_RETENTION_METRICS: '90d',
  EVENTS_RETENTION: '',
})

const chUp = await fetch(`${URL}/ping`, { signal: AbortSignal.timeout(2000) })
  .then((r) => r.ok)
  .catch(() => false)
if (!chUp) console.warn(`telemetry-cutover: no ClickHouse at ${URL} — live probe cases skipped`)

const c = await import('../src/telemetry-store/cutover.js')
type Input = import('../src/telemetry-store/cutover.js').CutoverInput
type Reader = import('../src/telemetry-store/types.js').TelemetryReader

const NOW = Date.parse('2026-12-01T12:00:00Z')
const ago = (d: number) => new Date(NOW - d * c.DAY).toISOString()
const base = (o: Partial<Input>): Input => ({ signal: 'traces', write: 'es', read: 'es', now: NOW, clickhouse: { configured: true, reachable: true }, ...o })
const goodShadow = { outcomes: { match: 9_950, mismatch: 50 }, failuresByPrimitive: {}, daysWithComparisons: c.windowDays(NOW, 7) }
const goodBudgets = [
  { name: 'open trace by id', budgetMs: 150, p95Ms: 40, runs: 20 },
  { name: 'trace list, cold day', budgetMs: null, p95Ms: 2_000, runs: 20 },
]
const names = (r: ReturnType<typeof c.evaluateCutover>) => Object.fromEntries(r.gates.map((g) => [g.name, g.ok]))

describe('dual-write length per signal (§7.3)', () => {
  it('is the ES retention: traces 14, events 90, logs 30 or the longest tier, metrics backfilled instead', () => {
    expect(c.dualMinDays('traces')).toBe(14)
    expect(c.dualMinDays('events')).toBe(90)
    expect(c.dualMinDays('metrics')).toBe(0)
    expect(c.dualMinDays('logs', ['7d', '30d'])).toBe(30)
    expect(c.dualMinDays('logs', ['7d', '90d'])).toBe(90)
  })
})

describe('evaluateCutover', () => {
  it('es/es → write dual needs ClickHouse configured and answering', () => {
    expect(c.evaluateCutover(base({}))).toMatchObject({ next: { step: 'write-dual', env: 'TELEMETRY_WRITE_TRACES=dual' }, eligible: true })
    expect(c.evaluateCutover(base({ clickhouse: { configured: true, reachable: false } })).eligible).toBe(false)
  })

  it('dual/es → shadow waits the dual-write length; an unrecorded start is unknown, not 0 days', () => {
    expect(c.evaluateCutover(base({ write: 'dual', dualSince: ago(13) })).eligible).toBe(false)
    expect(c.evaluateCutover(base({ write: 'dual', dualSince: ago(14) }))).toMatchObject({ next: { env: 'TELEMETRY_READ_TRACES=shadow' }, eligible: true })
    const r = c.evaluateCutover(base({ write: 'dual' }))
    expect(r.gates[0]!.ok).toBeNull()
    expect(r.eligible).toBe(false)
  })

  it('metrics need a finished, verified backfill reaching the dual-write start', () => {
    const m = (backfills: Input['backfills']) => c.evaluateCutover(base({ signal: 'metrics', write: 'dual', dualSince: ago(1), backfills }))
    expect(m([]).eligible).toBe(false)
    expect(m([{ to: ago(2), doneAt: ago(0), verifyOk: true }]).eligible).toBe(false) // stops before T: a gap
    expect(m([{ to: ago(1), doneAt: ago(0) }]).gates[1]!.detail).toMatch(/not verified/)
    expect(m([{ to: ago(1), doneAt: ago(0), verifiedAt: ago(0), verifyOk: true }]).eligible).toBe(true)
    expect(m([{ to: ago(1), verifyOk: true }]).eligible).toBe(false) // not finished
  })

  it('dual/shadow → read clickhouse needs 7 covered days, ≥ 99 %, every budget, and explained mismatch classes', () => {
    const at = (o: Partial<Input>) => c.evaluateCutover(base({ write: 'dual', read: 'shadow', dualSince: ago(21), shadow: goodShadow, budgets: goodBudgets, iqlStrict: true, alertRuleIds: [], ...o }))
    expect(at({})).toMatchObject({ next: { env: 'TELEMETRY_READ_TRACES=clickhouse' }, eligible: true })
    expect(at({ shadow: { ...goodShadow, outcomes: { match: 980, mismatch: 20 } } }).eligible).toBe(false)
    expect(at({ shadow: { ...goodShadow, daysWithComparisons: c.windowDays(NOW, 7).slice(1) } }).eligible).toBe(false)
    // a mismatch class exists → a person must explain it before the gate can pass
    const unexplained = at({ shadow: { ...goodShadow, failuresByPrimitive: { histogram: 50 } } })
    expect(names(unexplained)['mismatch classes explained in docs/CLICKHOUSE.md']).toBeNull()
    expect(unexplained.eligible).toBe(false)
    expect(at({ budgets: [{ name: 'open trace by id', budgetMs: 150, p95Ms: 151, runs: 20 }] }).eligible).toBe(false)
    expect(at({ budgets: null }).eligible).toBe(false)
    expect(at({ shadow: null }).eligible).toBe(false)
    expect(at({ shadow: { outcomes: { skipped: 4 }, failuresByPrimitive: {}, daysWithComparisons: c.windowDays(NOW, 7) } }).eligible).toBe(false)
  })

  it('logs cannot read from ClickHouse until IQL is strict; the others are flagged, not blocked by default', () => {
    const logs = c.evaluateCutover(base({ signal: 'logs', write: 'dual', read: 'shadow', dualSince: ago(40), shadow: goodShadow, budgets: [], iqlStrict: false }))
    expect(names(logs)['TELEMETRY_IQL_STRICT on for ≥ 14 d']).toBe(false)
    const traces = c.evaluateCutover(base({ write: 'dual', read: 'shadow', dualSince: ago(21), shadow: goodShadow, budgets: goodBudgets, iqlStrict: false }))
    expect(names(traces)['TELEMETRY_IQL_STRICT on']).toBeNull()
  })

  it('C7 logs: strict for ≥ 14 d from the worker record, every strict refusal reviewed', () => {
    const logs = (o: Partial<Input>) =>
      c.evaluateCutover(base({ signal: 'logs', write: 'dual', read: 'shadow', dualSince: ago(40), shadow: goodShadow, budgets: [], iqlStrict: true, alertRuleIds: [], strictRefusals: {}, ...o }))
    expect(logs({ strictSince: ago(15) })).toMatchObject({ next: { env: 'TELEMETRY_READ_LOGS=clickhouse' }, eligible: true })
    expect(names(logs({ strictSince: ago(10) }))['TELEMETRY_IQL_STRICT on for ≥ 14 d']).toBe(false)
    // never recorded = unknown, not 0 days
    expect(names(logs({}))['TELEMETRY_IQL_STRICT on for ≥ 14 d']).toBeNull()
    const refused = logs({ strictSince: ago(15), strictRefusals: { regex: 3, fuzzy: 1 } })
    expect(refused.eligible).toBe(false)
    expect(refused.gates.find((g) => g.name.startsWith('strict refusals'))).toMatchObject({ ok: null, detail: expect.stringMatching(/^4 refused \(regex 3 · fuzzy 1\)/) })
    expect(names(logs({ strictSince: ago(15), strictRefusals: null }))['strict refusals in the last 14 d reviewed']).toBeNull()
  })

  it('C7: logs/traces alert rules must all be compared in shadow, with no state disagreement', () => {
    const logs = (o: Partial<Input>) =>
      c.evaluateCutover(base({ signal: 'logs', write: 'dual', read: 'shadow', dualSince: ago(40), shadow: goodShadow, budgets: [], iqlStrict: true, strictSince: ago(20), strictRefusals: {}, ...o }))
    const gate = (r: ReturnType<typeof c.evaluateCutover>) => names(r)['logs alert rules agree on state in shadow']
    const cover = (r: ReturnType<typeof c.evaluateCutover>) => names(r)['every enabled logs alert rule compared']
    const tally = (o: Partial<import('../src/telemetry-store/cutover.js').AlertShadowTally>) => ({ outcomes: { agree: 40 }, disagreeByRule: {}, comparedRules: ['r1', 'r2'], ...o })
    expect(logs({ alertRuleIds: ['r1', 'r2'], alertShadow: tally({}) }).eligible).toBe(true)
    expect(gate(logs({ alertRuleIds: [] }))).toBe(true)
    expect(gate(logs({}))).toBeNull()
    expect(gate(logs({ alertRuleIds: ['r1'], alertShadow: null }))).toBeNull()
    const bad = logs({ alertRuleIds: ['r1', 'r2'], alertShadow: tally({ outcomes: { agree: 38, disagree: 2 }, disagreeByRule: { r2: 2 } }) })
    expect(gate(bad)).toBe(false)
    expect(bad.gates.find((g) => g.name === 'logs alert rules agree on state in shadow')!.detail).toMatch(/r2 \(2\)/)
    expect(gate(logs({ alertRuleIds: ['r1'], alertShadow: tally({ outcomes: { agree: 5, ch_error: 1 } }) }))).toBeNull()
    expect(gate(logs({ alertRuleIds: ['r1'], alertShadow: tally({ outcomes: {}, comparedRules: [] }) }))).toBeNull()
    expect(cover(logs({ alertRuleIds: ['r1', 'r2', 'r3'], alertShadow: tally({}) }))).toBeNull()
    // metrics and events have no telemetry alert kind — no gate
    const ev = c.evaluateCutover(base({ signal: 'events', write: 'dual', read: 'shadow', dualSince: ago(91), shadow: goodShadow, budgets: [], iqlStrict: true }))
    expect(ev.gates.some((g) => g.name.includes('alert rules'))).toBe(false)
    expect(ev.eligible).toBe(true)
  })

  it('dual/clickhouse → write clickhouse waits 7 days from the worker-recorded read-since', () => {
    const w = (readSince?: string) => c.evaluateCutover(base({ write: 'dual', read: 'clickhouse', dualSince: ago(30), readSince }))
    expect(w(ago(6)).eligible).toBe(false)
    expect(w(ago(7))).toMatchObject({ next: { env: 'TELEMETRY_WRITE_TRACES=clickhouse' }, eligible: true })
    expect(w().gates[0]).toMatchObject({ ok: null, detail: expect.stringMatching(/worker boots/) })
  })

  it('clickhouse/clickhouse is the end', () => {
    expect(c.evaluateCutover(base({ write: 'clickhouse', read: 'clickhouse' }))).toMatchObject({ next: null, eligible: false })
  })
})

describe('shadow tally', () => {
  it('reads outcomes per primitive and covered days from the metric store, and merges workspaces', async () => {
    const calls: unknown[] = []
    const reader = {
      aggregate: async (s: unknown, q: { by: Array<{ kind: string }> }) => {
        calls.push(s)
        if (q.by[0]!.kind === 'time') return { rows: [{ key: {}, bucket: Date.parse('2026-11-30T00:00:00Z'), count: 3, values: {} }], timedOut: false, partial: false }
        return {
          rows: [
            { key: { 'labels.outcome': 'match', 'labels.primitive': 'search' }, count: 90, values: {} },
            { key: { 'labels.outcome': 'mismatch', 'labels.primitive': 'histogram' }, count: 2, values: {} },
            { key: { 'labels.outcome': 'ch_error', 'labels.primitive': 'histogram' }, count: 1, values: {} },
          ],
          timedOut: false,
          partial: false,
        }
      },
    } as unknown as Reader
    const t = await c.readShadowTally(reader, 'ws1', 'traces', NOW)
    expect(t).toEqual({ outcomes: { match: 90, mismatch: 2, ch_error: 1 }, failuresByPrimitive: { histogram: 3 }, daysWithComparisons: ['2026-11-30'] })
    expect(calls[0]).toMatchObject({
      signal: 'metrics',
      workspaceId: 'ws1',
      from: '2026-11-25T00:00:00.000Z',
      filters: [
        { field: 'metric', value: 'telemetry.store.shadow' },
        { field: 'labels.signal', value: 'traces' },
      ],
    })
    const m = c.mergeTallies([t, { outcomes: { match: 10 }, failuresByPrimitive: { histogram: 1 }, daysWithComparisons: ['2026-11-29', '2026-11-30'] }])
    expect(m).toEqual({ outcomes: { match: 100, mismatch: 2, ch_error: 1 }, failuresByPrimitive: { histogram: 4 }, daysWithComparisons: ['2026-11-29', '2026-11-30'] })
  })
})

describe('C7 tallies', () => {
  it('alert shadow: outcomes, disagreements per rule, compared rules; merged across workspaces', async () => {
    const calls: unknown[] = []
    const reader = {
      aggregate: async (s: unknown) => {
        calls.push(s)
        return {
          rows: [
            { key: { 'labels.outcome': 'agree', 'labels.ruleId': 'r1' }, count: 10, values: {} },
            { key: { 'labels.outcome': 'disagree', 'labels.ruleId': 'r2' }, count: 2, values: {} },
            { key: { 'labels.outcome': 'ch_error', 'labels.ruleId': 'r3' }, count: 1, values: {} },
          ],
          timedOut: false,
          partial: false,
        }
      },
    } as unknown as Reader
    const t = await c.readAlertShadowTally(reader, 'ws1', 'logs', NOW)
    expect(t).toEqual({ outcomes: { agree: 10, disagree: 2, ch_error: 1 }, disagreeByRule: { r2: 2 }, comparedRules: ['r1', 'r2'] })
    expect(calls[0]).toMatchObject({ signal: 'metrics', filters: [{ value: 'telemetry.store.alert_shadow' }, { field: 'labels.signal', value: 'logs' }] })
    expect(c.mergeAlertTallies([t, { outcomes: { agree: 1 }, disagreeByRule: {}, comparedRules: ['r9'] }])).toEqual({
      outcomes: { agree: 11, disagree: 2, ch_error: 1 },
      disagreeByRule: { r2: 2 },
      comparedRules: ['r1', 'r2', 'r9'],
    })
  })

  it('strict refusals: only `mode: strict` points of the signal, 14 days, by reason', async () => {
    let scope: { from?: string; filters?: unknown[] } = {}
    const reader = {
      aggregate: async (s: typeof scope) => {
        scope = s
        return { rows: [{ key: { 'labels.reason': 'regex' }, count: 4, values: {} }], timedOut: false, partial: false }
      },
    } as unknown as Reader
    expect(await c.readStrictRefusals(reader, 'ws1', 'logs', NOW)).toEqual({ regex: 4 })
    expect(scope.from).toBe(ago(14))
    expect(scope.filters).toEqual([
      { field: 'metric', op: 'eq', value: 'telemetry.iql.unsupported' },
      { field: 'labels.signal', op: 'eq', value: 'logs' },
      { field: 'labels.mode', op: 'eq', value: 'strict' },
    ])
  })
})

describe('measure', () => {
  it('warms once, times each run, takes the p95, and reports a probe that throws instead of failing the bench', async () => {
    let t = 0
    const durations = [999, 10, 20, 30, 40]
    let calls = 0
    const res = await c.measure(
      [
        { name: 'ok', budgetMs: 35, run: async () => void (t += durations[calls++]!) },
        { name: 'bad', budgetMs: 10, run: async () => Promise.reject(new Error('no trace in the last hour')) },
      ],
      4,
      () => t,
    )
    expect(res[0]).toEqual({ name: 'ok', budgetMs: 35, p95Ms: 40, runs: 4 })
    expect(res[1]).toMatchObject({ name: 'bad', p95Ms: null, error: 'no trace in the last hour' })
    expect(c.budgetGates(res).map((g) => g.ok)).toEqual([false, null])
  })
})

describe.skipIf(!chUp)('§7.4 probes on a real ClickHouse', async () => {
  const { bootstrapTelemetryStore, WORKSPACE_POLICY, ADMIN_POLICY } = await import('../src/clickhouse/bootstrap.js')
  const { clickhouse, closeClickHouse } = await import('../src/lib/clickhouse.js')
  const { clickhouseWriter } = await import('../src/telemetry-store/clickhouse/writer.js')
  const { clickhouseReader } = await import('../src/telemetry-store/clickhouse/reader.js')
  const { newId } = await import('../src/lib/ids.js')
  const WS = 'ws_cutover'

  const cleanup = async () => {
    for (const q of [
      `DROP ROW POLICY IF EXISTS ${WORKSPACE_POLICY} ON ${DB}.*`,
      `DROP ROW POLICY IF EXISTS ${ADMIN_POLICY} ON ${DB}.*`,
      `DROP DATABASE IF EXISTS ${DB} SYNC`,
      'DROP USER IF EXISTS cut_test_writer',
      'DROP USER IF EXISTS cut_test_reader',
    ])
      await clickhouse('admin').command({ query: q })
  }

  beforeAll(async () => {
    await cleanup()
    expect(await bootstrapTelemetryStore()).toMatchObject({ ok: true })
    const t = (minAgo: number) => new Date(Date.now() - minAgo * 60_000).toISOString()
    const traceId = 'b'.repeat(32)
    await clickhouseWriter.write(
      'traces',
      [0, 1, 2].map((i) => ({
        id: newId(),
        '@timestamp': t(5),
        startTime: t(5),
        endTime: t(4),
        workspaceId: WS,
        trace_id: traceId,
        span_id: `s${i}`.padEnd(16, '0'),
        parent_span_id: i ? 's0'.padEnd(16, '0') : '',
        name: 'GET /pay',
        kind: i ? 'client' : 'server',
        status: i === 2 ? 'error' : 'ok',
        durationMs: 10 + i,
        'service.name': 'payments',
        attributes: {},
      })),
    )
    await clickhouseWriter.write(
      'metrics',
      [1, 2, 3].map((v) => ({ id: newId(), '@timestamp': t(v * 10), workspaceId: WS, serviceId: 'svc', metric: 'requests', value: v, labels: {} })),
    )
    await clickhouseWriter.write('logs', [{ id: newId(), '@timestamp': t(2), workspaceId: WS, severity: 'ERROR', body: 'connection refused', 'service.name': 'payments', source: 'otlp' }])
    await clickhouseWriter.write('events', [{ id: newId(), '@timestamp': t(2), workspaceId: WS, kind: 'node.agent_connected', resourceType: 'node', resourceId: 'n1', actor: 'system', payload: {} }])
  })
  afterAll(async () => {
    await cleanup().catch(() => {})
    await closeClickHouse()
  })

  for (const signal of ['traces', 'metrics', 'logs', 'events'] as const) {
    it(`every ${signal} probe runs on the ClickHouse reader (incl. the cold-range one)`, async () => {
      const probes = await c.budgetProbes(clickhouseReader, signal, WS, { coldAfterH: 72, text: 'refused' })
      const res = await c.measure(probes, 2)
      expect(res.filter((r) => r.error)).toEqual([])
      expect(res.some((r) => r.budgetMs === null)).toBe(true)
      expect(res.every((r) => typeof r.p95Ms === 'number')).toBe(true)
    })
  }
})
