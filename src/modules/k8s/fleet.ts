import { and, asc, count, desc, eq, inArray, max, min, sql, type SQL } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { k8sClusters, k8sResourceCache } from '../../db/schema/k8s.js'
import { errors } from '../../lib/errors.js'
import { runOperation, type OperationActor } from './ops.js'
import { assertOperationAllowed, type WorkspaceRole } from './rbac.js'
import type { BulkActionInput, ClusterSelector, FleetSearchQuery, K8sKind } from './schemas.js'
import { latestHealthFor, listClusters, probeClusterHealth, type ClusterHealthRow, type ClusterRow } from './service.js'
import { syncClusterCache } from './watch.js'

/**
 * PLAN_5 K3 — the fleet layer.
 *
 * One rule shapes this whole file: **nothing here calls an API server.** Every
 * number comes from `k8s_cluster_health` and `k8s_resource_cache`, which the K0
 * probe and the K1 poll already write. That is what lets one screen render 100+
 * clusters, and it is also what makes the answer survive a cluster being down —
 * a fleet view that fans out is a fleet view that gets slower and less truthful
 * exactly as the fleet gets bigger.
 *
 * The one exception is `runBulk`, whose whole job is to act; it fans out on
 * purpose, bounded and with per-cluster outcomes.
 */

/**
 * The unhealthy vocabulary. Kubernetes object status is free text — the API
 * server invents reasons faster than an enum keeps up — so this is a list of
 * words that MEAN broken, and anything unrecognized is treated as fine rather
 * than guessed at. A false "everything is on fire" is worse than a missed row
 * on a dashboard that also shows the raw status.
 */
export const UNHEALTHY_STATUSES = [
  'CrashLoopBackOff',
  'ImagePullBackOff',
  'ErrImagePull',
  'CreateContainerConfigError',
  'CreateContainerError',
  'InvalidImageName',
  'Failed',
  'Error',
  'Evicted',
  'OOMKilled',
  'NotReady',
  'Unavailable',
  'Lost',
  'Unknown',
  'NoEndpoints',
] as const

const errMessage = (err: unknown): string =>
  (err as { body?: { message?: string }; message?: string }).body?.message ?? (err as Error).message

// ---- label selectors -------------------------------------------------------------------

/** `app=web,tier=frontend` → equality pairs; a bare `key` becomes a presence test. */
export function parseLabelSelector(raw: string): { equals: Record<string, string>; present: string[] } {
  const equals: Record<string, string> = {}
  const present: string[] = []
  for (const part of raw.split(',')) {
    const term = part.trim()
    if (!term) continue
    const eq = term.indexOf('=')
    if (eq === -1) present.push(term)
    else equals[term.slice(0, eq).trim()] = term.slice(eq + 1).trim()
  }
  return { equals, present }
}

/** Containment (`@>`) for pairs, existence (`?`) for bare keys — both index-friendly on jsonb. */
export function labelConditions(
  column: typeof k8sResourceCache.labels | typeof k8sClusters.labels,
  raw: string,
): SQL[] {
  const { equals, present } = parseLabelSelector(raw)
  const out: SQL[] = []
  if (Object.keys(equals).length > 0) out.push(sql`${column} @> ${JSON.stringify(equals)}::jsonb`)
  // the function form of the jsonb `?` operator — `?` reads as a bind placeholder
  // to enough tooling that spelling it out is worth the extra characters
  for (const key of present) out.push(sql`jsonb_exists(${column}, ${key})`)
  return out
}

/** Single-`*` glob → SQL LIKE, same matching rule as a k8s role binding's namespace pattern. */
export function namespaceCondition(pattern: string): SQL {
  if (!pattern.includes('*')) return eq(k8sResourceCache.namespace, pattern)
  return sql`${k8sResourceCache.namespace} like ${pattern.replace(/\*/g, '%')}`
}

// ---- fleet summary ---------------------------------------------------------------------

