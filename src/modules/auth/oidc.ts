import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { eq, and, sql } from 'drizzle-orm'
import { config, isCloud, sessionCookieOptions, webUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { oauthAccounts, users, workspaceMembers, workspaces } from '../../db/schema/auth.js'
import { breakerFetch, hostOf } from '../../lib/breaker.js'
import { AppError, errors } from '../../lib/errors.js'
import { slugify } from '../../lib/ids.js'
import { writeAudit } from '../../lib/audit.js'
import { SESSION_COOKIE } from '../../plugins/auth.js'
import { createSession } from './sessions.js'
import { createWorkspaceWithOwner } from './routes.js'
import {
  SSO_PROVIDER,
  ssoAccountKey,
  ssoAuthorizeUrl,
  ssoError,
  ssoExchange,
  ssoSettings,
  type SsoRole,
} from './sso.js'

/**
 * OIDC/OAuth2 login (§4.1) — `sso`: one generic OpenID Connect provider configured
 * from the environment (`sso.ts`), in every deployment; google (OIDC) + github (plain
 * OAuth2) on the hosted service only (`DEPLOYMENT_MODE=cloud`).
 * Providers activate only when their env vars are set.
 */

interface Provider {
  authUrl: string
  tokenUrl: string
  scope: string
  clientId: () => string | undefined
  clientSecret: () => string | undefined
  fetchProfile: (accessToken: string) => Promise<{ id: string; email: string; name: string; avatarUrl?: string }>
}

/** Social sign-in calls: bounded, and failing fast while the provider is down. */
const OIDC_TIMEOUT_MS = 10_000
const oidcFetch = (url: string, init: RequestInit = {}): Promise<Response> =>
  breakerFetch(`oidc:${hostOf(url)}`, url, init, OIDC_TIMEOUT_MS)

const PROVIDERS: Record<string, Provider> = {
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    clientId: () => config.OIDC_GOOGLE_CLIENT_ID,
    clientSecret: () => config.OIDC_GOOGLE_CLIENT_SECRET,
    fetchProfile: async (accessToken) => {
      const res = await oidcFetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { authorization: `Bearer ${accessToken}` },
      })
      if (!res.ok) throw errors.unauthorized('OIDC userinfo failed')
      const p = (await res.json()) as { sub: string; email: string; email_verified?: boolean; name?: string; picture?: string }
      // accounts are matched by email, so an address Google has not verified proves nothing
      if (!p.email_verified) throw errors.unauthorized('Google account has no verified email')
      return { id: p.sub, email: p.email, name: p.name ?? p.email, avatarUrl: p.picture }
    },
  },
  github: {
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    clientId: () => config.OIDC_GITHUB_CLIENT_ID,
    clientSecret: () => config.OIDC_GITHUB_CLIENT_SECRET,
    fetchProfile: async (accessToken) => {
      const headers = { authorization: `Bearer ${accessToken}`, accept: 'application/vnd.github+json' }
      const userRes = await oidcFetch('https://api.github.com/user', { headers })
      if (!userRes.ok) throw errors.unauthorized('GitHub profile fetch failed')
      const u = (await userRes.json()) as { id: number; login: string; name?: string; email?: string; avatar_url?: string }
      let email = u.email
      if (!email) {
        const emailsRes = await oidcFetch('https://api.github.com/user/emails', { headers })
        const emails = emailsRes.ok
          ? ((await emailsRes.json()) as Array<{ email: string; primary: boolean; verified: boolean }>)
          : []
        email = emails.find((e) => e.primary && e.verified)?.email ?? emails.find((e) => e.verified)?.email
      }
      if (!email) throw errors.unauthorized('GitHub account has no verified email')
      return { id: String(u.id), email, name: u.name ?? u.login, avatarUrl: u.avatar_url }
    },
  },
}

