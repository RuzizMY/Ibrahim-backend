import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * "Test connection": one scrape, nothing stored. The fetch is mocked at the SSRF
 * guard, so these run without a network and prove the guard is the path taken.
 */

// a plain function, not vi.fn(): a spy that rejects is reported by vitest as a
// failure even when the code under test catches the rejection
type Call = [string, URL, { headers: Record<string, string> }]
let calls: Call[] = []
let respond: () => Promise<Response> = async () => new Response('')
vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/ssrf.js')>()),
  guardedFetch: (...args: Call) => {
    calls.push(args)
    return respond()
  },
}))

const { testScrape, verdictsForExposition } = await import('../src/modules/observe/test-scrape.js')
const { parseExposition } = await import('../src/modules/observe/prometheus.js')
const { scrapeSchema } = await import('../src/modules/observe/schemas.js')
const { ssrfBlocked } = await import('../src/lib/ssrf.js')

const ctx = { workspaceId: 'ws', serviceId: '' }
const prometheus = (mapping: Record<string, string>) =>
  scrapeSchema.parse({ type: 'prometheus', url: 'http://kc.example.com:9000/metrics', mapping })

beforeEach(() => {
  calls = []
})

describe('exposition verdicts from one scrape', () => {
  const samples = parseExposition(`
http_server_requests_seconds_count{status="200"} 10
http_server_requests_seconds_sum{status="200"} 1
base_memory_usedHeap_bytes 200
`)
  const verdicts = verdictsForExposition(
    {
      heap: { expr: 'base_memory_usedHeap_bytes' },
      requests: { expr: 'rate(http_server_requests_seconds_count)' },
      latency: { expr: 'mean(http_server_requests_seconds) * 1000' },
      // no 5xx yet: the numerator is absent, the denominator is not
      error_ratio: { expr: 'ratio(rate(http_server_requests_seconds_count{status=~"5.."}), rate(http_server_requests_seconds_count))' },
      logins: { expr: 'rate(keycloak_user_events_total)' },
    },
    samples,
  )
  const by = Object.fromEntries(verdicts.map((v) => [v.key, v]))

  it('gives a gauge its value', () => {
    expect(by.heap).toMatchObject({ status: 'ok', value: 200 })
  })
  it('marks a rate or mean whose series exists as pending, not missing', () => {
    expect(by.requests!.status).toBe('pending')
    expect(by.latency!.status).toBe('pending')
    expect(by.error_ratio!.status).toBe('pending')
  })
  it('marks an expression naming nothing on the page as missing', () => {
    expect(by.logins!.status).toBe('missing')
  })
})

describe('testScrape', () => {
  it('reports a blocked private target at the reach stage', async () => {
    respond = async () => {
      throw ssrfBlocked('Target 10.0.0.5 resolves to a private or reserved address')
    }
    const res = await testScrape(ctx, prometheus({ heap: 'base_memory_usedHeap_bytes' }))
    expect(res).toMatchObject({ ok: false, stage: 'reach', error: { code: 'ssrf_blocked' } })
  })

  it('names a refused connection from the socket error', async () => {
    respond = async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } })
    }
    const res = await testScrape(ctx, prometheus({ heap: 'base_memory_usedHeap_bytes' }))
    expect(res.error).toMatchObject({ code: 'econnrefused' })
  })

  it('explains a 401 as a credential problem', async () => {
    respond = async () => new Response('no', { status: 401 })
    const res = await testScrape(ctx, prometheus({ heap: 'base_memory_usedHeap_bytes' }))
    expect(res).toMatchObject({ ok: false, stage: 'reach', target: { status: 401 } })
    expect(res.error!.message).toMatch(/credentials/)
  })

  it('flags a 200 that is not an exposition page — the wrong path', async () => {
    respond = async () => new Response('<html>Welcome to Keycloak</html>', { status: 200 })
    const res = await testScrape(ctx, prometheus({ heap: 'base_memory_usedHeap_bytes' }))
    expect(res).toMatchObject({ ok: false, stage: 'metrics', seriesOnPage: 0, error: { code: 'not_exposition' } })
  })

  it('evaluates the page it fetched, once, and stores nothing', async () => {
    respond = async () => new Response('base_memory_usedHeap_bytes 200\n', { status: 200 })
    const res = await testScrape(ctx, prometheus({ heap: 'base_memory_usedHeap_bytes', gone: 'nope_total' }))
    expect(calls).toHaveLength(1)
    expect(res.ok).toBe(true)
    expect(res.seriesOnPage).toBe(1)
    expect(res.metrics).toEqual([
      { key: 'heap', status: 'ok', value: 200, points: 1 },
      { key: 'gone', status: 'missing' },
    ])
  })

  it('sends a typed basic-auth password without a vaulted one', async () => {
    respond = async () => new Response('up 1\n', { status: 200 })
    const scrape = scrapeSchema.parse({
      type: 'prometheus',
      url: 'http://kc.example.com:9990/metrics',
      auth: { type: 'basic', username: 'admin' },
      mapping: { up: 'up' },
    })
    await testScrape({ ...ctx, secrets: { scrapePassword: 'pw' } }, scrape)
    const init = calls[0]![2]
    expect(init.headers.authorization).toBe(`Basic ${Buffer.from('admin:pw').toString('base64')}`)
  })
})
