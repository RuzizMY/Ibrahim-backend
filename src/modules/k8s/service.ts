import { DescribeClusterCommand, EKSClient, ListClustersCommand } from '@aws-sdk/client-eks'
import { and, desc, eq, inArray, isNotNull, lt, sql, type SQL } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { deployTargets } from '../../db/schema/deployments.js'
import { k8sBlueprintClusters, k8sClusterHealth, k8sClusters } from '../../db/schema/k8s.js'
import { errors } from '../../lib/errors.js'
import { poolSamples, recordCapacity, type PoolSample } from './capacity.js'
import { vault } from '../../lib/vault.js'
import { resolveAwsCreds } from '../cloud-accounts/aws-deep.js'
import { loadAccount, loadAccountSecrets } from '../cloud-accounts/service.js'
import { apisFor, invalidateClusterClient, wrapK8sError, type ClusterRow } from './client.js'
import type {
  ClusterConnection,
  CreateClusterInput,
  K8sClusterStatus,
  K8sDistribution,
  PatchClusterInput,
} from './schemas.js'
import { dropClusterCache } from './watch.js'

export type { ClusterRow } from './client.js'
export type ClusterHealthRow = typeof k8sClusterHealth.$inferSelect

/**
 * PLAN_5 K0 — cluster registry.
 *
 * Three ways in, one entity out. Adoption is the important one: importing a
 * `deploy_targets` row must leave that row, its vault secret, and every deploy
 * that depends on it completely untouched, which is why adoption stores a
 * POINTER (`deployTargetId` + connection mode) instead of copying anything.
 */

// ---- loading / serialization --------------------------------------------------------

