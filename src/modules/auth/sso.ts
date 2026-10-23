import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload } from 'jose'
import { config, webUrl } from '../../config.js'
import { breakerFetch, hostOf } from '../../lib/breaker.js'
import { AppError } from '../../lib/errors.js'

/**
 * Single sign-on against one OpenID Connect provider (Keycloak, Authentik, Okta,
 * Entra, Zitadel), configured from the environment.
 *
 * This file is the provider half: where the settings come from, discovery, the
 * token exchange and what a token says about a person. Accounts, workspaces and
 * sessions stay in `oidc.ts`, which calls this the way it calls Google or GitHub.
 *
 * `ssoSettings()` is the one place the source of the settings is decided. Today
 * that is the environment — one provider for the whole deployment. A hosted,
 * per-workspace provider is a second source behind this same function, and
 * nothing below it changes.
 */

export type SsoRole = 'admin' | 'editor' | 'viewer'

export interface SsoSettings {
  name: string
  issuer: string
  clientId: string
  clientSecret: string
  scopes: string
  authUrl: string
  tokenUrl: string
  userinfoUrl: string
  logoutUrl: string
  allowSignup: boolean
  trustUnverifiedEmail: boolean
  defaultWorkspace: string
  roleClaim: string
  roles: Record<SsoRole, string[]>
  roleDefault: SsoRole | null
  roleSync: boolean
  autoLogin: boolean
}

/** The id the generic provider answers to in `/auth/oidc/:provider/*`. */
export const SSO_PROVIDER = 'sso'

const list = (value: string): string[] =>
  value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)

/**
 * Why SSO is off although `AUTH_OIDC_ENABLED` asks for it — the settings that are
 * missing, by name. Empty when it is off on purpose or fully configured. Logged at
 * boot, because the HTTP answer is one `provider_not_configured` for every case and
 * "which line of my .env is wrong" is the question an operator actually has.
 */
export function ssoConfigProblems(): string[] {
  if (!config.AUTH_OIDC_ENABLED) return []
  const missing: string[] = []
  if (!config.AUTH_OIDC_CLIENT_ID) missing.push('AUTH_OIDC_CLIENT_ID')
  if (!config.AUTH_OIDC_CLIENT_SECRET) missing.push('AUTH_OIDC_CLIENT_SECRET')
  if (!config.AUTH_OIDC_ISSUER.trim() && !(config.AUTH_OIDC_AUTH_URL.trim() && config.AUTH_OIDC_TOKEN_URL.trim())) {
    missing.push('AUTH_OIDC_ISSUER (or both AUTH_OIDC_AUTH_URL and AUTH_OIDC_TOKEN_URL)')
  }
  return missing
}

/** Null while SSO is off or a required setting is missing — never a half-configured provider. */
export function ssoSettings(): SsoSettings | null {
  if (!config.AUTH_OIDC_ENABLED) return null
  const issuer = config.AUTH_OIDC_ISSUER.trim().replace(/\/+$/, '')
  const authUrl = config.AUTH_OIDC_AUTH_URL.trim()
  const tokenUrl = config.AUTH_OIDC_TOKEN_URL.trim()
  if (!config.AUTH_OIDC_CLIENT_ID || !config.AUTH_OIDC_CLIENT_SECRET) return null
  if (!issuer && !(authUrl && tokenUrl)) return null
  return {
    name: config.AUTH_OIDC_NAME || 'SSO',
    issuer,
    clientId: config.AUTH_OIDC_CLIENT_ID,
    clientSecret: config.AUTH_OIDC_CLIENT_SECRET,
    scopes: config.AUTH_OIDC_SCOPES,
    authUrl,
    tokenUrl,
    userinfoUrl: config.AUTH_OIDC_USERINFO_URL.trim(),
    logoutUrl: config.AUTH_OIDC_LOGOUT_URL.trim(),
    allowSignup: config.AUTH_OIDC_ALLOW_SIGNUP,
    trustUnverifiedEmail: config.AUTH_OIDC_TRUST_UNVERIFIED_EMAIL,
    defaultWorkspace: config.AUTH_OIDC_DEFAULT_WORKSPACE.trim(),
    roleClaim: config.AUTH_OIDC_ROLE_CLAIM.trim(),
    roles: {
      admin: list(config.AUTH_OIDC_ROLE_ADMIN),
      editor: list(config.AUTH_OIDC_ROLE_EDITOR),
      viewer: list(config.AUTH_OIDC_ROLE_VIEWER),
    },
    roleDefault: config.AUTH_OIDC_ROLE_DEFAULT || null,
    roleSync: config.AUTH_OIDC_ROLE_SYNC,
    autoLogin: config.AUTH_OIDC_AUTO_LOGIN,
  }
}

/**
 * What `oauth_accounts.provider` holds for an SSO identity. A `sub` is only unique
 * inside its issuer, so the issuer is part of the key: pointing the deployment at
 * another realm must not let its user 42 open the previous realm's user 42.
 */
