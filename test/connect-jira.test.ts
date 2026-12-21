import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'

/**
 * docs/CONNECT_APPS.md §4.3 — "Connect with Jira Cloud" (Atlassian OAuth 3LO) end
 * to end: the consent URL, the code exchange (JSON body), the site read from
 * accessible-resources (one site connects straight away, several park a pick),
 * the ordinary `jira` connector it creates, tracker calls through the Atlassian
 * gateway with a bearer token, refresh when it nears expiry, and the guards.
 * Postgres + Redis required. Atlassian is faked twice: the auth host + resource
 * list through global fetch (breakerFetch), the Jira REST API behind the mocked
 * egress guard, the same way the tracker suites fake it.
 */

const jiraCalls: Array<{ url: string; auth: string | null }> = []
vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...((await orig()) as object),
  guardedFetch: async (_ws: string, url: URL, init: { headers?: Record<string, string> }) => {
    jiraCalls.push({ url: url.toString(), auth: init.headers?.authorization ?? null })
    if (!String(init.headers?.authorization ?? '').startsWith('Bearer at-')) return new Response('{}', { status: 401 })
    const path = url.pathname.replace(/^\/ex\/jira\/[^/]+\/rest\/api\/3/, '')
    const body =
      path === '/serverInfo'
        ? { deploymentType: 'Cloud' }
        : path === '/myself'
          ? { accountId: 'acc-1', displayName: 'Ibrahim Bot' }
          : path === '/project/search'
            ? { total: 3, values: [{}] }
            : {}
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

const SITE_A = { id: `cloud-a-${run}`, url: 'https://acme.atlassian.net', name: 'acme', scopes: ['read:jira-work', 'write:jira-work'] }
const SITE_B = { id: `cloud-b-${run}`, url: 'https://beta.atlassian.net', name: 'beta', scopes: ['read:jira-work'] }
const CONFLUENCE = { id: 'conf-1', url: 'https://wiki.atlassian.net', name: 'wiki', scopes: ['read:confluence-content.all'] }

let sites: unknown[] = [SITE_A]
let issued = 0
const tokenCalls: Array<{ contentType: string; body: Record<string, string> }> = []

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

async function signIn(actor = owner): Promise<URLSearchParams> {
  const res = await app.inject(as(actor, { method: 'POST', url: '/api/v1/connect/jira/start', payload: {} }))
  expect(res.statusCode, res.body).toBe(200)
  const state = new URL(res.json().url).searchParams.get('state')!
  const cb = await app.inject({
    method: 'GET',
    url: `/api/v1/connect/jira/callback?${new URLSearchParams({ code: `code-${Math.random()}`, state })}`,
    headers: { cookie: actor.cookie },
  })
  expect(cb.statusCode).toBe(302)
  return new URL(String(cb.headers.location)).searchParams
}

beforeAll(async () => {
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const u = String(url)
    if (u === 'https://auth.atlassian.com/oauth/token') {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>
      tokenCalls.push({ contentType: headers['content-type'] ?? '', body })
      if (body.grant_type === 'refresh_token' && !String(body.refresh_token).startsWith('rt-')) {
        return new Response(JSON.stringify({ error: 'unauthorized_client', error_description: 'refresh_token is invalid' }), { status: 403 })
      }
      issued++
      return new Response(
        JSON.stringify({ access_token: `at-${issued}`, refresh_token: `rt-${issued}`, expires_in: 3600, scope: 'read:jira-work write:jira-work offline_access' }),
        { status: 200 },
      )
    }
    if (u === 'https://api.atlassian.com/oauth/token/accessible-resources') {
      return new Response(JSON.stringify(sites), { status: 200 })
    }
    return realFetch(url, init)
  })
  app = await buildApp()
  await app.ready()
  owner = await register('jira-owner')
  await removeRegistration('jira').catch(() => {})
  resetConnectCaches()
})

