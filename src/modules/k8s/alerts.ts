import { eq, inArray, ne, or, sql, type SQL } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { k8sClusters, k8sResourceCache } from '../../db/schema/k8s.js'
import { errors } from '../../lib/errors.js'
import type { K8sAlertQuery } from '../alerts/schemas.js'
import type { ClusterRow } from './client.js'
import { cacheFreshness, cachedCount, cachedRowsFor, labelConditions, namespaceCondition, versionRank } from './fleet.js'
import { listCustomResources } from './reader.js'
import { latestHealthFor, type ClusterHealthRow } from './service.js'

/**
 * PLAN_5 K3 — Kubernetes-native alert rule types.
 *
 * These are new rule KINDS, not a new engine. The alerts module still owns the
 * state machine (ok → pending → firing), the for-duration window, escalation and
 * notification; this file only answers the one question the evaluator asks:
 * "what number does this condition produce right now". Every check answers with
 * a count of offending objects, so `> 0` reads as "any" for all of them.
 *
 * The data comes from `k8s_cluster_health` and `k8s_resource_cache`, never from
 * a live API server. A rule evaluating every 30s across 100 clusters must not
 * become 100 API calls every 30s — and the cache is refreshed by the K1 poll
 * anyway, so live reads would mostly re-fetch what is already here. The single
 * exception is `cert-expiry`, which reads cert-manager Certificate objects that
 * the cache does not carry.
 *
 * **Staleness rule.** A cluster whose snapshot is older than three intervals is
 * EXCLUDED from the other checks rather than counted as healthy — silence from a
 * cluster is not evidence of health, and `cluster-unreachable` is the check that
 * exists to catch it. If nothing at all is fresh, the check throws: the evaluator
 * treats a throw as an eval error and keeps the rule's state, which is the right
 * outcome for "I could not tell", and is not the same as "nothing is wrong".
 */

const STALE_FACTOR = 3

const healthStaleMs = (): number => config.K8S_HEALTH_INTERVAL_SECONDS * 1000 * STALE_FACTOR
const cacheStaleMs = (): number => config.K8S_SYNC_INTERVAL_SECONDS * 1000 * STALE_FACTOR

async function selectClusters(workspaceId: string, clusterId?: string): Promise<ClusterRow[]> {
  const rows = await db.select().from(k8sClusters).where(eq(k8sClusters.workspaceId, workspaceId))
  if (!clusterId) return rows
  const one = rows.find((r) => r.id === clusterId)
  // a rule pointed at a cluster that was removed must fail loudly, not silently
  // report zero forever
  if (!one) throw errors.notFound('cluster', clusterId)
  return [one]
}

/** Namespace + label narrowing, shared by every cache-backed check. */
function objectFilters(query: K8sAlertQuery): SQL[] {
  const extra: SQL[] = []
  if (query.namespace) extra.push(namespaceCondition(query.namespace))
  if (query.labelSelector) extra.push(...labelConditions(k8sResourceCache.labels, query.labelSelector))
  return extra
}

/** Clusters whose cache for this kind was refreshed recently enough to be counted. */
async function freshClusterIds(workspaceId: string, clusters: ClusterRow[], kind: string): Promise<string[]> {
  const seen = await cacheFreshness(
    workspaceId,
    clusters.map((c) => c.id),
    kind,
  )
  const cutoff = Date.now() - cacheStaleMs()
  const fresh = clusters.filter((c) => {
    const at = seen.get(c.id)
    return at !== undefined && new Date(at).getTime() >= cutoff
  })
  if (fresh.length === 0) {
    throw new Error(
      `no cluster has a ${kind} cache newer than ${Math.round(cacheStaleMs() / 1000)}s — the k8s cache sync is behind`,
    )
  }
  return fresh.map((c) => c.id)
}

/** Cumulative restarts live in the cached pod summary; guard the cast so one odd row cannot break evaluation. */
const restartsAtLeast = (n: number): SQL =>
  sql`(${k8sResourceCache.summary} -> 'detail' ->> 'restarts') ~ '^[0-9]+$' and (${k8sResourceCache.summary} -> 'detail' ->> 'restarts')::int >= ${n}`

/**
 * A pod that shows one of these words now, or whose container last died of one.
 * Three places because the kubelet reports them in three: a waiting or terminated
 * container becomes the row's status, an eviction is the POD's reason with no
 * container status at all, and a container that was killed and restarted keeps
 * the cause only in `lastState` — which is where every OOMKilled ends up.
 */
function podStatusIn(statuses: string[]): SQL {
  const detail = sql`${k8sResourceCache.summary} -> 'detail'`
  const list = sql.join(
    statuses.map((s) => sql`${s}`),
    sql`, `,
  )
  return or(
    inArray(k8sResourceCache.status, statuses),
    sql`(${detail} ->> 'reason') in (${list})`,
    // guard the unnest so one row with an odd `containers` cannot break evaluation
    sql`exists (
      select 1
      from jsonb_array_elements(
        case when jsonb_typeof(${detail} -> 'containers') = 'array' then ${detail} -> 'containers' else '[]'::jsonb end
      ) as c
      where c ->> 'lastTerminationReason' in (${list})
    )`,
  )!
}

const WORKLOAD_KINDS = ['deployments', 'statefulsets', 'daemonsets'] as const

/** desired vs ready for each workload kind — the shapes differ, the question does not. */
function replicasShort(kind: string, detail: Record<string, unknown>): boolean {
  const num = (key: string): number => {
    const raw = detail[key]
    return typeof raw === 'number' ? raw : 0
  }
  if (kind === 'daemonsets') return num('ready') < num('desired')
  return num('readyReplicas') < num('replicas')
}