export const ssoAccountKey = (s: SsoSettings): string => `oidc:${s.issuer || new URL(s.authUrl).origin}`

export const ssoError = (code: string, message: string): AppError => new AppError(code, message, 403)

// ── role mapping ─────────────────────────────────────────────────────────────

/** Reads a dot path (`realm_access.roles`) out of a claim set. */
export function claimAt(claims: Record<string, unknown>, path: string): unknown {
  let at: unknown = claims
  for (const key of path.split('.')) {
    if (!at || typeof at !== 'object' || Array.isArray(at)) return undefined
    at = (at as Record<string, unknown>)[key]
  }
  return at
}

/** A roles claim is a list in Keycloak and a single string in some other providers. */
export function roleNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  return []
}

/**
 * The workspace role a set of provider roles maps to: the highest one that
 * matches, else the default, else null — which the caller turns into a refusal.
 * `owner` is never produced here; ownership is not something a token can grant.
 */
export function mapRole(names: string[], s: Pick<SsoSettings, 'roles' | 'roleDefault'>): SsoRole | null {
  const has = (wanted: string[]) => wanted.some((w) => names.includes(w))
  if (has(s.roles.admin)) return 'admin'
  if (has(s.roles.editor)) return 'editor'
  if (has(s.roles.viewer)) return 'viewer'
  return s.roleDefault
}

/**
 * The role for one sign-in. The claim is looked for in the ID token, then the
 * userinfo answer, then the access token: Keycloak puts realm roles only in the
 * last one unless a mapper says otherwise, and asking the operator to add a
 * mapper before anything works is how a setup goes wrong.
 */
export function roleFromClaims(sources: Array<Record<string, unknown>>, s: SsoSettings): SsoRole | null {
  if (!s.roleClaim) return s.roleDefault
  for (const claims of sources) {
    const value = claimAt(claims, s.roleClaim)
    if (value !== undefined) return mapRole(roleNames(value), s)
  }
  return s.roleDefault
}

// ── discovery ────────────────────────────────────────────────────────────────

export interface SsoEndpoints {
  issuer: string | null
  authUrl: string
  tokenUrl: string
  userinfoUrl: string | null
  logoutUrl: string | null
  jwksUri: string | null
}

const DISCOVERY_TTL_MS = 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 10_000
let discovered: { issuer: string; at: number; doc: Record<string, unknown> } | null = null

/** For tests, which point one process at several providers. */
export function resetSsoCache(): void {
  discovered = null
  jwks = null
}

