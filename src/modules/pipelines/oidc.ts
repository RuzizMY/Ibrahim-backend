import { createHash, generateKeyPairSync } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { exportJWK, importPKCS8, importSPKI, SignJWT, type JWK } from 'jose'
import { v7 as newId } from 'uuid'
import { config } from '../../config.js'
import { vault } from '../../lib/vault.js'

/**
 * docs/CI_GAPS.md G11 — OIDC to cloud, no stored keys.
 *
 * A job that says `oidc:` gets a short-lived JWT signed by this deployment:
 *
 *   iss  <PUBLIC_URL>/oidc
 *   sub  repo:acme/web:environment:production     (a run that deploys somewhere)
 *        repo:acme/web:ref:refs/heads/main        (a push)
 *        repo:acme/web:ref:refs/tags/v1.2.0       (a tag)
 *        repo:acme/web:pull_request               (a pull request — never a fork's)
 *   aud  sts.amazonaws.com unless the job names its own
 *
 * GitHub Actions' subject shapes on purpose: a trust policy someone already
 * wrote for `token.actions.githubusercontent.com` changes its issuer and its
 * repository name, not its structure. The other claims (`ref`, `sha`,
 * `environment`, `workspace_id`, `project_id`, `run_id`, `job_id`…) are there
 * for policies that need to condition on more.
 *
 * The key is RS256 — the one algorithm every cloud's STS accepts — and lives in
 * the vault under the platform owner, created on first use. The JWKS lists every
 * key the vault holds, newest first, so a token signed before a rotation still
 * verifies until it expires.
 */

const NIL_ID = '00000000-0000-0000-0000-000000000000'
const VAULT_KEY = 'pipeline_oidc_signing_keys'
const ALG = 'RS256'

interface StoredKey {
  kid: string
  privateKey: string
  publicKey: string
  createdAt: string
}

let cache: { keys: StoredKey[]; at: number } | null = null

export const oidcIssuer = (): string => `${config.PUBLIC_URL.replace(/\/+$/, '')}/oidc`

async function signingKeys(): Promise<StoredKey[]> {
  if (cache && Date.now() - cache.at < 60_000) return cache.keys
  const existing = await vault.get('platform', NIL_ID, VAULT_KEY)
  if (existing) {
    cache = { keys: JSON.parse(existing) as StoredKey[], at: Date.now() }
    return cache.keys
  }
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const key: StoredKey = {
    // a thumbprint, so the kid says which key without saying anything else
    kid: createHash('sha256').update(publicKey).digest('base64url').slice(0, 16),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
    createdAt: new Date().toISOString(),
  }
  await vault.put(NIL_ID, 'platform', NIL_ID, VAULT_KEY, JSON.stringify([key]))
  // re-read: two processes creating it at once must still agree on one key
  const settled = await vault.get('platform', NIL_ID, VAULT_KEY)
  cache = { keys: settled ? (JSON.parse(settled) as StoredKey[]) : [key], at: Date.now() }
  return cache.keys
}

export async function jwks(): Promise<{ keys: JWK[] }> {
  const keys = await signingKeys()
  return {
    keys: await Promise.all(
      keys.map(async (k) => ({ ...(await exportJWK(await importSPKI(k.publicKey, ALG))), kid: k.kid, alg: ALG, use: 'sig' })),
    ),
  }
}

export const discoveryDocument = () => ({
  issuer: oidcIssuer(),
  jwks_uri: `${oidcIssuer()}/jwks`,
  response_types_supported: ['id_token'],
  subject_types_supported: ['public'],
  id_token_signing_alg_values_supported: [ALG],
  claims_supported: [
    'sub', 'aud', 'exp', 'iat', 'iss', 'jti', 'nbf',
    'repository', 'repository_owner', 'ref', 'ref_type', 'sha', 'environment', 'event_name',
    'workspace_id', 'project_id', 'run_id', 'run_number', 'job_id',
  ],
  scopes_supported: ['openid'],
})

