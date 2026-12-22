import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * docs/CONNECT_APPS.md §4 — the shared OAuth engine: authorize URLs (state, PKCE,
 * redirect_uri where the provider wants it), the code exchange in both client-auth
 * styles, and the refresh helper every git driver call now goes through.
 */

const store = new Map<string, string>()
vi.mock('../src/lib/vault.js', () => ({
  vault: {
    get: async (ownerType: string, ownerId: string, key: string) => store.get(`${ownerType}:${ownerId}:${key}`) ?? null,
    put: async (_ws: string, ownerType: string, ownerId: string, key: string, value: string) => {
      store.set(`${ownerType}:${ownerId}:${key}`, value)
    },
    remove: async (ownerType: string, ownerId: string, key: string) => {
      store.delete(`${ownerType}:${ownerId}:${key}`)
    },
  },
}))

const oauth = await import('../src/modules/connect/oauth.js')
const { CONNECT_PROVIDERS, connectCallbackUrl } = await import('../src/modules/connect/providers.js')

const gitlab = CONNECT_PROVIDERS.gitlab
const bitbucket = CONNECT_PROVIDERS.bitbucket

const REF = { workspaceId: 'ws-1', ownerType: 'pipeline' as const, ownerId: 'conn-1' }
const NOW = Date.parse('2026-12-19T10:00:00Z')

interface Call {
  url: string
  method: string
  auth: string | null
  body: URLSearchParams
}

function route(handler: (url: string, body: URLSearchParams) => { status?: number; body: unknown }): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>
    const body = new URLSearchParams(String(init.body ?? ''))
    calls.push({ url: String(url), method: init.method ?? 'GET', auth: headers.authorization ?? null, body })
    const { status = 200, body: out } = handler(String(url), body)
    return new Response(JSON.stringify(out), { status })
  })
  return calls
}

async function registerBoth(): Promise<void> {
  await oauth.saveRegistration({ provider: 'gitlab', clientId: 'gl-id', clientSecret: 'gl-secret', host: 'https://gitlab.example.com', createdAt: null, createdBy: null })
  await oauth.saveRegistration({ provider: 'bitbucket', clientId: 'bb-id', clientSecret: 'bb-secret', host: 'https://bitbucket.org', createdAt: null, createdBy: null })
}

async function storeConnected(expiresAt: string, refreshToken: string | null = 'refresh-1', provider: 'gitlab' | 'bitbucket' = 'gitlab'): Promise<void> {
  const p = CONNECT_PROVIDERS[provider]
  await oauth.storeTokens(REF, p, provider === 'gitlab' ? 'https://gitlab.example.com' : 'https://bitbucket.org', {
    accessToken: 'access-1',
    refreshToken,
    expiresAt,
    scopes: ['api'],
    raw: {},
  })
}

