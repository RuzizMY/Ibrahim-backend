import { userInfo } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { deployedEndpoints, mockServers } from '../src/db/schema.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { closeAssistantActions } from '../src/modules/assistant/actions.js'
import { toolByName, toolsFor } from '../src/modules/assistant/tools.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * The API builder tools, driven the way an external MCP client drives them:
 * `tools/call` on /mcp. A mock server is a draft and exists at once; a route added
 * to an existing server and a SQL endpoint are writes and exist only once approved.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  workspaceId: string
}

let owner: Actor

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function callTool(name: string, args: object): Promise<{ isError: boolean; body: Record<string, any> }> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/mcp',
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    }),
  )
  expect(res.statusCode, res.body).toBe(200)
  const result = res.json().result
  return { isError: result.isError, body: JSON.parse(result.content[0].text) }
}

const approve = (id: string) =>
  app.inject(asOwner({ method: 'POST', url: `/api/v1/assistant/action-requests/${id}/approve` }))

/** `/m/<slug>/...` from the absolute URL a tool returned. */
const pathOf = (url: string): string => new URL(url).pathname

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `apib-${run}@example.com`, password: 'correct-horse-battery', name: 'owner' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }
}, 60_000)

afterAll(async () => {
  await app.close()
  closeAssistantActions()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('API builder tools — registry', () => {
  it('offers them to an editor and none of them to a viewer', () => {
    const viewer = new Set(toolsFor('viewer').map((t) => t.name))
    const editor = new Set(toolsFor('editor').map((t) => t.name))
    for (const name of ['draftMockServer', 'addMockRoutes', 'deploySqlEndpoint']) {
      expect(editor.has(name), name).toBe(true)
      expect(viewer.has(name), name).toBe(false)
    }
    expect(toolByName('draftMockServer')!.risk).toBe('draft')
    expect(toolByName('addMockRoutes')!.risk).toBe('write')
    expect(toolByName('deploySqlEndpoint')!.risk).toBe('write')
  })

  it('keeps a model-written mock to JSON or text', () => {
    const input = toolByName('draftMockServer')!.input
    const route = { path: '/a', body: '<script>alert(1)</script>' }
    expect(input.safeParse({ name: 'm', routes: [route] }).success).toBe(true)
    for (const bodyType of ['html', 'xml', 'file', 'raw']) {
      expect(input.safeParse({ name: 'm', routes: [{ ...route, bodyType }] }).success, bodyType).toBe(false)
    }
    // response headers are not part of the model's route: one that is sent is dropped, not stored
    const parsed = input.parse({ name: 'm', routes: [{ ...route, headers: [{ name: 'set-cookie', value: 'a=b' }] }] }) as {
      routes: Array<Record<string, unknown>>
    }
    expect(parsed.routes[0]).not.toHaveProperty('headers')
    expect(input.safeParse({ name: 'm', routes: [] }).success).toBe(false)
  })
})

describe('API builder tools — mock servers', () => {
  const name = `apib mock ${run}`
  let serverId = ''
  let baseUrl = ''

  it('draftMockServer creates a server whose routes answer at once', async () => {
    const { isError, body } = await callTool('draftMockServer', {
      name,
      routes: [
        { path: '/users', body: [{ id: 1, name: 'Aisyah' }] },
        { method: 'get', path: 'users/:id', body: '{"id":"{{path.id}}"}' },
        { method: 'POST', path: '/users', status: 201, body: { ok: true }, delayMs: 0 },
      ],
    })
    expect(isError, JSON.stringify(body)).toBe(false)
    expect(body.routes).toHaveLength(3)
    serverId = body.id
    baseUrl = body.baseUrl

    const list = await app.inject({ method: 'GET', url: pathOf(body.routes[0].url) })
    expect(list.statusCode).toBe(200)
    expect(list.headers['content-type']).toContain('application/json')
    expect(list.json()).toEqual([{ id: 1, name: 'Aisyah' }])

    const one = await app.inject({ method: 'GET', url: `${pathOf(baseUrl)}/users/42` })
    expect(one.json()).toEqual({ id: '42' })

    const created = await app.inject({ method: 'POST', url: `${pathOf(baseUrl)}/users`, payload: {} })
    expect(created.statusCode).toBe(201)
  })

  it('refuses two routes that could never both match', async () => {
    const { isError } = await callTool('draftMockServer', {
      name: `${name} clash`,
      routes: [{ path: '/a' }, { path: '/a/' }],
    })
    expect(isError).toBe(true)
  })

  it('addMockRoutes refuses a clash with a route already served, before anyone is asked', async () => {
    const { isError, body } = await callTool('addMockRoutes', { server: name, routes: [{ path: '/users' }] })
    expect(isError).toBe(true)
    expect(body.status).not.toBe('requires_approval')
  })

  it('addMockRoutes changes nothing until it is approved', async () => {
    const { isError, body } = await callTool('addMockRoutes', {
      server: name,
      routes: [{ path: '/health', bodyType: 'text', body: 'ok' }],
    })
    expect(isError).toBe(false)
    expect(body.status).toBe('requires_approval')

    const before = await app.inject({ method: 'GET', url: `${pathOf(baseUrl)}/health` })
    expect(before.statusCode).toBe(404)

    const res = await approve(body.actionRequestId)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().status).toBe('approved')

    const after = await app.inject({ method: 'GET', url: `${pathOf(baseUrl)}/health` })
    expect(after.statusCode).toBe(200)
    expect(after.body).toBe('ok')

    const [row] = await db.select().from(mockServers).where(eq(mockServers.id, serverId))
    expect((row!.routes as unknown[]).length).toBe(4)
  })
})

describe('API builder tools — SQL endpoints', () => {
  const dbUrl = new URL(config.DATABASE_URL)
  const sourceName = `apib postgres ${run}`
  const path = `/apib-${run}/:n`
  const QUERY = 'SELECT g AS n FROM generate_series(1, :n) AS g'
  const params = [{ name: 'n', in: 'path', type: 'number', required: true }]

  const endpoints = () =>
    db
      .select()
      .from(deployedEndpoints)
      .where(and(eq(deployedEndpoints.workspaceId, owner.workspaceId), eq(deployedEndpoints.path, `/x${path}`)))

  beforeAll(async () => {
    await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: 'localhost' }).catch(() => {})
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `apib-pg-${run}`,
          name: sourceName,
          type: 'postgresql',
          config: {
            host: dbUrl.hostname || 'localhost',
            port: dbUrl.port || '5432',
            database: dbUrl.pathname.replace(/^\//, '') || 'ibrahim',
            username: dbUrl.username || userInfo().username,
            sslMode: 'disable',
          },
          secrets: { password: dbUrl.password || 'unused-local-trust-auth' },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
  })

  it('refuses a write, a second statement, and a placeholder nobody declared', async () => {
    const bad = [
      { query: 'DELETE FROM users WHERE id = :n', params },
      { query: 'SELECT :n; DROP TABLE users', params },
      { query: 'SELECT :n AS a, :other AS b', params },
      { query: 'SELECT 1 AS a', params },
    ]
    for (const args of bad) {
      const { isError, body } = await callTool('deploySqlEndpoint', { path, source: sourceName, ...args })
      expect(isError, args.query).toBe(true)
      expect(body.status, args.query).not.toBe('requires_approval')
    }
    expect(await endpoints()).toHaveLength(0)
  })

  it('proposes a valid endpoint without creating it, and approval puts it live', async () => {
    const { isError, body } = await callTool('deploySqlEndpoint', { path, source: sourceName, query: QUERY, params })
    expect(isError, JSON.stringify(body)).toBe(false)
    expect(body.status).toBe('requires_approval')
    expect(await endpoints()).toHaveLength(0)

    const request = await app.inject(asOwner({ method: 'GET', url: `/api/v1/assistant/action-requests/${body.actionRequestId}` }))
    expect(request.json().description).toContain('PUBLIC')

    const res = await approve(body.actionRequestId)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().status).toBe('approved')

    const [row] = await endpoints()
    expect(row).toBeDefined()
    expect(row!.status).toBe('deployed')
    expect(row!.rateLimitRps).toBe(10)
    expect(row!.auth).toEqual({ mode: 'none' })
    expect((row!.source as { mode: string; query: string }).mode).toBe('read')
  })

  it('refuses a second endpoint on the same method and path', async () => {
    const { isError } = await callTool('deploySqlEndpoint', { path, source: sourceName, query: QUERY, params })
    expect(isError).toBe(true)
  })
})
