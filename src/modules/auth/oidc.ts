import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { eq, and } from 'drizzle-orm'
import { config, isProd } from '../../config.js'
import { db } from '../../db/index.js'
import { oauthAccounts, users } from '../../db/schema/auth.js'
import { errors } from '../../lib/errors.js'
import { SESSION_COOKIE } from '../../plugins/auth.js'
import { createSession } from './sessions.js'
import { createWorkspaceWithOwner } from './routes.js'

/**
 * OIDC/OAuth2 login (§4.1) — google (OIDC) + github (plain OAuth2).
 * Providers activate only when client id/secret env vars are set.
 */

interface Provider {
  authUrl: string
  tokenUrl: string
  scope: string
  clientId: () => string | undefined
  clientSecret: () => string | undefined
  fetchProfile: (accessToken: string) => Promise<{ id: string; email: string; name: string; avatarUrl?: string }>
}

const PROVIDERS: Record<string, Provider> = {
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    clientId: () => config.OIDC_GOOGLE_CLIENT_ID,
    clientSecret: () => config.OIDC_GOOGLE_CLIENT_SECRET,
    fetchProfile: async (accessToken) => {
      const res = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { authorization: `Bearer ${accessToken}` },
      })
      if (!res.ok) throw errors.unauthorized('OIDC userinfo failed')
      const p = (await res.json()) as { sub: string; email: string; name?: string; picture?: string }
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
      const userRes = await fetch('https://api.github.com/user', { headers })
      if (!userRes.ok) throw errors.unauthorized('GitHub profile fetch failed')
      const u = (await userRes.json()) as { id: number; login: string; name?: string; email?: string; avatar_url?: string }
      let email = u.email
      if (!email) {
        const emailsRes = await fetch('https://api.github.com/user/emails', { headers })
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
  const provider = PROVIDERS[name]
  if (!provider) throw errors.notFound('oidc provider', name)
  if (!provider.clientId() || !provider.clientSecret()) {
    throw errors.badRequest('provider_not_configured', `OIDC provider ${name} is not configured`)
  }
  return provider
}

const redirectUri = (name: string) => `${config.PUBLIC_URL}/api/v1/auth/oidc/${name}/callback`

export async function oidcStart(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply) {
  const { provider: name } = req.params as { provider: string }
  const provider = getProvider(name)
  const state = randomBytes(24).toString('base64url')
  await app.redis.set(`oidc:state:${state}`, name, 'EX', 600)
  const url = new URL(provider.authUrl)
  url.searchParams.set('client_id', provider.clientId()!)
  url.searchParams.set('redirect_uri', redirectUri(name))
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', provider.scope)
  url.searchParams.set('state', state)
  return reply.redirect(url.toString())
}

export async function oidcCallback(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply) {
  const { provider: name } = req.params as { provider: string }
  const { code, state } = req.query as { code?: string; state?: string }
  const provider = getProvider(name)
  if (!code || !state) throw errors.badRequest('oidc_invalid', 'Missing code or state')
  const storedProvider = await app.redis.getdel(`oidc:state:${state}`)
  if (storedProvider !== name) throw errors.unauthorized('Invalid OIDC state')

  const tokenRes = await fetch(provider.tokenUrl, {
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
  const userId = await upsertOidcUser(name, profile)

  const sid = await createSession(app.redis, { userId, ip: req.ip, userAgent: req.headers['user-agent'] })
  reply.setCookie(SESSION_COOKIE, sid, { path: '/', httpOnly: true, sameSite: 'lax', secure: isProd })
  return reply.redirect(config.PUBLIC_URL)
}

/** Link by provider account first, then by verified email; create user (+workspace) otherwise. */
export async function upsertOidcUser(
  provider: string,
  profile: { id: string; email: string; name: string; avatarUrl?: string },
): Promise<string> {
  const [linked] = await db
    .select({ userId: oauthAccounts.userId })
    .from(oauthAccounts)
    .where(and(eq(oauthAccounts.provider, provider), eq(oauthAccounts.providerUserId, profile.id)))
    .limit(1)
  if (linked) return linked.userId

  const [byEmail] = await db.select({ id: users.id }).from(users).where(eq(users.email, profile.email)).limit(1)
  let userId = byEmail?.id
  if (!userId) {
    const [user] = await db
      .insert(users)
      .values({ email: profile.email, name: profile.name, avatarUrl: profile.avatarUrl ?? null })
      .returning()
    if (!user) throw errors.internal('user insert failed')
    userId = user.id
    await createWorkspaceWithOwner(`${profile.name}'s workspace`, userId)
  }
  await db.insert(oauthAccounts).values({ provider, providerUserId: profile.id, userId })
  return userId
}
