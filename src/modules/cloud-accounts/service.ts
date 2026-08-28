import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'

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

/** Decrypted secret map — for provider driver calls only, never serialization. */
export async function loadAccountSecrets(id: string): Promise<Record<string, string>> {
  return vault.getAll('cloud', id)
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
