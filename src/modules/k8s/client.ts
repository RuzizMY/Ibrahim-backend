import {
  ApiextensionsV1Api,
  AppsV1Api,
  AutoscalingV2Api,
  BatchV1Api,
  CoreV1Api,
  CustomObjectsApi,
  KubeConfig,
  Log,
  Metrics,
  NetworkingV1Api,
  PolicyV1Api,
  StorageV1Api,
  VersionApi,
} from '@kubernetes/client-node'
import { config } from '../../config.js'
import type { k8sClusters } from '../../db/schema/k8s.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { resolveAwsCreds } from '../cloud-accounts/aws-deep.js'
import { eksK8sToken } from '../cloud-accounts/aws-sigv4.js'
import { loadAccount, loadAccountSecrets } from '../cloud-accounts/service.js'
import type { ClusterConnection } from './schemas.js'

export type ClusterRow = typeof k8sClusters.$inferSelect

/**
 * PLAN_5 K0 — KubeConfig resolution.
 *
 * `infra/k8s.ts` builds its client from a deploy target and stays exactly as it
 * is. The ~15 lines of overlap between that file and this one are deliberate:
 * the cluster module must be able to change how it authenticates (cloud-derived
 * tokens, and later JIT-scoped credentials) without any chance of moving the
 * ground under the deploy driver.
 *
 * Every mode ends at the same place — a `KubeConfig` — and the cache is keyed by
 * cluster id plus a fingerprint of the connection, so editing a cluster drops the
 * stale entry rather than serving a client pointed at the old cluster.
 */

interface CacheEntry {
  kc: KubeConfig
  fingerprint: string
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()

const fingerprintOf = (cluster: ClusterRow): string => `${cluster.updatedAt}:${JSON.stringify(cluster.connection)}`

/** Drop a cluster's cached client — call after any write that could change how it is reached. */
export function invalidateClusterClient(clusterId: string): void {
  cache.delete(clusterId)
}

export function clearClusterClientCache(): void {
  cache.clear()
}

function fromKubeconfigString(raw: string, context?: string): KubeConfig {
  const kc = new KubeConfig()
  try {
    kc.loadFromString(raw)
  } catch (err) {
    throw errors.badRequest('invalid_kubeconfig', `kubeconfig could not be parsed: ${(err as Error).message}`)
  }
  if (context) {
    if (!kc.getContextObject(context)) {
      throw errors.badRequest('unknown_context', `kubeconfig has no context named "${context}"`)
    }
    kc.setCurrentContext(context)
  }
  if (!kc.getCurrentCluster()) {
    throw errors.badRequest('invalid_kubeconfig', 'kubeconfig has no usable current context')
  }
  return kc
}

/** Parse the addressing blob back into its union — a row written before a schema change fails loudly here. */
export function connectionOf(cluster: ClusterRow): ClusterConnection {
  const conn = cluster.connection as Partial<ClusterConnection> | null
  if (!conn?.mode) throw errors.badRequest('cluster_not_connected', 'cluster has no connection configured')
  return conn as ClusterConnection
}

async function doKubeconfig(cloudAccountId: string, doClusterId: string): Promise<string> {
  const secrets = await loadAccountSecrets(cloudAccountId)
  const token = secrets.token
  if (!token) throw errors.badRequest('cloud_credentials_missing', 'DigitalOcean account has no API token in the vault')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), config.CLOUD_PROVIDER_TIMEOUT_MS)
  try {
    const res = await fetch(`https://api.digitalocean.com/v2/kubernetes/clusters/${doClusterId}/kubeconfig`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/yaml' },
      signal: ctrl.signal,
    })
    if (!res.ok) {
      throw errors.badRequest('doks_kubeconfig_failed', `DigitalOcean returned ${res.status} for the cluster kubeconfig`)
    }
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

async function eksKubeConfig(
  workspaceId: string,
  conn: Extract<ClusterConnection, { mode: 'cloud_eks' }>,
): Promise<KubeConfig> {
  // loadAccount enforces workspace ownership — the connection blob names an
  // account id, and an id in a jsonb column is not by itself an authorization
  const account = await loadAccount(workspaceId, conn.cloudAccountId)
  const secrets = await loadAccountSecrets(conn.cloudAccountId)
  const creds = await resolveAwsCreds(account.config as Record<string, string>, secrets, conn.region)
  // aws-iam-authenticator's token: a presigned STS URL. EKS accepts one signed
  // within the last 15 minutes, so the cache TTL below stays comfortably inside it.
  const token = eksK8sToken(creds, conn.region, conn.clusterName, 900)
  const kc = new KubeConfig()
  kc.loadFromOptions({
    clusters: [{ name: conn.clusterName, server: conn.server, caData: Buffer.from(conn.caData).toString('base64') }],
    users: [{ name: conn.clusterName, token }],
    contexts: [{ name: conn.clusterName, cluster: conn.clusterName, user: conn.clusterName }],
    currentContext: conn.clusterName,
  })
  return kc
}

