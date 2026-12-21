import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { dataSources } from '../src/db/schema/data-sources.js'
import { gitConnections } from '../src/db/schema/pipelines.js'
import { vault } from '../src/lib/vault.js'
import { readMeta, removeRegistration, resetConnectCaches } from '../src/modules/connect/oauth.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/CONNECT_APPS.md §4 — "Connect with GitLab" end to end against a local mock
 * of a self-managed GitLab: an owner registers the application, a member starts,
 * the callback checks state + PKCE and creates the SAME git connection row the
 * token form makes, an expiring token is refreshed on the next driver call, and
 * the registration cannot be pulled out from under a connection that needs it.
 * Postgres + Redis required.
 */

const run = Date.now()
const PORT = 59983
const HOST = `http://127.0.0.1:${PORT}`

let app: FastifyInstance
let gitlab: Server

// what the mock GitLab saw / will answer
const challenges = new Map<string, string>() // code → challenge it was issued against
const tokenCalls: Array<Record<string, string>> = []
let login = `acme-${run}`
let issued = 0

function startGitlabMock(): Promise<void> {
  gitlab = createServer((req, res) => {
    const url = new URL(req.url ?? '/', HOST)
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = Object.fromEntries(new URLSearchParams(raw))
        tokenCalls.push(body)
        if (body.client_id !== 'gl-app' || body.client_secret !== 'gl-secret') return send(401, { error: 'invalid_client' })
        if (body.grant_type === 'authorization_code') {
          const challenge = challenges.get(body.code ?? '')
          const proof = createHash('sha256').update(body.code_verifier ?? '').digest('base64url')
          if (!challenge || challenge !== proof) return send(400, { error: 'invalid_grant' })
        } else if (body.grant_type === 'refresh_token') {
          if (!String(body.refresh_token).startsWith('refresh-')) return send(400, { error: 'invalid_grant' })
        }
        issued++
        send(200, { access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: 7200, scope: 'api', token_type: 'Bearer' })
      })
      return
    }
    const bearer = req.headers.authorization ?? ''
    if (!bearer.startsWith('Bearer access-')) return send(401, { message: '401 Unauthorized' })
    if (url.pathname === '/api/v4/user') return send(200, { username: login })
    if (url.pathname === '/api/v4/projects') {
      return send(200, [{ id: 7, path_with_namespace: 'acme/api', default_branch: 'main', visibility: 'private', web_url: `${HOST}/acme/api` }])
    }
    send(404, { message: `no mock for ${req.method} ${url.pathname}` })
  })
  return new Promise((resolve) => gitlab.listen(PORT, '127.0.0.1', resolve))
}

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor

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

/** start as `actor`, then play GitLab's consent screen: issue a code bound to the challenge */
async function start(actor = owner, returnTo?: string): Promise<{ state: string; code: string }> {
  const res = await app.inject(as(actor, { method: 'POST', url: '/api/v1/connect/gitlab/start', payload: returnTo ? { returnTo } : {} }))
  expect(res.statusCode, res.body).toBe(200)
  const url = new URL(res.json().url)
  expect(url.origin + url.pathname).toBe(`${HOST}/oauth/authorize`)
  const code = `code-${Math.random().toString(36).slice(2)}`
  challenges.set(code, url.searchParams.get('code_challenge')!)
  return { state: url.searchParams.get('state')!, code }
}

const callback = (q: Record<string, string>, cookie = owner.cookie) =>
  app.inject({ method: 'GET', url: `/api/v1/connect/gitlab/callback?${new URLSearchParams(q)}`, headers: { cookie } })

const locationParams = (res: { headers: Record<string, unknown> }) => new URL(String(res.headers.location)).searchParams

beforeAll(async () => {
  await startGitlabMock()
  app = await buildApp()
  await app.ready()
  owner = await register('connect-owner')
  await removeRegistration('gitlab').catch(() => {})
  await removeRegistration('slack').catch(() => {})
  resetConnectCaches()
})

afterAll(async () => {
  await db.delete(gitConnections).where(eq(gitConnections.workspaceId, owner.workspaceId)).catch(() => {})
  await db.delete(dataSources).where(eq(dataSources.workspaceId, owner.workspaceId)).catch(() => {})
  await removeRegistration('gitlab').catch(() => {})
  await removeRegistration('slack').catch(() => {})
  await app.close()
  await closeQueues()
  await closeDb()
  gitlab?.close()
})

