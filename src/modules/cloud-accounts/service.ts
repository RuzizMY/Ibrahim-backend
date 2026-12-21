import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { oauthAccessToken } from '../connect/oauth.js'

export type CloudAccountRow = typeof cloudAccounts.$inferSelect

/** Load a workspace-scoped cloud account or 404 (row-level RBAC). */
export async function loadAccount(workspaceId: string, id: string): Promise<CloudAccountRow> {
  const [row] = await db
    .select()
    .from(cloudAccounts)
    .where(and(eq(cloudAccounts.id, id), eq(cloudAccounts.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('cloud_account', id)
  return row
}

/** Made by "Connect with X" (docs/CONNECT_APPS.md §4.6): the credential is a grant we refresh, not a pasted key. */
export const isConnectedAccount = (row: Pick<CloudAccountRow, 'config'>): boolean =>
  (row.config as Record<string, unknown>).connectedVia === 'oauth'

/** Made by Connect AWS (§4.7): a read-only role from a CloudFormation stack, assumed with our external id. */
export const isStackConnectedAccount = (row: Pick<CloudAccountRow, 'config'>): boolean =>
  (row.config as Record<string, unknown>).connectedVia === 'cloudformation'

/**
 * Decrypted secret map — for provider driver calls only, never serialization.
 * A connected account answers with its current access token (refreshed when it is
 * about to expire) under the key its provider's form writes — `apiToken` for
 * Cloudflare, `token` for DigitalOcean — so no caller has to know how it was added. The refresh token never leaves connect/oauth.ts.
 */
export async function loadAccountSecrets(id: string): Promise<Record<string, string>> {
  const stored = await vault.getAll('cloud', id)
  if (!stored.oauth) return stored
  const [row] = await db
    .select({ workspaceId: cloudAccounts.workspaceId, provider: cloudAccounts.provider })
    .from(cloudAccounts)
    .where(eq(cloudAccounts.id, id))
    .limit(1)
  if (!row) throw errors.notFound('cloud_account', id)
  const key = row.provider === 'cloudflare' ? 'apiToken' : 'token'
  return { [key]: await oauthAccessToken({ workspaceId: row.workspaceId, ownerType: 'cloud', ownerId: id }) }
}

/**
 * API shape (§14.2): entity + config; secret material reduced to presence flags
 * `{ [key]: { set: true } }` from the vault — plaintext never serialized.
 */
export async function serializeAccount(row: CloudAccountRow): Promise<Record<string, unknown>> {
  const stored = await vault.listKeys('cloud', row.id)
  const masked = Object.fromEntries(stored.map((s) => [s.key, { set: true }]))
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    provider: row.provider,
    config: row.config,
    secrets: masked,
    status: row.status,
    statusMessage: row.statusMessage,
    lastCheckedAt: row.lastCheckedAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/**
 * DELETE dependency registry: a cloud account cannot be deleted while referenced
 * (e.g. infra nodes provisioned against it). Later plans append checks
 * (append-only — safe for parallel waves).
 */
export interface DependentRef {
  type: string
  id: string
  name: string
}
type DependentCheck = (workspaceId: string, accountId: string) => Promise<DependentRef[]>
const checks: DependentCheck[] = []

export function registerAccountDependentCheck(check: DependentCheck): void {
  checks.push(check)
}

export async function findAccountDependents(workspaceId: string, accountId: string): Promise<DependentRef[]> {
  const results = await Promise.all(checks.map((c) => c(workspaceId, accountId)))
  return results.flat()
}
