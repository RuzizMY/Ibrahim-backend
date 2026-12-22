import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { cloudAccounts } from '../src/db/schema/cloud-accounts.js'
import { vault } from '../src/lib/vault.js'
import { loadAccountSecrets } from '../src/modules/cloud-accounts/service.js'
import { closeCloudflareRedis } from '../src/modules/cloudflare/client.js'
import { removeRegistration, resetConnectCaches } from '../src/modules/connect/oauth.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/CONNECT_APPS.md §4.6 — "Connect with Cloudflare": the consent URL and its
 * configurable scope list, the ordinary `cloud_accounts` row per Cloudflare account,
 * the refreshed token handed out as `apiToken`, a liveness check that does not use the
 * API-token endpoint, and an account added with an API token left alone.
 * Postgres + Redis required; Cloudflare is faked through global fetch.
 */

const run = Date.now()
const API = `${config.CLOUDFLARE_API_BASE}/client/v4`
const cfId = (seed: string) => `${seed}${run}`.padEnd(32, '0').slice(0, 32)
const A = { id: cfId('a'), name: 'Acme' }
const B = { id: cfId('b'), name: 'Beta' }

let app: FastifyInstance
interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor

let accounts: Array<{ id: string; name: string }> = [A]
let expiresIn = 7200
let withRefresh = true
let refuseRefresh = false
let denyAccount = false
let issued = 0
let verifyCalls = 0
const tokenCalls: Array<Record<string, string>> = []
const apiAuth: string[] = []

const as = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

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

const startUrl = async (): Promise<URL> => {
  const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/cloudflare/start', payload: {} }))
  expect(res.statusCode, res.body).toBe(200)
  return new URL(res.json().url)
}

async function signIn(answer: Record<string, string> = { code: 'cf-code' }): Promise<URLSearchParams> {
  const state = (await startUrl()).searchParams.get('state')!
  const cb = await app.inject({
    method: 'GET',
    url: `/api/v1/connect/cloudflare/callback?${new URLSearchParams({ ...answer, state })}`,
    headers: { cookie: owner.cookie },
  })
  expect(cb.statusCode).toBe(302)
  return new URL(String(cb.headers.location)).searchParams
}

const putApp = (payload: Record<string, unknown>) =>
  app.inject(as(owner, { method: 'PUT', url: '/api/v1/connect/cloudflare/app', payload }))
const rows = () => db.select().from(cloudAccounts).where(eq(cloudAccounts.workspaceId, owner.workspaceId))
const expireNow = async (id: string) => {
  const meta = JSON.parse((await vault.get('cloud', id, 'oauth'))!)
  await vault.put(owner.workspaceId, 'cloud', id, 'oauth', JSON.stringify({ ...meta, expiresAt: new Date(Date.now() - 1000).toISOString() }))
}

beforeAll(async () => {
  const realFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = (init?.headers ?? {}) as Record<string, string>
    if (url === 'https://dash.cloudflare.com/oauth2/token') {
      const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')))
      tokenCalls.push(body)
      if (body.grant_type === 'refresh_token' && refuseRefresh) return json({ error: 'invalid_grant', error_description: 'revoked' }, 400)
      issued++
      return json({
        access_token: `cf-${issued}`,
        token_type: 'bearer',
        expires_in: expiresIn,
        scope: 'account-settings.read zone.read offline_access',
        ...(withRefresh ? { refresh_token: `cfr-${issued}` } : {}),
      })
    }
    if (url.startsWith(API)) {
      apiAuth.push(headers.authorization ?? '')
      const path = url.slice(API.length).split('?')[0]!
      if (path === '/user/tokens/verify') {
        verifyCalls++
        return json({ success: false, errors: [{ code: 1000, message: 'Invalid API Token' }], result: null }, 401)
      }
      if (path === '/accounts') return json({ success: true, result: accounts, result_info: { page: 1, total_pages: 1 } })
      if (path.startsWith('/accounts/')) {
        if (denyAccount) return json({ success: false, errors: [{ code: 9109, message: 'Unauthorized' }], result: null }, 403)
        return json({ success: true, result: { id: A.id, name: A.name } })
      }
      if (path === '/zones') return json({ success: true, result: [], result_info: { page: 1, per_page: 1, total_count: 0, total_pages: 1 } })
      return json({ success: false, errors: [{ message: `unexpected ${path}` }] }, 404)
    }
    return realFetch(input, init)
  })
  app = await buildApp()
  await app.ready()
  owner = await register('cloudflare-owner')
  await removeRegistration('cloudflare').catch(() => {})
  resetConnectCaches()
})

beforeEach(() => {
  accounts = [A]
  expiresIn = 7200
  withRefresh = true
  refuseRefresh = false
  denyAccount = false
})

afterAll(async () => {
  for (const r of await rows()) await vault.removeAll('cloud', r.id)
  await db.delete(cloudAccounts).where(eq(cloudAccounts.workspaceId, owner.workspaceId)).catch(() => {})
  await removeRegistration('cloudflare').catch(() => {})
  vi.unstubAllGlobals()
  await app.close()
  await closeQueues()
  await closeDb()
  closeCloudflareRedis()
})

