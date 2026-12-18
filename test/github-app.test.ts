import { createHmac, generateKeyPairSync, verify } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * GitHub App connect flow (docs/CONNECT_APPS.md §3): the App JWT, the manifest
 * round trip, installation tokens and their cache, the installer check that keeps
 * a typed `installation_id` from attaching somebody else's repositories, the
 * webhook signature, and the driver that fetches a fresh token per call.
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

const gh = await import('../src/modules/pipelines/github-app.js')

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  // GitHub hands out PKCS#1 keys
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const REG = {
  appId: '12345',
  slug: 'ibrahim-test',
  privateKey,
  webhookSecret: 'whsec',
  clientId: 'Iv1.client',
  clientSecret: 'shh',
  name: 'Ibrahim test',
  htmlUrl: 'https://github.com/apps/ibrahim-test',
  owner: 'acme',
  createdAt: null,
}

type Handler = (url: string, init: RequestInit) => { status?: number; body: unknown }

function route(handler: Handler): Array<{ url: string; method: string; auth: string | null }> {
  const calls: Array<{ url: string; method: string; auth: string | null }> = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>
    calls.push({ url: String(url), method: init.method ?? 'GET', auth: headers.authorization ?? null })
    const { status = 200, body } = handler(String(url), init)
    return new Response(JSON.stringify(body), { status })
  })
  return calls
}

describe('github app', () => {
  beforeEach(async () => {
    store.clear()
    gh.resetGithubAppCaches()
    await gh.saveGithubApp(REG)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('signs an RS256 JWT with a PKCS#1 key, backdated for clock drift', () => {
    const now = Date.UTC(2026, 0, 1)
    const jwt = gh.githubAppJwt(REG, now)
    const [h, p, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString())
    expect(payload.iss).toBe('12345')
    expect(payload.iat).toBe(now / 1000 - 60)
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600)
    expect(verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, 'base64url'))).toBe(true)
  })

  it('asks for exactly the permissions the driver uses and points every URL at us', () => {
    const m = gh.buildGithubAppManifest({ publicUrl: 'https://api.example.com', webUrl: 'https://app.example.com', public: false })
    expect(m.default_permissions).toEqual({ contents: 'read', metadata: 'read', pull_requests: 'write', statuses: 'write' })
    expect(m.request_oauth_on_install).toBe(true)
    expect(String((m.hook_attributes as { url: string }).url)).toMatch(/\/api\/v1\/hooks\/github-app$/)
    expect((m.name as string).length).toBeLessThanOrEqual(34)
    expect(gh.githubAppManifestAction('acme', 's t')).toMatch(/\/organizations\/acme\/settings\/apps\/new\?state=s%20t$/)
    expect(gh.githubAppManifestAction(null, 'x')).toMatch(/\/settings\/apps\/new\?state=x$/)
  })

  it('converts a manifest code into a registration, and refuses a malformed code', async () => {
    const calls = route(() => ({
      status: 201,
      body: { id: 99, slug: 'ibr', pem: 'PEM', webhook_secret: 'w', client_id: 'c', client_secret: 's', owner: { login: 'acme' } },
    }))
    const reg = await gh.convertGithubAppManifest('abc_123')
    expect(reg).toMatchObject({ appId: '99', slug: 'ibr', privateKey: 'PEM', webhookSecret: 'w', clientId: 'c', owner: 'acme' })
    expect(calls[0]!.url).toMatch(/\/app-manifests\/abc_123\/conversions$/)
    await expect(gh.convertGithubAppManifest('../x')).rejects.toMatchObject({ code: 'invalid_code' })
  })

  it('reuses an installation token until five minutes before it expires', async () => {
    const t0 = Date.now()
    let n = 0
    const calls = route(() => ({ status: 201, body: { token: `ghs_${++n}`, expires_at: new Date(t0 + 60 * 60_000).toISOString() } }))
    expect(await gh.installationToken(7, t0)).toBe('ghs_1')
    expect(await gh.installationToken(7, t0 + 30 * 60_000)).toBe('ghs_1')
    expect(await gh.installationToken(7, t0 + 56 * 60_000)).toBe('ghs_2')
    expect(calls).toHaveLength(2)
    expect(calls[0]!.url).toMatch(/\/app\/installations\/7\/access_tokens$/)
    expect(calls[0]!.auth).toMatch(/^Bearer ey/)
  })

  it('names an uninstalled App rather than a generic provider error', async () => {
    route(() => ({ status: 404, body: { message: 'Not Found' } }))
    await expect(gh.installationToken(8)).rejects.toMatchObject({ code: 'github_app_installation_gone', statusCode: 424 })
  })

  it('accepts an installation id only when the returning user can see it', async () => {
    const reg = (await gh.loadGithubApp(true))!
    const handler = (visible: number[]): Handler => (url) =>
      url.includes('/login/oauth/access_token')
        ? { body: { access_token: 'ghu_user' } }
        : { body: { installations: visible.map((id) => ({ id })) } }
    route(handler([1, 2]))
    expect(await gh.installerCanSee(reg, 'code', 2)).toBe(true)
    route(handler([1]))
    expect(await gh.installerCanSee(reg, 'code', 2)).toBe(false)
    route(() => ({ status: 200, body: { error: 'bad_verification_code' } }))
    expect(await gh.installerCanSee(reg, 'code', 2)).toBe(false)
    await expect(gh.installerCanSee({ ...reg, clientSecret: null }, 'code', 2)).rejects.toMatchObject({
      code: 'github_app_cannot_verify',
    })
  })

  it('verifies the webhook signature over the raw bytes', () => {
    const body = Buffer.from('{"zen":"hi"}')
    const good = 'sha256=' + createHmac('sha256', 'whsec').update(body).digest('hex')
    expect(gh.verifyGithubAppSignature(body, 'whsec', good)).toBe(true)
    expect(gh.verifyGithubAppSignature(body, 'other', good)).toBe(false)
    expect(gh.verifyGithubAppSignature(Buffer.from('{"zen":"ho"}'), 'whsec', good)).toBe(false)
    expect(gh.verifyGithubAppSignature(body, 'whsec', undefined)).toBe(false)
    expect(gh.verifyGithubAppSignature(body, 'whsec', 'sha1=abc')).toBe(false)
  })

  it('lists the installation repositories and leaves per-repo webhooks alone', async () => {
    const calls = route((url) =>
      url.includes('/access_tokens')
        ? { status: 201, body: { token: 'ghs_x', expires_at: new Date(Date.now() + 3600_000).toISOString() } }
        : {
            body: {
              repositories: [
                { id: 1, full_name: 'acme/api', default_branch: 'main', private: true, html_url: 'https://github.com/acme/api' },
                { id: 2, full_name: 'acme/web', default_branch: 'dev', private: false, html_url: 'https://github.com/acme/web' },
              ],
            },
          },
    )
    const driver = gh.githubAppDriver(5)
    expect(await driver.listRepos('WEB')).toEqual([
      { id: '2', fullName: 'acme/web', defaultBranch: 'dev', private: false, url: 'https://github.com/acme/web' },
    ])
    expect(calls.at(-1)!.auth).toBe('Bearer ghs_x')
    expect(await driver.createWebhook('acme/api', 'https://x', 'secret')).toEqual({ id: gh.GITHUB_APP_HOOK_ID })
    await driver.deleteWebhook('acme/api', 'github-app')
    expect(calls.filter((c) => c.url.includes('/hooks'))).toHaveLength(0)
  })
})
