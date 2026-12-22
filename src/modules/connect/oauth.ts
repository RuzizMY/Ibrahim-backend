import { createHash, randomBytes } from 'node:crypto'
import { config } from '../../config.js'
import { breakerFetch, hostOf } from '../../lib/breaker.js'
import { AppError, errors } from '../../lib/errors.js'
import { vault, type SecretOwnerType } from '../../lib/vault.js'
import { connectCallbackUrl, connectProvider, type ConnectProvider, type ConnectProviderId } from './providers.js'

/**
 * docs/CONNECT_APPS.md §4 — the shared OAuth authorization-code engine.
 *
 *  - registration: the OAuth application this deployment uses per provider — env
 *    (hosted edition) or the vault (an owner registered it from /settings, §2 answer A)
 *  - authorize URL with `state` and, where the provider takes it, PKCE (S256)
 *  - code → tokens, refresh → tokens, one normalized shape
 *  - `oauthAccessToken`: the token a stored credential should be called with now,
 *    refreshed when it has under five minutes left
 *
 * Tokens are written beside the credential they belong to (the same vault owner
 * the token form writes): `token` is the access token every existing reader
 * already uses, and `oauth` holds what refreshing needs. A credential without an
 * `oauth` key is a pasted token and is returned untouched.
 */

const NIL_ID = '00000000-0000-0000-0000-000000000000'
const regKey = (id: ConnectProviderId) => `oauth_app:${id}`
const TOKEN_KEY = 'token'
const META_KEY = 'oauth'
/** refresh this long before the provider's expiry, so a call never starts on a dying token */
export const REFRESH_MARGIN_MS = 5 * 60_000

export interface ConnectRegistration {
  provider: ConnectProviderId
  clientId: string
  clientSecret: string
  /** web host; the provider's default unless it is configurable (self-managed GitLab) */
  host: string
  /** this registration's own scope list (`scopesConfigurable` providers); absent = the provider's default */
  scopes?: string[]
  source: 'env' | 'vault'
  createdAt: string | null
  createdBy: string | null
}

export interface OAuthTokens {
  accessToken: string
  refreshToken: string | null
  /** ISO; null = the provider said nothing about expiry */
  expiresAt: string | null
  scopes: string[]
  /** the provider's whole answer, for the target (Slack's team, channel and webhook) — never stored */
  raw: Record<string, unknown>
}

/** what `oauth` in the vault holds next to `token` */
export interface OAuthMeta {
  provider: ConnectProviderId
  host: string
  refreshToken: string | null
  expiresAt: string | null
  scopes: string[]
}

export interface CredentialRef {
  workspaceId: string
  ownerType: SecretOwnerType
  ownerId: string
}

// ---- registration -----------------------------------------------------------

const regCache = new Map<ConnectProviderId, { reg: ConnectRegistration | null; at: number }>()
const REG_TTL_MS = 30_000

export function resetConnectCaches(): void {
  regCache.clear()
  inflight.clear()
}

function fromEnv(p: ConnectProvider): ConnectRegistration | null {
  const pair = p.env()
  if (!pair) return null
  return { provider: p.id, ...pair, host: p.defaultHost(), source: 'env', createdAt: null, createdBy: null }
}

export async function loadRegistration(id: ConnectProviderId, fresh = false): Promise<ConnectRegistration | null> {
  const hit = regCache.get(id)
  if (!fresh && hit && Date.now() - hit.at < REG_TTL_MS) return hit.reg
  const p = connectProvider(id)!
  let reg = fromEnv(p)
  if (!reg) {
    const raw = await vault.get('platform', NIL_ID, regKey(id))
    if (raw) {
      try {
        reg = { ...(JSON.parse(raw) as Omit<ConnectRegistration, 'source'>), source: 'vault' }
      } catch {
        reg = null
      }
    }
  }
  regCache.set(id, { reg, at: Date.now() })
  return reg
}

export async function requireRegistration(id: ConnectProviderId): Promise<ConnectRegistration> {
  const reg = await loadRegistration(id)
  if (!reg) {
    const label = connectProvider(id)?.label ?? id
    throw errors.badRequest(
      'connect_app_not_configured',
      `No ${label} application is registered on this server. An owner can register one in Settings → Integrations.`,
      { provider: id },
    )
  }
  return reg
}

/** Whether an owner may register (or remove) this provider's application from the product. */
export const connectSelfSetup = (id: ConnectProviderId): boolean =>
  config.CONNECT_APPS_SELF_SETUP && !connectProvider(id)!.env()