function getProvider(name: string): Provider {
  // Google and GitHub admit anyone with an account there, which is a sign-up door for
  // the hosted service. On a self-hosted copy they do not exist, whatever the env
  // says — and 404 rather than "not configured", which would invite configuring them.
  const provider = isCloud() ? PROVIDERS[name] : undefined
  if (!provider) throw errors.notFound('oidc provider', name)
  if (!provider.clientId() || !provider.clientSecret()) {
    throw errors.badRequest('provider_not_configured', `OIDC provider ${name} is not configured`)
  }
  return provider
}

/** The sign-in options that would work right now — what the login page renders. */
export function configuredProviders(): Array<{ id: string; name: string }> {
  const out: Array<{ id: string; name: string }> = []
  const sso = ssoSettings()
  if (sso) out.push({ id: SSO_PROVIDER, name: sso.name })
  if (!isCloud()) return out
  if (config.OIDC_GOOGLE_CLIENT_ID && config.OIDC_GOOGLE_CLIENT_SECRET) out.push({ id: 'google', name: 'Google' })
  if (config.OIDC_GITHUB_CLIENT_ID && config.OIDC_GITHUB_CLIENT_SECRET) out.push({ id: 'github', name: 'GitHub' })
  return out
}

/**
 * Password sign-in is on unless the operator turned it off AND there is another way
 * in. `AUTH_PASSWORD_LOGIN=false` with no provider configured would be a deployment
 * nobody can open, so it is read as "not yet".
 */
export const passwordLoginEnabled = (): boolean => config.AUTH_PASSWORD_LOGIN || configuredProviders().length === 0

const redirectUri = (name: string) => `${config.PUBLIC_URL}/api/v1/auth/oidc/${name}/callback`

/** What is kept between the redirect out and the callback, under the `state`. */
interface PendingLogin {
  provider: string
  nonce?: string
  codeVerifier?: string
}

const stateKey = (state: string) => `oidc:state:${state}`

export async function oidcStart(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply) {
  const { provider: name } = req.params as { provider: string }
  const state = randomBytes(24).toString('base64url')

  if (name === SSO_PROVIDER) {
    const sso = ssoSettings()
    if (!sso) throw errors.badRequest('provider_not_configured', 'Single sign-on is not configured')
    const nonce = randomBytes(16).toString('base64url')
    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    let url: string
    try {
      url = await ssoAuthorizeUrl(sso, { state, nonce, codeChallenge })
    } catch (err) {
      // the provider is unreachable or misdescribes itself: say so on the login page,
      // not as a JSON error on an API URL the person never asked to visit
      req.log.error({ err }, 'sso: could not build the authorization url')
      return reply.redirect(`${webUrl()}/login?sso_error=sso_unreachable`)
    }
    const pending: PendingLogin = { provider: name, nonce, codeVerifier }
    await app.redis.set(stateKey(state), JSON.stringify(pending), 'EX', 600)
    return reply.redirect(url)
  }

  const provider = getProvider(name)
  await app.redis.set(stateKey(state), JSON.stringify({ provider: name } satisfies PendingLogin), 'EX', 600)
  const url = new URL(provider.authUrl)
  url.searchParams.set('client_id', provider.clientId()!)
  url.searchParams.set('redirect_uri', redirectUri(name))
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', provider.scope)
  url.searchParams.set('state', state)
  return reply.redirect(url.toString())
}

async function takePendingLogin(app: FastifyInstance, state: string, name: string): Promise<PendingLogin> {
  const raw = await app.redis.getdel(stateKey(state))
  let pending: PendingLogin | null = null
  try {
    pending = raw ? (JSON.parse(raw) as PendingLogin) : null
  } catch {
    /* not a state we wrote */
  }
  if (!pending || pending.provider !== name) throw errors.unauthorized('Invalid OIDC state')
  return pending
}

interface SignedIn {
  userId: string
  workspaceId: string | null
  idToken?: string
}