export interface FleetSummary {
  clusters: {
    total: number
    connected: number
    degraded: number
    error: number
    unknown: number
    /** probed, but not recently enough for the numbers below to be trusted */
    stale: Array<{ id: string; name: string; lastSeenAt: string | null; status: string }>
  }
  nodes: { total: number; ready: number; notReady: number }
  pods: { total: number; running: number; pending: number; failed: number }
  namespaces: number
  capacity: { cpuCores: number; memoryBytes: number; cpuAllocatableCores: number; memoryAllocatableBytes: number }
  /** server version distribution — the "how many upgrades am I behind" answer */
  versions: Array<{ version: string; clusters: number; clusterIds: string[] }>
  /** clusters running more than one kubelet minor version */
  versionSkew: Array<{ id: string; name: string; versions: string[] }>
  providers: Array<{ provider: string; distribution: string; clusters: number }>
  /** how the credential is reached, since that is the other half of "is it connected" */
  connections: Array<{ mode: string; clusters: number }>
  cache: {
    kinds: Array<{ kind: string; objects: number; clusters: number }>
    objects: number
    oldestSeenAt: string | null
    newestSeenAt: string | null
  }
  /** unhealthy objects, newest first — the dashboard's work list */
  problems: {
    total: number
    byCluster: Array<{ clusterId: string; name: string; objects: number }>
    items: Array<{
      clusterId: string
      clusterName: string
      kind: string
      namespace: string
      name: string
      status: string
      seenAt: string
    }>
  }
}

const HEALTH_STALE_FACTOR = 3

const capacityOf = (health: ClusterHealthRow | null): Record<string, number> =>
  (health?.capacity as Record<string, number> | undefined) ?? {}