export async function saveRegistration(reg: Omit<ConnectRegistration, 'source'>): Promise<void> {
  await vault.put(NIL_ID, 'platform', NIL_ID, regKey(reg.provider), JSON.stringify(reg))
  regCache.delete(reg.provider)
}

export async function removeRegistration(id: ConnectProviderId): Promise<void> {
  await vault.remove('platform', NIL_ID, regKey(id))
  regCache.delete(id)
}

// ---- authorize ----------------------------------------------------------------

export const newState = (): string => randomBytes(24).toString('base64url')

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/** What a sign-in asks for: the registration's own list where it has one, plus what the provider always needs. */
export function requestedScopes(p: ConnectProvider, reg: ConnectRegistration | null): string[] {
  const own = p.scopesConfigurable && reg?.scopes?.length ? reg.scopes : p.scopes
  return [...new Set([...own, ...(p.requiredScopes ?? [])])]
}

export function authorizeUrl(p: ConnectProvider, reg: ConnectRegistration, state: string, challenge: string | null): string {
  const url = new URL(p.authorizeUrl(reg.host))
  url.searchParams.set('client_id', reg.clientId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('state', state)
  if (p.sendRedirectUri) url.searchParams.set('redirect_uri', connectCallbackUrl(p.id))
  const scopes = requestedScopes(p, reg)
  if (scopes.length > 0) url.searchParams.set('scope', scopes.join(p.scopeSeparator ?? ' '))
  for (const [k, v] of Object.entries(p.authorizeParams ?? {})) url.searchParams.set(k, v)
  if (p.pkce && challenge) {
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
  }
  return url.toString()
}

// ---- token endpoint -----------------------------------------------------------

async function tokenRequest(
  p: ConnectProvider,
  reg: ConnectRegistration,
  params: Record<string, string>,
  now: number,
): Promise<OAuthTokens> {
  const body = new URLSearchParams(params)
  const headers: Record<string, string> = {
    'content-type': p.tokenBody === 'json' ? 'application/json' : 'application/x-www-form-urlencoded',
    accept: 'application/json',
    'user-agent': 'ibrahim-service',
  }
  if (p.clientAuth === 'basic') {
    headers.authorization = `Basic ${Buffer.from(`${reg.clientId}:${reg.clientSecret}`).toString('base64')}`
  } else {
    body.set('client_id', reg.clientId)
    body.set('client_secret', reg.clientSecret)
  }
  if (p.sendRedirectUri) body.set('redirect_uri', connectCallbackUrl(p.id))

  const url = p.tokenUrl(reg.host)
  // Atlassian's token endpoint documents JSON only; everyone else takes a form
  const payload = p.tokenBody === 'json' ? JSON.stringify(Object.fromEntries(body)) : body.toString()
  const res = await breakerFetch(`connect:${hostOf(url)}`, url, { method: 'POST', headers, body: payload }, 30_000, {
    failureThreshold: 5,
    cooldownMs: 30_000,
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    json = {}
  }
  if (!res.ok || typeof json.access_token !== 'string') {
    const said = typeof json.error_description === 'string' ? json.error_description : typeof json.error === 'string' ? json.error : typeof json.err === 'string' ? json.err : text.slice(0, 200)
    // Slack's spellings of "that code / refresh token is no good" (it answers them with a 200)
    // Atlassian answers a dead refresh token with 403 unauthorized_client "refresh_token is invalid"
    const grant =
      ['invalid_grant', 'invalid_code', 'code_already_used', 'invalid_refresh_token'].includes(String(json.error)) ||
      (json.error === 'unauthorized_client' && /refresh.?token/i.test(String(json.error_description ?? '')))
    // a 200 carrying `ok: false` is still the provider refusing, not the provider failing
    const refused = (res.status >= 400 && res.status < 500) || (res.ok && typeof json.error === 'string')
    throw new AppError(
      grant ? 'oauth_invalid_grant' : 'oauth_token_error',
      `${p.label} refused the token request (${res.status}${said ? `: ${String(said).slice(0, 200)}` : ''})`,
      refused ? 424 : 502,
      { provider: p.id, status: res.status },
    )
  }
  const expiresIn = Number(json.expires_in)
  const scope = typeof json.scope === 'string' ? json.scope : typeof json.scopes === 'string' ? json.scopes : ''
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' ? json.refresh_token : null,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(now + expiresIn * 1000).toISOString() : null,
    scopes: scope.split(/[\s,]+/).filter(Boolean),
    raw: json,
  }
}

export function exchangeCode(
  p: ConnectProvider,
  reg: ConnectRegistration,
  code: string,
  verifier: string | null,
  now = Date.now(),
): Promise<OAuthTokens> {
  const params: Record<string, string> = { grant_type: 'authorization_code', code }
  if (p.pkce && verifier) params.code_verifier = verifier
  return tokenRequest(p, reg, params, now)
}

export function refreshTokens(p: ConnectProvider, reg: ConnectRegistration, refreshToken: string, now = Date.now()): Promise<OAuthTokens> {
  return tokenRequest(p, reg, { grant_type: 'refresh_token', refresh_token: refreshToken }, now)
}

// ---- stored credentials -------------------------------------------------------

export async function storeTokens(ref: CredentialRef, p: ConnectProvider, host: string, t: OAuthTokens, previousRefresh: string | null = null): Promise<void> {
  const meta: OAuthMeta = {
    provider: p.id,
    host,
    // a provider that does not rotate refresh tokens leaves it out of a refresh response
    refreshToken: t.refreshToken ?? previousRefresh,
    expiresAt: t.expiresAt,
    scopes: t.scopes,
  }
  await vault.put(ref.workspaceId, ref.ownerType, ref.ownerId, TOKEN_KEY, t.accessToken)
  await vault.put(ref.workspaceId, ref.ownerType, ref.ownerId, META_KEY, JSON.stringify(meta))
}

export async function readMeta(ownerType: SecretOwnerType, ownerId: string): Promise<OAuthMeta | null> {
  const raw = await vault.get(ownerType, ownerId, META_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw) as OAuthMeta
  } catch {
    return null
  }
}