export async function evaluateK8sCheck(workspaceId: string, query: K8sAlertQuery): Promise<number> {
  const clusters = await selectClusters(workspaceId, query.clusterId)
  if (clusters.length === 0) return 0

  switch (query.check) {
    case 'cluster-unreachable': {
      // "no recent probe" counts the same as "the probe failed": from the
      // platform's side both mean it cannot reach the cluster right now
      const health = await latestHealthFor(clusters.map((c) => c.id))
      const cutoff = Date.now() - healthStaleMs()
      return clusters.filter((c) => {
        const snapshot = health.get(c.id)
        if (!snapshot) return true
        if (new Date(snapshot.checkedAt).getTime() < cutoff) return true
        return snapshot.status === 'error'
      }).length
    }

    case 'node-not-ready': {
      const health = await latestHealthFor(clusters.map((c) => c.id))
      const cutoff = Date.now() - healthStaleMs()
      const fresh = clusters
        .map((c) => health.get(c.id))
        .filter((h): h is ClusterHealthRow => h !== undefined && new Date(h.checkedAt).getTime() >= cutoff)
      if (fresh.length === 0) {
        throw new Error(`no cluster has a health probe newer than ${Math.round(healthStaleMs() / 1000)}s`)
      }
      return fresh.reduce((n, h) => n + h.nodeNotReady, 0)
    }

    case 'version-below': {
      const floor = versionRank(query.minVersion)
      if (floor === null) throw new Error(`could not read the version floor "${query.minVersion}"`)
      return clusters.filter((c) => {
        const rank = versionRank(c.version)
        // a cluster whose version was never learned is not evidence of being
        // current — count it, so an unprobed cluster shows up rather than hides
        return rank === null || rank < floor
      }).length
    }

    case 'crashloop': {
      const ids = await freshClusterIds(workspaceId, clusters, 'pods')
      return cachedCount(workspaceId, ids, 'pods', [
        eq(k8sResourceCache.status, 'CrashLoopBackOff'),
        ...objectFilters(query),
      ])
    }

    case 'pods-pending': {
      const ids = await freshClusterIds(workspaceId, clusters, 'pods')
      return cachedCount(workspaceId, ids, 'pods', [eq(k8sResourceCache.status, 'Pending'), ...objectFilters(query)])
    }

    case 'pod-status': {
      const ids = await freshClusterIds(workspaceId, clusters, 'pods')
      return cachedCount(workspaceId, ids, 'pods', [podStatusIn(query.statuses), ...objectFilters(query)])
    }

    case 'pod-restarts': {
      const ids = await freshClusterIds(workspaceId, clusters, 'pods')
      return cachedCount(workspaceId, ids, 'pods', [restartsAtLeast(query.minRestarts), ...objectFilters(query)])
    }

    case 'pvc-unbound': {
      const ids = await freshClusterIds(workspaceId, clusters, 'persistentvolumeclaims')
      return cachedCount(workspaceId, ids, 'persistentvolumeclaims', [
        ne(k8sResourceCache.status, 'Bound'),
        ...objectFilters(query),
      ])
    }

    case 'replicas-unavailable': {
      // the three workload kinds spell "ready" differently, so this one reads the
      // rows and compares in code instead of writing three jsonb casts
      const filters = objectFilters(query)
      let short = 0
      for (const kind of WORKLOAD_KINDS) {
        const ids = await freshClusterIds(workspaceId, clusters, kind)
        const rows = await cachedRowsFor(workspaceId, ids, kind, filters)
        for (const row of rows) {
          const detail = ((row.summary as { detail?: Record<string, unknown> })?.detail ?? {}) as Record<string, unknown>
          if (replicasShort(kind, detail)) short += 1
        }
      }
      return short
    }

    case 'cert-expiry':
      return certificatesExpiring(clusters, query)
  }
}

/**
 * cert-manager Certificates expiring inside the window. This is the one live
 * read here: certificates are not a cached kind, and the alternative — parsing
 * `kubernetes.io/tls` secret bodies — would mean pulling private key material
 * through the platform to answer a question about an expiry date.
 *
 * A cluster without the CRD is skipped rather than counted as zero; if NO
 * cluster has it, the check throws, because "cert-manager is not installed" is
 * an answer the operator needs to see instead of a permanently green rule.
 */
async function certificatesExpiring(clusters: ClusterRow[], query: K8sAlertQuery): Promise<number> {
  const deadline = Date.now() + query.withinDays * 24 * 3600_000
  let counted = 0
  let answered = 0
  const failures: string[] = []

  for (const cluster of clusters) {
    try {
      const { items } = await listCustomResources(cluster, {
        group: 'cert-manager.io',
        version: 'v1',
        plural: 'certificates',
        ...(query.namespace && !query.namespace.includes('*') ? { namespace: query.namespace } : {}),
        limit: 500,
      })
      answered += 1
      for (const item of items) {
        const status = (item as { status?: { notAfter?: string } }).status
        if (!status?.notAfter) continue
        const notAfter = new Date(status.notAfter).getTime()
        if (Number.isFinite(notAfter) && notAfter <= deadline) counted += 1
      }
    } catch (err) {
      failures.push(`${cluster.name}: ${(err as Error).message}`)
    }
  }

  if (answered === 0) {
    throw new Error(`no cluster answered for cert-manager certificates (${failures.join('; ') || 'none reachable'})`)
  }
  return counted
}