async function completeSso(pending: PendingLogin, code: string): Promise<SignedIn> {
  const sso = ssoSettings()
  if (!sso) throw errors.badRequest('provider_not_configured', 'Single sign-on is not configured')
  if (!pending.nonce || !pending.codeVerifier) throw errors.unauthorized('Invalid OIDC state')
  const identity = await ssoExchange(sso, { code, codeVerifier: pending.codeVerifier, nonce: pending.nonce })
  if (!identity.role) {
    throw ssoError('sso_no_role', 'Your account has none of the roles that grant access to this platform')
  }
  const { userId, workspaceId } = await upsertOidcUser(ssoAccountKey(sso), identity.profile, {
    emailVerified: identity.emailVerified || sso.trustUnverifiedEmail,
    allowSignup: sso.allowSignup,
    workspace: sso.defaultWorkspace
      ? { slug: sso.defaultWorkspace, role: identity.role, sync: sso.roleSync }
      : undefined,
  })
  return { userId, workspaceId, idToken: identity.idToken }
}

async function completeOauth(name: string, code: string): Promise<SignedIn> {
  const provider = getProvider(name)
  const tokenRes = await oidcFetch(provider.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      client_id: provider.clientId()!,
      client_secret: provider.clientSecret()!,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri(name),
    }),
  })
  if (!tokenRes.ok) throw errors.unauthorized('OIDC token exchange failed')
  const { access_token } = (await tokenRes.json()) as { access_token?: string }
  if (!access_token) throw errors.unauthorized('OIDC token exchange failed')

  const profile = await provider.fetchProfile(access_token)
  // both providers above hand back a verified address or throw
  return upsertOidcUser(name, profile, { emailVerified: true, allowSignup: true })
}

export async function oidcCallback(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply) {
  const { provider: name } = req.params as { provider: string }
  const { code, state } = req.query as { code?: string; state?: string }
  let signedIn: SignedIn
  try {
    // a provider that refused (the person pressed Cancel) comes back with `error` and no code
    if (!code || !state) throw errors.badRequest('oidc_invalid', 'Missing code or state')
    const pending = await takePendingLogin(app, state, name)
    signedIn = name === SSO_PROVIDER ? await completeSso(pending, code) : await completeOauth(name, code)
  } catch (err) {
    // The person is on an API URL mid-redirect; a JSON envelope here is a dead end.
    // Only our own `sso_*` codes travel — never a provider's message.
    const reason = err instanceof AppError && err.code.startsWith('sso_') ? err.code : 'sso_failed'
    req.log.warn({ err, provider: name }, 'oidc: sign-in refused')
    return reply.redirect(`${webUrl()}/login?sso_error=${reason}`)
  }

  const sid = await createSession(app.redis, {
    userId: signedIn.userId,
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    idToken: signedIn.idToken,
  })
  reply.setCookie(SESSION_COOKIE, sid, sessionCookieOptions())
  if (signedIn.workspaceId) {
    await writeAudit({
      workspaceId: signedIn.workspaceId,
      actorId: signedIn.userId,
      action: 'auth.login',
      resourceType: 'user',
      resourceId: signedIn.userId,
      metadata: { provider: name },
      ip: req.ip,
    })
  }
  return reply.redirect(webUrl())
}

export interface UpsertOidcOptions {
  /** Whether the provider vouches for the address. Unverified, it can neither match nor create an account. */
  emailVerified: boolean
  /** Off → an identity with no existing account is refused instead of becoming one. */
  allowSignup: boolean
  /**
   * The one workspace SSO users belong to, and the role this sign-in maps to.
   * Absent → a new user gets a workspace of their own, as owner.
   */
  workspace?: { slug: string; role: SsoRole; sync: boolean }
}

/**
 * The workspace named by `AUTH_OIDC_DEFAULT_WORKSPACE`, with this user in it.
 *
 * When it does not exist yet, the person signing in creates it and owns it if EITHER
 * their mapped role is admin, OR the deployment has no workspace at all — a fresh
 * install, where the first person in is the one setting it up (Grafana's rule). Without
 * the second half, a deployment with no admin role mapped could never be opened by
 * anyone. Otherwise they are refused: on a deployment already in use, making a viewer
 * the owner because they happened to be early would be the token granting ownership
 * by accident.
 */
