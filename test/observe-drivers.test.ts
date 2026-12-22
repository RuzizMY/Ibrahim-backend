import { describe, expect, it } from 'vitest'
import { probeFields, readJsonPath, statusMatches } from '../src/modules/observe/probe.js'
import { parseExposition, parseInstantQuery } from '../src/modules/observe/prometheus.js'
import { defaultTelemetryMapping, scrapeSchema, toObserveEnvironment } from '../src/modules/observe/schemas.js'
import { assertTelemetryExpr, parseTelemetryExpr } from '../src/modules/observe/telemetry-expr.js'
import type { estypes } from '@elastic/elasticsearch'
import { predicateFilters, readMetricAgg, sourceScope } from '../src/modules/observe/telemetry-driver.js'
import type { ExprPredicate, TelemetrySource } from '../src/modules/observe/telemetry-expr.js'
import { filterClause } from '../src/telemetry-store/es/query.js'

type Clause = estypes.QueryDslQueryContainer
const isClause = (c: Clause | null | undefined): c is Clause => !!c

/** The DSL a predicate compiles to on the Elasticsearch store — what these tests pin. */
function predicateClause(p: ExprPredicate): Clause {
  const clauses = predicateFilters(p).map((f) => filterClause(f)).filter(isClause)
  return clauses.length === 1 ? clauses[0]! : { bool: { filter: clauses } }
}

/** The DSL a scrape scope compiles to on the Elasticsearch store. */
function sourceFilters(
  source: TelemetrySource,
  scope: { workspaceId: string; service: string; environment?: string; windowSeconds: number },
): Clause[] {
  const s = sourceScope(source, scope)
  return [
    { term: { workspaceId: s.workspaceId } },
    ...s.filters.map((f) => filterClause(f)).filter(isClause),
    { range: { '@timestamp': { gte: s.from, lte: s.to } } },
  ]
}

/**
 * Observe driver parsing + scrape-config validation. Pure units — no postgres,
 * redis or elasticsearch needed, unlike the plan acceptance suites.
 */

describe('prometheus exposition parser', () => {
  it('parses labelled and bare series, skipping comments and non-finite values', () => {
    const samples = parseExposition(`
# HELP http_requests_total Total requests
# TYPE http_requests_total counter
http_requests_total{method="get",code="200"} 1027 1395066363000
http_requests_total{method="post",code="500"} 3
process_cpu_seconds 0.42
broken_series NaN
`)
    expect(samples).toEqual([
      { name: 'http_requests_total', labels: { method: 'get', code: '200' }, value: 1027 },
      { name: 'http_requests_total', labels: { method: 'post', code: '500' }, value: 3 },
      { name: 'process_cpu_seconds', labels: {}, value: 0.42 },
    ])
  })
})

describe('promql instant-query parser', () => {
  it('parses a vector, stripping __name__ into the series name', () => {
    const samples = parseInstantQuery({
      status: 'success',
      data: {
        resultType: 'vector',
        result: [
          { metric: { __name__: 'up', job: 'api', instance: 'a:9090' }, value: [1699999999, '1'] },
          { metric: { __name__: 'up', job: 'api', instance: 'b:9090' }, value: [1699999999, '0'] },
        ],
      },
    })
    expect(samples).toEqual([
      { name: 'up', labels: { job: 'api', instance: 'a:9090' }, value: 1 },
      { name: 'up', labels: { job: 'api', instance: 'b:9090' }, value: 0 },
    ])
  })

  it('takes the newest point of each matrix series', () => {
    const samples = parseInstantQuery({
      status: 'success',
      data: {
        resultType: 'matrix',
        result: [{ metric: { job: 'api' }, values: [[1, '10'], [2, '20'], [3, '30']] }],
      },
    })
    expect(samples).toEqual([{ name: '', labels: { job: 'api' }, value: 30 }])
  })

  it('parses a bare scalar result', () => {
    const samples = parseInstantQuery({ status: 'success', data: { resultType: 'scalar', result: [1699999999, '7.5'] } })
    expect(samples).toEqual([{ name: '', labels: {}, value: 7.5 }])
  })

  it('drops NaN/Inf samples and non-numeric string results', () => {
    const nan = parseInstantQuery({
      status: 'success',
      data: { resultType: 'vector', result: [{ metric: { __name__: 'x' }, value: [1, 'NaN'] }] },
    })
    expect(nan).toEqual([])

    const str = parseInstantQuery({ status: 'success', data: { resultType: 'string', result: [1, 'hello'] } })
    expect(str).toEqual([])
  })

  it('throws the API error so the scrape is marked failing', () => {
    expect(() =>
      parseInstantQuery({ status: 'error', errorType: 'bad_data', error: 'parse error at char 5' }),
    ).toThrow(/bad_data: parse error at char 5/)
  })

  it('tolerates an empty result set', () => {
    expect(parseInstantQuery({ status: 'success', data: { resultType: 'vector', result: [] } })).toEqual([])
    expect(parseInstantQuery(null)).toEqual([])
  })
})