export async function fleetSummary(workspaceId: string, problemLimit = 50): Promise<FleetSummary> {
  const rows = await listClusters(workspaceId)
  const staleBefore = Date.now() - config.K8S_HEALTH_INTERVAL_SECONDS * 1000 * HEALTH_STALE_FACTOR

  const summary: FleetSummary = {
    clusters: { total: rows.length, connected: 0, degraded: 0, error: 0, unknown: 0, stale: [] },
    nodes: { total: 0, ready: 0, notReady: 0 },
    pods: { total: 0, running: 0, pending: 0, failed: 0 },
    namespaces: 0,
    capacity: { cpuCores: 0, memoryBytes: 0, cpuAllocatableCores: 0, memoryAllocatableBytes: 0 },
    versions: [],
    versionSkew: [],
    providers: [],
    connections: [],
    cache: { kinds: [], objects: 0, oldestSeenAt: null, newestSeenAt: null },
    problems: { total: 0, byCluster: [], items: [] },
  }

  const versions = new Map<string, string[]>()
  const providers = new Map<string, number>()
  const connections = new Map<string, number>()

  for (const { cluster, health } of rows) {
    summary.clusters[cluster.status] += 1
    if (health) {
      summary.nodes.total += health.nodeCount
      summary.nodes.ready += health.nodeReady
      summary.nodes.notReady += health.nodeNotReady
      summary.pods.total += health.podCount
      summary.pods.running += health.podRunning
      summary.pods.pending += health.podPending
      summary.pods.failed += health.podFailed
      summary.namespaces += health.namespaceCount
      const cap = capacityOf(health)
      summary.capacity.cpuCores += cap.cpuCores ?? 0
      summary.capacity.memoryBytes += cap.memoryBytes ?? 0
      summary.capacity.cpuAllocatableCores += cap.cpuAllocatableCores ?? 0
      summary.capacity.memoryAllocatableBytes += cap.memoryAllocatableBytes ?? 0

      const kubelets = (health.nodeVersions as string[]) ?? []
      if (new Set(kubelets.map(minorOf)).size > 1) {
        summary.versionSkew.push({ id: cluster.id, name: cluster.name, versions: kubelets })
      }
    }

    // a cluster whose last probe predates the window contributes numbers nobody
    // should read as current — say so rather than folding it in silently
    const checkedAt = health ? new Date(health.checkedAt).getTime() : 0
    if (checkedAt < staleBefore) {
      summary.clusters.stale.push({
        id: cluster.id,
        name: cluster.name,
        lastSeenAt: cluster.lastSeenAt,
        status: cluster.status,
      })
    }

    const version = cluster.version ?? 'unknown'
    versions.set(version, [...(versions.get(version) ?? []), cluster.id])
    const providerKey = `${cluster.provider} ${cluster.distribution}`
    providers.set(providerKey, (providers.get(providerKey) ?? 0) + 1)
    const mode = ((cluster.connection ?? {}) as { mode?: string }).mode ?? 'unknown'
    connections.set(mode, (connections.get(mode) ?? 0) + 1)
  }

  summary.capacity.cpuCores = Number(summary.capacity.cpuCores.toFixed(2))
  summary.capacity.cpuAllocatableCores = Number(summary.capacity.cpuAllocatableCores.toFixed(2))
  summary.versions = [...versions.entries()]
    .map(([version, clusterIds]) => ({ version, clusters: clusterIds.length, clusterIds }))
    .sort((a, b) => b.clusters - a.clusters || a.version.localeCompare(b.version))
  summary.providers = [...providers.entries()]
    .map(([key, clusters]) => {
      const [provider = 'other', distribution = 'vanilla'] = key.split(' ')
      return { provider, distribution, clusters }
    })
    .sort((a, b) => b.clusters - a.clusters)
  summary.connections = [...connections.entries()]
    .map(([mode, clusters]) => ({ mode, clusters }))
    .sort((a, b) => b.clusters - a.clusters)

  if (rows.length === 0) return summary

  const byId = new Map(rows.map((r) => [r.cluster.id, r.cluster]))

  const [kinds, problemRows, problemCounts] = await Promise.all([
    db
      .select({
        kind: k8sResourceCache.kind,
        objects: count(),
        clusters: sql<number>`count(distinct ${k8sResourceCache.clusterId})::int`,
        oldest: min(k8sResourceCache.seenAt),
        newest: max(k8sResourceCache.seenAt),
      })
      .from(k8sResourceCache)
      .where(eq(k8sResourceCache.workspaceId, workspaceId))
      .groupBy(k8sResourceCache.kind),
    db
      .select()
      .from(k8sResourceCache)
      .where(
        and(
          eq(k8sResourceCache.workspaceId, workspaceId),
          inArray(k8sResourceCache.status, [...UNHEALTHY_STATUSES]),
        ),
      )
      .orderBy(desc(k8sResourceCache.seenAt))
      .limit(problemLimit),
    db
      .select({ clusterId: k8sResourceCache.clusterId, objects: count() })
      .from(k8sResourceCache)
      .where(
        and(
          eq(k8sResourceCache.workspaceId, workspaceId),
          inArray(k8sResourceCache.status, [...UNHEALTHY_STATUSES]),
        ),
      )
      .groupBy(k8sResourceCache.clusterId),
  ])

  summary.cache.kinds = kinds
    .map((k) => ({ kind: k.kind, objects: Number(k.objects), clusters: Number(k.clusters) }))
    .sort((a, b) => b.objects - a.objects)
  summary.cache.objects = summary.cache.kinds.reduce((n, k) => n + k.objects, 0)
  summary.cache.oldestSeenAt = kinds.reduce<string | null>((acc, k) => (!acc || (k.oldest && k.oldest < acc) ? (k.oldest ?? acc) : acc), null)
  summary.cache.newestSeenAt = kinds.reduce<string | null>((acc, k) => (!acc || (k.newest && k.newest > acc) ? (k.newest ?? acc) : acc), null)

  summary.problems.byCluster = problemCounts
    .map((p) => ({ clusterId: p.clusterId, name: byId.get(p.clusterId)?.name ?? '', objects: Number(p.objects) }))
    .sort((a, b) => b.objects - a.objects)
  summary.problems.total = summary.problems.byCluster.reduce((n, p) => n + p.objects, 0)
  summary.problems.items = problemRows.map((r) => ({
    clusterId: r.clusterId,
    clusterName: byId.get(r.clusterId)?.name ?? '',
    kind: r.kind,
    namespace: r.namespace,
    name: r.name,
    status: r.status,
    seenAt: r.seenAt,
  }))

  return summary
}

/** "v1.29.4+k3s1" → "1.29". Anything unparseable keeps its own identity rather than collapsing. */
export function minorOf(version: string): string {
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim())
  return match ? `${match[1]}.${match[2]}` : version
}

/** Ordering key for a version floor comparison: 1.9 sorts BELOW 1.10. */
export function versionRank(version: string | null | undefined): number | null {
  if (!version) return null
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return null
  return Number(match[1]) * 1000 + Number(match[2])
}

