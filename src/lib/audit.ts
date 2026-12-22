import { db } from '../db/index.js'
import { auditLogs } from '../db/schema/auth.js'
import { emitEvent } from '../events/index.js'

export interface AuditEntry {
  workspaceId: string
  actorId?: string | null
  action: string
  resourceType: string
  resourceId?: string | null
  metadata?: Record<string, unknown>
  ip?: string
}

/**
 * §4.5 audit log — append-only (§22.10). Also mirrored to the event store so
 * platform activity is searchable in Discover (§21).
 */
export async function writeAudit(entry: AuditEntry): Promise<void> {
  await db.insert(auditLogs).values({
    workspaceId: entry.workspaceId,
    actorId: entry.actorId ?? null,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId ?? null,
    metadata: entry.metadata ?? null,
    ip: entry.ip ?? null,
  })
  emitEvent({
    workspaceId: entry.workspaceId,
    kind: `audit.${entry.action}`,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId ?? '',
    actor: entry.actorId ?? undefined,
    payload: entry.metadata,
  })
}
