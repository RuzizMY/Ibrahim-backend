import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'

/**
 * docs/CONNECT_APPS.md §4.4 — "Connect with Notion" (public integration OAuth): the
 * consent URL (`owner=user`, no scopes), the exchange (Basic client auth, JSON body),
 * the ordinary `notion` connector keyed by the Notion workspace, tracker calls with
 * the connected token, a token Notion gave an expiry refreshing, and the form's
 * integration token still working. Postgres + Redis required. Notion's OAuth host is
 * faked through global fetch (breakerFetch), its REST API behind the mocked egress
 * guard, as the tracker suites do.
 */

const apiCalls: Array<{ url: string; auth: string | null }> = []
vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...((await orig()) as object),
  guardedFetch: async (_ws: string, url: URL, init: { headers?: Record<string, string> }) => {
    apiCalls.push({ url: url.toString(), auth: init.headers?.authorization ?? null })
    const auth = String(init.headers?.authorization ?? '')
    if (!auth.startsWith('Bearer ntn-') && auth !== 'Bearer secret_form') return new Response('{}', { status: 401 })
    const body = url.pathname.endsWith('/users/me') ? { id: 'bot-1', name: 'Ibrahim', bot: { workspace_name: 'Acme' } } : { results: [], has_more: false }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  },
}))

const { buildApp } = await import('../src/app.js')
const { closeDb, db } = await import('../src/db/index.js')
const { dataSources } = await import('../src/db/schema/data-sources.js')
const { vault } = await import('../src/lib/vault.js')
const { readMeta, removeRegistration, resetConnectCaches } = await import('../src/modules/connect/oauth.js')
const { loadTracker } = await import('../src/modules/trackers/registry.js')
const { closeQueues } = await import('../src/queue/index.js')

const run = Date.now()
let app: FastifyInstance
interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor

const tokenCalls: Array<{ auth: string | null; contentType: string; body: Record<string, string> }> = []
/** whether Notion's next answer carries an expiry + refresh token */
let expiring = false
let issued = 0

const as = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id, workspaceId: me.workspaces[0].id }
}

async function signIn(): Promise<URLSearchParams> {
  const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/notion/start', payload: {} }))
  expect(res.statusCode, res.body).toBe(200)
  const state = new URL(res.json().url).searchParams.get('state')!
  const cb = await app.inject({
    method: 'GET',
    url: `/api/v1/connect/notion/callback?${new URLSearchParams({ code: 'notion-code', state })}`,
    headers: { cookie: owner.cookie },
  })
  expect(cb.statusCode).toBe(302)
  return new URL(String(cb.headers.location)).searchParams
}

beforeAll(async () => {
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    if (String(url) === 'https://api.notion.com/v1/oauth/token') {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>
      tokenCalls.push({ auth: headers.authorization ?? null, contentType: headers['content-type'] ?? '', body })
      issued++
      return new Response(
        JSON.stringify({
          access_token: `ntn-${issued}`,
          token_type: 'bearer',
          bot_id: 'bot-1',
          workspace_id: `ws-notion-${run}`,
          workspace_name: 'Acme Docs',
          owner: { type: 'user' },
          ...(expiring ? { refresh_token: `nrt-${issued}`, expires_in: 3600 } : {}),
        }),
        { status: 200 },
      )
    }
    return realFetch(url, init)
  })
  app = await buildApp()
  await app.ready()
  owner = await register('notion-owner')
  await removeRegistration('notion').catch(() => {})
  resetConnectCaches()
})