/** Was this credential made by the connect flow (and so depends on the registration)? */
export const isConnectCredential = async (ownerType: SecretOwnerType, ownerId: string): Promise<boolean> =>
  (await readMeta(ownerType, ownerId)) !== null

const reconnect = (p: { id: string; label: string }, ownerId: string, why: string) =>
  new AppError('oauth_reconnect_required', `${p.label} access has to be connected again: ${why}`, 424, {
    provider: p.id,
    credential: ownerId,
  })

const inflight = new Map<string, Promise<string>>()

/**
 * The access token to call the provider with now. A pasted token (no `oauth`
 * meta) comes back as stored. A connected one is refreshed when it has under
 * REFRESH_MARGIN_MS left — once per credential in this process, and when another
 * replica rotated the refresh token first, its result is read back instead of
 * reporting the credential dead.
 */
export async function oauthAccessToken(ref: CredentialRef, now = Date.now()): Promise<string> {
  const token = await vault.get(ref.ownerType, ref.ownerId, TOKEN_KEY)
  if (!token) throw errors.internal('credential token missing from vault')
  const meta = await readMeta(ref.ownerType, ref.ownerId)
  if (!meta?.expiresAt || Date.parse(meta.expiresAt) - now > REFRESH_MARGIN_MS) return token

  const key = `${ref.ownerType}:${ref.ownerId}`
  const running = inflight.get(key)
  if (running) return running
  const job = refreshStored(ref, meta, now).finally(() => inflight.delete(key))
  inflight.set(key, job)
  return job
}

async function refreshStored(ref: CredentialRef, meta: OAuthMeta, now: number): Promise<string> {
  const p = connectProvider(meta.provider)
  if (!p) throw errors.internal(`unknown connect provider ${meta.provider}`)
  if (!meta.refreshToken) throw reconnect(p, ref.ownerId, 'the token expired and the provider gave no refresh token')
  const reg = await loadRegistration(p.id)
  if (!reg) throw reconnect(p, ref.ownerId, `no ${p.label} application is registered on this server any more`)
  try {
    const t = await refreshTokens(p, reg, meta.refreshToken, now)
    await storeTokens(ref, p, meta.host, t, meta.refreshToken)
    return t.accessToken
  } catch (err) {
    if (err instanceof AppError && err.code === 'oauth_invalid_grant') {
      // another replica may have used (and rotated) the same refresh token a moment ago
      const again = await readMeta(ref.ownerType, ref.ownerId)
      if (again && again.refreshToken !== meta.refreshToken && again.expiresAt && Date.parse(again.expiresAt) - now > REFRESH_MARGIN_MS) {
        const token = await vault.get(ref.ownerType, ref.ownerId, TOKEN_KEY)
        if (token) return token
      }
      throw reconnect(p, ref.ownerId, 'the provider no longer accepts the stored refresh token (revoked, or the app was removed)')
    }
    throw err
  }
}