describe('scrape config validation', () => {
  it('rejects an empty mapping — the scrape would write nothing', () => {
    const res = scrapeSchema.safeParse({ type: 'prometheus', url: 'http://svc:9090/metrics', mapping: {} })
    expect(res.success).toBe(false)
  })

  it('accepts a promql config with bearer auth and defaults the interval', () => {
    const res = scrapeSchema.parse({
      type: 'promql',
      url: 'https://prom.example.com',
      auth: { type: 'bearer', token: 'shhh' },
      mapping: { latency: 'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))' },
    })
    expect(res).toMatchObject({ type: 'promql', intervalSeconds: 60 })
  })

  it('requires a username for basic auth but lets the password be omitted (kept from the vault)', () => {
    const noUser = scrapeSchema.safeParse({
      type: 'promql',
      url: 'https://prom.example.com',
      auth: { type: 'basic', password: 'p' },
      mapping: { cpu: 'x' },
    })
    expect(noUser.success).toBe(false)

    const kept = scrapeSchema.safeParse({
      type: 'promql',
      url: 'https://prom.example.com',
      auth: { type: 'basic', username: 'u' },
      mapping: { cpu: 'x' },
    })
    expect(kept.success).toBe(true)
  })

  it('still accepts the elasticsearch driver, defaulting the time field', () => {
    const res = scrapeSchema.parse({
      type: 'elasticsearch',
      sourceId: '00000000-0000-0000-0000-000000000001',
      index: 'metrics-*',
      mapping: { requests: 'req_count' },
    })
    expect(res).toMatchObject({ timeField: '@timestamp', intervalSeconds: 60 })
  })
})

describe('model traffic driver', () => {
  const MODEL_ID = '00000000-0000-0000-0000-0000000000aa'

  it('fills the default model metrics when the mapping is omitted, on the reserved keys', () => {
    const res = scrapeSchema.parse({ type: 'model', modelId: MODEL_ID })
    expect(res).toMatchObject({ type: 'model', modelId: MODEL_ID, intervalSeconds: 60 })
    // requests/errors/latency are what getSummary and computeStatus read by name —
    // a monitored model has an SLO status without anyone configuring one
    expect(res.mapping.requests).toMatchObject({ expr: 'model.calls', agg: 'sum' })
    expect(res.mapping.errors).toMatchObject({ expr: 'model.errors', agg: 'sum' })
    expect(res.mapping.latency).toMatchObject({ expr: 'model.latency_ms', unit: 'ms' })
    expect(Object.keys(res.mapping)).toContain('assistant_calls')
  })

  it('rejects an expression that is not a field the driver records', () => {
    const bad = scrapeSchema.safeParse({
      type: 'model',
      modelId: MODEL_ID,
      mapping: { latency: 'p95(durationMs)' },
    })
    expect(bad.success).toBe(false)

    const good = scrapeSchema.safeParse({
      type: 'model',
      modelId: MODEL_ID,
      mapping: { calls: 'model.predict_calls' },
    })
    expect(good.success).toBe(true)
  })

  it('needs a real model id and refuses a sub-15s interval', () => {
    expect(scrapeSchema.safeParse({ type: 'model', modelId: 'test-model' }).success).toBe(false)
    expect(scrapeSchema.safeParse({ type: 'model', modelId: MODEL_ID, intervalSeconds: 5 }).success).toBe(false)
  })
})

