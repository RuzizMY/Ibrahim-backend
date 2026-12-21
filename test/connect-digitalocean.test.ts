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
 * docs/CONNECT_APPS.md §4.8 — "Connect with DigitalOcean": the consent URL (read by
 * default, PKCE), one ordinary `cloud_accounts` row per DigitalOcean team read from
 * /v2/account, the refreshed token handed out as `token` (the form's key), a
 * single-use refresh token kept rotated, and a token-form account left alone.
 * Postgres + Redis required; DigitalOcean is faked through global fetch.
 */

const run = Date.now()
const WEB = 'https://cloud.digitalocean.com'
const API = `${config.DO_API_BASE.replace(/\/+$/, '')}/v2`
const uuid = (seed: number) => `0000${seed}-0000-4000-8000-${String(run).padStart(12, '0').slice(-12)}`
const TEAM_A = { uuid: uuid(1), name: 'Acme' }
const TEAM_B = { uuid: uuid(2), name: 'Beta' }

let app: FastifyInstance
interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor

let team: { uuid: string; name: string } | null = TEAM_A
let withRefresh = true
let refuseRefresh = false
let issued = 0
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
  const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/digitalocean/start', payload: {} }))
  expect(res.statusCode, res.body).toBe(200)
  return new URL(res.json().url)
}

async function signIn(answer: Record<string, string> = { code: 'do-code' }): Promise<URLSearchParams> {
  const state = (await startUrl()).searchParams.get('state')!
  const cb = await app.inject({
    method: 'GET',
    url: `/api/v1/connect/digitalocean/callback?${new URLSearchParams({ ...answer, state })}`,
    headers: { cookie: owner.cookie },
  })
  expect(cb.statusCode).toBe(302)
  return new URL(String(cb.headers.location)).searchParams
}

const putApp = (payload: Record<string, unknown>) =>
  app.inject(as(owner, { method: 'PUT', url: '/api/v1/connect/digitalocean/app', payload }))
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
    if (url === `${WEB}/v1/oauth/token`) {
      const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')))
      tokenCalls.push(body)
      // a DigitalOcean refresh token works exactly once
      if (body.grant_type === 'refresh_token' && refuseRefresh) return json({ error: 'invalid_grant', error_description: 'revoked' }, 400)
      issued++
      return json({
        access_token: `doo_v1_${issued}`,
        token_type: 'bearer',
        expires_in: 2592000,
        scope: 'read',
        ...(withRefresh ? { refresh_token: `dor_v1_${issued}` } : {}),
        info: { name: 'Someone', email: 'someone@example.com', uuid: uuid(9) },
      })
    }
    if (url.startsWith(API)) {
      apiAuth.push(headers.authorization ?? '')
      const path = url.slice(API.length).split('?')[0]!
      if (path === '/account') {
        return json({ account: { uuid: uuid(9), email: 'someone@example.com', status: 'active', team } })
      }
      return json({ id: 'not_found', message: `unexpected ${path}` }, 404)
    }
    return realFetch(input, init)
  })
  app = await buildApp()
  await app.ready()
  owner = await register('digitalocean-owner')
  await removeRegistration('digitalocean').catch(() => {})
  resetConnectCaches()
})

beforeEach(() => {
  team = TEAM_A
  withRefresh = true
  refuseRefresh = false
})

afterAll(async () => {
  for (const r of await rows()) await vault.removeAll('cloud', r.id)
  await db.delete(cloudAccounts).where(eq(cloudAccounts.workspaceId, owner.workspaceId)).catch(() => {})
  await removeRegistration('digitalocean').catch(() => {})
  vi.unstubAllGlobals()
  await app.close()
  await closeQueues()
  await closeDb()
  closeCloudflareRedis()
})