// ---- cross-cluster search ----------------------------------------------------------------

export interface SearchHit {
  clusterId: string
  clusterName: string
  kind: string
  apiVersion: string
  namespace: string
  name: string
  status: string
  labels: Record<string, string>
  summary: Record<string, unknown>
  /** when the poll last saw it — the age of this answer, stated rather than implied */
  seenAt: string
}

export async function searchResources(
  workspaceId: string,
  query: FleetSearchQuery,
): Promise<{ items: SearchHit[]; total: number; limit: number; offset: number }> {
  const where: SQL[] = [eq(k8sResourceCache.workspaceId, workspaceId)]
  if (query.kind?.length) where.push(inArray(k8sResourceCache.kind, query.kind))
  if (query.clusterId?.length) where.push(inArray(k8sResourceCache.clusterId, query.clusterId))
  if (query.namespace) where.push(namespaceCondition(query.namespace))
  if (query.status) where.push(eq(k8sResourceCache.status, query.status))
  if (query.unhealthy) where.push(inArray(k8sResourceCache.status, [...UNHEALTHY_STATUSES]))
  if (query.q) where.push(sql`${k8sResourceCache.name} ilike ${'%' + query.q + '%'}`)
  if (query.labelSelector) where.push(...labelConditions(k8sResourceCache.labels, query.labelSelector))

  const predicate = and(...where)
  const [rows, [totals]] = await Promise.all([
    db
      .select({
        clusterId: k8sResourceCache.clusterId,
        clusterName: k8sClusters.name,
        kind: k8sResourceCache.kind,
        apiVersion: k8sResourceCache.apiVersion,
        namespace: k8sResourceCache.namespace,
        name: k8sResourceCache.name,
        status: k8sResourceCache.status,
        labels: k8sResourceCache.labels,
        summary: k8sResourceCache.summary,
        seenAt: k8sResourceCache.seenAt,
      })
      .from(k8sResourceCache)
      .innerJoin(k8sClusters, eq(k8sClusters.id, k8sResourceCache.clusterId))
      .where(predicate)
      .orderBy(asc(k8sClusters.name), asc(k8sResourceCache.kind), asc(k8sResourceCache.namespace), asc(k8sResourceCache.name))
      .limit(query.limit)
      .offset(query.offset),
    db.select({ total: count() }).from(k8sResourceCache).where(predicate),
  ])

  return {
    items: rows.map((r) => ({
      ...r,
      labels: (r.labels ?? {}) as Record<string, string>,
      summary: (r.summary ?? {}) as Record<string, unknown>,
    })),
    total: Number(totals?.total ?? 0),
    limit: query.limit,
    offset: query.offset,
  }
}

// ---- comparison ---------------------------------------------------------------------------

/** Labels a managed provider puts on a node to name its pool. */
const NODE_POOL_LABELS = [
  'eks.amazonaws.com/nodegroup',
  'doks.digitalocean.com/node-pool',
  'cloud.google.com/gke-nodepool',
  'agentpool',
  'kubernetes.azure.com/agentpool',
  'node.kubernetes.io/instancegroup',
]

const INSTANCE_TYPE_LABELS = ['node.kubernetes.io/instance-type', 'beta.kubernetes.io/instance-type']

export interface ClusterFacts {
  id: string
  name: string
  provider: string
  distribution: string
  region: string
  status: string
  version: string | null
  nodes: number
  nodesReady: number
  namespaces: number
  pods: number
  cpuCores: number
  memoryBytes: number
  kubeletVersions: string[]
  nodePools: Array<{ name: string; instanceType: string | null; nodes: number }>
  /** cached object counts per kind — the "does staging even run this" comparison */
  objects: Record<string, number>
  labels: Record<string, string>
  lastSeenAt: string | null
  cacheSeenAt: string | null
}

/**
 * Side-by-side facts plus the fields that actually differ. The `differences`
 * list is the point: with eight clusters on screen, spotting that one is two
 * minor versions behind is the job, and a table alone makes it a reading test.
 */
