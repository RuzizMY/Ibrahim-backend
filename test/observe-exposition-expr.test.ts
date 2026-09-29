import { describe, expect, it } from 'vitest'
import { evaluateExposition, parseExpositionExpr } from '../src/modules/observe/exposition-expr.js'
import { parseExposition } from '../src/modules/observe/prometheus.js'
import { scrapeSchema } from '../src/modules/observe/schemas.js'
import { findTemplate } from '../src/modules/observe/templates.js'

/**
 * The direct-scrape expression language. Pure units — the Redis-held counter
 * state is passed in by hand, the way the driver passes it.
 */

const page = (reqs200: number, reqs500: number, sum: number, count: number) =>
  parseExposition(`
jvm_memory_used_bytes{area="heap",id="G1 Eden Space"} 100
jvm_memory_used_bytes{area="heap",id="G1 Old Gen"} 300
jvm_memory_used_bytes{area="nonheap",id="Metaspace"} 50
jvm_memory_max_bytes{area="heap",id="G1 Eden Space"} -1.0
jvm_memory_max_bytes{area="heap",id="G1 Old Gen"} 1000
http_server_requests_seconds_count{status="200",uri="/a"} ${reqs200}
http_server_requests_seconds_count{status="500",uri="/a"} ${reqs500}
http_server_requests_seconds_sum{status="200",uri="/a"} ${sum}
http_server_requests_seconds_count_unrelated 1
process_cpu_usage 0.25
http_server_requests_seconds_sum{status="500",uri="/a"} 0
`).concat(parseExposition(`http_server_requests_seconds_count{status="999",uri="/b"} ${count}`))

const run = (expr: string, samples = page(10, 0, 1, 0), prev: Parameters<typeof evaluateExposition>[3] = null, now = 1_000) =>
  evaluateExposition(parseExpositionExpr(expr), samples, now, prev)

describe('exposition expression parser', () => {
  it('accepts the bare series name every stored mapping already holds', () => {
    expect(parseExpositionExpr('http_requests_total').node).toEqual({
      kind: 'select',
      sel: { name: 'http_requests_total', matchers: [] },
    })
  })

  it('parses matchers, functions, ratio and a scalar', () => {
    const p = parseExpositionExpr('ratio(rate(x{a=~"5..", b!="c"}), rate(x)) * 1000')
    expect(p.scale).toBe(1000)
    expect(p.node.kind).toBe('ratio')
  })

  it('refuses PromQL it does not speak, by name', () => {
    expect(() => parseExpositionExpr('histogram_quantile(0.95, x)')).toThrow(/unknown function "histogram_quantile"/)
    expect(() => parseExpositionExpr('rate(x[5m])')).toThrow()
    expect(() => parseExpositionExpr('x{a="unterminated}')).toThrow()
    expect(() => parseExpositionExpr('x{a=~"("}')).toThrow(/invalid regex/)
  })
})