afterAll(async () => {
  await db.delete(dataSources).where(eq(dataSources.workspaceId, owner.workspaceId)).catch(() => {})
  await removeRegistration('jira').catch(() => {})
  vi.unstubAllGlobals()
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('connect with jira cloud', () => {
  let sourceId: string

  it('asks Atlassian for consent with audience, prompt and offline_access', async () => {
    const reg = await app.inject(as(owner, { method: 'PUT', url: '/api/v1/connect/jira/app', payload: { clientId: 'jira-id', clientSecret: 'jira-secret' } }))
    expect(reg.statusCode, reg.body).toBe(200)
    const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/jira/start', payload: {} }))
    const url = new URL(res.json().url)
    expect(url.origin + url.pathname).toBe('https://auth.atlassian.com/authorize')
    expect(url.searchParams.get('audience')).toBe('api.atlassian.com')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('scope')).toBe('read:jira-work write:jira-work read:jira-user offline_access')
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/v1\/connect\/jira\/callback$/)
  })

  it('one site: creates the ordinary jira connector, tokens kept for refresh, exchange sent as JSON', async () => {
    sites = [SITE_A, CONFLUENCE]
    const params = await signIn()
    expect(params.get('connect')).toBe('connected')
    sourceId = params.get('source')!
    expect(tokenCalls.at(-1)).toMatchObject({
      contentType: 'application/json',
      body: { grant_type: 'authorization_code', client_id: 'jira-id', client_secret: 'jira-secret' },
    })
    const [row] = await db.select().from(dataSources).where(eq(dataSources.id, sourceId))
    expect(row).toMatchObject({ type: 'jira', category: 'tracker', name: 'Jira · acme' })
    expect(row!.config).toMatchObject({ deployment: 'cloud', siteUrl: SITE_A.url, cloudId: SITE_A.id, connectedVia: 'oauth' })
    expect(await vault.get('data_source', sourceId, 'token')).toMatch(/^at-/)
    expect(await readMeta('data_source', sourceId)).toMatchObject({ provider: 'jira' })
  })

  it('tracker calls go through the Atlassian gateway by cloud id with the bearer token', async () => {
    const t = await loadTracker(owner.workspaceId, sourceId)
    const result = await t.provider.test(t.conn)
    expect(result.summary).toMatch(/Ibrahim Bot/)
    expect(jiraCalls.at(-1)!.url).toBe(`https://api.atlassian.com/ex/jira/${SITE_A.id}/rest/api/3/project/search?maxResults=1`)
    expect(jiraCalls.at(-1)!.auth).toMatch(/^Bearer at-/)
  })

  it('the connector Test button works on the stored connector', async () => {
    const res = await app.inject(as(owner, { method: 'POST', url: `/api/v1/data-sources/${sourceId}/test` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ ok: true })
  })

  it('refreshes the token near expiry and keeps the rotated refresh token', async () => {
    const meta = (await readMeta('data_source', sourceId))!
    await vault.put(owner.workspaceId, 'data_source', sourceId, 'oauth', JSON.stringify({ ...meta, expiresAt: new Date(Date.now() + 30_000).toISOString() }))
    const before = tokenCalls.length
    const t = await loadTracker(owner.workspaceId, sourceId)
    await t.provider.test(t.conn)
    expect(tokenCalls.length).toBe(before + 1)
    expect(tokenCalls.at(-1)!.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: meta.refreshToken })
    expect((await readMeta('data_source', sourceId))!.refreshToken).not.toBe(meta.refreshToken)
  })

  it('a refresh token Atlassian no longer accepts asks for a reconnect, not "could not reach"', async () => {
    const meta = (await readMeta('data_source', sourceId))!
    await vault.put(
      owner.workspaceId,
      'data_source',
      sourceId,
      'oauth',
      JSON.stringify({ ...meta, refreshToken: 'revoked', expiresAt: new Date(Date.now() - 1000).toISOString() }),
    )
    const t = await loadTracker(owner.workspaceId, sourceId)
    await expect(t.provider.test(t.conn)).rejects.toMatchObject({ code: 'oauth_reconnect_required' })
  })

  it('signing in again for the same site reconnects that connector', async () => {
    sites = [SITE_A]
    const params = await signIn()
    expect(params.get('connect')).toBe('reconnected')
    expect(params.get('source')).toBe(sourceId)
    const t = await loadTracker(owner.workspaceId, sourceId)
    await expect(t.provider.test(t.conn)).resolves.toBeTruthy()
  })

  it('several sites: parks a pick, lists them from Atlassian, refuses a site not listed, connects the chosen one', async () => {
    sites = [SITE_A, SITE_B]
    const params = await signIn()
    expect(params.get('connect')).toBe('choose')
    const pick = params.get('pick')!
    expect(params.get('source')).toBeNull()

    const list = await app.inject(as(owner, { method: 'GET', url: `/api/v1/connect/jira/pick/${pick}` }))
    expect(list.statusCode, list.body).toBe(200)
    expect(list.json().choices.map((c: { id: string }) => c.id)).toEqual([SITE_A.id, SITE_B.id])

    const bogus = await app.inject(as(owner, { method: 'POST', url: `/api/v1/connect/jira/pick/${pick}`, payload: { choice: 'someone-elses-cloud' } }))
    expect(bogus.statusCode).toBe(400)
    expect(bogus.json().error.code).toBe('connect_bad_choice')

    const other = await register('jira-other')
    const stolen = await app.inject(as(other, { method: 'POST', url: `/api/v1/connect/jira/pick/${pick}`, payload: { choice: SITE_B.id } }))
    expect(stolen.json().error.code).toBe('connect_state_expired')

    const ok = await app.inject(as(owner, { method: 'POST', url: `/api/v1/connect/jira/pick/${pick}`, payload: { choice: SITE_B.id } }))
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toMatchObject({ created: true })
    const [row] = await db.select().from(dataSources).where(eq(dataSources.id, ok.json().sourceId))
    expect(row!.config).toMatchObject({ cloudId: SITE_B.id, siteUrl: SITE_B.url })

    const again = await app.inject(as(owner, { method: 'POST', url: `/api/v1/connect/jira/pick/${pick}`, payload: { choice: SITE_B.id } }))
    expect(again.json().error.code).toBe('connect_state_expired')
  })

  it('an account with no Jira site says so', async () => {
    sites = [CONFLUENCE]
    expect((await signIn()).get('connect_error')).toBe('connect_no_site')
  })

  it('the registration cannot be removed while connectors refresh through it', async () => {
    const del = await app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/jira/app' }))
    expect(del.statusCode).toBe(409)
    expect(del.json().error.code).toBe('connect_app_in_use')
  })

  it('the API-token form still saves a Cloud connector without a cloud id', async () => {
    const res = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: { slug: `jira-token-${run}`, name: 'Jira token', type: 'jira', config: { siteUrl: 'https://acme.atlassian.net' }, secrets: { apiToken: 'x' } },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(JSON.stringify(res.json())).toMatch(/email/)
  })
})