export async function compareClusters(
  workspaceId: string,
  clusterIds: string[],
): Promise<{ clusters: ClusterFacts[]; differences: Array<{ field: string; values: Record<string, string> }> }> {
  const unique = [...new Set(clusterIds)]
  if (unique.length < 2) throw errors.badRequest('compare_needs_two', 'pick at least two clusters to compare')
  if (unique.length > 8) throw errors.badRequest('compare_too_many', 'compare at most eight clusters at a time')

  const rows = await db
    .select()
    .from(k8sClusters)
    .where(and(eq(k8sClusters.workspaceId, workspaceId), inArray(k8sClusters.id, unique)))
  if (rows.length !== unique.length) {
    const found = new Set(rows.map((r) => r.id))
    throw errors.notFound('cluster', unique.find((id) => !found.has(id))!)
  }

  const [health, objectCounts, nodeRows] = await Promise.all([
    latestHealthFor(unique),
    db
      .select({ clusterId: k8sResourceCache.clusterId, kind: k8sResourceCache.kind, objects: count(), newest: max(k8sResourceCache.seenAt) })
      .from(k8sResourceCache)
      .where(and(eq(k8sResourceCache.workspaceId, workspaceId), inArray(k8sResourceCache.clusterId, unique)))
      .groupBy(k8sResourceCache.clusterId, k8sResourceCache.kind),
    db
      .select({ clusterId: k8sResourceCache.clusterId, labels: k8sResourceCache.labels })
      .from(k8sResourceCache)
      .where(
        and(
          eq(k8sResourceCache.workspaceId, workspaceId),
          inArray(k8sResourceCache.clusterId, unique),
          eq(k8sResourceCache.kind, 'nodes'),
        ),
      ),
  ])

  const objectsBy = new Map<string, Record<string, number>>()
  const cacheSeen = new Map<string, string>()
  for (const row of objectCounts) {
    const bucket = objectsBy.get(row.clusterId) ?? {}
    bucket[row.kind] = Number(row.objects)
    objectsBy.set(row.clusterId, bucket)
    const newest = row.newest
    if (newest && (!cacheSeen.has(row.clusterId) || newest > cacheSeen.get(row.clusterId)!)) {
      cacheSeen.set(row.clusterId, newest)
    }
  }

  // node pools are derived from cached node labels rather than a provider call:
  // the labels are already here, and this stays truthful for on-prem clusters
  // where there is no provider API to ask
  const poolsBy = new Map<string, Map<string, { name: string; instanceType: string | null; nodes: number }>>()
  for (const node of nodeRows) {
    const labels = (node.labels ?? {}) as Record<string, string>
    const poolName = NODE_POOL_LABELS.map((k) => labels[k]).find(Boolean) ?? 'default'
    const instanceType = INSTANCE_TYPE_LABELS.map((k) => labels[k]).find(Boolean) ?? null
    const key = `${poolName} ${instanceType ?? ''}`
    const pools = poolsBy.get(node.clusterId) ?? new Map()
    const existing = pools.get(key)
    if (existing) existing.nodes += 1
    else pools.set(key, { name: poolName, instanceType, nodes: 1 })
    poolsBy.set(node.clusterId, pools)
  }

  const order = new Map(unique.map((id, i) => [id, i]))
  const clusters: ClusterFacts[] = rows
    .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
    .map((cluster) => {
      const h = health.get(cluster.id) ?? null
      const cap = capacityOf(h)
      return {
        id: cluster.id,
        name: cluster.name,
        provider: cluster.provider,
        distribution: cluster.distribution,
        region: cluster.region,
        status: cluster.status,
        version: cluster.version,
        nodes: h?.nodeCount ?? 0,
        nodesReady: h?.nodeReady ?? 0,
        namespaces: h?.namespaceCount ?? 0,
        pods: h?.podCount ?? 0,
        cpuCores: cap.cpuCores ?? 0,
        memoryBytes: cap.memoryBytes ?? 0,
        kubeletVersions: ((h?.nodeVersions as string[]) ?? []).slice().sort(),
        nodePools: [...(poolsBy.get(cluster.id)?.values() ?? [])].sort((a, b) => b.nodes - a.nodes),
        objects: objectsBy.get(cluster.id) ?? {},
        labels: (cluster.labels ?? {}) as Record<string, string>,
        lastSeenAt: cluster.lastSeenAt,
        cacheSeenAt: cacheSeen.get(cluster.id) ?? null,
      }
    })

  const scalarFields: Array<[string, (c: ClusterFacts) => string]> = [
    ['version', (c) => c.version ?? '—'],
    ['distribution', (c) => c.distribution],
    ['provider', (c) => c.provider],
    ['region', (c) => c.region || '—'],
    ['status', (c) => c.status],
    ['nodes', (c) => String(c.nodes)],
    ['kubeletVersions', (c) => c.kubeletVersions.join(', ') || '—'],
    ['nodePools', (c) => c.nodePools.map((p) => `${p.name}×${p.nodes}`).join(', ') || '—'],
    ['cpuCores', (c) => String(c.cpuCores)],
  ]
  const kindsSeen = [...new Set(clusters.flatMap((c) => Object.keys(c.objects)))].sort()
  const fields: Array<[string, (c: ClusterFacts) => string]> = [
    ...scalarFields,
    ...kindsSeen.map<[string, (c: ClusterFacts) => string]>((kind) => [kind, (c) => String(c.objects[kind] ?? 0)]),
  ]

  const differences = fields
    .map(([field, read]) => ({ field, values: Object.fromEntries(clusters.map((c) => [c.id, read(c)])) }))
    .filter((row) => new Set(Object.values(row.values)).size > 1)

  return { clusters, differences }
}