/** TTL per mode: static kubeconfigs never expire on us, minted credentials do. */
function ttlMsFor(mode: ClusterConnection['mode']): number {
  switch (mode) {
    case 'cloud_eks':
      return 10 * 60_000
    case 'cloud_doks':
      return 30 * 60_000
    default:
      return config.K8S_CLIENT_CACHE_SECONDS * 1000
  }
}

export async function kubeConfigFor(cluster: ClusterRow): Promise<KubeConfig> {
  const fingerprint = fingerprintOf(cluster)
  const hit = cache.get(cluster.id)
  if (hit && hit.fingerprint === fingerprint && hit.expiresAt > Date.now()) return hit.kc

  const conn = connectionOf(cluster)
  let kc: KubeConfig
  switch (conn.mode) {
    case 'kubeconfig': {
      const raw = await vault.get('cluster', cluster.id, 'kubeconfig')
      if (!raw) throw errors.badRequest('kubeconfig_missing', 'no kubeconfig stored for this cluster')
      kc = fromKubeconfigString(raw, conn.context)
      break
    }
    case 'deploy_target': {
      // read the TARGET's secret — adoption links, it does not copy (K0 ground rule)
      const raw = await vault.get('deployment', conn.targetId, 'kubeconfig')
      if (!raw) {
        throw errors.badRequest(
          'kubeconfig_missing',
          'the adopted deploy target has no kubeconfig in the vault — re-save the target credentials',
        )
      }
      kc = fromKubeconfigString(raw, conn.context)
      break
    }
    case 'cloud_eks':
      kc = await eksKubeConfig(cluster.workspaceId, conn)
      break
    case 'cloud_doks': {
      await loadAccount(cluster.workspaceId, conn.cloudAccountId)
      kc = fromKubeconfigString(await doKubeconfig(conn.cloudAccountId, conn.clusterId))
      break
    }
  }

  cache.set(cluster.id, { kc, fingerprint, expiresAt: Date.now() + ttlMsFor(conn.mode) })
  return kc
}

/**
 * Every typed client a cluster read needs, built lazily off one KubeConfig. Held
 * per call rather than cached: the clients are thin wrappers, the expensive part
 * (auth resolution) is what the cache above already covers.
 */
export interface ClusterApis {
  kc: KubeConfig
  core: CoreV1Api
  apps: AppsV1Api
  batch: BatchV1Api
  networking: NetworkingV1Api
  storage: StorageV1Api
  autoscaling: AutoscalingV2Api
  policy: PolicyV1Api
  apiext: ApiextensionsV1Api
  custom: CustomObjectsApi
  version: VersionApi
  metrics: Metrics
  log: Log
}

export async function apisFor(cluster: ClusterRow): Promise<ClusterApis> {
  const kc = await kubeConfigFor(cluster)
  return {
    kc,
    core: kc.makeApiClient(CoreV1Api),
    apps: kc.makeApiClient(AppsV1Api),
    batch: kc.makeApiClient(BatchV1Api),
    networking: kc.makeApiClient(NetworkingV1Api),
    storage: kc.makeApiClient(StorageV1Api),
    autoscaling: kc.makeApiClient(AutoscalingV2Api),
    policy: kc.makeApiClient(PolicyV1Api),
    apiext: kc.makeApiClient(ApiextensionsV1Api),
    custom: kc.makeApiClient(CustomObjectsApi),
    version: kc.makeApiClient(VersionApi),
    metrics: new Metrics(kc),
    log: new Log(kc),
  }
}

/**
 * Turn a client-node failure into the shared error envelope. The API server's own
 * message is far more useful than "request failed", so it is kept verbatim; the
 * status code is mapped so a 403 from RBAC does not read as a 400 from us.
 */
export function wrapK8sError(err: unknown): never {
  const anyErr = err as { body?: { message?: string; code?: number }; code?: number; statusCode?: number; message?: string }
  const message = anyErr?.body?.message ?? anyErr?.message ?? 'kubernetes request failed'
  const status = anyErr?.body?.code ?? anyErr?.statusCode ?? anyErr?.code
  if (status === 404) throw errors.notFound('kubernetes resource')
  if (status === 401 || status === 403) throw errors.forbidden(`kubernetes denied the request: ${message}`)
  throw errors.badRequest('k8s_error', message)
}