export async function loadCluster(workspaceId: string, id: string): Promise<ClusterRow> {
  const [row] = await db
    .select()
    .from(k8sClusters)
    .where(and(eq(k8sClusters.id, id), eq(k8sClusters.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('cluster', id)
  return row
}

/** Public shape. `connection` is echoed minus anything that could identify a credential path. */
export function serializeCluster(row: ClusterRow, health?: ClusterHealthRow | null): Record<string, unknown> {
  const conn = (row.connection ?? {}) as Partial<ClusterConnection>
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    provider: row.provider,
    region: row.region,
    distribution: row.distribution,
    version: row.version,
    status: row.status,
    connectionMode: conn.mode ?? null,
    context: 'context' in conn ? (conn.context ?? null) : null,
    deployTargetId: row.deployTargetId,
    cloudAccountId: row.cloudAccountId,
    cloudResourceId: row.cloudResourceId,
    labels: row.labels ?? {},
    lastSeenAt: row.lastSeenAt,
    lastError: row.lastError,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    health: health ? serializeHealth(health) : null,
  }
}

export function serializeHealth(row: ClusterHealthRow): Record<string, unknown> {
  return {
    id: row.id,
    clusterId: row.clusterId,
    status: row.status,
    version: row.version,
    nodeCount: row.nodeCount,
    nodeReady: row.nodeReady,
    nodeNotReady: row.nodeNotReady,
    namespaceCount: row.namespaceCount,
    podCount: row.podCount,
    podRunning: row.podRunning,
    podPending: row.podPending,
    podFailed: row.podFailed,
    nodeVersions: row.nodeVersions ?? [],
    capacity: row.capacity ?? {},
    apiLatencyMs: row.apiLatencyMs,
    error: row.error,
    checkedAt: row.checkedAt,
  }
}

export async function listClusters(
  workspaceId: string,
  filter: { status?: K8sClusterStatus; provider?: string; q?: string } = {},
  /** docs/TEAMS.md — the caller's owner filter and hidden clusters, from `listScope` */
  extra: SQL[] = [],
): Promise<Array<{ cluster: ClusterRow; health: ClusterHealthRow | null }>> {
  const where = [eq(k8sClusters.workspaceId, workspaceId), ...extra]
  if (filter.status) where.push(eq(k8sClusters.status, filter.status))
  if (filter.provider) where.push(eq(k8sClusters.provider, filter.provider))
  if (filter.q) where.push(sql`${k8sClusters.name} ilike ${'%' + filter.q + '%'}`)
  const rows = await db
    .select()
    .from(k8sClusters)
    .where(and(...where))
    .orderBy(desc(k8sClusters.createdAt))

  // one query for the newest snapshot of every cluster rather than N — the fleet
  // page is the hot path and it always wants health next to the cluster
  const health = await latestHealthFor(rows.map((r) => r.id))
  return rows.map((cluster) => ({ cluster, health: health.get(cluster.id) ?? null }))
}

export async function latestHealthFor(clusterIds: string[]): Promise<Map<string, ClusterHealthRow>> {
  if (clusterIds.length === 0) return new Map()
  // DISTINCT ON rides the (cluster_id, checked_at) index, so one query serves the
  // whole fleet page instead of one probe-history read per cluster
  const rows = await db
    .selectDistinctOn([k8sClusterHealth.clusterId])
    .from(k8sClusterHealth)
    .where(inArray(k8sClusterHealth.clusterId, clusterIds))
    .orderBy(k8sClusterHealth.clusterId, desc(k8sClusterHealth.checkedAt))
  return new Map(rows.map((r) => [r.clusterId, r]))
}

export async function healthHistory(clusterId: string, limit: number): Promise<ClusterHealthRow[]> {
  return db
    .select()
    .from(k8sClusterHealth)
    .where(eq(k8sClusterHealth.clusterId, clusterId))
    .orderBy(desc(k8sClusterHealth.checkedAt))
    .limit(limit)
}

// ---- discovery of importable clusters ------------------------------------------------

export interface AdoptableTarget {
  kind: 'deploy_target'
  id: string
  name: string
  namespace: string | null
  /** already imported — the UI shows it linked rather than offering a second import */
  clusterId: string | null
}

export interface AdoptableCloudCluster {
  kind: 'cloud'
  cloudAccountId: string
  provider: string
  /** EKS cluster name / DOKS uuid — what `connect.clusterRef` expects */
  ref: string
  name: string
  region: string
  version: string | null
  status: string
  clusterId: string | null
}

/**
 * Every `deploy_targets` row of type kubernetes, annotated with whether a cluster
 * already points at it. Nothing here mutates the target — this is a menu.
 */
export async function listAdoptableTargets(workspaceId: string): Promise<AdoptableTarget[]> {
  const [targets, clusters] = await Promise.all([
    db
      .select()
      .from(deployTargets)
      .where(and(eq(deployTargets.workspaceId, workspaceId), eq(deployTargets.type, 'kubernetes'))),
    db
      .select({ id: k8sClusters.id, deployTargetId: k8sClusters.deployTargetId })
      .from(k8sClusters)
      .where(and(eq(k8sClusters.workspaceId, workspaceId), isNotNull(k8sClusters.deployTargetId))),
  ])
  const byTarget = new Map(clusters.map((c) => [c.deployTargetId!, c.id]))
  return targets.map((t) => {
    const cfg = (t.config as Record<string, unknown> | null) ?? {}
    return {
      kind: 'deploy_target' as const,
      id: t.id,
      name: t.name,
      namespace: typeof cfg.namespace === 'string' ? cfg.namespace : null,
      clusterId: byTarget.get(t.id) ?? null,
    }
  })
}

interface EksDetails {
  name: string
  region: string
  version: string | null
  status: string
  server: string
  caData: string
  arn: string | null
}

async function describeEksCluster(workspaceId: string, accountId: string, region: string, name: string): Promise<EksDetails> {
  const account = await loadAccount(workspaceId, accountId)
  const secrets = await loadAccountSecrets(accountId)
  const creds = await resolveAwsCreds(account.config as Record<string, string>, secrets, region)
  const client = new EKSClient({ region, credentials: creds })
  const res = await client.send(new DescribeClusterCommand({ name }))
  const c = res.cluster
  const endpoint = c?.endpoint
  const caB64 = c?.certificateAuthority?.data
  if (!endpoint || !caB64) {
    throw errors.badRequest('eks_not_ready', `EKS cluster ${name} has no endpoint/CA yet — is it still creating?`)
  }
  return {
    name,
    region,
    version: c?.version ?? null,
    status: c?.status ?? 'unknown',
    server: endpoint,
    caData: Buffer.from(caB64, 'base64').toString('utf8'),
    arn: c?.arn ?? null,
  }
}

interface DoksDetails {
  id: string
  name: string
  region: string
  version: string | null
  status: string
}

async function listDoksClusters(accountId: string): Promise<DoksDetails[]> {
  const secrets = await loadAccountSecrets(accountId)
  const token = secrets.token
  if (!token) throw errors.badRequest('cloud_credentials_missing', 'DigitalOcean account has no API token in the vault')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), config.CLOUD_PROVIDER_TIMEOUT_MS)
  try {
    const res = await fetch('https://api.digitalocean.com/v2/kubernetes/clusters?per_page=200', {
      headers: { authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    })
    if (!res.ok) throw errors.badRequest('doks_list_failed', `DigitalOcean returned ${res.status} listing clusters`)
    const body = (await res.json()) as { kubernetes_clusters?: Array<Record<string, never>> }
    return (body.kubernetes_clusters ?? []).map((c) => {
      const raw = c as unknown as {
        id?: string
        name?: string
        region?: string
        version?: string
        status?: { state?: string }
      }
      return {
        id: raw.id ?? '',
        name: raw.name ?? raw.id ?? '',
        region: raw.region ?? '',
        version: raw.version ?? null,
        status: raw.status?.state ?? 'unknown',
      }
    })
  } finally {
    clearTimeout(timer)
  }
}

/** Managed clusters an account can see, annotated with what is already imported. */
export async function listAdoptableCloudClusters(
  workspaceId: string,
  accountId: string,
  region?: string,
): Promise<AdoptableCloudCluster[]> {
  const account = await loadAccount(workspaceId, accountId)
  const imported = await db
    .select({ id: k8sClusters.id, ref: k8sClusters.cloudResourceId, accountId: k8sClusters.cloudAccountId })
    .from(k8sClusters)
    .where(and(eq(k8sClusters.workspaceId, workspaceId), eq(k8sClusters.cloudAccountId, accountId)))
  const byRef = new Map(imported.filter((r) => r.ref).map((r) => [r.ref!, r.id]))

  if (account.provider === 'digitalocean') {
    const clusters = await listDoksClusters(accountId)
    return clusters.map((c) => ({
      kind: 'cloud' as const,
      cloudAccountId: accountId,
      provider: 'digitalocean',
      ref: c.id,
      name: c.name,
      region: c.region,
      version: c.version,
      status: c.status,
      clusterId: byRef.get(c.id) ?? null,
    }))
  }

  if (account.provider === 'aws') {
    const cfg = (account.config as Record<string, string>) ?? {}
    const target = region || cfg.region || 'us-east-1'
    const secrets = await loadAccountSecrets(accountId)
    const creds = await resolveAwsCreds(cfg, secrets, target)
    const client = new EKSClient({ region: target, credentials: creds })
    const list = await client.send(new ListClustersCommand({}))
    return (list.clusters ?? []).map((name) => ({
      kind: 'cloud' as const,
      cloudAccountId: accountId,
      provider: 'aws',
      ref: name,
      name,
      region: target,
      version: null,
      status: 'unknown',
      clusterId: byRef.get(name) ?? null,
    }))
  }

  throw errors.badRequest(
    'provider_unsupported',
    `cluster import is implemented for aws (EKS) and digitalocean (DOKS); got ${account.provider}`,
  )
}

// ---- create / update / delete --------------------------------------------------------

const distributionForProvider = (provider: string): K8sDistribution =>
  provider === 'aws' ? 'eks' : provider === 'digitalocean' ? 'doks' : 'vanilla'

export async function createCluster(
  workspaceId: string,
  userId: string,
  input: CreateClusterInput,
): Promise<ClusterRow> {
  const [clash] = await db
    .select({ id: k8sClusters.id })
    .from(k8sClusters)
    .where(and(eq(k8sClusters.workspaceId, workspaceId), eq(k8sClusters.name, input.name)))
    .limit(1)
  if (clash) throw errors.conflict('cluster_exists', `a cluster named "${input.name}" already exists`)

  let connection: ClusterConnection
  let deployTargetId: string | null = null
  let cloudAccountId: string | null = null
  let cloudResourceId: string | null = null
  let provider = input.provider
  let region = input.region
  let distribution = input.distribution
  let version: string | null = null
  let pendingKubeconfig: string | null = null

  switch (input.connect.mode) {
    case 'kubeconfig':
      connection = { mode: 'kubeconfig', ...(input.connect.context ? { context: input.connect.context } : {}) }
      pendingKubeconfig = input.connect.kubeconfig
      break

    case 'deploy_target': {
      const [target] = await db
        .select()
        .from(deployTargets)
        .where(and(eq(deployTargets.id, input.connect.targetId), eq(deployTargets.workspaceId, workspaceId)))
        .limit(1)
      if (!target) throw errors.notFound('deploy target', input.connect.targetId)
      if (target.type !== 'kubernetes') {
        throw errors.badRequest('wrong_target_type', `deploy target ${target.name} is not a kubernetes target`)
      }
      const cfg = (target.config as Record<string, unknown> | null) ?? {}
      const context = input.connect.context ?? (typeof cfg.context === 'string' ? cfg.context : undefined)
      connection = { mode: 'deploy_target', targetId: target.id, ...(context ? { context } : {}) }
      deployTargetId = target.id
      break
    }

    case 'cloud': {
      // bind the narrowed variant once: awaiting inside the branch widens
      // `input.connect` back to the full union on every later access
      const connect = input.connect
      const account = await loadAccount(workspaceId, connect.cloudAccountId)
      cloudAccountId = account.id
      cloudResourceId = connect.clusterRef
      if (account.provider === 'aws') {
        const cfg = (account.config as Record<string, string>) ?? {}
        const target = connect.region || cfg.region || 'us-east-1'
        const details = await describeEksCluster(workspaceId, account.id, target, connect.clusterRef)
        connection = {
          mode: 'cloud_eks',
          cloudAccountId: account.id,
          region: target,
          clusterName: details.name,
          server: details.server,
          caData: details.caData,
        }
        provider = 'aws'
        region = region || target
        distribution = 'eks'
        version = details.version
      } else if (account.provider === 'digitalocean') {
        const found = (await listDoksClusters(account.id)).find((c) => c.id === connect.clusterRef)
        if (!found) throw errors.notFound('digitalocean kubernetes cluster', connect.clusterRef)
        connection = { mode: 'cloud_doks', cloudAccountId: account.id, clusterId: found.id }
        provider = 'digitalocean'
        region = region || found.region
        distribution = 'doks'
        version = found.version
      } else {
        throw errors.badRequest(
          'provider_unsupported',
          `cluster import is implemented for aws (EKS) and digitalocean (DOKS); got ${account.provider}`,
        )
      }
      break
    }
  }

  if (distribution === 'vanilla' && input.distribution === 'vanilla') distribution = distributionForProvider(provider)

  const [row] = await db
    .insert(k8sClusters)
    .values({
      workspaceId,
      name: input.name,
      provider,
      region,
      distribution,
      version,
      connection,
      deployTargetId,
      cloudAccountId,
      cloudResourceId,
      labels: input.labels,
      createdBy: userId,
    })
    .returning()
  if (!row) throw errors.internal('cluster insert failed')

  // the kubeconfig lands in the vault only after the row exists — it is keyed by
  // the cluster id, and a secret with no owner is a secret nobody can rotate
  if (pendingKubeconfig) await vault.put(workspaceId, 'cluster', row.id, 'kubeconfig', pendingKubeconfig)
  invalidateClusterClient(row.id)
  return row
}

export async function updateCluster(
  workspaceId: string,
  id: string,
  input: PatchClusterInput,
): Promise<ClusterRow> {
  const existing = await loadCluster(workspaceId, id)
  const conn = (existing.connection ?? {}) as ClusterConnection

  if (input.kubeconfig !== undefined && conn.mode !== 'kubeconfig') {
    throw errors.badRequest(
      'kubeconfig_not_editable',
      `this cluster is connected via ${conn.mode} — rotate the credential at its source, not here`,
    )
  }

  const patch: Partial<typeof k8sClusters.$inferInsert> = {}
  if (input.name !== undefined) patch.name = input.name
  if (input.provider !== undefined) patch.provider = input.provider
  if (input.region !== undefined) patch.region = input.region
  if (input.distribution !== undefined) patch.distribution = input.distribution
  if (input.labels !== undefined) patch.labels = input.labels
  if (input.context !== undefined && (conn.mode === 'kubeconfig' || conn.mode === 'deploy_target')) {
    patch.connection = { ...conn, context: input.context }
  }

  if (input.name !== undefined && input.name !== existing.name) {
    const [clash] = await db
      .select({ id: k8sClusters.id })
      .from(k8sClusters)
      .where(and(eq(k8sClusters.workspaceId, workspaceId), eq(k8sClusters.name, input.name)))
      .limit(1)
    if (clash) throw errors.conflict('cluster_exists', `a cluster named "${input.name}" already exists`)
  }

  const [row] = Object.keys(patch).length
    ? await db.update(k8sClusters).set(patch).where(eq(k8sClusters.id, id)).returning()
    : [existing]
  if (!row) throw errors.notFound('cluster', id)

  if (input.kubeconfig !== undefined) await vault.put(workspaceId, 'cluster', id, 'kubeconfig', input.kubeconfig)
  invalidateClusterClient(id)
  return row
}

export async function deleteCluster(workspaceId: string, id: string): Promise<void> {
  await loadCluster(workspaceId, id)
  await db.delete(k8sClusterHealth).where(eq(k8sClusterHealth.clusterId, id))
  await dropClusterCache(id)
  await db.delete(k8sBlueprintClusters).where(eq(k8sBlueprintClusters.clusterId, id))
  await db.delete(k8sClusters).where(and(eq(k8sClusters.id, id), eq(k8sClusters.workspaceId, workspaceId)))
  // only the cluster's OWN secrets — an adopted target's kubeconfig belongs to
  // the target and deleting the cluster must not break its deployments
  await vault.removeAll('cluster', id)
  invalidateClusterClient(id)
}

// ---- connectivity + health ------------------------------------------------------------

export async function testCluster(cluster: ClusterRow): Promise<{ ok: boolean; message: string; version?: string }> {
  try {
    const apis = await apisFor(cluster)
    const version = await apis.version.getCode()
    const nodes = await apis.core.listNode({ limit: 1 })
    return {
      ok: true,
      version: version.gitVersion,
      message: `connected: ${version.gitVersion}${nodes.items.length ? '' : ' (no nodes visible)'}`,
    }
  } catch (err) {
    const message = (err as { body?: { message?: string }; message?: string }).body?.message ?? (err as Error).message
    return { ok: false, message }
  }
}

/** "4" | "3800m" → cores. Anything unparseable contributes 0 rather than NaN-ing the rollup. */
function parseCpu(value: string | undefined): number {
  if (!value) return 0
  if (value.endsWith('m')) return Number(value.slice(0, -1)) / 1000 || 0
  return Number(value) || 0
}

/** "16305980Ki" → bytes. Binary suffixes only; that is all the kubelet emits. */
function parseMemory(value: string | undefined): number {
  if (!value) return 0
  const match = /^(\d+(?:\.\d+)?)([KMGTPE]i?)?$/.exec(value.trim())
  if (!match) return Number(value) || 0
  const scale: Record<string, number> = {
    Ki: 1024,
    Mi: 1024 ** 2,
    Gi: 1024 ** 3,
    Ti: 1024 ** 4,
    Pi: 1024 ** 5,
    Ei: 1024 ** 6,
    K: 1e3,
    M: 1e6,
    G: 1e9,
    T: 1e12,
    P: 1e15,
    E: 1e18,
  }
  return Number(match[1]) * (match[2] ? (scale[match[2]] ?? 1) : 1)
}

/**
 * One probe: /version, nodes, namespaces, pods. Writes a snapshot row and folds the
 * verdict back onto the cluster. A failure is recorded as a snapshot too — "we
 * could not reach it at 14:02" is data, and a silent gap is not.
 */
export async function probeClusterHealth(cluster: ClusterRow): Promise<ClusterHealthRow> {
  const started = Date.now()
  let status: K8sClusterStatus = 'connected'
  let error: string | null = null
  let version: string | null = null
  let apiLatencyMs: number | null = null
  let nodeCount = 0
  let nodeReady = 0
  let namespaceCount = 0
  let podCount = 0
  let podRunning = 0
  let podPending = 0
  let podFailed = 0
  const nodeVersions: string[] = []
  let capacity: Record<string, number> = {}
  let samples: PoolSample[] = []

  try {
    const apis = await apisFor(cluster)
    const code = await apis.version.getCode()
    apiLatencyMs = Date.now() - started
    version = code.gitVersion ?? null

    const [nodes, namespaces, pods] = await Promise.all([
      apis.core.listNode(),
      apis.core.listNamespace(),
      apis.core.listPodForAllNamespaces(),
    ])

    nodeCount = nodes.items.length
    let cpuCapacity = 0
    let memCapacity = 0
    let cpuAllocatable = 0
    let memAllocatable = 0
    for (const node of nodes.items) {
      const ready = (node.status?.conditions ?? []).find((c) => c.type === 'Ready')
      if (ready?.status === 'True') nodeReady += 1
      const kubelet = node.status?.nodeInfo?.kubeletVersion
      if (kubelet && !nodeVersions.includes(kubelet)) nodeVersions.push(kubelet)
      cpuCapacity += parseCpu(node.status?.capacity?.cpu)
      memCapacity += parseMemory(node.status?.capacity?.memory)
      cpuAllocatable += parseCpu(node.status?.allocatable?.cpu)
      memAllocatable += parseMemory(node.status?.allocatable?.memory)
    }
    capacity = {
      cpuCores: Number(cpuCapacity.toFixed(2)),
      memoryBytes: memCapacity,
      cpuAllocatableCores: Number(cpuAllocatable.toFixed(2)),
      memoryAllocatableBytes: memAllocatable,
    }

    samples = poolSamples(nodes.items, pods.items)
    namespaceCount = namespaces.items.length
    podCount = pods.items.length
    for (const pod of pods.items) {
      switch (pod.status?.phase) {
        case 'Running':
          podRunning += 1
          break
        case 'Pending':
          podPending += 1
          break
        case 'Failed':
          podFailed += 1
          break
      }
    }

    // "reachable but wrong" is its own state: a cluster with a dead node or two
    // kubelet minor versions is not healthy, and calling it connected hides exactly
    // the thing the fleet view exists to surface
    if (nodeCount > 0 && nodeReady < nodeCount) status = 'degraded'
    if (new Set(nodeVersions.map((v) => v.split('.').slice(0, 2).join('.'))).size > 1) status = 'degraded'
  } catch (err) {
    status = 'error'
    error = (err as { body?: { message?: string }; message?: string }).body?.message ?? (err as Error).message
  }

  const [row] = await db
    .insert(k8sClusterHealth)
    .values({
      workspaceId: cluster.workspaceId,
      clusterId: cluster.id,
      status,
      version,
      nodeCount,
      nodeReady,
      nodeNotReady: Math.max(0, nodeCount - nodeReady),
      namespaceCount,
      podCount,
      podRunning,
      podPending,
      podFailed,
      nodeVersions,
      capacity,
      apiLatencyMs,
      error,
    })
    .returning()
  if (!row) throw errors.internal('cluster health insert failed')

  await db
    .update(k8sClusters)
    .set({
      status,
      version: version ?? cluster.version,
      lastError: error,
      ...(status === 'error' ? {} : { lastSeenAt: new Date().toISOString() }),
    })
    .where(eq(k8sClusters.id, cluster.id))

  await trimHealthHistory(cluster.id)
  // the forecast's history — a failed write must never fail the probe it rode on
  await recordCapacity(cluster, samples).catch(() => undefined)
  return row
}

async function trimHealthHistory(clusterId: string): Promise<void> {
  const cutoff = new Date(Date.now() - config.K8S_HEALTH_RETENTION_HOURS * 3600_000).toISOString()
  await db
    .delete(k8sClusterHealth)
    .where(and(eq(k8sClusterHealth.clusterId, clusterId), lt(k8sClusterHealth.checkedAt, cutoff)))
}

/** Every cluster in every workspace — the health tick's work list. */
export async function allClusters(): Promise<ClusterRow[]> {
  return db.select().from(k8sClusters)
}

export { wrapK8sError }