describe('http probe driver', () => {
  it('defaults method, expected status, timeout and interval', () => {
    const res = scrapeSchema.parse({
      type: 'http',
      url: 'https://example.com',
      mapping: { up: 'probe.up' },
    })
    expect(res).toMatchObject({ method: 'GET', expectStatus: '2xx', timeoutMs: 10_000, intervalSeconds: 60 })
  })

  it('fills the default probe metrics when the mapping is omitted or empty', () => {
    const omitted = scrapeSchema.parse({ type: 'http', url: 'https://example.com' })
    const empty = scrapeSchema.parse({ type: 'http', url: 'https://example.com', mapping: {} })

    expect(Object.keys(omitted.mapping).sort()).toEqual([
      'errors',
      'latency',
      'page_bytes',
      'requests',
      'status_code',
      'up',
    ])
    // the reserved keys carry probe fields, so SLO status works with no setup
    expect(omitted.mapping.requests).toMatchObject({ expr: 'probe.checks', agg: 'sum' })
    expect(omitted.mapping.latency).toMatchObject({ expr: 'probe.latency_ms', agg: 'p95' })
    expect(empty.mapping).toEqual(omitted.mapping)
  })

  it('keeps an explicit mapping instead of the defaults', () => {
    const res = scrapeSchema.parse({
      type: 'http',
      url: 'https://api.example.com/stats',
      mapping: { orders: 'data.orders.total' },
    })
    expect(Object.keys(res.mapping)).toEqual(['orders'])
  })

  it('still requires a mapping on every other driver', () => {
    expect(scrapeSchema.safeParse({ type: 'promql', url: 'https://prom.example.com' }).success).toBe(false)
    expect(
      scrapeSchema.safeParse({ type: 'prometheus', url: 'http://svc:9090/metrics', mapping: {} }).success,
    ).toBe(false)
  })

  it('rejects an unparseable expectStatus expression', () => {
    for (const expectStatus of ['ok', '2xxx', '200-', 'success']) {
      expect(
        scrapeSchema.safeParse({
          type: 'http',
          url: 'https://example.com',
          expectStatus,
          mapping: { up: 'probe.up' },
        }).success,
      ).toBe(false)
    }
  })

  it('matches statuses by code, class, range and list', () => {
    expect(statusMatches(200, '2xx')).toBe(true)
    expect(statusMatches(204, '200')).toBe(false)
    expect(statusMatches(301, '2xx,3xx')).toBe(true)
    expect(statusMatches(404, '200-299')).toBe(false)
    expect(statusMatches(418, '400-499')).toBe(true)
    expect(statusMatches(0, '2xx')).toBe(false) // unreachable
  })

  it('records a passing check', () => {
    const fields = probeFields({
      reachable: true,
      status: 200,
      latencyMs: 143,
      bodyText: '<html>hello</html>',
      contentMatch: 'hello',
      expectStatus: '2xx',
    })
    expect(fields).toEqual({
      'probe.checks': 1,
      'probe.up': 1,
      'probe.down': 0,
      'probe.status': 200,
      'probe.latency_ms': 143,
      'probe.bytes': 18,
      'probe.content_match': 1,
    })
  })

  it('marks a wrong status, a missing content match and an unreachable target as down', () => {
    const base = { reachable: true, latencyMs: 10, contentMatch: undefined, expectStatus: '2xx' }
    expect(probeFields({ ...base, status: 500, bodyText: 'boom' })['probe.up']).toBe(0)
    expect(
      probeFields({ ...base, status: 200, bodyText: 'maintenance', contentMatch: 'welcome' }),
    ).toMatchObject({ 'probe.up': 0, 'probe.content_match': 0 })

    const unreachable = probeFields({ ...base, reachable: false, status: 0, bodyText: '' })
    expect(unreachable).toMatchObject({ 'probe.up': 0, 'probe.down': 1, 'probe.checks': 1 })
  })

  it('reads numbers, numeric strings and booleans out of a JSON body', () => {
    const body = { data: { total: 42, label: '7', ok: true, nested: { deep: 1.5 } }, list: [{ v: 3 }] }
    expect(readJsonPath(body, 'data.total')).toBe(42)
    expect(readJsonPath(body, '$.data.label')).toBe(7)
    expect(readJsonPath(body, 'data.ok')).toBe(1)
    expect(readJsonPath(body, 'data.nested.deep')).toBe(1.5)
    expect(readJsonPath(body, 'list.0.v')).toBe(3)
    expect(readJsonPath(body, 'data.missing')).toBeNull()
    expect(readJsonPath(body, 'data')).toBeNull() // object, not a number
    expect(readJsonPath(null, 'data.total')).toBeNull()
  })
})

// ---- PLAN_7 T4: the telemetry driver's expression language ------------------------------

