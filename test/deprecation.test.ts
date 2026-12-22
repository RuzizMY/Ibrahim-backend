import Fastify, { type FastifyInstance } from 'fastify'
import swagger from '@fastify/swagger'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deprecationHeaders, registerDeprecation } from '../src/plugins/deprecation.js'

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  registerDeprecation(app)
  await app.register(swagger, { openapi: { openapi: '3.1.0', info: { title: 't', version: '0' } } })
  app.get(
    '/old',
    {
      config: { deprecated: { since: '2026-10-01', sunset: '2027-04-01', link: 'https://docs.example.com/migrate' } },
      schema: { querystring: { type: 'object', properties: { q: { type: 'string' } } } },
    },
    async (_req, reply) => {
      reply.header('Link', '</old?page=2>; rel="next"')
      return { ok: true }
    },
  )
  app.get('/bare', { config: { deprecated: { since: '2026-10-01' } } }, async () => ({ ok: true }))
  app.get('/current', async () => ({ ok: true }))
  await app.ready()
})

afterAll(async () => {
  await app.close()
})

describe('deprecation headers', () => {
  it('sets Deprecation (RFC 9745), Sunset (RFC 8594) and appends Link', async () => {
    const res = await app.inject({ method: 'GET', url: '/old' })
    expect(res.statusCode).toBe(200)
    expect(res.headers.deprecation).toBe(`@${Date.UTC(2026, 9, 1) / 1000}`)
    expect(res.headers.sunset).toBe('Thu, 01 Apr 2027 00:00:00 GMT')
    expect(res.headers.link).toBe('</old?page=2>; rel="next", <https://docs.example.com/migrate>; rel="deprecation"')
  })

  it('omits Sunset/Link when not configured', async () => {
    const res = await app.inject({ method: 'GET', url: '/bare' })
    expect(res.headers.deprecation).toMatch(/^@\d+$/)
    expect(res.headers.sunset).toBeUndefined()
    expect(res.headers.link).toBeUndefined()
  })

  it('leaves current routes alone', async () => {
    const res = await app.inject({ method: 'GET', url: '/current' })
    expect(res.headers.deprecation).toBeUndefined()
  })

  it('marks the operation deprecated in OpenAPI', () => {
    const spec = app.swagger() as { paths: Record<string, { get: { deprecated?: boolean } }> }
    expect(spec.paths['/old']!.get.deprecated).toBe(true)
    expect(spec.paths['/bare']!.get.deprecated).toBe(true)
    expect(spec.paths['/current']!.get.deprecated).toBeUndefined()
  })

  it('rejects an invalid date at registration', () => {
    expect(() => deprecationHeaders({ since: 'not-a-date' }, '/x')).toThrow(/not a valid date/)
  })
})