// ---- bulk fan-out ---------------------------------------------------------------------------

export interface BulkOutcome<T> {
  clusterId: string
  name: string
  ok: boolean
  result?: T
  error?: string
}

/**
 * Bounded concurrency, and a failure is a result rather than an exception. Both
 * matter for the same reason: "restart this deployment on 40 clusters" must not
 * stop at cluster 7 because cluster 7 is unreachable, and must not open 40
 * simultaneous connections to find that out.
 *
 * Exported because every later fan-out phase (addon install, blueprint bind,
 * upgrade, policy push) is this function with a different callback.
 */
export const BULK_CONCURRENCY = 5

export async function fanOutClusters<T>(
  clusters: ClusterRow[],
  fn: (cluster: ClusterRow) => Promise<T>,
  concurrency = BULK_CONCURRENCY,
): Promise<Array<BulkOutcome<T>>> {
  const out: Array<BulkOutcome<T>> = new Array(clusters.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++
      const cluster = clusters[index]
      if (!cluster) return
      try {
        out[index] = { clusterId: cluster.id, name: cluster.name, ok: true, result: await fn(cluster) }
      } catch (err) {
        out[index] = { clusterId: cluster.id, name: cluster.name, ok: false, error: errMessage(err) }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, clusters.length)) }, worker))
  return out
}

/** Resolve "these ones" or "everything that looks like this" to actual rows. */
export async function resolveSelector(workspaceId: string, selector: ClusterSelector): Promise<ClusterRow[]> {
  if (selector.clusterIds?.length) {
    const rows = await db
      .select()
      .from(k8sClusters)
      .where(and(eq(k8sClusters.workspaceId, workspaceId), inArray(k8sClusters.id, selector.clusterIds)))
    const found = new Set(rows.map((r) => r.id))
    const missing = selector.clusterIds.find((id) => !found.has(id))
    if (missing) throw errors.notFound('cluster', missing)
    return rows
  }

  const filter = selector.filter ?? {}
  const where: SQL[] = [eq(k8sClusters.workspaceId, workspaceId)]
  if (filter.status) where.push(eq(k8sClusters.status, filter.status))
  if (filter.provider) where.push(eq(k8sClusters.provider, filter.provider))
  if (filter.distribution) where.push(eq(k8sClusters.distribution, filter.distribution))
  if (filter.q) where.push(sql`${k8sClusters.name} ilike ${'%' + filter.q + '%'}`)
  if (filter.labelSelector) where.push(...labelConditions(k8sClusters.labels, filter.labelSelector))
  return db
    .select()
    .from(k8sClusters)
    .where(and(...where))
    .orderBy(asc(k8sClusters.name))
}

export interface BulkResult {
  action: string
  requested: number
  succeeded: number
  failed: number
  dryRun: boolean
  clusters: Array<{ id: string; name: string; status: string }>
  results: Array<BulkOutcome<unknown>>
}

/**
 * Run one action across a selection. Permission is re-checked per cluster for
 * the `op` action — a bulk call is not a way around the K2 binding gate, it is
 * the same gate applied N times, and a cluster the caller may not touch comes
 * back as a refused row instead of failing the whole request.
 */
