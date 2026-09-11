import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Server-shared API builder surface (plan 11 follow-up): collection variables +
 * sharing, api-environments CRUD, mock-servers CRUD + routes + OpenAPI import,
 * and the `/m/*` mock runtime. None of this needs a live SQL data source, so it
 * runs green independent of the query-proxy sandbox.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `s${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

let owner: Actor
let other: Actor
let echoServer: Server
let echoPort: number

interface EchoCapture {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: string
}

async function startEcho(): Promise<void> {
  echoServer = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const capture: EchoCapture = { method: req.method!, url: req.url!, headers: req.headers, body }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(capture))
    })
  })
  await new Promise<void>((resolve) => echoServer.listen(0, '127.0.0.1', resolve))
  echoPort = (echoServer.address() as { port: number }).port
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  other = await register('other')
  // make `other` a member of owner's workspace so it can be shared to
  await app.inject(
    asActor(owner, {
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `s${run}-other@example.com`, role: 'editor' },
    }),
  )
  await startEcho()
  // loopback echo target — allowlist it past the SSRF guard (§22.4)
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1' })
}, 60_000)

afterAll(async () => {
  await new Promise<void>((resolve) => echoServer.close(() => resolve()))
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('collection variables + sharing', () => {
  let collectionId: string

  it('creates a collection with variables; secrets are masked on read', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/api-collections',
        payload: {
          name: 'Vars',
          variables: [
            { key: 'base', value: 'https://api.test', secret: false, enabled: true },
            { key: 'token', value: 'super-secret', secret: true, enabled: true },
          ],
        },
      }),
    )
    expect(res.statusCode).toBe(201)
    const body = res.json()
    collectionId = body.id
    const byKey = Object.fromEntries(body.variables.map((v: { key: string }) => [v.key, v]))
    expect(byKey.base.value).toBe('https://api.test')
    expect(byKey.token.value).toEqual({ set: true })
    expect(byKey.token.secret).toBe(true)
  })

  it('replaces variables via PUT /variables', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'PUT',
        url: `/api/v1/api-collections/${collectionId}/variables`,
        payload: { variables: [{ key: 'only', value: 'kept', secret: false, enabled: true }] },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().variables).toEqual([{ key: 'only', value: 'kept', secret: false, enabled: true }])
  })

  it('shares to a member, reads state, then revokes', async () => {
    const shared = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/api-collections/${collectionId}/share`,
        payload: { email: `s${run}-other@example.com`, access: 'edit' },
      }),
    )
    expect(shared.statusCode).toBe(200)
    const body = shared.json()
    expect(body.members).toHaveLength(1)
    expect(body.members[0].userId).toBe(other.userId)
    expect(body.members[0].access).toBe('edit')
    expect(body.members[0].email).toBe(`s${run}-other@example.com`)

    const link = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/api-collections/${collectionId}/share`, payload: { link: true } }),
    )
    expect(typeof link.json().linkToken).toBe('string')

    const state = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/api-collections/${collectionId}/share` }))
    expect(state.json().members).toHaveLength(1)
    expect(state.json().linkToken).not.toBeNull()

    const revoke = await app.inject(
      asActor(owner, { method: 'DELETE', url: `/api/v1/api-collections/${collectionId}/share/${other.userId}` }),
    )
    expect(revoke.statusCode).toBe(200)
    expect(revoke.json().members).toHaveLength(0)

    const unlink = await app.inject(
      asActor(owner, { method: 'DELETE', url: `/api/v1/api-collections/${collectionId}/share/link` }),
    )
    expect(unlink.json().linkToken).toBeNull()
  })

  it('404s sharing to a non-member', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/api-collections/${collectionId}/share`,
        payload: { email: 'nobody@example.com' },
      }),
    )
    expect(res.statusCode).toBe(404)
  })
})

describe('api-environments', () => {
  it('full CRUD with secret masking', async () => {
    const created = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/api-environments',
        payload: {
          name: 'staging',
          values: [
            { key: 'host', value: 'stg.test', secret: false, enabled: true },
            { key: 'apiKey', value: 'k-123', secret: true, enabled: true },
          ],
        },
      }),
    )
    expect(created.statusCode).toBe(201)
    const env = created.json()
    expect(env.values.find((v: { key: string }) => v.key === 'apiKey').value).toEqual({ set: true })

    const list = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/api-environments' }))
    expect(list.json().items.some((e: { id: string }) => e.id === env.id)).toBe(true)

    const patched = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/api-environments/${env.id}`,
        payload: { name: 'staging-2', values: [{ key: 'host', value: 'stg2.test', secret: false, enabled: true }] },
      }),
    )
    expect(patched.json().name).toBe('staging-2')
    expect(patched.json().values).toHaveLength(1)

    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/api-environments/${env.id}` }))
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(asActor(owner, { method: 'PATCH', url: `/api/v1/api-environments/${env.id}`, payload: { name: 'x' } }))
    expect(gone.statusCode).toBe(404)
  })
})

describe('mock servers + /m runtime', () => {
  let serverId: string
  let slug: string

  it('creates a mock server and serves a json route at /m/<slug>', async () => {
    const created = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/mock-servers',
        payload: {
          name: `Fixtures ${run}`,
          routes: [
            {
              id: 'r1',
              name: 'get user',
              method: 'GET',
              path: '/users/:id',
              status: 200,
              bodyType: 'json',
              body: '{"id":"7","name":"neo"}',
              headers: [{ name: 'x-mock', value: 'yes', enabled: true }],
              enabled: true,
            },
          ],
        },
      }),
    )
    expect(created.statusCode).toBe(201)
    const body = created.json()
    serverId = body.id
    slug = body.slug
    expect(body.baseUrl).toContain(`/m/${slug}`)

    const hit = await app.inject({ method: 'GET', url: `/m/${slug}/users/7` })
    expect(hit.statusCode).toBe(200)
    expect(hit.headers['content-type']).toContain('application/json')
    expect(hit.headers['x-mock']).toBe('yes')
    expect(hit.json()).toEqual({ id: '7', name: 'neo' })

    const miss = await app.inject({ method: 'GET', url: `/m/${slug}/nope` })
    expect(miss.statusCode).toBe(404)
  })

  it('serves a file route by decoding a data: URL', async () => {
    const dataUrl = `data:text/csv;base64,${Buffer.from('a,b\n1,2').toString('base64')}`
    await app.inject(
      asActor(owner, {
        method: 'PUT',
        url: `/api/v1/mock-servers/${serverId}/routes`,
        payload: {
          routes: [
            {
              id: 'f1',
              method: 'GET',
              path: '/download',
              status: 200,
              bodyType: 'file',
              body: dataUrl,
              fileName: 'export.csv',
              enabled: true,
            },
          ],
        },
      }),
    )
    const hit = await app.inject({ method: 'GET', url: `/m/${slug}/download` })
    expect(hit.statusCode).toBe(200)
    expect(hit.headers['content-type']).toContain('text/csv')
    expect(hit.headers['content-disposition']).toContain('export.csv')
    expect(hit.body).toBe('a,b\n1,2')
  })

  it('rejects duplicate enabled method+path with 409 route_conflict', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'PUT',
        url: `/api/v1/mock-servers/${serverId}/routes`,
        payload: {
          routes: [
            { id: 'a', method: 'GET', path: '/dup', status: 200, bodyType: 'text', body: 'x', enabled: true },
            { id: 'b', method: 'GET', path: '/dup', status: 201, bodyType: 'text', body: 'y', enabled: true },
          ],
        },
      }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('route_conflict')
  })

  it('echoes declared query, path and body inputs into the response', async () => {
    await app.inject(
      asActor(owner, {
        method: 'PUT',
        url: `/api/v1/mock-servers/${serverId}/routes`,
        payload: {
          routes: [
            {
              id: 'echo',
              method: 'POST',
              path: '/echo/:id',
              status: 200,
              bodyType: 'json',
              body: '{"id":"{{path.id}}","q":"{{query.q}}","name":"{{body.name}}","city":"{{body.address.city}}","nope":"{{query.absent}}"}',
              enabled: true,
              request: {
                params: [{ name: 'q', in: 'query', required: true }],
                bodyType: 'json',
                fields: [{ name: 'name', required: true }],
                validate: true,
              },
            },
            {
              id: 'raw',
              method: 'POST',
              path: '/raw',
              status: 200,
              bodyType: 'text',
              body: 'got: {{rawBody}}',
              enabled: true,
              request: { bodyType: 'raw' },
            },
          ],
        },
      }),
    )

    const json = await app.inject({
      method: 'POST',
      url: `/m/${slug}/echo/42?q=hello`,
      payload: { name: 'neo', address: { city: 'zion' } },
    })
    expect(json.statusCode).toBe(200)
    // An unresolved reference renders empty rather than leaking the template.
    expect(json.json()).toEqual({ id: '42', q: 'hello', name: 'neo', city: 'zion', nope: '' })

    // Same route, a form-encoded body: named fields resolve identically.
    const form = await app.inject({
      method: 'POST',
      url: `/m/${slug}/echo/7?q=hi`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'name=trinity',
    })
    expect(form.statusCode).toBe(200)
    expect(form.json()).toMatchObject({ id: '7', q: 'hi', name: 'trinity' })

    // multipart fields land in the same place
    const boundary = '----ibrahimtest'
    const multipartBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="name"',
      '',
      'morpheus',
      `--${boundary}--`,
      '',
    ].join('\r\n')
    const multi = await app.inject({
      method: 'POST',
      url: `/m/${slug}/echo/9?q=yo`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: multipartBody,
    })
    expect(multi.statusCode).toBe(200)
    expect(multi.json()).toMatchObject({ name: 'morpheus' })

    const rawEcho = await app.inject({
      method: 'POST',
      url: `/m/${slug}/raw`,
      headers: { 'content-type': 'text/plain' },
      payload: 'hello there',
    })
    expect(rawEcho.statusCode).toBe(200)
    expect(rawEcho.body).toBe('got: hello there')
  })

  it('refuses a request missing a declared required input when validate is on', async () => {
    const missingQuery = await app.inject({
      method: 'POST',
      url: `/m/${slug}/echo/42`,
      payload: { name: 'neo' },
    })
    expect(missingQuery.statusCode).toBe(400)
    expect(missingQuery.json().error.code).toBe('missing_param')

    const missingField = await app.inject({
      method: 'POST',
      url: `/m/${slug}/echo/42?q=hello`,
      payload: {},
    })
    expect(missingField.statusCode).toBe(400)
    expect(missingField.json().error.message).toContain('name')
  })

  it('imports an OpenAPI 3 document into a new mock server', async () => {
    const openapi = {
      openapi: '3.0.0',
      info: { title: 'Petstore' },
      paths: {
        '/pets/{petId}': {
          get: {
            summary: 'get pet',
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { id: { type: 'integer' }, name: { type: 'string' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    }
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/mock-servers/import', payload: { format: 'openapi', data: openapi } }),
    )
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.name).toBe('Petstore')
    expect(body.routes).toHaveLength(1)
    expect(body.routes[0].method).toBe('GET')
    expect(body.routes[0].path).toBe('/pets/:petId')
    expect(body.routes[0].bodyType).toBe('json')
    const served = await app.inject({ method: 'GET', url: `/m/${body.slug}/pets/9` })
    expect(served.statusCode).toBe(200)
    expect(served.json()).toHaveProperty('name')
  })

  it('rejects an OpenAPI doc with no paths', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/mock-servers/import', payload: { format: 'openapi', data: { info: {} } } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_openapi')
  })
})

describe('api-requests/send — extended auth + variables + overrides', () => {
  let baseCollectionId: string
  let seq = 0
  const nextId = () => `req-http-${run}-${seq++}`

  async function makeHttp(item: Record<string, unknown>): Promise<void> {
    const created = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-collections', payload: { name: `send-${Math.random()}` } }),
    )
    baseCollectionId = created.json().id
    await app.inject(
      asActor(owner, {
        method: 'PUT',
        url: `/api/v1/api-collections/${baseCollectionId}/items`,
        payload: { items: [item] },
      }),
    )
  }

  it('substitutes {{vars}} into url/header/body and applies basic auth', async () => {
    const httpId = nextId()
    await makeHttp({
      type: 'http',
      id: httpId,
      name: 'echo',
      method: 'POST',
      url: `http://127.0.0.1:${echoPort}/{{path}}`,
      headers: [{ name: 'x-trace', value: '{{trace}}', enabled: true }],
      query: [{ name: 'q', value: '{{q}}', enabled: true }],
      body: '{"hi":"{{who}}"}',
      auth: { type: 'basic', username: 'u', password: 'p' },
    })
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/api-requests/${httpId}/send`,
        payload: { variables: { path: 'thing', trace: 'abc', q: 'v1', who: 'neo' } },
      }),
    )
    expect(res.statusCode).toBe(200)
    const echoed = JSON.parse(res.json().body)
    expect(echoed.url).toBe('/thing?q=v1')
    expect(echoed.headers['x-trace']).toBe('abc')
    expect(echoed.headers['authorization']).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`)
    expect(echoed.body).toBe('{"hi":"neo"}')
  })

  it('applies apiKey auth in the query string', async () => {
    const httpId = nextId()
    await makeHttp({
      type: 'http',
      id: httpId,
      name: 'echo',
      method: 'GET',
      url: `http://127.0.0.1:${echoPort}/k`,
      headers: [],
      query: [],
      auth: { type: 'apiKey', key: 'api_key', value: 'secret123', in: 'query' },
    })
    const res = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/api-requests/${httpId}/send`, payload: {} }))
    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.json().body).url).toBe('/k?api_key=secret123')
  })

  it('overrides are applied verbatim (no re-substitution)', async () => {
    const httpId = nextId()
    await makeHttp({
      type: 'http',
      id: httpId,
      name: 'echo',
      method: 'POST',
      url: `http://127.0.0.1:${echoPort}/stored`,
      headers: [],
      query: [],
      body: '{{not-substituted}}',
      auth: { type: 'none' },
    })
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/api-requests/${httpId}/send`,
        payload: {
          variables: { anything: 'x' },
          overrides: {
            url: `http://127.0.0.1:${echoPort}/overridden`,
            headers: [{ name: 'authorization', value: 'Bearer already-resolved', enabled: true }],
            body: '{{kept-literal}}',
          },
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    const echoed = JSON.parse(res.json().body)
    expect(echoed.url).toBe('/overridden')
    expect(echoed.headers['authorization']).toBe('Bearer already-resolved')
    expect(echoed.body).toBe('{{kept-literal}}')
  })
})