async function joinDefaultWorkspace(
  userId: string,
  ws: { id: string } | null,
  want: NonNullable<UpsertOidcOptions['workspace']>,
): Promise<string> {
  if (!ws) {
    const slug = slugify(want.slug) || want.slug
    const [created] = await db
      .insert(workspaces)
      .values({ name: want.slug, slug })
      .onConflictDoNothing({ target: workspaces.slug })
      .returning({ id: workspaces.id })
    if (created) {
      await db.insert(workspaceMembers).values({ workspaceId: created.id, userId, role: 'owner' })
      return created.id
    }
    // somebody else's first sign-in created it a moment ago
    ws = (await findDefaultWorkspace(want.slug))!
  }
  const [member] = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.userId, userId)))
    .limit(1)
  if (!member) {
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId, role: want.role }).onConflictDoNothing()
  } else if (want.sync && member.role !== 'owner' && member.role !== want.role) {
    // an owner is never demoted from a token: a workspace must keep one
    await db
      .update(workspaceMembers)
      .set({ role: want.role })
      .where(and(eq(workspaceMembers.workspaceId, ws.id), eq(workspaceMembers.userId, userId)))
  }
  return ws.id
}

/** No workspace exists at all: nobody has used this deployment yet. */
async function isFreshInstall(): Promise<boolean> {
  const [any] = await db.select({ id: workspaces.id }).from(workspaces).limit(1)
  return !any
}

async function findDefaultWorkspace(slug: string): Promise<{ id: string } | null> {
  const [ws] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.slug, slugify(slug) || slug))
    .limit(1)
  return ws ?? null
}

/** Link by provider account first, then by verified email; create user (+workspace) otherwise. */
export async function upsertOidcUser(
  provider: string,
  profile: { id: string; email: string; name: string; avatarUrl?: string },
  opts: UpsertOidcOptions,
): Promise<{ userId: string; workspaceId: string | null }> {
  // resolved BEFORE any write, so a refusal leaves no half-made account behind
  const ws = opts.workspace ? await findDefaultWorkspace(opts.workspace.slug) : null
  if (opts.workspace && !ws && opts.workspace.role !== 'admin' && !(await isFreshInstall())) {
    const err = ssoError(
      'sso_workspace_missing',
      `Workspace "${opts.workspace.slug}" does not exist yet — an administrator has to sign in first`,
    )
    // logged by the callback: says which half of the rule failed, without a debugger
    Object.assign(err, { mappedRole: opts.workspace.role, workspace: opts.workspace.slug })
    throw err
  }

  const [linked] = await db
    .select({ userId: oauthAccounts.userId })
    .from(oauthAccounts)
    .where(and(eq(oauthAccounts.provider, provider), eq(oauthAccounts.providerUserId, profile.id)))
    .limit(1)
  let userId = linked?.userId
  let personalWorkspaceId: string | null = null

  if (!userId) {
    // From here the EMAIL decides whose account this is, so it has to be one the
    // provider checked: otherwise typing somebody's address at the provider opens
    // their account here.
    if (!opts.emailVerified) {
      throw ssoError('sso_email_unverified', 'The identity provider has not verified this email address')
    }
    // providers lowercase addresses; an account registered as Bob@x.com is the same person
    const [byEmail] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${profile.email.toLowerCase()}`)
      .limit(1)
    userId = byEmail?.id
    if (!userId) {
      if (!opts.allowSignup) {
        throw ssoError('sso_signup_disabled', 'No account exists for this email, and sign-up through SSO is turned off')
      }
      const [user] = await db
        .insert(users)
        .values({ email: profile.email, name: profile.name, avatarUrl: profile.avatarUrl ?? null })
        .returning()
      if (!user) throw errors.internal('user insert failed')
      userId = user.id
      if (!opts.workspace) {
        personalWorkspaceId = (await createWorkspaceWithOwner(`${profile.name}'s workspace`, userId)).id
      }
    }
    await db.insert(oauthAccounts).values({ provider, providerUserId: profile.id, userId })
  }

  const workspaceId = opts.workspace ? await joinDefaultWorkspace(userId, ws, opts.workspace) : personalWorkspaceId
  return { userId, workspaceId }
}
