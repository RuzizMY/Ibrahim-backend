import { CoreV1Api } from '@kubernetes/client-node'
import { and, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { deployTargets } from '../../db/schema/deployments.js'
import { errors } from '../../lib/errors.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { vault } from '../../lib/vault.js'
import { kubeClientFor } from '../deployments/drivers.js'
import type { DeployTargetRow } from '../deployments/service.js'
import type { TargetSecrets } from '../deployments/schemas.js'

/**
 * PLAN_6 A2 — the managed container registry.
 *
 * Magic Deploy does not work without one. `docker-push` only fires when the user
 * supplied `REGISTRY_USERNAME/PASSWORD/SERVER` as project secrets, and the k8s
 * driver patches an image the cluster must be able to *pull* — a beginner owns
 * neither, so the image never leaves the build host and the deploy fails.
 *
 * Two drivers:
 *   static — one account, per-workspace namespaces in the image name. Works
 *            against `distribution`/zot, which is what a self-hosted install has.
 *   harbor — the same, plus a per-workspace robot account minted through Harbor's
 *            API so one tenant's credentials cannot push into another's project.
 *
 * The tenant boundary in BOTH drivers is the namespace in the tag
 * (`<server>/ws-<workspaceId>/<app-slug>:<sha>`). That also fixes a live bug:
 * `projects.slug` is unique per workspace only, so today two tenants both naming
 * an app `api` collide on the tag `api:<sha>` on the shared docker daemon.
 *
 * NOT implemented here, deliberately: retention/GC and storage quota. A GC that
 * ignores deployment history silently breaks §22 rollback, so shipping none is
 * safer than shipping a wrong one. Tracked in PLAN_6_IMPLT §4 A2.
 */

export interface RegistryCredentials {
  server: string
  username: string
  password: string
}

/** No server configured → Magic Deploy must say so instead of building a dead image. */
export const registryConfigured = (): boolean => config.REGISTRY_SERVER.trim().length > 0

/** The tenant boundary. Lowercased because OCI repository names must be. */
export const namespaceFor = (workspaceId: string): string =>
  `${config.REGISTRY_NAMESPACE_PREFIX}${workspaceId}`.toLowerCase()

/** `<server>/ws-<workspaceId>/<slug>` — the tag is appended by the caller. */
export function imageBaseFor(workspaceId: string, slug: string): string {
  if (!registryConfigured()) throw errors.badRequest('registry_unconfigured', 'No container registry is configured')
  return `${config.REGISTRY_SERVER.replace(/\/+$/, '')}/${namespaceFor(workspaceId)}/${slug}`
}

export const imageRefFor = (workspaceId: string, slug: string, tag: string): string =>
  `${imageBaseFor(workspaceId, slug)}:${tag}`

/** Vault keys under the `workspace` owner — no new secret owner type needed. */
const REGISTRY_USERNAME_KEY = 'registry_username'
const REGISTRY_PASSWORD_KEY = 'registry_password'

// ---- harbor ---------------------------------------------------------------------------

const harborHeaders = (): Record<string, string> => ({
  authorization:
    'Basic ' + Buffer.from(`${config.REGISTRY_USERNAME}:${config.REGISTRY_PASSWORD}`).toString('base64'),
  'content-type': 'application/json',
})

async function harborCall(path: string, init: RequestInit = {}): Promise<Response> {
  const base = config.REGISTRY_HARBOR_API.replace(/\/+$/, '')
  return fetch(`${base}${path}`, {
    ...init,
    headers: { ...harborHeaders(), ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(config.CLOUD_PROVIDER_TIMEOUT_MS),
  })
}

/**
 * Idempotent: creates the workspace's Harbor project and a robot account scoped to
 * it, storing the secret in the vault. Re-running returns the stored secret rather
 * than minting a second robot — rotation is an explicit admin action, not a
 * side effect of deploying.
 */
async function ensureHarborRobot(workspaceId: string): Promise<RegistryCredentials> {
  const namespace = namespaceFor(workspaceId)
  // stored under the workspace owner — the vault's slot for platform-level keys
  const stored = await vault.get('workspace', workspaceId, REGISTRY_PASSWORD_KEY).catch(() => null)
  const storedUser = await vault.get('workspace', workspaceId, REGISTRY_USERNAME_KEY).catch(() => null)
  if (stored && storedUser) return { server: config.REGISTRY_SERVER, username: storedUser, password: stored }

  const project = await harborCall('/projects', {
    method: 'POST',
    body: JSON.stringify({ project_name: namespace, public: false }),
  })
  // 409 = already there, which is the normal path after the first deploy
  if (!project.ok && project.status !== 409) {
    throw errors.internal(`registry project create failed (${project.status})`)
  }

  const robot = await harborCall('/robots', {
    method: 'POST',
    body: JSON.stringify({
      name: namespace,
      level: 'project',
      duration: -1,
      permissions: [
        {
          kind: 'project',
          namespace,
          access: [
            { resource: 'repository', action: 'push' },
            { resource: 'repository', action: 'pull' },
          ],
        },
      ],
    }),
  })
  if (!robot.ok) throw errors.internal(`registry robot create failed (${robot.status})`)
  const body = (await robot.json()) as { name?: string; secret?: string }
  if (!body.name || !body.secret) throw errors.internal('registry robot response missing credentials')

  await vault.put(workspaceId, 'workspace', workspaceId, REGISTRY_USERNAME_KEY, body.name)
  await vault.put(workspaceId, 'workspace', workspaceId, REGISTRY_PASSWORD_KEY, body.secret)
  return { server: config.REGISTRY_SERVER, username: body.name, password: body.secret }
}

// ---- the workspace's own registry (KUBERNETES.md §28 CS4) ---------------------------------

/**
 * `REGISTRY_*` was one registry for every workspace, set by whoever can restart
 * the API. A workspace can now name its own from `/settings`; the env values stay
 * as the deployment-wide default. Resolution everywhere: workspace → env → none.
 *
 * One vault entry holds the whole thing as JSON. It sits under the `workspace`
 * owner beside the Harbor robot keys — no new owner type and no table.
 */
const OWN_REGISTRY_KEY = 'container_registry'

export interface WorkspaceRegistry {
  server: string
  /** repository path under the server — an org, a user, a project. May be blank. */
  pathPrefix: string
  username: string
}

interface StoredRegistry extends WorkspaceRegistry {
  password: string
}

const SERVER_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/
const PATH_RE = /^[a-z0-9]+([._-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*$/

/**
 * Host[:port], lowercased, scheme and path stripped. ECR is refused BY NAME: its
 * password is a 12-hour token, so storing one works until tomorrow and then
 * fails every deploy at the push. It needs a refresher driven by the AWS cloud
 * account, which does not exist yet — a registry that quietly expires is worse
 * than one we say we cannot hold.
 */
export function normalizeRegistryServer(raw: string): string {
  const server = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  if (!server || !SERVER_RE.test(server)) {
    throw errors.badRequest('registry_server_invalid', 'Registry server must be a host name, e.g. ghcr.io or registry.example.com:5000')
  }
  if (/\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/.test(server) || server === 'public.ecr.aws') {
    throw errors.badRequest(
      'registry_ecr_unsupported',
      'Amazon ECR is not supported yet: its password is a token that expires after 12 hours, so deploys would start failing tomorrow. Use GHCR, Docker Hub, GitLab, Harbor or a self-hosted registry.',
    )
  }
  return server
}

export function normalizeRegistryPath(raw: string): string {
  const path = raw.trim().toLowerCase().replace(/^\/+|\/+$/g, '')
  if (path && !PATH_RE.test(path)) {
    throw errors.badRequest('registry_path_invalid', 'Image path prefix must be lowercase repository path segments, e.g. my-org or team/apps')
  }
  return path
}

async function loadStoredRegistry(workspaceId: string): Promise<StoredRegistry | null> {
  const raw = await vault.get('workspace', workspaceId, OWN_REGISTRY_KEY).catch(() => null)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<StoredRegistry>
    if (typeof parsed.server !== 'string' || !parsed.server) return null
    return {
      server: parsed.server,
      pathPrefix: typeof parsed.pathPrefix === 'string' ? parsed.pathPrefix : '',
      username: typeof parsed.username === 'string' ? parsed.username : '',
      password: typeof parsed.password === 'string' ? parsed.password : '',
    }
  } catch {
    return null
  }
}

/** What `/settings` shows. The password is never part of it. */
export interface RegistryView {
  source: 'workspace' | 'env' | 'none'
  server: string
  pathPrefix: string
  username: string
  hasPassword: boolean
  /** what an app called `my-app` would be pushed as */
  imageExample: string
}

export async function registryView(workspaceId: string): Promise<RegistryView> {
  const own = await loadStoredRegistry(workspaceId)
  if (own) {
    return {
      source: 'workspace',
      server: own.server,
      pathPrefix: own.pathPrefix,
      username: own.username,
      hasPassword: own.password.length > 0,
      imageExample: `${ownImageBase(own, 'my-app')}:<commit>`,
    }
  }
  if (registryConfigured()) {
    return {
      source: 'env',
      server: config.REGISTRY_SERVER,
      pathPrefix: namespaceFor(workspaceId),
      username: config.REGISTRY_DRIVER === 'harbor' ? '' : config.REGISTRY_USERNAME,
      hasPassword: config.REGISTRY_PASSWORD.length > 0,
      imageExample: `${imageBaseFor(workspaceId, 'my-app')}:<commit>`,
    }
  }
  return { source: 'none', server: '', pathPrefix: '', username: '', hasPassword: false, imageExample: '' }
}

/**
 * No `ws-<id>` namespace here: that prefix is a tenant boundary inside a SHARED
 * registry and means nothing in one the workspace owns.
 */
const ownImageBase = (reg: WorkspaceRegistry, slug: string): string =>
  [reg.server, reg.pathPrefix, slug].filter(Boolean).join('/')

export interface SaveRegistryInput {
  server: string
  pathPrefix?: string
  username?: string
  /** omitted or blank on an edit = keep the stored one */
  password?: string
}

export async function saveWorkspaceRegistry(workspaceId: string, input: SaveRegistryInput): Promise<StoredRegistry> {
  const server = normalizeRegistryServer(input.server)
  const pathPrefix = normalizeRegistryPath(input.pathPrefix ?? '')
  const existing = await loadStoredRegistry(workspaceId)
  // a kept password only makes sense against the server it was typed for
  const password = input.password || (existing && existing.server === server ? existing.password : '')
  const stored: StoredRegistry = { server, pathPrefix, username: (input.username ?? '').trim(), password }
  await vault.put(workspaceId, 'workspace', workspaceId, OWN_REGISTRY_KEY, JSON.stringify(stored))
  return stored
}

export async function removeWorkspaceRegistry(workspaceId: string): Promise<void> {
  await vault.remove('workspace', workspaceId, OWN_REGISTRY_KEY)
}

/** workspace → env → none. The answer to "can this workspace ship an image". */
export async function registryConfiguredFor(workspaceId: string): Promise<boolean> {
  return (await loadStoredRegistry(workspaceId)) !== null || registryConfigured()
}

/** `imageBaseFor`, per workspace. Throws `registry_unconfigured` when neither source answers. */
export async function imageBaseForWorkspace(workspaceId: string, slug: string): Promise<string> {
  const own = await loadStoredRegistry(workspaceId)
  return own ? ownImageBase(own, slug) : imageBaseFor(workspaceId, slug)
}

// ---- registry auth ping -------------------------------------------------------------------

/** Docker Hub's API host is not the name images are pulled by. */
const apiHostFor = (server: string): string =>
  server === 'docker.io' || server === 'index.docker.io' ? 'registry-1.docker.io' : server

const basic = (creds: RegistryCredentials): string =>
  'Basic ' + Buffer.from(`${creds.username}:${creds.password}`).toString('base64')

function parseChallenge(header: string): { realm: string; service: string } | null {
  if (!/^bearer /i.test(header)) return null
  const param = (name: string) => new RegExp(`${name}="([^"]*)"`, 'i').exec(header)?.[1] ?? ''
  const realm = param('realm')
  return realm ? { realm, service: param('service') } : null
}

export interface RegistryTestResult {
  ok: boolean
  message: string
}

/**
 * `GET /v2/` — the registry API's own "are you allowed in". Most hosted
 * registries answer 401 with a Bearer challenge and expect the credentials at
 * the token realm instead, so a 401 alone proves nothing about the password.
 * Goes through `guardedFetch`: a private registry host needs a Server Egress entry.
 */
export async function testRegistry(workspaceId: string, creds: RegistryCredentials): Promise<RegistryTestResult> {
  const host = apiHostFor(creds.server)
  const headers: Record<string, string> = creds.username || creds.password ? { authorization: basic(creds) } : {}
  let res: Response
  try {
    res = await guardedFetch(workspaceId, new URL(`https://${host}/v2/`), { headers, timeoutMs: 10_000 })
  } catch (err) {
    return { ok: false, message: `Could not reach ${host}: ${(err as Error).message}` }
  }
  await res.body?.cancel().catch(() => undefined)
  if (res.ok) return { ok: true, message: `${creds.server} accepted the credentials` }
  if (res.status !== 401) return { ok: false, message: `${creds.server} answered ${res.status} to /v2/ — is this a container registry?` }

  const challenge = parseChallenge(res.headers.get('www-authenticate') ?? '')
  if (!challenge) return { ok: false, message: `${creds.server} rejected the username or password` }
  if (!creds.username && !creds.password) {
    return { ok: false, message: `${creds.server} needs a username and password` }
  }
  try {
    const realm = new URL(challenge.realm)
    if (challenge.service) realm.searchParams.set('service', challenge.service)
    const token = await guardedFetch(workspaceId, realm, { headers: { authorization: basic(creds) }, timeoutMs: 10_000 })
    await token.body?.cancel().catch(() => undefined)
    return token.ok
      ? { ok: true, message: `${creds.server} accepted the credentials` }
      : { ok: false, message: `${creds.server} rejected the username or password (${token.status})` }
  } catch (err) {
    return { ok: false, message: `Could not reach the registry's token service: ${(err as Error).message}` }
  }
}

// ---- credentials ------------------------------------------------------------------------

/**
 * Credentials for one workspace. Null when no registry is configured, so callers
 * degrade to BYO rather than pushing with an empty password.
 */
export async function credentialsFor(workspaceId: string): Promise<RegistryCredentials | null> {
  const own = await loadStoredRegistry(workspaceId)
  if (own) return { server: own.server, username: own.username, password: own.password }
  if (!registryConfigured()) return null
  if (config.REGISTRY_DRIVER === 'harbor') {
    return ensureHarborRobot(workspaceId).catch(() => null)
  }
  if (!config.REGISTRY_USERNAME && !config.REGISTRY_PASSWORD) {
    // an unauthenticated local registry is a legitimate self-hosted setup
    return { server: config.REGISTRY_SERVER, username: '', password: '' }
  }
  return { server: config.REGISTRY_SERVER, username: config.REGISTRY_USERNAME, password: config.REGISTRY_PASSWORD }
}

/**
 * Injected UNDER the user's own secrets in the pipeline runner, so a BYO
 * `REGISTRY_*` project secret still wins on key clash — exactly as today.
 */
export async function runSecretsFor(workspaceId: string): Promise<Record<string, string>> {
  const creds = await credentialsFor(workspaceId)
  if (!creds) return {}
  return {
    REGISTRY_SERVER: creds.server,
    REGISTRY_USERNAME: creds.username,
    REGISTRY_PASSWORD: creds.password,
  }
}

// ---- kubernetes pull secret --------------------------------------------------------------

export const PULL_SECRET_NAME = 'ibrahim-registry'

/** `.dockerconfigjson`. Docker Hub is looked up under its legacy index URL as well as its name. */
export function dockerConfigJson(creds: RegistryCredentials): string {
  const auth = Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
  const entry = { username: creds.username, password: creds.password, auth }
  const keys =
    creds.server === 'docker.io' || creds.server === 'index.docker.io'
      ? ['https://index.docker.io/v1/', 'docker.io']
      : [creds.server]
  return JSON.stringify({ auths: Object.fromEntries(keys.map((k) => [k, entry])) })
}

/**
 * Without this every deploy needs a hand-made k8s secret. Created (or updated) in
 * the target namespace at provision time and named the same everywhere, so the
 * generated `deployConfig` can reference it by name.
 */
export async function ensurePullSecret(
  target: DeployTargetRow,
  namespace: string,
  creds: RegistryCredentials,
): Promise<void> {
  const secrets = (await vault.getAll('deployment', target.id)) as TargetSecrets
  const core = kubeClientFor(target, secrets).makeApiClient(CoreV1Api)
  const dockerconfig = Buffer.from(dockerConfigJson(creds)).toString('base64')
  const body = {
    metadata: { name: PULL_SECRET_NAME, namespace },
    type: 'kubernetes.io/dockerconfigjson',
    data: { '.dockerconfigjson': dockerconfig },
  }
  try {
    await core.createNamespacedSecret({ namespace, body })
  } catch {
    // already there — replace so a rotated robot account takes effect
    await core.replaceNamespacedSecret({ name: PULL_SECRET_NAME, namespace, body })
  }
}

export interface PullSecretRefresh {
  targetId: string
  target: string
  namespaces: string[]
  error: string | null
}

/**
 * After the registry changes, every pull secret made with the old credential is
 * a deploy that fails at image pull. Rewrite them: each Kubernetes target's own
 * namespace, plus any namespace that already holds one. Best-effort per target —
 * one unreachable cluster must not stop the others from being fixed.
 */
export async function refreshPullSecrets(workspaceId: string): Promise<PullSecretRefresh[]> {
  const creds = await credentialsFor(workspaceId)
  if (!creds) return []
  const targets = await db
    .select()
    .from(deployTargets)
    .where(and(eq(deployTargets.workspaceId, workspaceId), eq(deployTargets.type, 'kubernetes')))
  const out: PullSecretRefresh[] = []
  for (const target of targets) {
    const cfg = (target.config as Record<string, unknown> | null) ?? {}
    const own = typeof cfg.namespace === 'string' && cfg.namespace ? cfg.namespace : 'default'
    const namespaces = new Set<string>()
    let error: string | null = null
    try {
      const secrets = (await vault.getAll('deployment', target.id)) as TargetSecrets
      const core = kubeClientFor(target, secrets).makeApiClient(CoreV1Api)
      const existing = await core
        .listSecretForAllNamespaces({ fieldSelector: `metadata.name=${PULL_SECRET_NAME}` })
        .catch(() => null)
      for (const item of existing?.items ?? []) if (item.metadata?.namespace) namespaces.add(item.metadata.namespace)
      // the target's own namespace only when it exists: creating a secret in a
      // namespace nobody made yet is the setup checklist's job, with a preview
      const hasOwn = await core.readNamespace({ name: own }).then(() => true).catch(() => false)
      if (hasOwn) namespaces.add(own)
      for (const namespace of namespaces) await ensurePullSecret(target, namespace, creds)
    } catch (err) {
      error = (err as { body?: { message?: string } }).body?.message ?? (err as Error).message
    }
    out.push({ targetId: target.id, target: target.name, namespaces: [...namespaces].sort(), error })
  }
  return out
}