describe('telemetry expressions', () => {
  it('parses the four shapes a mapping can take', () => {
    expect(parseTelemetryExpr('count()')).toEqual({ fn: 'count' })
    expect(parseTelemetryExpr('p95(durationMs)')).toEqual({ fn: 'p95', field: 'durationMs' })
    expect(parseTelemetryExpr('avg(system.cpu.utilization)')).toEqual({ fn: 'avg', field: 'system.cpu.utilization' })
    expect(parseTelemetryExpr('rate(severity>=ERROR)')).toEqual({
      fn: 'rate',
      predicate: { field: 'severity', op: '>=', value: 'ERROR' },
    })
    expect(parseTelemetryExpr('count(status == "error")')).toEqual({
      fn: 'count',
      predicate: { field: 'status', op: '==', value: 'error' },
    })
  })

  it('rejects what would otherwise fail silently at scrape time', () => {
    expect(() => parseTelemetryExpr('durationMs')).toThrow(/fn\(\.\.\.\)/)
    expect(() => parseTelemetryExpr('median(durationMs)')).toThrow(/unknown function/)
    expect(() => parseTelemetryExpr('p95()')).toThrow(/needs a field/)
    expect(() => parseTelemetryExpr('rate()')).toThrow(/needs a condition/)
    expect(() => parseTelemetryExpr('rate(durationMs)')).toThrow(/not a condition/)
    // metrics name a metric; rate() has no meaning over a gauge series
    expect(() => assertTelemetryExpr({ from: 'metrics', expr: 'count()' })).toThrow(/name a metric/)
    expect(() => assertTelemetryExpr({ from: 'metrics', expr: 'rate(severity>=ERROR)' })).toThrow(/logs or traces/)
    expect(() => assertTelemetryExpr({ from: 'traces', expr: 'p95(durationMs)' })).not.toThrow()
  })

  it('turns an ordered severity comparison into the set of levels that satisfy it', () => {
    // a lexical range on a keyword would quietly answer a different question
    expect(predicateClause({ field: 'severity', op: '>=', value: 'ERROR' })).toEqual({
      terms: { severity: ['ERROR', 'FATAL'] },
    })
    expect(predicateClause({ field: 'severity', op: '<', value: 'WARN' })).toEqual({
      terms: { severity: ['TRACE', 'DEBUG', 'INFO'] },
    })
    expect(predicateClause({ field: 'status', op: '==', value: 'error' })).toEqual({ term: { status: 'error' } })
    expect(predicateClause({ field: 'durationMs', op: '>', value: '250' })).toEqual({
      range: { durationMs: { gt: 250 } },
    })
  })

  it('scopes a metrics query by label, because metric points keep the shipped shape', () => {
    const telemetry = sourceFilters('traces', { workspaceId: 'ws-1', service: 'api', environment: 'production', windowSeconds: 60 })
    expect(telemetry).toContainEqual({ term: { 'service.name': 'api' } })
    expect(telemetry).toContainEqual({ term: { environment: 'production' } })

    const metrics = sourceFilters('metrics', { workspaceId: 'ws-1', service: 'api', windowSeconds: 60 })
    expect(metrics).toContainEqual({ term: { 'labels.service': 'api' } })
    // omitting the environment monitors the service across all of them
    expect(metrics.some((f) => JSON.stringify(f).includes('environment'))).toBe(false)
  })

  it('reads count, rate and percentile aggregations back out', () => {
    const count = parseTelemetryExpr('count()')
    expect(readMetricAgg(count, { doc_count: 7 }, 7)).toBe(7)

    const rate = parseTelemetryExpr('rate(severity>=ERROR)')
    expect(readMetricAgg(rate, { doc_count: 3 }, 12)).toBe(25)
    // an empty window is nothing to measure, not "0% errors" — writing 0 would paint
    // a service healthy on the strength of its own silence
    expect(readMetricAgg(rate, { doc_count: 0 }, 0)).toBeNull()

    const p95 = parseTelemetryExpr('p95(durationMs)')
    expect(readMetricAgg(p95, { v: { values: { '95.0': 120.5 } } }, 4)).toBe(120.5)
    expect(readMetricAgg(p95, { v: { values: { '95.0': null } } }, 0)).toBeNull()
  })

  it('picks a default mapping from the signals a service actually emits', () => {
    const traced = defaultTelemetryMapping({ logs: true, traces: true, metrics: false })
    expect(traced.requests!.from).toBe('traces')
    expect(traced.latency!.expr).toBe('p95(durationMs)')
    expect(traced.cpu).toBeUndefined()

    const logsOnly = defaultTelemetryMapping({ logs: true })
    expect(logsOnly.requests!.from).toBe('logs')
    // reserved keys on purpose: getSummary and computeStatus read them by name, so
    // SLO status works on a service nobody configured
    expect(Object.keys(logsOnly)).toContain('errors')
    expect(logsOnly.latency).toBeUndefined()
  })

  it('validates a telemetry scrape config end to end', () => {
    const parsed = scrapeSchema.parse({
      type: 'telemetry',
      service: 'payment-service',
      environment: 'production',
      mapping: { errors: { from: 'logs', expr: 'count(severity>=ERROR)' } },
    })
    expect(parsed.type).toBe('telemetry')
    expect(parsed.intervalSeconds).toBe(60)

    const bad = scrapeSchema.safeParse({
      type: 'telemetry',
      service: 'payment-service',
      mapping: { latency: { from: 'traces', expr: 'p95(' } },
    })
    expect(bad.success).toBe(false)
  })

  it('maps a free-text environment onto the widened enum', () => {
    expect(toObserveEnvironment('development')).toBe('development')
    expect(toObserveEnvironment('production')).toBe('production')
    // unknown lands on `other` rather than being mislabelled as staging (D8)
    expect(toObserveEnvironment('qa')).toBe('other')
    expect(toObserveEnvironment(undefined)).toBe('other')
  })
})