describe('connect with cloudflare', () => {
  let connectedId: string
  let formId: string

  it('asks for the default scopes with PKCE, always including offline_access', async () => {
    expect((await putApp({ clientId: 'cf-id', clientSecret: 'cf-secret' })).statusCode).toBe(200)
    const url = await startUrl()
    expect(url.origin + url.pathname).toBe('https://dash.cloudflare.com/oauth2/auth')
    expect(url.searchParams.get('scope')).toBe('account-settings.read zone.read dns.read dns.write analytics.read offline_access')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/v1\/connect\/cloudflare\/callback$/)
  })

  it('takes the scope list from the registration, without asking for the secret again', async () => {
    const res = await putApp({ clientId: 'cf-id', scopes: ['zone.read', 'dns.read'] })
    expect(res.statusCode, res.body).toBe(200)
    expect((await startUrl()).searchParams.get('scope')).toBe('zone.read dns.read offline_access')
    // the kept secret is still the one sent
    const listed = (await app.inject(as(owner, { method: 'GET', url: '/api/v1/connect/providers' }))).json()
    const item = listed.items.find((p: { id: string }) => p.id === 'cloudflare')
    expect(item).toMatchObject({ target: 'cloud_account', scopesConfigurable: true, scopes: ['zone.read', 'dns.read', 'offline_access'] })
    expect(JSON.stringify(listed)).not.toContain('cf-secret')

    expect((await putApp({ clientId: 'another-id' })).json().error.code).toBe('connect_secret_required')
    expect((await putApp({ clientId: 'cf-id', scopes: ['zone.read dns.write'] })).statusCode).toBe(400)
    const other = await app.inject(
      as(owner, { method: 'PUT', url: '/api/v1/connect/clickup/app', payload: { clientId: 'x', clientSecret: 'y', scopes: ['a'] } }),
    )
    expect(other.json().error.code).toBe('connect_scopes_fixed')
  })

  it('says so when Cloudflare refuses a scope', async () => {
    expect((await signIn({ error: 'invalid_scope' })).get('connect_error')).toBe('connect_scope_refused')
  })

  it('leaves an account added with an API token alone', async () => {
    const res = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        payload: { name: 'cf form', provider: 'cloudflare', config: { accountId: A.id }, secrets: { apiToken: 'form-token' } },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    formId = res.json().id

    const back = await signIn()
    expect(back.get('connect')).toBe('connected')
    connectedId = back.get('account')!
    expect(connectedId).not.toBe(formId)
    expect(await loadAccountSecrets(formId)).toEqual({ apiToken: 'form-token' })

    expect(tokenCalls.at(-1)).toMatchObject({ grant_type: 'authorization_code', code: 'cf-code', client_id: 'cf-id', client_secret: 'cf-secret' })
    expect(tokenCalls.at(-1)!.code_verifier).toBeTruthy()
    const row = (await rows()).find((r) => r.id === connectedId)!
    expect(row).toMatchObject({ provider: 'cloudflare', name: 'Cloudflare · Acme', status: 'connected' })
    expect(row.config).toEqual({ accountId: A.id, accountName: 'Acme', connectedVia: 'oauth' })
  })

  it('hands out the access token as apiToken and never the refresh token', async () => {
    expect(await loadAccountSecrets(connectedId)).toEqual({ apiToken: `cf-${issued}` })
    const got = await app.inject(as(owner, { method: 'GET', url: `/api/v1/cloud-accounts/${connectedId}` }))
    expect(got.body).not.toContain(`cf-${issued}`)
    expect(got.body).not.toContain('cfr-')
    const reveal = await app.inject(as(owner, { method: 'POST', url: `/api/v1/cloud-accounts/${connectedId}/reveal` }))
    expect(reveal.json().error.code).toBe('account_connected')
  })

  it('checks liveness without the API-token endpoint', async () => {
    const before = verifyCalls
    const url = `/api/v1/cloudflare/accounts/${connectedId}/verify`
    const caps = (await app.inject(as(owner, { method: 'GET', url }))).json()
    expect(caps).toMatchObject({ tokenValid: true, tokenStatus: 'active', accountName: 'Acme' })
    // one missing permission is not a dead token
    denyAccount = true
    const denied = (await app.inject(as(owner, { method: 'GET', url }))).json()
    expect(denied.tokenValid).toBe(true)
    expect(denied.probes.account.state).toBe('denied')
    expect(verifyCalls).toBe(before)
    // an API-token account still uses it
    const form = (await app.inject(as(owner, { method: 'GET', url: `/api/v1/cloudflare/accounts/${formId}/verify` }))).json()
    expect(form.tokenValid).toBe(false)
    expect(verifyCalls).toBeGreaterThan(before)
  })

  it('refreshes an expiring token and keeps the rotated refresh token', async () => {
    const old = JSON.parse((await vault.get('cloud', connectedId, 'oauth'))!).refreshToken
    await expireNow(connectedId)
    const res = await app.inject(as(owner, { method: 'GET', url: `/api/v1/cloudflare/accounts/${connectedId}/zones` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(tokenCalls.at(-1)).toMatchObject({ grant_type: 'refresh_token', refresh_token: old })
    expect(apiAuth.at(-1)).toBe(`Bearer cf-${issued}`)
    expect(JSON.parse((await vault.get('cloud', connectedId, 'oauth'))!).refreshToken).toBe(`cfr-${issued}`)
  })

  it('a revoked grant shows as account health, and signing in again repairs it', async () => {
    refuseRefresh = true
    await expireNow(connectedId)
    const test = await app.inject(as(owner, { method: 'POST', url: `/api/v1/cloud-accounts/${connectedId}/test` }))
    expect(test.statusCode, test.body).toBe(200)
    expect(test.json().ok).toBe(false)
    expect((await rows()).find((r) => r.id === connectedId)!.status).toBe('error')
    const zones = await app.inject(as(owner, { method: 'GET', url: `/api/v1/cloudflare/accounts/${connectedId}/zones` }))
    expect(zones.json().error.code).toBe('oauth_reconnect_required')

    refuseRefresh = false
    const back = await signIn()
    expect(back.get('connect')).toBe('reconnected')
    expect(back.get('account')).toBe(connectedId)
    expect((await rows()).find((r) => r.id === connectedId)!.status).toBe('connected')
  })

  it('refuses hand edits that would break or fake a connected account', async () => {
    const patch = (id: string, payload: object) => app.inject(as(owner, { method: 'PATCH', url: `/api/v1/cloud-accounts/${id}`, payload }))
    expect((await patch(connectedId, { secrets: { apiToken: 'x' } })).json().error.code).toBe('account_connected')
    expect((await patch(connectedId, { config: { accountId: B.id } })).json().error.code).toBe('account_connected')
    expect((await patch(connectedId, { name: 'renamed' })).statusCode).toBe(200)
    expect((await patch(formId, { config: { connectedVia: 'oauth' } })).statusCode).toBe(400)
  })

  it('lets the person pick when the sign-in reaches several accounts', async () => {
    accounts = [A, B]
    const back = await signIn()
    expect(back.get('connect')).toBe('choose')
    const url = `/api/v1/connect/cloudflare/pick/${back.get('pick')}`
    const list = (await app.inject(as(owner, { method: 'GET', url }))).json()
    expect(list.choices.map((c: { id: string }) => c.id)).toEqual([A.id, B.id])
    const wrong = await app.inject(as(owner, { method: 'POST', url, payload: { choice: cfId('c') } }))
    expect(wrong.json().error.code).toBe('connect_bad_choice')
    const ok = await app.inject(as(owner, { method: 'POST', url, payload: { choice: B.id } }))
    expect(ok.json()).toMatchObject({ created: true, sourceId: null })
    expect((await rows()).find((r) => r.id === ok.json().accountId)!.config).toMatchObject({ accountId: B.id })
  })

  it('refuses a sign-in with no account or no refresh token', async () => {
    const n = (await rows()).length
    accounts = []
    expect((await signIn()).get('connect_error')).toBe('connect_no_account')
    accounts = [A]
    withRefresh = false
    expect((await signIn()).get('connect_error')).toBe('connect_no_refresh_token')
    expect((await rows()).length).toBe(n)
  })

  it('a workspace that restricts Cloud keeps an ungranted editor out', async () => {
    const editor = await register('cloudflare-editor')
    const add = await app.inject(
      as(owner, { method: 'POST', url: `/api/v1/workspaces/${owner.workspaceId}/members`, payload: { email: `t${run}-cloudflare-editor@example.com`, role: 'editor' } }),
    )
    expect(add.statusCode, add.body).toBeLessThan(300)
    const inWs = { ...editor, workspaceId: owner.workspaceId }
    const start = () => app.inject(as(inWs, { method: 'POST', url: '/api/v1/connect/cloudflare/start', payload: {} }))
    expect((await start()).statusCode).toBe(200)
    const restrict = await app.inject(as(owner, { method: 'PUT', url: '/api/v1/access/modules/cloud', payload: { restricted: true } }))
    expect(restrict.statusCode, restrict.body).toBe(200)
    const res = await start()
    expect(res.statusCode, res.body).toBe(403)
    expect(res.json().error.code).toBe('module_restricted')
  })

  it('keeps the registration while connected accounts refresh through it', async () => {
    const del = () => app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/cloudflare/app' }))
    expect((await del()).json().error.code).toBe('connect_app_in_use')
    for (const r of await rows()) {
      if (r.id !== formId) await app.inject(as(owner, { method: 'DELETE', url: `/api/v1/cloud-accounts/${r.id}` }))
    }
    expect((await del()).statusCode).toBe(204)
  })
})
