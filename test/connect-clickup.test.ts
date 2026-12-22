import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'

/**
 * docs/CONNECT_APPS.md §4.5 — "Connect with ClickUp": the consent URL, the JSON
 * exchange, the ordinary `clickup` connector per ClickUp workspace, picking one when
 * the sign-in reaches several, Bearer for a connected token against bare for a
 * personal one. Postgres + Redis required. ClickUp's token + team endpoints are
 * faked through global fetch (breakerFetch), tracker calls behind the mocked guard.
 */

type Team = { id: string; name: string }
let teams: Team[] = []
let revoked = false
const apiCalls: Array<{ url: string; auth: string | null }> = []
vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...((await orig()) as object),
  guardedFetch: async (_ws: string, url: URL, init: { headers?: Record<string, string> }) => {
    const auth = init.headers?.authorization ?? null
    apiCalls.push({ url: url.toString(), auth })
    if (revoked || !(auth?.startsWith('Bearer cu-') || auth === 'pk_form')) {
      return new Response(JSON.stringify({ err: 'Token invalid', ECODE: 'OAUTH_025' }), { status: 401 })
    }
    const body = url.pathname.endsWith('/user') ? { user: { id: 7, username: 'Ops' } } : { teams }
    return new Response(JSON.stringify(body), { status: 200 })
  },
}))

const { buildApp } = await import('../src/app.js')
const { closeDb, db } = await import('../src/db/index.js')
const { dataSources } = await import('../src/db/schema/data-sources.js')
const { vault } = await import('../src/lib/vault.js')
const { removeRegistration, resetConnectCaches } = await import('../src/modules/connect/oauth.js')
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
let refuseCode = false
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
  const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/clickup/start', payload: {} }))
  expect(res.statusCode, res.body).toBe(200)
  const state = new URL(res.json().url).searchParams.get('state')!
  const cb = await app.inject({
    method: 'GET',
    url: `/api/v1/connect/clickup/callback?${new URLSearchParams({ code: 'clickup-code', state })}`,
    headers: { cookie: owner.cookie },
  })
  expect(cb.statusCode).toBe(302)
  return new URL(String(cb.headers.location)).searchParams
}

beforeAll(async () => {
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    if (String(url) === 'https://api.clickup.com/api/v2/oauth/token') {
      tokenCalls.push({ auth: headers.authorization ?? null, contentType: headers['content-type'] ?? '', body: JSON.parse(String(init?.body ?? '{}')) })
      if (refuseCode) return new Response(JSON.stringify({ err: 'Code already used', ECODE: 'OAUTH_014' }), { status: 400 })
      return new Response(JSON.stringify({ access_token: `cu-${++issued}`, token_type: 'Bearer' }), { status: 200 })
    }
    if (String(url) === 'https://api.clickup.com/api/v2/team') {
      expect(headers.authorization).toBe(`Bearer cu-${issued}`)
      return new Response(JSON.stringify({ teams }), { status: 200 })
    }
    return realFetch(url, init)
  })
  app = await buildApp()
  await app.ready()
  owner = await register('clickup-owner')
  await removeRegistration('clickup').catch(() => {})
  resetConnectCaches()
})

afterAll(async () => {
  await db.delete(dataSources).where(eq(dataSources.workspaceId, owner.workspaceId)).catch(() => {})
  await removeRegistration('clickup').catch(() => {})
  vi.unstubAllGlobals()
  await app.close()
  await closeQueues()
  await closeDb()
})

const A = { id: `1${run}`, name: 'Acme' }
const B = { id: `2${run}`, name: 'Beta' }
const sources = () => db.select().from(dataSources).where(eq(dataSources.workspaceId, owner.workspaceId))
const pickUrl = (id: string) => `/api/v1/connect/clickup/pick/${id}`

