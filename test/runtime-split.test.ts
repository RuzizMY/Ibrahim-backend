import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { mockServers } from '../src/db/schema.js'
import { mockRouteSchema } from '../src/modules/api-builder/schemas.js'
import { buildRuntimeApp } from '../src/runtime.js'

/**
 * IBRAHIM_RUNTIME Phase 1 — the standalone data plane. Postgres + Redis required.
 * The runtime app must serve the public runtimes and nothing of the management API.
 */

let app: FastifyInstance
const slug = `rt-split-${Date.now()}`

beforeAll(async () => {
  await db.insert(mockServers).values({
    workspaceId: randomUUID(),
    name: 'runtime split',
    slug,
    routes: [
      mockRouteSchema.parse({
        id: 'r1',
        method: 'GET',
        path: '/page',
        status: 200,
        bodyType: 'html',
        body: '<script>1</script>',
        headers: [{ name: 'content-security-policy', value: "default-src 'self'", enabled: true }],
      }),
      mockRouteSchema.parse({
        id: 'r2',
        method: 'POST',
        path: '/orders/:id',
        status: 201,
        bodyType: 'json',
        body: '{"id":{{path.id}},"qty":{{body.qty}},"note":"{{body.note}}","sid":"{{cookie.sid}}","ref":"{{$uuid}}"}',
        headers: [{ name: 'x-order', value: 'order-{{path.id}}', enabled: true }],
        request: {
          params: [
            { name: 'id', in: 'path', type: 'integer', required: true },
            { name: 'sid', in: 'cookie', required: true },
          ],
          bodyType: 'json',
          fields: [{ name: 'qty', type: 'integer', required: true }],
          validate: true,
          strictContentType: true,
        },
      }),
    ],
  })
  app = await buildRuntimeApp()
  await app.ready()
})

afterAll(async () => {
  await db.delete(mockServers).where(eq(mockServers.slug, slug))
  await app.close()
  await closeDb()
})

describe('runtime process', () => {
  it('serves mocks, sandboxed while it shares the API hostname', async () => {
    const res = await app.inject({ method: 'GET', url: `/m/${slug}/page` })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('<script>1</script>')
    // the route's own CSP header does not displace the sandbox
    expect(res.headers['content-security-policy']).toMatch(/^sandbox /)
    expect(res.headers['content-security-policy']).not.toContain('allow-same-origin')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
  })

  it('echoes typed inputs from body, path and cookie into the body and a header', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/m/${slug}/orders/42`,
      headers: { cookie: 'sid=abc' },
      payload: { qty: 3, note: 'say "hi"' },
    })
    expect(res.statusCode).toBe(201)
    expect(res.headers['x-order']).toBe('order-42')
    expect(res.json()).toMatchObject({ id: 42, qty: 3, note: 'say "hi"', sid: 'abc' })
    expect(res.json().ref).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('refuses a wrong type, a missing input and a wrong content type', async () => {
    const post = (url: string, headers: Record<string, string>, payload: unknown) =>
      app.inject({ method: 'POST', url: `/m/${slug}${url}`, headers, payload: payload as never })

    const wrongType = await post('/orders/42', { cookie: 'sid=abc' }, { qty: 'many' })
    expect(wrongType.statusCode).toBe(400)
    expect(wrongType.json().error.code).toBe('invalid_param')

    const badPath = await post('/orders/abc', { cookie: 'sid=abc' }, { qty: 1 })
    expect(badPath.json().error.code).toBe('invalid_param')

    const noCookie = await post('/orders/42', {}, { qty: 1 })
    expect(noCookie.statusCode).toBe(400)
    expect(noCookie.json().error.code).toBe('missing_param')

    const form = await post('/orders/42', { cookie: 'sid=abc', 'content-type': 'application/x-www-form-urlencoded' }, 'qty=1')
    expect(form.statusCode).toBe(415)
    expect(form.json().error.code).toBe('unsupported_media_type')
  })

  it('answers 404 for an unknown endpoint and exposes no management API', async () => {
    const endpoint = await app.inject({ method: 'GET', url: '/x/nope', headers: { 'x-workspace-id': randomUUID() } })
    expect(endpoint.statusCode).toBe(404)
    expect(endpoint.json().error.code).toBe('not_found')

    const management = await app.inject({ method: 'GET', url: '/api/v1/mock-servers' })
    expect(management.statusCode).toBe(404)
  })

  it('reports health', async () => {
    expect((await app.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ ok: true })
    const ready = await app.inject({ method: 'GET', url: '/readyz' })
    expect(ready.statusCode).toBe(200)
    expect(ready.json().checks).toEqual({ db: true, redis: true })
  })

  it('rate limits a mock server per second', async () => {
    // enough that even a burst straddling two 1s windows overflows one of them
    const burst = config.MOCK_RATE_LIMIT_RPS * 2 + 20
    const results = await Promise.all(
      Array.from({ length: burst }, () => app.inject({ method: 'GET', url: `/m/${slug}/page` })),
    )
    const limited = results.filter((r) => r.statusCode === 429)
    expect(limited.length).toBeGreaterThan(0)
    expect(limited[0]!.json().error.code).toBe('rate_limited')
    expect(results.some((r) => r.statusCode === 200)).toBe(true)
  })
})
