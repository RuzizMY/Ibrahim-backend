import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { buildApp } from '../src/app.js'
import { errors } from '../src/lib/errors.js'

/**
 * docs/OPENAPI.md — converting a route from an in-handler `schema.parse(req.body)` to
 * a route-level `schema: { body }` must not change what a client sees. These pin it:
 * the same zod schema, mounted both ways, answers the same status and envelope.
 */

const bodySchema = z.object({
  name: z.string().min(1).max(10),
  tags: z.array(z.string()).default([]),
  nested: z.object({ count: z.number().int() }).optional(),
})
const querySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) })

let app: FastifyInstance

beforeAll(async () => {
  app = await buildApp()
  const typed = app.withTypeProvider<ZodTypeProvider>()

  // the shape every unconverted route has today
  app.post('/parity/handler', async (req) => ({ body: bodySchema.parse(req.body) }))
  app.get('/parity/handler', async (req) => ({ query: querySchema.parse(req.query) }))
  // the converted shape
  typed.post('/parity/route', { schema: { body: bodySchema } }, async (req) => ({ body: req.body }))
  typed.get('/parity/route', { schema: { querystring: querySchema } }, async (req) => ({ query: req.query }))
  // a converted route keeps its guard in preValidation — the guard must still answer first
  typed.post(
    '/parity/guarded',
    {
      preValidation: async () => {
        throw errors.unauthorized()
      },
      schema: { body: bodySchema },
    },
    async () => ({ ok: true }),
  )

  await app.ready()
})

afterAll(async () => {
  await app.close()
})

async function both(method: 'POST' | 'GET', opts: { payload?: unknown; query?: string }) {
  const suffix = opts.query ? `?${opts.query}` : ''
  const send = (url: string) =>
    app.inject({
      method,
      url: `${url}${suffix}`,
      ...(opts.payload !== undefined ? { payload: opts.payload as object } : {}),
    })
  const [a, b] = await Promise.all([send('/parity/handler'), send('/parity/route')])
  return { handler: a, route: b }
}

describe('route-level validation answers exactly like in-handler parse', () => {
  const badBodies: Array<[string, unknown]> = [
    ['wrong type', { name: 42 }],
    ['missing required field', { tags: [] }],
    ['too long', { name: 'x'.repeat(11) }],
    ['nested + array element', { name: 'ok', tags: [1], nested: { count: 1.5 } }],
    ['not an object', [1, 2, 3]],
  ]

  for (const [label, payload] of badBodies) {
    it(`body: ${label}`, async () => {
      const { handler, route } = await both('POST', { payload })
      expect(handler.statusCode).toBe(400)
      expect(route.statusCode).toBe(handler.statusCode)
      expect(route.json()).toEqual(handler.json())
      expect(route.json().error.code).toBe('validation_error')
      expect(Array.isArray(route.json().error.details.issues)).toBe(true)
    })
  }

  it('body: a valid payload is parsed the same (defaults applied)', async () => {
    const { handler, route } = await both('POST', { payload: { name: 'ok' } })
    expect(route.statusCode).toBe(200)
    expect(route.json()).toEqual(handler.json())
    expect(route.json()).toEqual({ body: { name: 'ok', tags: [] } })
  })

  it('querystring: a bad value answers the same envelope', async () => {
    const { handler, route } = await both('GET', { query: 'limit=500' })
    expect(handler.statusCode).toBe(400)
    expect(route.statusCode).toBe(400)
    expect(route.json()).toEqual(handler.json())
  })

  it('querystring: coercion + defaults are the same', async () => {
    const { handler, route } = await both('GET', { query: 'limit=7' })
    expect(route.json()).toEqual(handler.json())
    expect(route.json()).toEqual({ query: { limit: 7 } })
    const empty = await both('GET', {})
    expect(empty.route.json()).toEqual(empty.handler.json())
  })

  /**
   * The one known difference: Fastify hands a schema validator `null` for a request
   * with NO body, where the handler saw `undefined`. Same status, code, envelope and
   * issue path; only the zod message wording differs ("Required" vs "Expected object,
   * received null").
   */
  it('a missing body: same status, code and issue path', async () => {
    const { handler, route } = await both('POST', {})
    expect(route.statusCode).toBe(handler.statusCode)
    expect(route.json().error.code).toBe(handler.json().error.code)
    expect(route.json().error.message).toBe(handler.json().error.message)
    const h = handler.json().error.details.issues
    const r = route.json().error.details.issues
    expect(r.map((i: { path: unknown; code: unknown }) => [i.path, i.code])).toEqual(
      h.map((i: { path: unknown; code: unknown }) => [i.path, i.code]),
    )
  })

  it('Idempotency-Key compares the body AS SENT, not the schema-parsed body', async () => {
    const key = `parity-${Date.now()}-${Math.random()}`
    const first = await app.inject({
      method: 'POST',
      url: '/parity/route',
      headers: { 'idempotency-key': key },
      payload: { name: 'ok' },
    })
    expect(first.statusCode).toBe(200)
    // parses to the same value once `tags` defaults — but it is a different request
    const second = await app.inject({
      method: 'POST',
      url: '/parity/route',
      headers: { 'idempotency-key': key },
      payload: { name: 'ok', tags: [] },
    })
    expect(second.statusCode).toBe(409)
    expect(second.json().error.code).toBe('idempotency_key_reuse')
    const replay = await app.inject({
      method: 'POST',
      url: '/parity/route',
      headers: { 'idempotency-key': key },
      payload: { name: 'ok' },
    })
    expect(replay.statusCode).toBe(200)
    expect(replay.json()).toEqual(first.json())
  })

  it('a preValidation guard answers before the schema does', async () => {
    const res = await app.inject({ method: 'POST', url: '/parity/guarded', payload: { name: 42 } })
    expect(res.statusCode).toBe(401)
    expect(res.json().error.code).toBe('unauthorized')
  })
})

describe('converted pilot routes', () => {
  it('a signed-out caller still gets 401, not 400, on a malformed body', async () => {
    for (const url of ['/api/v1/api-tokens', '/api/v1/saved-searches', '/api/v1/sql-scripts', '/api/v1/workspaces']) {
      const res = await app.inject({ method: 'POST', url, payload: { name: 12345 } })
      expect(res.statusCode, url).toBe(401)
    }
  })

  it('the OpenAPI document now describes them', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })
    expect(res.statusCode).toBe(200)
    const doc = res.json()
    // paths are relative to `servers: [{ url: '/api/v1' }]`
    const create = doc.paths['/api-tokens'].post
    expect(create.tags).toEqual(['api-tokens'])
    expect(create.requestBody.content['application/json'].schema.required).toEqual(['name', 'scopes'])
    const list = doc.paths['/sql-scripts'].get
    expect(list.parameters.map((p: { name: string }) => p.name).sort()).toEqual(['cursor', 'limit', 'q', 'sourceId'])
    const member = doc.paths['/workspaces/{id}/members/{userId}'].patch
    expect(member.parameters.filter((p: { in: string }) => p.in === 'path').map((p: { name: string }) => p.name)).toEqual([
      'id',
      'userId',
    ])
  })
})
