import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { connectorSpec } from './registry.js'

export type DataSourceRow = typeof dataSources.$inferSelect

export function parseConfig(type: string, raw: unknown): Record<string, string> {
  const spec = connectorSpec(type)
  if (!spec) throw errors.badRequest('unknown_connector_type', `Unknown connector type "${type}"`)
  const parsed = spec.config.safeParse(raw ?? {})
  if (!parsed.success) {
    throw errors.badRequest('invalid_config', `Invalid ${type} config`, { issues: parsed.error.issues })
  }
  return parsed.data
}

export function validateSecretKeys(type: string, secretsBody: Record<string, string | null>): void {
  const spec = connectorSpec(type)!
  const unknown = Object.keys(secretsBody).filter((k) => !spec.secretKeys.includes(k))
  if (unknown.length > 0) {
    throw errors.badRequest('unknown_secret_keys', `Unknown secret keys for ${type}: ${unknown.join(', ')}`, {
      allowed: [...spec.secretKeys],
    })
  }
}

export async function applySecretWrites(
  workspaceId: string,
  sourceId: string,
  writes: Record<string, string | null>,
): Promise<void> {
  for (const [key, value] of Object.entries(writes)) {
    if (value === null) await vault.remove('data_source', sourceId, key)
    else await vault.put(workspaceId, 'data_source', sourceId, key, value)
  }
}

export const isSlugConflict = (err: unknown): boolean =>
  err instanceof Error && 'code' in err && (err as { code: string }).code === '23505'

export interface CreateDataSourceArgs {
  workspaceId: string
  actorId: string
  ip?: string
  slug: string
  name: string
  type: string
  config: Record<string, unknown>
  secrets: Record<string, string | null>
}

/**
 * Validate, insert, store secrets and audit one data source. Shared by
 * `POST /data-sources` and flows that provision a connector on the user's
 * behalf (e.g. the Apache Fineract server deploy). Health scheduling stays
 * with the caller.
 */
export async function createDataSource(args: CreateDataSourceArgs): Promise<DataSourceRow> {
  const spec = connectorSpec(args.type)
  if (!spec) throw errors.badRequest('unknown_connector_type', `Unknown connector type "${args.type}"`)
  const config = parseConfig(args.type, args.config)
  validateSecretKeys(args.type, args.secrets)

  let row: DataSourceRow | undefined
  try {
    ;[row] = await db
      .insert(dataSources)
      .values({
        workspaceId: args.workspaceId,
        slug: args.slug,
        name: args.name,
        type: args.type,
        category: spec.category, // derived, never client-supplied (§5.1)
        config,
        createdBy: args.actorId,
      })
      .returning()
  } catch (err) {
    if (isSlugConflict(err)) throw errors.conflict('slug_taken', `Slug "${args.slug}" is already in use`)
    throw err
  }
  if (!row) throw errors.internal('data source insert failed')

  await applySecretWrites(args.workspaceId, row.id, args.secrets)
  await writeAudit({
    workspaceId: args.workspaceId,
    actorId: args.actorId,
    action: 'connector.create',
    resourceType: 'data_source',
    resourceId: row.id,
    metadata: { slug: args.slug, type: args.type },
    ip: args.ip,
  })
  return row
}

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
 * HMAC key for a signed outbound webhook (workflow / state-machine `signingSourceId`).
 * Only a bearer source's own `signingSecret` — never another connector's key (slack's
 * `signingSecret` verifies Slack's requests to us). Naming a source without one fails
 * loudly: the author asked for signed deliveries.
 */
export async function loadWebhookSigningSecret(workspaceId: string, sourceId: string): Promise<string> {
  const source = await loadSource(workspaceId, sourceId)
  if (source.type !== 'bearer') {
    throw errors.badRequest('wrong_source_type', 'signingSourceId must reference a bearer (webhook) source')
  }
  const { signingSecret } = await loadSourceSecrets(source.id)
  if (!signingSecret) throw errors.badRequest('missing_secret', 'bearer source has no signingSecret secret')
  return signingSecret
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
