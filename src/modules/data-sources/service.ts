import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { connectorSpec } from './registry.js'

export type DataSourceRow = typeof dataSources.$inferSelect

/** Load a workspace-scoped source or 404 (row-level RBAC, §22.9). */
export async function loadSource(workspaceId: string, id: string): Promise<DataSourceRow> {
  const [row] = await db
    .select()
    .from(dataSources)
    .where(and(eq(dataSources.id, id), eq(dataSources.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('data source', id)
  return row
}

export async function loadSourceSecrets(sourceId: string): Promise<Record<string, string>> {
  return vault.getAll('data_source', sourceId)
}

/**
 * API shape (§5.1): entity + config; secret fields masked as
 * `{ set, secretId? }` (§3.3) — plaintext never serialized.
 */
export async function serializeSource(row: DataSourceRow): Promise<Record<string, unknown>> {
  const spec = connectorSpec(row.type)
  const stored = await vault.listKeys('data_source', row.id)
  const byKey = new Map(stored.map((s) => [s.key, s.id]))
  const declared = new Set([...(spec?.secretKeys ?? []), ...byKey.keys()])
  const masked = Object.fromEntries(
    [...declared].map((key) => {
      const secretId = byKey.get(key)
      return [key, secretId ? { set: true, secretId } : { set: false }]
    }),
  )
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    slug: row.slug,
    name: row.name,
    type: row.type,
    category: row.category,
    status: row.status,
    statusMessage: row.statusMessage,
    lastCheckedAt: row.lastCheckedAt,
    config: row.config,
    secrets: masked,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}
