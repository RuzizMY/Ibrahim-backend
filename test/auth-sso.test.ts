import { createHash, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { oauthAccounts, users, workspaceMembers, workspaces } from '../src/db/schema/auth.js'
import { claimAt, mapRole, resetSsoCache, roleNames } from '../src/modules/auth/sso.js'

/**
 * Generic OIDC sign-in (`AUTH_OIDC_*`) end to end against an in-process identity
 * provider: discovery, PKCE, a signed ID token, userinfo, and realm roles in the
 * access token the way Keycloak ships them. Requires local postgres + redis.
 */

type Key = Awaited<ReturnType<typeof generateKeyPair>>['privateKey']

interface IdpUser {
  sub: string
  email: string
  emailVerified: boolean
  name: string
  roles: string[]
}

let app: FastifyInstance
let idp: Server
let issuer: string
let signingKey: Key
let strangerKey: Key
let publicJwk: JWK

const run = Date.now()
const CLIENT_ID = 'ibrahim'
const CLIENT_SECRET = 'idp-secret'
/** code → what the provider remembers about the authorization request */
const codes = new Map<string, { user: IdpUser; nonce: string; challenge: string }>()
/** flipped by a test to make the provider misbehave on the next token response */
let sabotage: 'none' | 'nonce' | 'signature' = 'none'

const readBody = (req: import('node:http').IncomingMessage) =>
  new Promise<string>((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => resolve(body))
  })

async function sign(claims: Record<string, unknown>, key: Key): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(issuer)
    .setAudience(CLIENT_ID)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key)
}

const accessTokens = new Map<string, IdpUser>()

beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  signingKey = pair.privateKey
  strangerKey = (await generateKeyPair('RS256')).privateKey
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }

  idp = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', issuer)
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/realms/test/.well-known/openid-configuration') {
      return json(200, {
        issuer,
        authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
        token_endpoint: `${issuer}/protocol/openid-connect/token`,
        userinfo_endpoint: `${issuer}/protocol/openid-connect/userinfo`,
        end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
        jwks_uri: `${issuer}/protocol/openid-connect/certs`,
      })
    }
    if (url.pathname.endsWith('/certs')) return json(200, { keys: [publicJwk] })
    if (url.pathname.endsWith('/token')) {
      const form = new URLSearchParams(await readBody(req))
      const grant = codes.get(form.get('code') ?? '')
      codes.delete(form.get('code') ?? '')
      const verifier = form.get('code_verifier') ?? ''
      if (
        !grant ||
        form.get('client_id') !== CLIENT_ID ||
        form.get('client_secret') !== CLIENT_SECRET ||
        // the provider enforces PKCE, so a client that forgot the verifier fails here
        createHash('sha256').update(verifier).digest('base64url') !== grant.challenge
      ) {
        return json(400, { error: 'invalid_grant' })
      }
      const { user } = grant
      const idToken = await sign(
        {
          sub: user.sub,
          email: user.email,
          email_verified: user.emailVerified,
          name: user.name,
          nonce: sabotage === 'nonce' ? 'someone-elses-nonce' : grant.nonce,
        },
        sabotage === 'signature' ? strangerKey : signingKey,
      )
      // realm roles live in the ACCESS token only, as on a stock Keycloak realm
      const accessToken = await sign({ sub: user.sub, realm_access: { roles: user.roles } }, signingKey)
      accessTokens.set(accessToken, user)
      return json(200, { access_token: accessToken, id_token: idToken, token_type: 'Bearer' })
    }
    if (url.pathname.endsWith('/userinfo')) {
      const user = accessTokens.get((req.headers.authorization ?? '').replace('Bearer ', ''))
      if (!user) return json(401, {})
      return json(200, { sub: user.sub, email: user.email, email_verified: user.emailVerified, name: user.name })
    }
    json(404, {})
  })
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve))
  issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/realms/test`

  app = await buildApp()
  await app.ready()
})

afterAll(async () => {
  await app.close()
  await closeDb()
  await new Promise((resolve) => idp.close(resolve))
})

const baseline = { ...config }
let workspaceSlug: string

beforeEach(() => {
  sabotage = 'none'
  resetSsoCache()
  workspaceSlug = `sso-${run}-${randomUUID().slice(0, 8)}`
  Object.assign(config, baseline, {
    AUTH_OIDC_ENABLED: true,
    AUTH_OIDC_NAME: 'Keycloak',
    AUTH_OIDC_ISSUER: issuer,
    AUTH_OIDC_CLIENT_ID: CLIENT_ID,
    AUTH_OIDC_CLIENT_SECRET: CLIENT_SECRET,
    AUTH_OIDC_DEFAULT_WORKSPACE: workspaceSlug,
    AUTH_OIDC_ROLE_CLAIM: 'realm_access.roles',
    AUTH_OIDC_ROLE_ADMIN: 'ibrahim-admin, platform-root',
    AUTH_OIDC_ROLE_EDITOR: 'ibrahim-editor',
  })
})

const person = (who: string, over: Partial<IdpUser> = {}): IdpUser => ({
  sub: randomUUID(),
  email: `sso${run}-${who}-${randomUUID().slice(0, 6)}@example.com`,
  emailVerified: true,
  name: who,
  roles: [],
  ...over,
})

/** Start → the provider "signs the user in" → callback. Returns where we ended up. */
async function signIn(user: IdpUser) {
  const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/sso/start' })
  expect(start.statusCode).toBe(302)
  const authorize = new URL(start.headers.location as string)
  const code = randomUUID()
  codes.set(code, {
    user,
    nonce: authorize.searchParams.get('nonce')!,
    challenge: authorize.searchParams.get('code_challenge')!,
  })
  const state = authorize.searchParams.get('state')!
  const res = await app.inject({ method: 'GET', url: `/api/v1/auth/oidc/sso/callback?code=${code}&state=${state}` })
  expect(res.statusCode).toBe(302)
  const landed = new URL(res.headers.location as string)
  return {
    authorize,
    cookie: res.headers['set-cookie'] as string | undefined,
    error: landed.searchParams.get('sso_error'),
  }
}

async function me(cookie: string) {
  const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return res.json() as { user: { id: string; email: string }; workspaces: Array<{ slug: string; role: string }> }
}

const userByEmail = async (email: string) =>
  (await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1))[0]

describe('role mapping', () => {
  const s = {
    roles: { admin: ['a'], editor: ['e'], viewer: ['v'] },
    roleDefault: null,
  }
  it('reads a dot path and tolerates a missing branch', () => {
    expect(claimAt({ realm_access: { roles: ['x'] } }, 'realm_access.roles')).toEqual(['x'])
    expect(claimAt({ realm_access: null }, 'realm_access.roles')).toBeUndefined()
    expect(claimAt({ groups: ['x'] }, 'groups.0')).toBeUndefined()
  })
  it('accepts a list or a single string', () => {
    expect(roleNames(['a', 3, 'b'])).toEqual(['a', 'b'])
    expect(roleNames('a')).toEqual(['a'])
    expect(roleNames({ a: 1 })).toEqual([])
  })
  it('takes the highest match, then the default, then nothing', () => {
    expect(mapRole(['v', 'e', 'a'], s)).toBe('admin')
    expect(mapRole(['v', 'e'], s)).toBe('editor')
    expect(mapRole(['other'], s)).toBeNull()
    expect(mapRole(['other'], { ...s, roleDefault: 'viewer' })).toBe('viewer')
  })
})

describe('GET /auth/providers', () => {
  it('names the provider the login page should offer', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/providers' })
    expect(res.json()).toMatchObject({
      passwordLogin: true,
      autoLogin: null,
      providers: [{ id: 'sso', name: 'Keycloak' }],
    })
  })
  it('offers nothing while a required setting is missing', async () => {
    config.AUTH_OIDC_CLIENT_SECRET = ''
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/providers' })
    expect(res.json().providers).toEqual([])
    const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/sso/start' })
    expect(start.statusCode).toBe(400)
  })
})

describe('DEPLOYMENT_MODE', () => {
  const social = { OIDC_GOOGLE_CLIENT_ID: 'g', OIDC_GOOGLE_CLIENT_SECRET: 'gs', OIDC_GITHUB_CLIENT_ID: 'h', OIDC_GITHUB_CLIENT_SECRET: 'hs' }
  const ids = async () =>
    (await app.inject({ method: 'GET', url: '/api/v1/auth/providers' })).json().providers.map((p: { id: string }) => p.id)

  it('self-hosted has no Google or GitHub sign-in, even with their credentials set', async () => {
    Object.assign(config, social)
    expect(await ids()).toEqual(['sso'])
    for (const name of ['google', 'github']) {
      const start = await app.inject({ method: 'GET', url: `/api/v1/auth/oidc/${name}/start` })
      expect(start.statusCode).toBe(404)
      const callback = await app.inject({ method: 'GET', url: `/api/v1/auth/oidc/${name}/callback?code=x&state=y` })
      expect(callback.headers['set-cookie']).toBeUndefined()
    }
  })

  it('cloud offers them beside SSO', async () => {
    Object.assign(config, social, { DEPLOYMENT_MODE: 'cloud' })
    expect(await ids()).toEqual(['sso', 'google', 'github'])
    const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/google/start' })
    expect(start.headers.location).toContain('accounts.google.com')
  })
})

describe('sign-in', () => {
  it('sends PKCE and a nonce, and the first admin creates and owns the workspace', async () => {
    const admin = person('admin', { roles: ['platform-root'] })
    const { authorize, cookie, error } = await signIn(admin)
    expect(error).toBeNull()
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorize.searchParams.get('scope')).toBe('openid email profile')
    expect(authorize.searchParams.get('redirect_uri')).toBe(`${config.PUBLIC_URL}/api/v1/auth/oidc/sso/callback`)
    const body = await me(cookie!)
    expect(body.user.email).toBe(admin.email)
    // one workspace: the shared one, not a personal workspace beside it
    expect(body.workspaces).toEqual([expect.objectContaining({ slug: workspaceSlug, role: 'owner' })])
  })

  it('joins later users with their mapped role and re-syncs it on the next sign-in', async () => {
    await signIn(person('admin', { roles: ['ibrahim-admin'] }))
    const user = person('dev')
    const first = await signIn(user)
    expect((await me(first.cookie!)).workspaces).toEqual([expect.objectContaining({ slug: workspaceSlug, role: 'viewer' })])

    user.roles = ['ibrahim-editor']
    const second = await signIn(user)
    const body = await me(second.cookie!)
    expect(body.workspaces).toEqual([expect.objectContaining({ role: 'editor' })])
    // the same person, not a second account
    expect(body.user.id).toBe((await me(first.cookie!)).user.id)
  })

  it('leaves the role alone when sync is off, and never demotes the owner', async () => {
    const admin = person('admin', { roles: ['ibrahim-admin'] })
    await signIn(admin)
    admin.roles = []
    expect((await me((await signIn(admin)).cookie!)).workspaces[0]!.role).toBe('owner')

    config.AUTH_OIDC_ROLE_SYNC = false
    const user = person('dev', { roles: ['ibrahim-editor'] })
    await signIn(user)
    user.roles = []
    expect((await me((await signIn(user)).cookie!)).workspaces[0]!.role).toBe('editor')
  })

  it('refuses a non-admin before the workspace exists, and creates no account', async () => {
    const user = person('early')
    const { cookie, error } = await signIn(user)
    expect(error).toBe('sso_workspace_missing')
    expect(cookie).toBeUndefined()
    expect(await userByEmail(user.email)).toBeUndefined()
  })

  it('refuses when no role matches and there is no default', async () => {
    config.AUTH_OIDC_ROLE_DEFAULT = ''
    const user = person('outsider', { roles: ['something-else'] })
    const { cookie, error } = await signIn(user)
    expect(error).toBe('sso_no_role')
    expect(cookie).toBeUndefined()
    expect(await userByEmail(user.email)).toBeUndefined()
  })

  it('gives a new user their own workspace when no default workspace is named', async () => {
    config.AUTH_OIDC_DEFAULT_WORKSPACE = ''
    const { cookie } = await signIn(person('solo'))
    expect((await me(cookie!)).workspaces).toEqual([expect.objectContaining({ role: 'owner' })])
  })
})

describe('whose account an email opens', () => {
  async function registered(who: string) {
    const email = `sso${run}-${who}-${randomUUID().slice(0, 6)}@example.com`
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: 'correct-horse-battery', name: who },
    })
    expect(res.statusCode).toBe(201)
    return { email, id: res.json().user.id as string }
  }

  it('does not open an existing account for an unverified address', async () => {
    await signIn(person('admin', { roles: ['ibrahim-admin'] }))
    const victim = await registered('victim')
    const { cookie, error } = await signIn(person('attacker', { email: victim.email, emailVerified: false }))
    expect(error).toBe('sso_email_unverified')
    expect(cookie).toBeUndefined()
    const links = await db.select().from(oauthAccounts).where(eq(oauthAccounts.userId, victim.id))
    expect(links).toEqual([])
  })

  it('links a verified address to the existing account, whatever its case', async () => {
    await signIn(person('admin', { roles: ['ibrahim-admin'] }))
    const existing = await registered('Existing')
    const { cookie } = await signIn(person('existing', { email: existing.email.toUpperCase() }))
    const body = await me(cookie!)
    expect(body.user.id).toBe(existing.id)
    // kept their own workspace and gained the shared one
    expect(body.workspaces.map((w) => w.slug)).toContain(workspaceSlug)
    expect(body.workspaces).toHaveLength(2)
  })

  it('opens an unverified address only when the operator said the realm is trusted', async () => {
    await signIn(person('admin', { roles: ['ibrahim-admin'] }))
    config.AUTH_OIDC_TRUST_UNVERIFIED_EMAIL = true
    const { cookie, error } = await signIn(person('ldap', { emailVerified: false }))
    expect(error).toBeNull()
    expect(cookie).toBeDefined()
  })

  it('refuses an unknown person when sign-up is off, and still admits a known one', async () => {
    await signIn(person('admin', { roles: ['ibrahim-admin'] }))
    config.AUTH_OIDC_ALLOW_SIGNUP = false
    const stranger = person('stranger')
    expect((await signIn(stranger)).error).toBe('sso_signup_disabled')
    expect(await userByEmail(stranger.email)).toBeUndefined()

    const known = await registered('known')
    const { cookie } = await signIn(person('known', { email: known.email }))
    expect((await me(cookie!)).user.id).toBe(known.id)
  })

  it('keys the identity by issuer, so another realm cannot reuse a subject', async () => {
    const admin = person('admin', { roles: ['ibrahim-admin'] })
    const { cookie } = await signIn(admin)
    const { user } = await me(cookie!)
    const [link] = await db.select().from(oauthAccounts).where(eq(oauthAccounts.userId, user.id))
    expect(link).toMatchObject({ provider: `oidc:${issuer}`, providerUserId: admin.sub })
  })
})

describe('a token that cannot be trusted', () => {
  it('refuses an ID token minted for another sign-in', async () => {
    sabotage = 'nonce'
    const user = person('replayed', { roles: ['ibrahim-admin'] })
    const { cookie, error } = await signIn(user)
    expect(error).toBe('sso_failed')
    expect(cookie).toBeUndefined()
    expect(await userByEmail(user.email)).toBeUndefined()
  })

  it('refuses an ID token signed with a key the provider does not publish', async () => {
    sabotage = 'signature'
    const { cookie, error } = await signIn(person('forged', { roles: ['ibrahim-admin'] }))
    expect(error).toBe('sso_failed')
    expect(cookie).toBeUndefined()
  })

  it('refuses a callback whose state it never issued, and a state used twice', async () => {
    const forged = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/sso/callback?code=x&state=made-up' })
    expect(forged.headers.location).toContain('sso_error=sso_failed')
    expect(forged.headers['set-cookie']).toBeUndefined()

    const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/sso/start' })
    const authorize = new URL(start.headers.location as string)
    const state = authorize.searchParams.get('state')!
    const grant = {
      user: person('admin', { roles: ['ibrahim-admin'] }),
      nonce: authorize.searchParams.get('nonce')!,
      challenge: authorize.searchParams.get('code_challenge')!,
    }
    codes.set('c1', grant)
    codes.set('c2', grant)
    const first = await app.inject({ method: 'GET', url: `/api/v1/auth/oidc/sso/callback?code=c1&state=${state}` })
    expect(first.headers['set-cookie']).toBeDefined()
    const again = await app.inject({ method: 'GET', url: `/api/v1/auth/oidc/sso/callback?code=c2&state=${state}` })
    expect(again.headers.location).toContain('sso_error=sso_failed')
  })

  it('lands on the login page when the provider cannot be reached', async () => {
    config.AUTH_OIDC_ISSUER = 'http://127.0.0.1:1/realms/gone'
    const start = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/sso/start' })
    expect(start.statusCode).toBe(302)
    expect(start.headers.location).toContain('/login?sso_error=sso_unreachable')
  })
})

describe('sign-out', () => {
  it('ends the provider session too, and only for a session that came from it', async () => {
    const { cookie } = await signIn(person('admin', { roles: ['ibrahim-admin'] }))
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie: cookie! } })
    const { redirectUrl } = res.json() as { redirectUrl: string }
    const url = new URL(redirectUrl)
    expect(url.origin + url.pathname).toBe(`${issuer}/protocol/openid-connect/logout`)
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID)
    expect(url.searchParams.get('id_token_hint')).toMatch(/^ey/)
    expect(url.searchParams.get('post_logout_redirect_uri')).toMatch(/\/login\?signedOut=1$/)
    // and ours is gone
    const after = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie: cookie! } })
    expect(after.statusCode).toBe(401)

    const anonymous = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' })
    expect(anonymous.json()).toEqual({ ok: true, redirectUrl: null })
  })
})

describe('AUTH_PASSWORD_LOGIN=false', () => {
  const credentials = () => ({
    email: `sso${run}-pw-${randomUUID().slice(0, 6)}@example.com`,
    password: 'correct-horse-battery',
    name: 'pw',
  })

  it('closes password sign-in and registration while SSO is available', async () => {
    config.AUTH_PASSWORD_LOGIN = false
    const providers = await app.inject({ method: 'GET', url: '/api/v1/auth/providers' })
    expect(providers.json()).toMatchObject({ passwordLogin: false, registration: false })
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: credentials() })
    expect(login.statusCode).toBe(403)
    const register = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: credentials() })
    expect(register.statusCode).toBe(403)
  })

  it('is ignored while there is no other way in', async () => {
    config.AUTH_PASSWORD_LOGIN = false
    config.AUTH_OIDC_ENABLED = false
    const register = await app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: credentials() })
    expect(register.statusCode).toBe(201)
  })
})

describe('the workspace slug', () => {
  it('finds the same workspace however the operator spelled it', async () => {
    config.AUTH_OIDC_DEFAULT_WORKSPACE = `  ${workspaceSlug.toUpperCase()}`
    resetSsoCache()
    await signIn(person('admin', { roles: ['ibrahim-admin'] }))
    await signIn(person('second', { roles: ['ibrahim-admin'] }))
    const rows = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.slug, workspaceSlug))
    expect(rows).toHaveLength(1)
    const members = await db
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, rows[0]!.id)))
    expect(members.map((m) => m.role).sort()).toEqual(['admin', 'owner'])
  })
})