export interface OidcSubjectInput {
  repo: string
  /** branch, or the tag on a tag build */
  ref: string | null
  trigger: string
  environment: string | null
}

/** GitHub's subject shapes — see the module comment. */
export function oidcSubject(input: OidcSubjectInput): string {
  const base = `repo:${input.repo}`
  if (input.trigger === 'pr') return `${base}:pull_request`
  if (input.environment) return `${base}:environment:${input.environment}`
  if (input.trigger === 'tag') return `${base}:ref:refs/tags/${input.ref ?? ''}`
  return `${base}:ref:refs/heads/${input.ref ?? ''}`
}

export interface OidcClaimsInput extends OidcSubjectInput {
  audience: string[]
  sha: string
  workspaceId: string
  projectId: string
  runId: string
  runNumber: number
  jobId: string
  /** seconds; clamped to the configured lifetime */
  ttlSeconds?: number
}

export function oidcClaims(input: OidcClaimsInput) {
  return {
    sub: oidcSubject(input),
    aud: input.audience.length === 1 ? input.audience[0]! : input.audience,
    repository: input.repo,
    repository_owner: input.repo.split('/')[0] ?? '',
    ref: input.ref ? (input.trigger === 'tag' ? `refs/tags/${input.ref}` : `refs/heads/${input.ref}`) : '',
    ref_type: input.trigger === 'tag' ? 'tag' : 'branch',
    sha: input.sha,
    environment: input.environment ?? '',
    event_name: input.trigger === 'pr' ? 'pull_request' : input.trigger,
    workspace_id: input.workspaceId,
    project_id: input.projectId,
    run_id: input.runId,
    run_number: String(input.runNumber),
    job_id: input.jobId,
  }
}

/** Mint one token. The caller decides WHETHER a job may have one (`oidcRefusal`). */
export async function mintOidcToken(input: OidcClaimsInput): Promise<{ token: string; claims: ReturnType<typeof oidcClaims>; expiresAt: string }> {
  const [key] = await signingKeys()
  const claims = oidcClaims(input)
  const ttl = Math.min(input.ttlSeconds ?? config.PIPELINE_OIDC_TTL_SECONDS, config.PIPELINE_OIDC_TTL_SECONDS)
  const now = Math.floor(Date.now() / 1000)
  const token = await new SignJWT(claims as Record<string, unknown>)
    .setProtectedHeader({ alg: ALG, kid: key!.kid, typ: 'JWT' })
    .setIssuer(oidcIssuer())
    .setIssuedAt(now)
    // a few seconds of clock skew between us and the cloud, not more
    .setNotBefore(now - 5)
    .setExpirationTime(now + ttl)
    .setJti(newId())
    .sign(await importPKCS8(key!.privateKey, ALG))
  return { token, claims, expiresAt: new Date((now + ttl) * 1000).toISOString() }
}

/** Why a run may not have a token, or null. Pure. */
export function oidcRefusal(run: { trigger: string; commit: { fork?: boolean } | null }): string | null {
  if (!config.PIPELINE_OIDC_ENABLED) return 'OIDC tokens are turned off on this deployment (PIPELINE_OIDC_ENABLED)'
  // the same rule as a debug shell: a fork's code must never hold this workspace's cloud identity
  if (run.trigger === 'pr' && run.commit?.fork !== false) {
    return run.commit?.fork
      ? 'a pull request from a fork never gets an OIDC token'
      : 'this pull request may come from a fork (the webhook did not say), so it gets no OIDC token'
  }
  return null
}

/** Root-mounted: a cloud fetches these without a session. */
export async function oidcRoutes(app: FastifyInstance): Promise<void> {
  const cacheHeaders = { 'cache-control': 'public, max-age=300' }
  app.get('/oidc/.well-known/openid-configuration', async (_req, reply) => reply.headers(cacheHeaders).send(discoveryDocument()))
  app.get('/oidc/jwks', async (_req, reply) => reply.headers(cacheHeaders).send(await jwks()))
}