describe('connect with clickup', () => {
  let formId: string
  let sourceId: string

  it('asks ClickUp for consent', async () => {
    const reg = await app.inject(as(owner, { method: 'PUT', url: '/api/v1/connect/clickup/app', payload: { clientId: 'c-id', clientSecret: 'c-secret' } }))
    expect(reg.statusCode, reg.body).toBe(200)
    const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/clickup/start', payload: {} }))
    const url = new URL(res.json().url)
    expect(url.origin + url.pathname).toBe('https://app.clickup.com/api')
    expect(url.searchParams.get('client_id')).toBe('c-id')
    expect(url.searchParams.get('state')).toBeTruthy()
    expect(url.searchParams.get('scope')).toBeNull()
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/v1\/connect\/clickup\/callback$/)
  })

  it('a form connector sends its personal token bare', async () => {
    teams = [A]
    const res = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: { slug: `clickup-form-${run}`, name: 'ClickUp form', type: 'clickup', config: { teamId: A.id }, secrets: { apiToken: 'pk_form' } },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    formId = res.json().id
    const t = await loadTracker(owner.workspaceId, formId)
    await t.provider.test(t.conn)
    expect(apiCalls.at(-1)!.auth).toBe('pk_form')
  })

  it('one workspace connects straight away, beside the form connector and not over it', async () => {
    const params = await signIn()
    expect(params.get('connect')).toBe('connected')
    sourceId = params.get('source')!
    expect(sourceId).not.toBe(formId)
    expect(tokenCalls.at(-1)).toMatchObject({
      auth: null,
      contentType: 'application/json',
      body: { client_id: 'c-id', client_secret: 'c-secret', code: 'clickup-code' },
    })
    const row = (await sources()).find((r) => r.id === sourceId)!
    expect(row).toMatchObject({ type: 'clickup', category: 'tracker', name: 'ClickUp · Acme' })
    expect(row.config).toMatchObject({ teamId: A.id, workspaceName: 'Acme', connectedVia: 'oauth' })
    expect(await vault.get('data_source', sourceId, 'token')).toBe('cu-1')
    expect(await vault.get('data_source', sourceId, 'apiToken')).toBeNull()
    expect(await vault.get('data_source', formId, 'oauth')).toBeNull()
  })

  it('tracker calls and the Test button use the connected token as Bearer', async () => {
    const t = await loadTracker(owner.workspaceId, sourceId)
    expect((await t.provider.test(t.conn)).summary).toContain('Acme')
    expect(apiCalls.at(-1)!.auth).toBe('Bearer cu-1')
    apiCalls.length = 0
    const res = await app.inject(as(owner, { method: 'POST', url: `/api/v1/data-sources/${sourceId}/test` }))
    expect(res.json(), res.body).toMatchObject({ ok: true })
    expect(apiCalls.at(-1)!.auth).toBe('Bearer cu-1')
  })

  it('a revoked sign-in says to connect again', async () => {
    revoked = true
    const t = await loadTracker(owner.workspaceId, sourceId)
    await expect(t.provider.test(t.conn)).rejects.toThrow(/Connect with ClickUp again/)
    revoked = false
  })

  it('several workspaces are offered, and only a listed one connects', async () => {
    teams = [A, B]
    const before = (await sources()).length
    const params = await signIn()
    expect(params.get('connect')).toBe('choose')
    const pick = params.get('pick')!
    const list = await app.inject(as(owner, { method: 'GET', url: pickUrl(pick) }))
    expect(list.json().choices.map((i: { id: string }) => i.id)).toEqual([A.id, B.id])
    expect((await sources()).length).toBe(before)
    const bad = await app.inject(as(owner, { method: 'POST', url: pickUrl(pick), payload: { choice: '999' } }))
    expect(bad.statusCode).toBe(400)
    const ok = await app.inject(as(owner, { method: 'POST', url: pickUrl(pick), payload: { choice: B.id } }))
    expect(ok.statusCode, ok.body).toBeLessThan(300)
    expect((await sources()).filter((r) => r.name === 'ClickUp · Beta')).toHaveLength(1)
  })

  it('the same workspace again reconnects its connector', async () => {
    teams = [A]
    const params = await signIn()
    expect(params.get('connect')).toBe('reconnected')
    expect(params.get('source')).toBe(sourceId)
    expect(await vault.get('data_source', sourceId, 'token')).toBe(`cu-${issued}`)
  })

  it('no workspace, or a refused code, connects nothing', async () => {
    const before = (await sources()).length
    teams = []
    expect((await signIn()).get('connect_error')).toBe('connect_no_workspace')
    refuseCode = true
    expect((await signIn()).get('connect_error')).toBe('oauth_token_error')
    refuseCode = false
    expect((await sources()).length).toBe(before)
  })

  it('the registration can go: tokens do not refresh through it', async () => {
    const del = await app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/clickup/app' }))
    expect(del.statusCode, del.body).toBe(204)
    teams = [A]
    const t = await loadTracker(owner.workspaceId, sourceId)
    await expect(t.provider.test(t.conn)).resolves.toBeTruthy()
  })
})
