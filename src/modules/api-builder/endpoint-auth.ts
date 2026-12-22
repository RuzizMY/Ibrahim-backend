import { createLocalJWKSet, importSPKI, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose'
import { errors } from '../../lib/errors.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { vault } from '../../lib/vault.js'
import type { EndpointAuth } from './schemas.js'
import type { DeployedEndpointRow } from './service.js'

/**
 * §15.2 endpoint auth — none | jwt (HS256/RS256/ES256, issuer/audience checks,
 * secret or JWKS via secretRef) | keycloak (issuer discovery via realm URL,
 * requiredRole check). All verification failures collapse to 401.
 */

export const VAULT_AUTH_KEY = 'jwt'

const JWKS_TTL_MS = 5 * 60_000
const jwksCache = new Map<string, { jwks: JWTVerifyGetKey; expiresAt: number }>()

/** JWKS fetched through the SSRF guard (§22.4) and cached per endpoint version. */
async function remoteJwks(workspaceId: string, cacheKey: string, url: string): Promise<JWTVerifyGetKey> {
  const cached = jwksCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.jwks
  const res = await guardedFetch(workspaceId, new URL(url), { timeoutMs: 10_000 })
  if (!res.ok) throw errors.unauthorized(`JWKS fetch failed (${res.status})`)
  const body = (await res.json()) as { keys?: unknown[] }
  if (!Array.isArray(body.keys)) throw errors.unauthorized('JWKS response has no keys')
  const jwks = createLocalJWKSet(body as Parameters<typeof createLocalJWKSet>[0])
  jwksCache.set(cacheKey, { jwks, expiresAt: Date.now() + JWKS_TTL_MS })
  return jwks
}

function bearerFrom(header: string | undefined): string {
  if (!header?.startsWith('Bearer ')) throw errors.unauthorized('Bearer token required')
  return header.slice('Bearer '.length)
}

const unauthorized = (err: unknown): never => {
  if (err instanceof Error && err.name === 'AppError') throw err
  const msg = err instanceof Error ? err.message : 'Token verification failed'
  throw errors.unauthorized(msg)
}

async function verifyJwt(
  endpoint: DeployedEndpointRow,
  auth: Extract<EndpointAuth, { mode: 'jwt' }>,
  token: string,
): Promise<JWTPayload> {
  const options = {
    algorithms: [auth.algorithm],
    ...(auth.issuer ? { issuer: auth.issuer } : {}),
    ...(auth.audience ? { audience: auth.audience } : {}),
  }
  try {
    if (auth.jwksUrl) {
      const jwks = await remoteJwks(endpoint.workspaceId, `${endpoint.id}:${endpoint.updatedAt}`, auth.jwksUrl)
      const { payload } = await jwtVerify(token, jwks, options)
      return payload
    }
    const secret = auth.secretRef ? await vault.get('endpoint', endpoint.id, auth.secretRef) : null
    if (!secret) throw errors.unauthorized('Endpoint auth secret is not configured')
    let key: Uint8Array | Awaited<ReturnType<typeof importSPKI>>
    if (auth.algorithm === 'HS256') {
      key = new TextEncoder().encode(secret)
    } else {
      key = await importSPKI(secret, auth.algorithm)
    }
    const { payload } = await jwtVerify(token, key, options)
    return payload
  } catch (err) {
    return unauthorized(err)
  }
}

interface KeycloakClaims extends JWTPayload {
  realm_access?: { roles?: string[] }
  resource_access?: Record<string, { roles?: string[] }>
  azp?: string
}

async function verifyKeycloak(
  endpoint: DeployedEndpointRow,
  auth: Extract<EndpointAuth, { mode: 'keycloak' }>,
  token: string,
): Promise<JWTPayload> {
  const base = auth.url.replace(/\/+$/, '')
  const issuer = `${base}/realms/${auth.realm}`
  const jwksUrl = `${issuer}/protocol/openid-connect/certs`
  let payload: KeycloakClaims
  try {
    const jwks = await remoteJwks(endpoint.workspaceId, `${endpoint.id}:${endpoint.updatedAt}`, jwksUrl)
    const result = await jwtVerify(token, jwks, { issuer })
    payload = result.payload as KeycloakClaims
  } catch (err) {
    return unauthorized(err)
  }
  if (auth.requiredRole) {
    const realmRoles = payload.realm_access?.roles ?? []
    const clientRoles = payload.resource_access?.[auth.clientId]?.roles ?? []
    if (!realmRoles.includes(auth.requiredRole) && !clientRoles.includes(auth.requiredRole)) {
      throw errors.forbidden(`Token is missing required role "${auth.requiredRole}"`)
    }
  }
  return payload
}

/** Returns the verified token payload (null for mode "none") — throws 401/403 otherwise. */
export async function verifyEndpointAuth(
  endpoint: DeployedEndpointRow,
  authorization: string | undefined,
): Promise<JWTPayload | null> {
  const auth = endpoint.auth as EndpointAuth
  if (auth.mode === 'none') return null
  const token = bearerFrom(authorization)
  if (auth.mode === 'jwt') return verifyJwt(endpoint, auth, token)
  return verifyKeycloak(endpoint, auth, token)
}
