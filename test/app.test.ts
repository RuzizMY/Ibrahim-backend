import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { AppError } from '../src/lib/errors.js'

let app: FastifyInstance
let handlerCalls = 0

beforeAll(async () => {
  app = await buildApp()

  app.get('/boom', async () => {
    throw new AppError('connector_unreachable', 'Elasticsearch node did not respond within 5s', 502, {
      sourceId: 'es-prod',
    })
  })
  app.post('/echo', async (req) => {
    handlerCalls++
    return { got: req.body, calls: handlerCalls }
  })

  await app.ready()
})

afterAll(async () => {
  await app.close()
})

describe('error envelope (§3.1)', () => {
  it('maps AppError to { error: { code, message, details } }', async () => {
    const res = await app.inject({ method: 'GET', url: '/boom' })
    expect(res.statusCode).toBe(502)
    expect(res.json()).toEqual({
      error: {
        code: 'connector_unreachable',
        message: 'Elasticsearch node did not respond within 5s',
        details: { sourceId: 'es-prod' },
      },
    })
  })

  it('unknown route returns not_found envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' })
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('not_found')
  })
})

describe('health & openapi', () => {
  it('GET /healthz', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
  })

  it('GET /metrics serves prometheus text to loopback', async () => {
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('process_cpu_user_seconds_total')
  })

  // no METRICS_TOKEN configured under test, so the loopback rule is what is in force:
  // an off-box scraper gets 404, not 403 — it should not learn the route exists
  it('GET /metrics is invisible to a non-loopback client', async () => {
    const res = await app.inject({ method: 'GET', url: '/metrics', remoteAddress: '203.0.113.5' })
    expect(res.statusCode).toBe(404)
  })

  it('GET /api/v1/openapi.json is OpenAPI 3.1', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })
    expect(res.statusCode).toBe(200)
    expect(res.json().openapi).toBe('3.1.0')
  })
})

describe('idempotency (§3.1) — requires local redis', () => {
  it('replays the original response for the same key, handler runs once', async () => {
    const key = `test-${Date.now()}-replay`
    const before = handlerCalls
    const first = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'idempotency-key': key, 'x-workspace-id': 'c0ffee00-0000-7000-8000-000000000001' },
      payload: { n: 1 },
    })
    const second = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'idempotency-key': key, 'x-workspace-id': 'c0ffee00-0000-7000-8000-000000000001' },
      payload: { n: 1 },
    })
    expect(first.statusCode).toBe(200)
    expect(second.body).toBe(first.body)
    expect(handlerCalls).toBe(before + 1)
  })

  it('same key + different payload → 409 idempotency_key_reuse', async () => {
    const key = `test-${Date.now()}-mismatch`
    await app.inject({ method: 'POST', url: '/echo', headers: { 'idempotency-key': key }, payload: { n: 1 } })
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'idempotency-key': key },
      payload: { n: 2 },
    })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('idempotency_key_reuse')
  })
})