describe('connect with gitlab', () => {
  let connectionId: string

  it('lists GitLab as not configured, with the callback URL to register', async () => {
    const res = await app.inject(as(owner, { method: 'GET', url: '/api/v1/connect/providers' }))
    expect(res.statusCode).toBe(200)
    const gl = res.json().items.find((p: { id: string }) => p.id === 'gitlab')
    expect(gl).toMatchObject({ configured: false, selfSetup: true, hostConfigurable: true })
    expect(gl.callbackUrl).toMatch(/\/api\/v1\/connect\/gitlab\/callback$/)
  })

  it('refuses to start before an application is registered', async () => {
    const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/gitlab/start', payload: {} }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('connect_app_not_configured')
  })

  it('refuses a host on a provider that has only one', async () => {
    const res = await app.inject(
      as(owner, { method: 'PUT', url: '/api/v1/connect/bitbucket/app', payload: { clientId: 'x', clientSecret: 'y', host: HOST } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('connect_host_fixed')
  })

  it('lets the owner register a self-managed GitLab application', async () => {
    const res = await app.inject(
      as(owner, { method: 'PUT', url: '/api/v1/connect/gitlab/app', payload: { clientId: 'gl-app', clientSecret: 'gl-secret', host: `${HOST}/` } }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ configured: true, host: HOST })
    const list = (await app.inject(as(owner, { method: 'GET', url: '/api/v1/connect/providers' }))).json()
    expect(list.items.find((p: { id: string }) => p.id === 'gitlab')).toMatchObject({ configured: true, source: 'vault', host: HOST, clientId: 'gl-app' })
  })

  it('connects: PKCE checked, git connection created with the instance API base, tokens in the vault', async () => {
    const { state, code } = await start(owner, '/apps/new')
    const res = await callback({ code, state })
    expect(res.statusCode).toBe(302)
    const params = locationParams(res)
    expect(String(res.headers.location)).toMatch(/\/apps\/new\?/)
    expect(params.get('connect')).toBe('connected')
    expect(params.get('provider')).toBe('gitlab')
    connectionId = params.get('connection')!

    const [row] = await db.select().from(gitConnections).where(eq(gitConnections.id, connectionId))
    expect(row).toMatchObject({ provider: 'gitlab', authType: 'oauth', accountLogin: login, baseUrl: `${HOST}/api/v4`, workspaceId: owner.workspaceId })
    expect(await vault.get('pipeline', connectionId, 'token')).toMatch(/^access-/)
    expect(await readMeta('pipeline', connectionId)).toMatchObject({ provider: 'gitlab', host: HOST, scopes: ['api'] })
    expect(tokenCalls.at(-1)).toMatchObject({ grant_type: 'authorization_code', redirect_uri: expect.stringMatching(/\/connect\/gitlab\/callback$/) })
  })

  it('uses the connection like any other: repositories list through the stored token', async () => {
    const res = await app.inject(as(owner, { method: 'GET', url: `/api/v1/git-connections/${connectionId}/repos` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().items).toEqual([expect.objectContaining({ fullName: 'acme/api' })])
  })

  it('refreshes an expiring token on the next call', async () => {
    const meta = (await readMeta('pipeline', connectionId))!
    await vault.put(owner.workspaceId, 'pipeline', connectionId, 'oauth', JSON.stringify({ ...meta, expiresAt: new Date(Date.now() + 60_000).toISOString() }))
    const before = tokenCalls.length
    const res = await app.inject(as(owner, { method: 'GET', url: `/api/v1/git-connections/${connectionId}/repos` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(tokenCalls.length).toBe(before + 1)
    expect(tokenCalls.at(-1)).toMatchObject({ grant_type: 'refresh_token', refresh_token: meta.refreshToken })
    const after = (await readMeta('pipeline', connectionId))!
    expect(after.refreshToken).not.toBe(meta.refreshToken)
    expect(Date.parse(after.expiresAt!)).toBeGreaterThan(Date.now() + 3600_000)
  })

  it('answers reconnect_required when the provider stops accepting the refresh token', async () => {
    const meta = (await readMeta('pipeline', connectionId))!
    await vault.put(
      owner.workspaceId,
      'pipeline',
      connectionId,
      'oauth',
      JSON.stringify({ ...meta, refreshToken: 'revoked', expiresAt: new Date(Date.now() - 1000).toISOString() }),
    )
    const res = await app.inject(as(owner, { method: 'GET', url: `/api/v1/git-connections/${connectionId}/repos` }))
    expect(res.statusCode).toBe(424)
    expect(res.json().error.code).toBe('oauth_reconnect_required')
  })

  it('reconnecting the same account refreshes that row instead of adding one', async () => {
    const { state, code } = await start()
    const res = await callback({ code, state })
    const params = locationParams(res)
    expect(params.get('connect')).toBe('reconnected')
    expect(params.get('connection')).toBe(connectionId)
    const rows = await db.select().from(gitConnections).where(eq(gitConnections.workspaceId, owner.workspaceId))
    expect(rows).toHaveLength(1)
    const ok = await app.inject(as(owner, { method: 'GET', url: `/api/v1/git-connections/${connectionId}/repos` }))
    expect(ok.statusCode).toBe(200)
  })

  it('refuses a replayed state', async () => {
    const { state, code } = await start()
    expect(locationParams(await callback({ code, state })).get('connect')).toBe('reconnected')
    const again = await callback({ code, state })
    expect(locationParams(again).get('connect_error')).toBe('connect_state_expired')
  })

  it('refuses a callback completed by a different signed-in user', async () => {
    const { state, code } = await start()
    const other = await register('connect-other')
    const res = await callback({ code, state }, other.cookie)
    expect(locationParams(res).get('connect_error')).toBe('connect_wrong_user')
  })

  it('refuses a code exchanged without the matching PKCE verifier', async () => {
    const { state } = await start()
    challenges.set('forged', 'not-the-challenge')
    const res = await callback({ code: 'forged', state })
    expect(locationParams(res).get('connect_error')).toBe('oauth_invalid_grant')
  })

  it('reports a denied consent screen as denied', async () => {
    const { state } = await start()
    const res = await callback({ error: 'access_denied', state })
    expect(locationParams(res).get('connect_error')).toBe('connect_denied')
  })

  it('refuses to swap the application or remove it while a connection depends on it', async () => {
    const swap = await app.inject(
      as(owner, { method: 'PUT', url: '/api/v1/connect/gitlab/app', payload: { clientId: 'another-app', clientSecret: 's', host: HOST } }),
    )
    expect(swap.statusCode).toBe(409)
    expect(swap.json().error.code).toBe('connect_app_in_use')
    // rotating the secret of the same application is fine
    const rotate = await app.inject(
      as(owner, { method: 'PUT', url: '/api/v1/connect/gitlab/app', payload: { clientId: 'gl-app', clientSecret: 'gl-secret', host: HOST } }),
    )
    expect(rotate.statusCode).toBe(200)
    const del = await app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/gitlab/app' }))
    expect(del.statusCode).toBe(409)
  })

  it('removes the application once its connections are gone', async () => {
    const rm = await app.inject(as(owner, { method: 'DELETE', url: `/api/v1/git-connections/${connectionId}` }))
    expect(rm.statusCode).toBe(204)
    const del = await app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/gitlab/app' }))
    expect(del.statusCode).toBe(204)
  })
})

describe('connect with slack', () => {
  const realFetch = globalThis.fetch
  const slackCalls: Array<Record<string, string>> = []
  /** what Slack's oauth.v2.access answers next */
  let answer: Record<string, unknown> = {}

  const slackAnswer = (channelId: string, channel: string) => ({
    ok: true,
    access_token: `xoxb-${channelId}`,
    token_type: 'bot',
    scope: 'incoming-webhook,chat:write,chat:write.public',
    bot_user_id: 'U0BOT',
    app_id: 'A0APP',
    team: { id: 'T0TEAM', name: 'Acme' },
    incoming_webhook: { channel: `#${channel}`, channel_id: channelId, url: `https://hooks.slack.com/services/T0TEAM/${channelId}/x` },
  })

  beforeAll(() => {
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      if (String(url) === 'https://slack.com/api/oauth.v2.access') {
        slackCalls.push(Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))))
        return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return realFetch(url, init)
    })
  })
  afterEach(() => {
    answer = {}
  })
  afterAll(() => {
    vi.unstubAllGlobals()
  })

  async function startSlack(): Promise<{ state: string; url: URL }> {
    const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/connect/slack/start', payload: {} }))
    expect(res.statusCode, res.body).toBe(200)
    const url = new URL(res.json().url)
    return { state: url.searchParams.get('state')!, url }
  }
  const slackCallback = (q: Record<string, string>) =>
    app.inject({ method: 'GET', url: `/api/v1/connect/slack/callback?${new URLSearchParams(q)}`, headers: { cookie: owner.cookie } })

  let sourceId: string

  it('registers a Slack app and asks Slack for the bot scopes, comma-joined, with no PKCE', async () => {
    const reg = await app.inject(
      as(owner, { method: 'PUT', url: '/api/v1/connect/slack/app', payload: { clientId: '123.456', clientSecret: 'slack-secret' } }),
    )
    expect(reg.statusCode, reg.body).toBe(200)
    const { url } = await startSlack()
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize')
    expect(url.searchParams.get('scope')).toBe('incoming-webhook,chat:write,chat:write.public')
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/api\/v1\/connect\/slack\/callback$/)
    expect(url.searchParams.get('code_challenge')).toBeNull()
  })

  it('creates the same slack connector the form makes: channel in config, bot token + webhook in the vault', async () => {
    answer = slackAnswer('C0ALERTS', 'alerts')
    const { state } = await startSlack()
    const res = await slackCallback({ code: 'slack-code', state })
    const params = locationParams(res)
    expect(params.get('connect'), String(res.headers.location)).toBe('connected')
    sourceId = params.get('source')!
    expect(params.get('connection')).toBeNull()
    expect(slackCalls.at(-1)).toMatchObject({ code: 'slack-code', client_id: '123.456', client_secret: 'slack-secret' })

    const [row] = await db.select().from(dataSources).where(eq(dataSources.id, sourceId))
    expect(row).toMatchObject({ type: 'slack', category: 'notification', name: 'Slack · #alerts (Acme)', slug: 'slack-alerts' })
    expect(row!.config).toMatchObject({ channel: 'C0ALERTS', teamId: 'T0TEAM', connectedVia: 'oauth' })
    expect(await vault.get('data_source', sourceId, 'botToken')).toBe('xoxb-C0ALERTS')
    expect(await vault.get('data_source', sourceId, 'webhookUrl')).toMatch(/^https:\/\/hooks\.slack\.com\//)
  })

  it('reconnecting the same channel updates that connector; another channel is another connector', async () => {
    answer = { ...slackAnswer('C0ALERTS', 'alerts'), access_token: 'xoxb-rotated' }
    let { state } = await startSlack()
    let params = locationParams(await slackCallback({ code: 'again', state }))
    expect(params.get('connect')).toBe('reconnected')
    expect(params.get('source')).toBe(sourceId)
    expect(await vault.get('data_source', sourceId, 'botToken')).toBe('xoxb-rotated')

    answer = slackAnswer('C0OPS', 'ops')
    ;({ state } = await startSlack())
    params = locationParams(await slackCallback({ code: 'other', state }))
    expect(params.get('connect')).toBe('connected')
    expect(params.get('source')).not.toBe(sourceId)
    const rows = await db.select().from(dataSources).where(eq(dataSources.workspaceId, owner.workspaceId))
    expect(rows.filter((r) => r.type === 'slack')).toHaveLength(2)
  })

  it("reads Slack's ok:false answer as a refused code, not a server failure", async () => {
    answer = { ok: false, error: 'invalid_code' }
    const { state } = await startSlack()
    const res = await slackCallback({ code: 'stale', state })
    expect(locationParams(res).get('connect_error')).toBe('oauth_invalid_grant')
  })

  it('refuses an install made without the incoming-webhook scope', async () => {
    answer = { ...slackAnswer('C0X', 'x'), incoming_webhook: undefined }
    const { state } = await startSlack()
    expect(locationParams(await slackCallback({ code: 'c', state })).get('connect_error')).toBe('connect_no_channel')
  })

  it('lets the owner remove the Slack app while connectors exist: bot tokens do not refresh through it', async () => {
    const del = await app.inject(as(owner, { method: 'DELETE', url: '/api/v1/connect/slack/app' }))
    expect(del.statusCode, del.body).toBe(204)
  })
})
