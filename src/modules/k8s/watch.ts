import { and, eq, lt, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { k8sResourceCache } from '../../db/schema/k8s.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { createRedis } from '../../redis.js'
import type { ClusterRow } from './client.js'
import { listResources } from './reader.js'
import { K8S_CACHED_KINDS, type K8sKind } from './schemas.js'

/**
 * PLAN_5 K1 — the resource cache, filled by polling.
 *
 * The plan's own risk register (§8) says informers on 100+ clusters from one
 * process will exhaust memory, so K1 ships **poll-first**: one bounded list per
 * hot kind per interval, written into `k8s_resource_cache`. Every live read still
 * goes to the API server; this table exists so fleet-wide views and a briefly
 * unreachable cluster both have something truthful to render.
 *
 * Moving to watch later changes only this file — the cache shape and the SSE
 * channel are the contract, not the mechanism.
 */

let syncRedis: Redis | null = null

function redis(): Redis {
  if (!syncRedis) syncRedis = createRedis('k8s-sync')
  return syncRedis
}

export function closeK8sSync(): void {
  syncRedis?.disconnect()
  syncRedis = null
}

/** SSE channel per cluster — the ticket mechanism and authorizer live in routes.ts. */
export const clusterChannel = (clusterId: string): string => `k8s:cluster:${clusterId}`

export interface SyncResult {
  clusterId: string
  kinds: Array<{ kind: K8sKind; count: number; error?: string }>
  upserted: number
  removed: number
}

/**
 * One pass over the cached kinds. Rows are stamped with `seenAt` and anything for
 * this (cluster, kind) older than the pass start is deleted — a delete in the
 * cluster becomes a delete here without needing a separate delete feed.
 *
 * A kind that fails is recorded and skipped; its rows are left alone rather than
 * swept, because "I could not list pods" must never read as "there are no pods".
 */
export async function syncClusterCache(cluster: ClusterRow): Promise<SyncResult> {
  const startedAt = new Date().toISOString()
  const kinds: SyncResult['kinds'] = []
  let upserted = 0
  let removed = 0

  for (const kind of K8S_CACHED_KINDS) {
    try {
      const { items } = await listResources(cluster, kind, { limit: config.K8S_SYNC_MAX_ITEMS_PER_KIND })
      if (items.length > 0) {
        const values = items.map((item) => ({
          workspaceId: cluster.workspaceId,
          clusterId: cluster.id,
          kind,
          apiVersion: item.apiVersion,
          namespace: item.namespace ?? '',
          name: item.name,
          uid: item.uid,
          resourceVersion: item.resourceVersion,
          status: item.status,
          summary: item as unknown as Record<string, unknown>,
          labels: item.labels,
          seenAt: startedAt,
        }))
        // chunked: one statement per 500 rows keeps the parameter count well under
        // the postgres 65535 bind limit on a busy cluster
        for (let i = 0; i < values.length; i += 500) {
          const chunk = values.slice(i, i + 500)
          await db
            .insert(k8sResourceCache)
            .values(chunk)
            .onConflictDoUpdate({
              target: [
                k8sResourceCache.clusterId,
                k8sResourceCache.kind,
                k8sResourceCache.namespace,
                k8sResourceCache.name,
              ],
              set: {
                apiVersion: sql`excluded.api_version`,
                uid: sql`excluded.uid`,
                resourceVersion: sql`excluded.resource_version`,
                status: sql`excluded.status`,
                summary: sql`excluded.summary`,
                labels: sql`excluded.labels`,
                seenAt: sql`excluded.seen_at`,
              },
            })
          upserted += chunk.length
        }
      }
      const gone = await db
        .delete(k8sResourceCache)
        .where(
          and(
            eq(k8sResourceCache.clusterId, cluster.id),
            eq(k8sResourceCache.kind, kind),
            lt(k8sResourceCache.seenAt, startedAt),
          ),
        )
        .returning({ id: k8sResourceCache.id })
      removed += gone.length
      kinds.push({ kind, count: items.length })
    } catch (err) {
      kinds.push({ kind, count: 0, error: (err as Error).message })
    }
  }

  await publishRealtimeEvent(
    redis(),
    clusterChannel(cluster.id),
    { clusterId: cluster.id, upserted, removed, kinds, at: startedAt },
    'k8s.cache.synced',
  )

  return { clusterId: cluster.id, kinds, upserted, removed }
}

/** Cached rows for one cluster — what the UI falls back to while a cluster is unreachable. */
export async function cachedResources(
  clusterId: string,
  kind: string,
  namespace?: string,
): Promise<Array<Record<string, unknown>>> {
  const where = [eq(k8sResourceCache.clusterId, clusterId), eq(k8sResourceCache.kind, kind)]
  if (namespace) where.push(eq(k8sResourceCache.namespace, namespace))
  const rows = await db
    .select()
    .from(k8sResourceCache)
    .where(and(...where))
  return rows.map((r) => ({ ...(r.summary as Record<string, unknown>), cachedAt: r.seenAt }))
}

export async function dropClusterCache(clusterId: string): Promise<void> {
  await db.delete(k8sResourceCache).where(eq(k8sResourceCache.clusterId, clusterId))
}