async function discover(issuer: string): Promise<Record<string, unknown>> {
  if (discovered && discovered.issuer === issuer && Date.now() - discovered.at < DISCOVERY_TTL_MS) {
    return discovered.doc
  }
  const res = await breakerFetch(`oidc:${hostOf(issuer)}`, `${issuer}/.well-known/openid-configuration`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`OIDC discovery answered ${res.status} at ${issuer}`)
  const doc = (await res.json()) as Record<string, unknown>
  // the document must describe the issuer we asked for, or its endpoints are someone else's
  if (typeof doc.issuer !== 'string' || doc.issuer.replace(/\/+$/, '') !== issuer) {
    throw new Error(`OIDC discovery at ${issuer} names a different issuer (${String(doc.issuer)})`)
  }
  discovered = { issuer, at: Date.now(), doc }
  return doc
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/** Discovery, with each configured URL winning over what the document says. */
export async function ssoEndpoints(s: SsoSettings): Promise<SsoEndpoints> {
  const doc = s.issuer ? await discover(s.issuer) : {}
  const authUrl = s.authUrl || str(doc.authorization_endpoint)
  const tokenUrl = s.tokenUrl || str(doc.token_endpoint)
  if (!authUrl || !tokenUrl) throw new Error('OIDC provider has no authorization or token endpoint')
  return {
    issuer: s.issuer || null,
    authUrl,
    tokenUrl,
    userinfoUrl: s.userinfoUrl || str(doc.userinfo_endpoint),
    logoutUrl: s.logoutUrl || str(doc.end_session_endpoint),
    jwksUri: str(doc.jwks_uri),
  }
}

// ── the flow ─────────────────────────────────────────────────────────────────

export const ssoRedirectUri = (): string => `${config.PUBLIC_URL}/api/v1/auth/oidc/${SSO_PROVIDER}/callback`

export async function ssoAuthorizeUrl(
  s: SsoSettings,
  params: { state: string; nonce: string; codeChallenge: string },
): Promise<string> {
  const endpoints = await ssoEndpoints(s)
  const url = new URL(endpoints.authUrl)
  url.searchParams.set('client_id', s.clientId)
  url.searchParams.set('redirect_uri', ssoRedirectUri())
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', s.scopes)
  url.searchParams.set('state', params.state)
  url.searchParams.set('nonce', params.nonce)
  url.searchParams.set('code_challenge', params.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

let jwks: { uri: string; set: ReturnType<typeof createRemoteJWKSet> } | null = null

async function verifyIdToken(idToken: string, s: SsoSettings, endpoints: SsoEndpoints): Promise<JWTPayload> {
  if (endpoints.jwksUri) {
    if (!jwks || jwks.uri !== endpoints.jwksUri) {
      jwks = { uri: endpoints.jwksUri, set: createRemoteJWKSet(new URL(endpoints.jwksUri)) }
    }
    const { payload } = await jwtVerify(idToken, jwks.set, {
      issuer: endpoints.issuer ?? undefined,
      audience: s.clientId,
      clockTolerance: 30,
    })
    return payload
  }
  // No issuer, so no key set to verify against. The token still came straight from
  // the token endpoint over a connection we opened with the client secret, which is
  // the case OIDC Core §3.1.3.7 allows to stand in for the signature.
  const payload = decodeJwt(idToken)
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!audience.includes(s.clientId)) throw new Error('ID token was issued to another client')
  if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now() - 30_000) {
    throw new Error('ID token has expired')
  }
  return payload
}

export interface SsoIdentity {
  profile: { id: string; email: string; name: string; avatarUrl?: string }
  emailVerified: boolean
  /** Null = no provider role matched and there is no default: refuse the sign-in. */
  role: SsoRole | null
  idToken: string
}

const truthy = (v: unknown): boolean => v === true || v === 'true'

/** Exchanges the code and reads who signed in. Throws on anything it cannot verify. */
export async function ssoExchange(
  s: SsoSettings,
  params: { code: string; codeVerifier: string; nonce: string },
): Promise<SsoIdentity> {
  const endpoints = await ssoEndpoints(s)
  const tokenRes = await breakerFetch(`oidc:${hostOf(endpoints.tokenUrl)}`, endpoints.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: s.clientId,
      client_secret: s.clientSecret,
      code: params.code,
      code_verifier: params.codeVerifier,
      redirect_uri: ssoRedirectUri(),
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!tokenRes.ok) throw new Error(`OIDC token exchange answered ${tokenRes.status}`)
  const tokens = (await tokenRes.json()) as { access_token?: string; id_token?: string }
  if (!tokens.id_token) throw new Error('OIDC token response carries no id_token — is the `openid` scope requested?')

  const idClaims = await verifyIdToken(tokens.id_token, s, endpoints)
  if (idClaims.nonce !== params.nonce) throw new Error('ID token nonce does not match this sign-in')
  if (typeof idClaims.sub !== 'string' || !idClaims.sub) throw new Error('ID token has no subject')

  let userinfo: Record<string, unknown> = {}
  if (endpoints.userinfoUrl && tokens.access_token) {
    const res = await fetch(endpoints.userinfoUrl, {
      headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (res.ok) {
      userinfo = (await res.json()) as Record<string, unknown>
      // a userinfo answer about somebody else must not be merged into this identity
      if (userinfo.sub !== idClaims.sub) throw new Error('OIDC userinfo describes a different subject')
    }
  }

  // read for the role claim only — never for identity, which the verified ID token decides
  let accessClaims: Record<string, unknown> = {}
  if (tokens.access_token) {
    try {
      accessClaims = decodeJwt(tokens.access_token)
    } catch {
      /* an opaque access token carries no claims */
    }
  }

  const merged: Record<string, unknown> = { ...idClaims, ...userinfo }
  const email = str(merged.email)
  if (!email) {
    throw ssoError('sso_no_email', 'The identity provider sent no email address for this account')
  }
  return {
    profile: {
      id: idClaims.sub,
      email,
      name: str(merged.name) ?? str(merged.preferred_username) ?? email,
      avatarUrl: str(merged.picture) ?? undefined,
    },
    emailVerified: truthy(idClaims.email_verified) || truthy(userinfo.email_verified),
    role: roleFromClaims([idClaims, userinfo, accessClaims], s),
    idToken: tokens.id_token,
  }
}

/**
 * Where the browser goes to end the PROVIDER's session after ours is destroyed.
 * Without it, signing out is undone by the next click on "Sign in": the provider
 * still knows the browser and sends it straight back. Null when SSO is off or the
 * provider publishes no end-session endpoint — the local sign-out still happened.
 */
export async function ssoLogoutUrl(idToken: string): Promise<string | null> {
  const s = ssoSettings()
  if (!s) return null
  try {
    const { logoutUrl } = await ssoEndpoints(s)
    if (!logoutUrl) return null
    const url = new URL(logoutUrl)
    url.searchParams.set('client_id', s.clientId)
    url.searchParams.set('id_token_hint', idToken)
    // `signedOut` stops an auto-login deployment from signing straight back in
    url.searchParams.set('post_logout_redirect_uri', `${webUrl()}/login?signedOut=1`)
    return url.toString()
  } catch {
    return null
  }
}