export async function runBulk(
  workspaceId: string,
  actor: { userId: string; role: WorkspaceRole; ip: string },
  input: BulkActionInput,
): Promise<BulkResult> {
  const clusters = await resolveSelector(workspaceId, input.target)
  if (clusters.length === 0) throw errors.badRequest('bulk_empty', 'the selection matched no clusters')
  if (clusters.length > input.maxClusters) {
    throw errors.badRequest(
      'bulk_too_broad',
      `the selection matched ${clusters.length} clusters but maxClusters is ${input.maxClusters} — widen the guard deliberately`,
    )
  }

  const listed = clusters.map((c) => ({ id: c.id, name: c.name, status: c.status }))
  if (input.dryRun) {
    return {
      action: input.action.type,
      requested: clusters.length,
      succeeded: 0,
      failed: 0,
      dryRun: true,
      clusters: listed,
      results: [],
    }
  }

  const operationActor: OperationActor = { type: 'user', id: actor.userId, ip: actor.ip }
  const results = await fanOutClusters<unknown>(clusters, async (cluster) => {
    switch (input.action.type) {
      case 'sync':
        return syncClusterCache(cluster)
      case 'probe':
        return probeClusterHealth(cluster)
      case 'op': {
        const op = input.action.op
        const binding = await assertOperationAllowed(workspaceId, actor.userId, actor.role, {
          clusterId: cluster.id,
          namespace: op.namespace,
          verb: op.verb,
        })
        const { operation, result } = await runOperation(cluster, operationActor, op, { bindingId: binding?.id ?? null })
        return { operationId: operation.id, ...result }
      }
    }
  })

  return {
    action: input.action.type,
    requested: clusters.length,
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    dryRun: false,
    clusters: listed,
    results,
  }
}

// ---- cache freshness (shared with the K3 alert checks) ---------------------------------------

/** Newest `seenAt` per cluster for one kind — the "is this answer current" input. */
export async function cacheFreshness(
  workspaceId: string,
  clusterIds: string[],
  kind: K8sKind | string,
): Promise<Map<string, string>> {
  if (clusterIds.length === 0) return new Map()
  const rows = await db
    .select({ clusterId: k8sResourceCache.clusterId, newest: max(k8sResourceCache.seenAt) })
    .from(k8sResourceCache)
    .where(
      and(
        eq(k8sResourceCache.workspaceId, workspaceId),
        inArray(k8sResourceCache.clusterId, clusterIds),
        eq(k8sResourceCache.kind, kind),
      ),
    )
    .groupBy(k8sResourceCache.clusterId)
  return new Map(rows.filter((r) => r.newest).map((r) => [r.clusterId, r.newest!]))
}

/** Cached rows for one kind across a set of clusters, with the columns the checks read. */
export async function cachedRowsFor(
  workspaceId: string,
  clusterIds: string[],
  kind: K8sKind | string,
  extra: SQL[] = [],
) {
  if (clusterIds.length === 0) return []
  return db
    .select({
      clusterId: k8sResourceCache.clusterId,
      namespace: k8sResourceCache.namespace,
      name: k8sResourceCache.name,
      status: k8sResourceCache.status,
      summary: k8sResourceCache.summary,
    })
    .from(k8sResourceCache)
    .where(
      and(
        eq(k8sResourceCache.workspaceId, workspaceId),
        inArray(k8sResourceCache.clusterId, clusterIds),
        eq(k8sResourceCache.kind, kind),
        ...extra,
      ),
    )
}

/** Count of cached objects matching a predicate — used where the row bodies are not needed. */
export async function cachedCount(
  workspaceId: string,
  clusterIds: string[],
  kind: K8sKind | string,
  extra: SQL[] = [],
): Promise<number> {
  if (clusterIds.length === 0) return 0
  const [row] = await db
    .select({ total: count() })
    .from(k8sResourceCache)
    .where(
      and(
        eq(k8sResourceCache.workspaceId, workspaceId),
        inArray(k8sResourceCache.clusterId, clusterIds),
        eq(k8sResourceCache.kind, kind),
        ...extra,
      ),
    )
  return Number(row?.total ?? 0)
}
