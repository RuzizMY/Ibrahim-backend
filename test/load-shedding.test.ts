import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { newId } from '../src/lib/ids.js'
import { registerErrorHandler } from '../src/plugins/error-handler.js'
import { isSheddingExempt, registerTokenRateLimit, registerUnderPressure } from '../src/plugins/load-shedding.js'
import { createRedis } from '../src/redis.js'

const redis = createRedis('test:load-shedding')
afterAll(() => redis.disconnect())

describe('isSheddingExempt', () => {
  it('exempts probes, metrics and ingest; not the API', () => {
    for (const u of ['/healthz', '/readyz?x=1', '/metrics', '/api/v1/telemetry/logs', '/api/v1/otlp/v1/logs', '/v1/traces'])
      expect(isSheddingExempt(u)).toBe(true)
    for (const u of ['/api/v1/telemetry/logs/search', '/api/v1/dashboards', '/healthzz'])
      expect(isSheddingExempt(u)).toBe(false)
  })
})

describe('under-pressure', () => {
  let app: FastifyInstance
  beforeAll(async () => {
    app = Fastify()
    registerErrorHandler(app)
    // a 1-byte heap ceiling is always exceeded: every non-exempt request sheds
    await registerUnderPressure(app, {
      maxEventLoopDelay: 0,
      maxHeapUsedBytes: 1,
      maxRssBytes: 0,
      retryAfterSeconds: 7,
      sampleInterval: 10,
    })
    app.get('/healthz', async () => ({ ok: true }))
    app.get('/api/v1/thing', async () => ({ ok: true }))
    await app.ready()
    await new Promise((r) => setTimeout(r, 60))
  })
  afterAll(() => app.close())

  it('answers 503 + Retry-After in the error envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/thing' })
    expect(res.statusCode).toBe(503)
    expect(res.headers['retry-after']).toBe('7')
    expect(res.json().error.code).toBe('server_overloaded')
  })

  it('keeps probes reachable', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.statusCode).toBe(200)
  })
})

describe('global per-token rate limit', () => {
  let app: FastifyInstance
  const tokenId = newId()
  beforeAll(async () => {
    app = Fastify()
    registerErrorHandler(app)
    app.decorateRequest('auth', null)
    app.addHook('onRequest', async (req) => {
      const h = req.headers['x-test-auth']
      req.auth = h === 'token' ? ({ kind: 'token', userId: 'u', tokenId } as never) : h === 'session' ? ({ kind: 'session', userId: 'u' } as never) : null
    })
    registerTokenRateLimit(app, redis, { perMinute: 2, prefix: `rl:test:${newId()}:` })
    app.get('/api/v1/thing', async () => ({ ok: true }))
    app.post('/api/v1/telemetry/logs', async () => ({ ok: true }))
    await app.ready()
  })
  afterAll(() => app.close())

  it('lets the budget through, then 429s the token with Retry-After', async () => {
    const hit = () => app.inject({ method: 'GET', url: '/api/v1/thing', headers: { 'x-test-auth': 'token' } })
    expect((await hit()).statusCode).toBe(200)
    const second = await hit()
    expect(second.statusCode).toBe(200)
    expect(second.headers['x-ratelimit-token-remaining']).toBe('0')
    const third = await hit()
    expect(third.statusCode).toBe(429)
    expect(third.json().error.code).toBe('rate_limited')
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0)
  })

  it('does not count session traffic or ingest', async () => {
    for (let i = 0; i < 4; i++) {
      expect((await app.inject({ method: 'GET', url: '/api/v1/thing', headers: { 'x-test-auth': 'session' } })).statusCode).toBe(200)
      expect((await app.inject({ method: 'POST', url: '/api/v1/telemetry/logs', headers: { 'x-test-auth': 'token' } })).statusCode).toBe(200)
    }
  })
})