describe('connect with digitalocean', () => {
  let connectedId: string
  let formId: string

  it('asks for read only, with PKCE', async () => {
    expect((await putApp({ clientId: 'do-id', clientSecret: 'do-secret' })).statusCode).toBe(200)
    const url = await startUrl()
    expect(url.origin + url.pathname).toBe(`${WEB}/v1/oauth/authorize`)
    expect(url.searchParams.get('scope')).toBe('read')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/v1\/connect\/digitalocean\/callback$/)
  })

  it('takes granular scopes from the registration', async () => {
    const res = await putApp({ clientId: 'do-id', scopes: ['account:read', 'droplet:read'] })
    expect(res.statusCode, res.body).toBe(200)
    expect((await startUrl()).searchParams.get('scope')).toBe('account:read droplet:read')
    expect((await putApp({ clientId: 'do-id', scopes: ['read'] })).statusCode).toBe(200)
  })

  it('leaves an account added with a token alone', async () => {
    const res = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/cloud-accounts',
        payload: { name: 'do form', provider: 'digitalocean', config: {}, secrets: { token: 'form-token' } },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    formId = res.json().id

    const back = await signIn()
    expect(back.get('connect')).toBe('connected')
    connectedId = back.get('account')!
    expect(connectedId).not.toBe(formId)
    expect(await loadAccountSecrets(formId)).toEqual({ token: 'form-token' })

    expect(tokenCalls.at(-1)).toMatchObject({ grant_type: 'authorization_code', code: 'do-code', client_id: 'do-id', client_secret: 'do-secret' })
    expect(tokenCalls.at(-1)!.code_verifier).toBeTruthy()
    expect(apiAuth.at(-1)).toBe(`Bearer doo_v1_${issued}`)
    const row = (await rows()).find((r) => r.id === connectedId)!
    expect(row).toMatchObject({ provider: 'digitalocean', name: 'DigitalOcean · Acme', status: 'connected' })
    expect(row.config).toEqual({ teamUuid: TEAM_A.uuid, teamName: 'Acme', connectedVia: 'oauth' })
  })

  it('hands out the access token as token and never the refresh token', async () => {
    expect(await loadAccountSecrets(connectedId)).toEqual({ token: `doo_v1_${issued}` })
    const got = await app.inject(as(owner, { method: 'GET', url: `/api/v1/cloud-accounts/${connectedId}` }))
    expect(got.body).not.toContain('doo_v1_')
    expect(got.body).not.toContain('dor_v1_')
    const reveal = await app.inject(as(owner, { method: 'POST', url: `/api/v1/cloud-accounts/${connectedId}/reveal` }))
    expect(reveal.json().error.code).toBe('account_connected')
  })

  it('refreshes an expired token and keeps the rotated refresh token', async () => {
    const old = JSON.parse((await vault.get('cloud', connectedId, 'oauth'))!).refreshToken
    await expireNow(connectedId)
    const test = await app.inject(as(owner, { method: 'POST', url: `/api/v1/cloud-accounts/${connectedId}/test` }))
    expect(test.statusCode, test.body).toBe(200)
    expect(test.json().ok).toBe(true)
    expect(tokenCalls.at(-1)).toMatchObject({ grant_type: 'refresh_token', refresh_token: old })
    expect(apiAuth.at(-1)).toBe(`Bearer doo_v1_${issued}`)
    expect(JSON.parse((await vault.get('cloud', connectedId, 'oauth'))!).refreshToken).toBe(`dor_v1_${issued}`)
  })

  it('a revoked grant shows as account health, and signing in again repairs it', async () => {
    refuseRefresh = true
    await expireNow(connectedId)
    const test = await app.inject(as(owner, { method: 'POST', url: `/api/v1/cloud-accounts/${connectedId}/test` }))
    expect(test.json().ok).toBe(false)
    expect((await rows()).find((r) => r.id === connectedId)!.status).toBe('error')

    refuseRefresh = false
    const back = await signIn()
    expect(back.get('connect')).toBe('reconnected')
    expect(back.get('account')).toBe(connectedId)
    expect((await rows()).find((r) => r.id === connectedId)!.status).toBe('connected')
  })

  it('makes one account per team', async () => {
    team = TEAM_B
    const back = await signIn()
    expect(back.get('connect')).toBe('connected')
    expect(back.get('account')).not.toBe(connectedId)
    expect((await rows()).find((r) => r.id === back.get('account'))!.config).toMatchObject({ teamUuid: TEAM_B.uuid, teamName: 'Beta' })
  })

  it('names a personal account without a team by its own id', async () => {
    team = null
    const back = await signIn()
    expect(back.get('connect')).toBe('connected')
    const row = (await rows()).find((r) => r.id === back.get('account'))!
    expect(row.config).toMatchObject({ teamUuid: uuid(9), teamName: 'someone@example.com' })
  })

  it('refuses hand edits that would break or fake a connected account', async () => {
    const patch = (id: string, payload: object) => app.inject(as(owner, { method: 'PATCH', url: `/api/v1/cloud-accounts/${id}`, payload }))
    expect((await patch(connectedId, { secrets: { token: 'x' } })).json().error.code).toBe('account_connected')
    expect((await patch(connectedId, { config: { teamUuid: TEAM_B.uuid } })).json().error.code).toBe('account_connected')
    expect((await patch(connectedId, { name: 'renamed' })).statusCode).toBe(200)
    expect((await patch(formId, { config: { connectedVia: 'oauth' } })).statusCode).toBe(400)
  })

  it('refuses a sign-in with no refresh token', async () => {
    const n = (await rows()).length
    withRefresh = false
    expect((await signIn()).get('connect_error')).toBe('connect_no_refresh_token')
    expect((await rows()).length).toBe(n)
  })

  it('is never offered for creating servers', async () => {
    const res = await app.inject(as(owner, { method: 'GET', url: '/api/v1/cloud-servers/accounts' }))
    expect(res.statusCode, res.body).toBe(200)
    const ids = JSON.stringify(res.json())
    expect(ids).not.toContain(connectedId)
  })

  it('keeps the registration while connected accounts refresh through it', async () => {
    const del = () => app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/digitalocean/app' }))
    expect((await del()).json().error.code).toBe('connect_app_in_use')
    for (const r of await rows()) {
      if (r.id !== formId) await app.inject(as(owner, { method: 'DELETE', url: `/api/v1/cloud-accounts/${r.id}` }))
    }
    expect((await del()).statusCode).toBe(204)
  })
})
