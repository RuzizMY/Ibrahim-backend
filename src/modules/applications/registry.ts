import { CoreV1Api } from '@kubernetes/client-node'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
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

// ---- credentials ------------------------------------------------------------------------

/**
 * Credentials for one workspace. Null when no registry is configured, so callers
 * degrade to BYO rather than pushing with an empty password.
 */
export async function credentialsFor(workspaceId: string): Promise<RegistryCredentials | null> {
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
  const auth = Buffer.from(`${creds.username}:${creds.password}`).toString('base64')
  const dockerconfig = Buffer.from(
    JSON.stringify({ auths: { [creds.server]: { username: creds.username, password: creds.password, auth } } }),
  ).toString('base64')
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