describe('exposition expression evaluation', () => {
  it('keeps one point per label set for a bare name, and filters with a selector', () => {
    expect(run('jvm_memory_used_bytes').values).toHaveLength(3)
    expect(run('jvm_memory_used_bytes{area="heap"}').values.map((v) => v.value)).toEqual([100, 300])
  })

  it('collapses label sets — sum of the heap pools, max of the pool limits (G1 reports -1)', () => {
    expect(run('sum(jvm_memory_used_bytes{area="heap"})').values).toEqual([{ value: 400, labels: {} }])
    expect(run('max(jvm_memory_max_bytes{area="heap"})').values[0]!.value).toBe(1000)
    expect(run('count(jvm_memory_used_bytes)').values[0]!.value).toBe(3)
    expect(run('ratio(sum(jvm_memory_used_bytes{area="heap"}), max(jvm_memory_max_bytes{area="heap"}))').values[0]!.value).toBe(40)
  })

  it('applies a scalar', () => {
    expect(run('process_cpu_usage * 100').values[0]!.value).toBe(25)
  })

  it('emits no rate on the first scrape, then the per-second increase', () => {
    const first = run('rate(http_server_requests_seconds_count{uri="/a"})', page(10, 0, 1, 0), null, 0)
    expect(first.values).toEqual([])
    const second = run('rate(http_server_requests_seconds_count{uri="/a"})', page(40, 30, 1, 0), first.state, 30_000)
    // (30 + 30) over 30s
    expect(second.values[0]!.value).toBe(2)
  })

  it('reads a counter that went backwards as a restart from zero', () => {
    const first = run('rate(http_server_requests_seconds_count{status="200"})', page(100, 0, 0, 0), null, 0)
    const second = run('rate(http_server_requests_seconds_count{status="200"})', page(20, 0, 0, 0), first.state, 10_000)
    expect(second.values[0]!.value).toBe(2)
  })

  it('computes a mean timer from Δsum / Δcount, and nothing when no request completed', () => {
    const expr = 'mean(http_server_requests_seconds{status="200"}) * 1000'
    const first = run(expr, page(10, 0, 1, 0), null, 0)
    const second = run(expr, page(20, 0, 3, 0), first.state, 30_000)
    // 2s over 10 requests = 200ms
    expect(second.values[0]!.value).toBeCloseTo(200)
    const idle = run(expr, page(20, 0, 3, 0), second.state, 60_000)
    expect(idle.values).toEqual([])
  })

  it('gives no error ratio with no traffic, rather than 0%', () => {
    const expr = 'ratio(rate(http_server_requests_seconds_count{status=~"5.."}), rate(http_server_requests_seconds_count))'
    const first = run(expr, page(10, 1, 0, 0), null, 0)
    const busy = run(expr, page(19, 2, 0, 0), first.state, 10_000)
    expect(busy.values[0]!.value).toBe(10)
    const idle = run(expr, page(19, 2, 0, 0), busy.state, 20_000)
    expect(idle.values).toEqual([])
  })
})

describe('direct-scrape mapping validation', () => {
  it('refuses an unparseable expression at write time', () => {
    const res = scrapeSchema.safeParse({
      type: 'prometheus',
      url: 'http://svc:8080/q/metrics',
      mapping: { latency: 'histogram_quantile(0.95, x)' },
    })
    expect(res.success).toBe(false)
  })

  it('accepts every expression in the Quarkus direct template', () => {
    const t = findTemplate('jvm-micrometer-direct')!
    expect(t.driver).toBe('prometheus')
    const res = scrapeSchema.safeParse({ type: 'prometheus', url: 'http://svc:8080/q/metrics', mapping: t.mapping })
    expect(res.success).toBe(true)
    const keys = new Set(Object.keys(t.mapping))
    for (const panel of t.panels) for (const s of panel.series) expect(keys.has(s.key)).toBe(true)
  })
})

describe('__name__ matchers', () => {
  // an exporter whose counters gained `_total` in a later release
  const oldJar = parseExposition(`
keycloak_logins{realm="a"} 10
keycloak_login_attempts{realm="a"} 50
`)
  const newJar = parseExposition(`
keycloak_logins_total{realm="a"} 10
keycloak_logins_created{realm="a"} 1700000000
`)

  it('reads a counter under either spelling with one expression', () => {
    for (const samples of [oldJar, newJar]) {
      const first = run('rate({__name__=~"keycloak_logins(_total)?"})', samples, null, 1_000)
      expect(first.values).toEqual([])
      const next = parseExposition(
        samples === oldJar ? 'keycloak_logins{realm="a"} 40' : 'keycloak_logins_total{realm="a"} 40',
      )
      const second = run('rate({__name__=~"keycloak_logins(_total)?"})', next, first.state, 11_000)
      // anchored: neither login_attempts nor the _created timestamp is read
      expect(second.values[0]!.value).toBeCloseTo(3, 10)
    }
  })

  it('combines with label matchers and collapses', () => {
    expect(run('sum({__name__=~"keycloak_logins(_total)?",realm="a"})', newJar).values[0]!.value).toBe(10)
    expect(run('count({__name__="keycloak_logins_total"})', newJar).values[0]!.value).toBe(1)
  })

  it('refuses a selector that could match every series', () => {
    expect(() => parseExpositionExpr('{realm="a"}')).toThrow(/series name or a __name__/)
    expect(() => parseExpositionExpr('rate({__name__!="x"})')).toThrow(/series name or a __name__/)
  })

  it('refuses mean() without a literal timer name', () => {
    expect(() => parseExpositionExpr('mean({__name__=~"t(_x)?"})')).toThrow(/literal timer name/)
  })
})