describe('connect oauth engine', () => {
  beforeEach(async () => {
    store.clear()
    oauth.resetConnectCaches()
    await registerBoth()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('builds a GitLab authorize URL with PKCE, scope and redirect_uri on the registered host', async () => {
    const reg = await oauth.requireRegistration('gitlab')
    const { verifier, challenge } = oauth.pkcePair()
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'))
    const url = new URL(oauth.authorizeUrl(gitlab, reg, 'st', challenge))
    expect(url.origin + url.pathname).toBe('https://gitlab.example.com/oauth/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'gl-id',
      response_type: 'code',
      state: 'st',
      redirect_uri: connectCallbackUrl('gitlab'),
      scope: 'api',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
  })

  it('builds a Bitbucket authorize URL with no redirect_uri, scope or PKCE', async () => {
    const reg = await oauth.requireRegistration('bitbucket')
    const url = new URL(oauth.authorizeUrl(bitbucket, reg, 'st', 'ignored'))
    expect(url.origin + url.pathname).toBe('https://bitbucket.org/site/oauth2/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: 'bb-id', response_type: 'code', state: 'st' })
  })

  it('exchanges a GitLab code with the client in the body and the verifier', async () => {
    const calls = route(() => ({ body: { access_token: 'a', refresh_token: 'r', expires_in: 7200, scope: 'api' } }))
    const t = await oauth.exchangeCode(gitlab, await oauth.requireRegistration('gitlab'), 'code-1', 'verifier-1', NOW)
    expect(t).toMatchObject({ accessToken: 'a', refreshToken: 'r', expiresAt: new Date(NOW + 7200_000).toISOString(), scopes: ['api'] })
    expect(calls[0]!.url).toBe('https://gitlab.example.com/oauth/token')
    expect(calls[0]!.auth).toBeNull()
    expect(Object.fromEntries(calls[0]!.body)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'code-1',
      code_verifier: 'verifier-1',
      client_id: 'gl-id',
      client_secret: 'gl-secret',
      redirect_uri: connectCallbackUrl('gitlab'),
    })
  })

  it('exchanges a Bitbucket code with Basic client auth and nothing secret in the body', async () => {
    const calls = route(() => ({ body: { access_token: 'a', refresh_token: 'r', expires_in: 7200, scopes: 'repository pullrequest:write' } }))
    const t = await oauth.exchangeCode(bitbucket, await oauth.requireRegistration('bitbucket'), 'code-1', null, NOW)
    expect(t.scopes).toEqual(['repository', 'pullrequest:write'])
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from('bb-id:bb-secret').toString('base64')}`)
    expect(calls[0]!.body.get('client_secret')).toBeNull()
    expect(calls[0]!.body.get('redirect_uri')).toBeNull()
  })

  it('names a refused exchange instead of storing nothing quietly', async () => {
    route(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'The provided authorization grant is invalid' } }))
    await expect(oauth.exchangeCode(gitlab, await oauth.requireRegistration('gitlab'), 'bad', 'v', NOW)).rejects.toMatchObject({
      code: 'oauth_invalid_grant',
      statusCode: 424,
    })
  })

  it('returns a pasted token untouched and calls nobody', async () => {
    store.set('pipeline:conn-1:token', 'pat-123')
    const calls = route(() => ({ body: {} }))
    expect(await oauth.oauthAccessToken(REF, NOW)).toBe('pat-123')
    expect(calls).toHaveLength(0)
  })

  it('keeps a connected token that has more than five minutes left', async () => {
    await storeConnected(new Date(NOW + 30 * 60_000).toISOString())
    const calls = route(() => ({ body: {} }))
    expect(await oauth.oauthAccessToken(REF, NOW)).toBe('access-1')
    expect(calls).toHaveLength(0)
  })

  it('refreshes a token about to expire, once for concurrent callers, and stores the rotated refresh token', async () => {
    await storeConnected(new Date(NOW + 60_000).toISOString())
    const calls = route(() => ({ body: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 7200 } }))
    const [a, b] = await Promise.all([oauth.oauthAccessToken(REF, NOW), oauth.oauthAccessToken(REF, NOW)])
    expect([a, b]).toEqual(['access-2', 'access-2'])
    expect(calls).toHaveLength(1)
    expect(Object.fromEntries(calls[0]!.body)).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh-1' })
    expect(store.get('pipeline:conn-1:token')).toBe('access-2')
    const meta = await oauth.readMeta('pipeline', 'conn-1')
    expect(meta).toMatchObject({ provider: 'gitlab', refreshToken: 'refresh-2', expiresAt: new Date(NOW + 7200_000).toISOString() })
  })

  it('keeps the old refresh token when the provider does not rotate it (Bitbucket)', async () => {
    await storeConnected(new Date(NOW - 1000).toISOString(), 'bb-refresh', 'bitbucket')
    route(() => ({ body: { access_token: 'access-2', expires_in: 7200 } }))
    expect(await oauth.oauthAccessToken(REF, NOW)).toBe('access-2')
    expect((await oauth.readMeta('pipeline', 'conn-1'))?.refreshToken).toBe('bb-refresh')
  })

  it('asks for a reconnect when the refresh token is refused', async () => {
    await storeConnected(new Date(NOW - 1000).toISOString())
    route(() => ({ status: 400, body: { error: 'invalid_grant' } }))
    await expect(oauth.oauthAccessToken(REF, NOW)).rejects.toMatchObject({ code: 'oauth_reconnect_required', statusCode: 424 })
  })

  it('reads back what another replica refreshed instead of calling the credential dead', async () => {
    await storeConnected(new Date(NOW - 1000).toISOString())
    route(() => {
      // the other replica won the race: rotated tokens land while our request is refused
      store.set('pipeline:conn-1:token', 'access-other')
      store.set(
        'pipeline:conn-1:oauth',
        JSON.stringify({ provider: 'gitlab', host: 'https://gitlab.example.com', refreshToken: 'refresh-other', expiresAt: new Date(NOW + 7200_000).toISOString(), scopes: [] }),
      )
      return { status: 400, body: { error: 'invalid_grant' } }
    })
    expect(await oauth.oauthAccessToken(REF, NOW)).toBe('access-other')
  })

  it('asks for a reconnect when the registration is gone', async () => {
    await storeConnected(new Date(NOW - 1000).toISOString())
    await oauth.removeRegistration('gitlab')
    await expect(oauth.oauthAccessToken(REF, NOW)).rejects.toMatchObject({ code: 'oauth_reconnect_required' })
  })

  it('joins Slack scopes with commas and leaves out PKCE', async () => {
    await oauth.saveRegistration({ provider: 'slack', clientId: 's-id', clientSecret: 's-secret', host: 'https://slack.com', createdAt: null, createdBy: null })
    const reg = await oauth.requireRegistration('slack')
    const url = new URL(oauth.authorizeUrl(CONNECT_PROVIDERS.slack, reg, 'st', 'ignored'))
    expect(url.searchParams.get('scope')).toBe('incoming-webhook,chat:write,chat:write.public')
    expect(url.searchParams.get('code_challenge')).toBeNull()
  })

  it('maps a self-managed GitLab host to its API base, and gitlab.com to the driver default', () => {
    expect(gitlab.apiBase!('https://gitlab.example.com')).toBe('https://gitlab.example.com/api/v4')
    expect(gitlab.apiBase!('https://gitlab.com')).toBeNull()
  })
})