afterAll(async () => {
  await db.delete(dataSources).where(eq(dataSources.workspaceId, owner.workspaceId)).catch(() => {})
  await removeRegistration('notion').catch(() => {})
  vi.unstubAllGlobals()
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('connect with notion', () => {
  let sourceId: string

  it('asks Notion for consent with owner=user and no scopes', async () => {
    const reg = await app.inject(as(owner, { method: 'PUT', url: '/api/v1/connect/notion/app', payload: { clientId: 'n-id', clientSecret: 'n-secret' } }))
    expect(reg.statusCode, reg.body).toBe(200)
    const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/notion/start', payload: {} }))
    const url = new URL(res.json().url)
    expect(url.origin + url.pathname).toBe('https://api.notion.com/v1/oauth/authorize')
    expect(url.searchParams.get('owner')).toBe('user')
    expect(url.searchParams.get('scope')).toBeNull()
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/v1\/connect\/notion\/callback$/)
  })

  it('creates the ordinary notion connector, exchange sent as JSON with Basic client auth', async () => {
    const params = await signIn()
    expect(params.get('connect')).toBe('connected')
    sourceId = params.get('source')!
    expect(tokenCalls.at(-1)).toMatchObject({
      auth: `Basic ${Buffer.from('n-id:n-secret').toString('base64')}`,
      contentType: 'application/json',
      body: { grant_type: 'authorization_code', code: 'notion-code' },
    })
    expect(tokenCalls.at(-1)!.body.client_secret).toBeUndefined()
    const [row] = await db.select().from(dataSources).where(eq(dataSources.id, sourceId))
    expect(row).toMatchObject({ type: 'notion', category: 'tracker', name: 'Notion · Acme Docs' })
    expect(row!.config).toMatchObject({ notionWorkspaceId: `ws-notion-${run}`, botId: 'bot-1', connectedVia: 'oauth' })
    expect(await vault.get('data_source', sourceId, 'integrationToken')).toBeNull()
    expect(await vault.get('data_source', sourceId, 'token')).toBe('ntn-1')
  })

  it('tracker calls use the connected token', async () => {
    const t = await loadTracker(owner.workspaceId, sourceId)
    const result = await t.provider.test(t.conn)
    expect(result.summary).toBeTruthy()
    expect(apiCalls.at(-1)!.auth).toBe('Bearer ntn-1')
  })

  it('the registration can be removed while no connector holds a refresh token', async () => {
    const del = await app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/notion/app' }))
    expect(del.statusCode, del.body).toBe(204)
    const t = await loadTracker(owner.workspaceId, sourceId)
    await expect(t.provider.test(t.conn)).resolves.toBeTruthy()
    const reg = await app.inject(as(owner, { method: 'PUT', url: '/api/v1/connect/notion/app', payload: { clientId: 'n-id', clientSecret: 'n-secret' } }))
    expect(reg.statusCode).toBe(200)
  })

  it('a token Notion gave an expiry refreshes, and then the registration is guarded', async () => {
    expiring = true
    const params = await signIn()
    expect(params.get('connect')).toBe('reconnected')
    expect(params.get('source')).toBe(sourceId)
    const meta = (await readMeta('data_source', sourceId))!
    expect(meta.refreshToken).toMatch(/^nrt-/)
    await vault.put(owner.workspaceId, 'data_source', sourceId, 'oauth', JSON.stringify({ ...meta, expiresAt: new Date(Date.now() + 10_000).toISOString() }))
    const before = tokenCalls.length
    const t = await loadTracker(owner.workspaceId, sourceId)
    await t.provider.test(t.conn)
    expect(tokenCalls.length).toBe(before + 1)
    expect(tokenCalls.at(-1)!.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: meta.refreshToken })
    expect(apiCalls.at(-1)!.auth).toBe(`Bearer ntn-${issued}`)

    const del = await app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/notion/app' }))
    expect(del.statusCode).toBe(409)
  })

  it('a connector made with the form keeps using its integration token', async () => {
    const res = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: { slug: `notion-form-${run}`, name: 'Notion form', type: 'notion', config: {}, secrets: { integrationToken: 'secret_form' } },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const t = await loadTracker(owner.workspaceId, res.json().id)
    await t.provider.test(t.conn)
    expect(apiCalls.at(-1)!.auth).toBe('Bearer secret_form')
  })
})
