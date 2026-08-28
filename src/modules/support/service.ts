import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import {
  supportCaseCounters,
  supportCases,
  supportCaseEvents,
  supportChannels,
  supportContacts,
  supportCaseTasks,
  supportCustomers,
  supportSlaPolicies,
} from '../../db/schema/support.js'
import { users } from '../../db/schema/auth.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import type { CasePriority, SlaTargets } from './schemas.js'

export type CustomerRow = typeof supportCustomers.$inferSelect
export type ContactRow = typeof supportContacts.$inferSelect
export type CaseRow = typeof supportCases.$inferSelect
export type CaseTaskRow = typeof supportCaseTasks.$inferSelect
export type SlaPolicyRow = typeof supportSlaPolicies.$inferSelect

export async function loadCustomer(workspaceId: string, id: string): Promise<CustomerRow> {
  const [row] = await db
    .select()
    .from(supportCustomers)
    .where(and(eq(supportCustomers.id, id), eq(supportCustomers.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('customer', id)
  return row
}

export async function loadContact(workspaceId: string, id: string): Promise<ContactRow> {
  const [row] = await db
    .select()
    .from(supportContacts)
    .where(and(eq(supportContacts.id, id), eq(supportContacts.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('contact', id)
  return row
}

export async function loadCase(workspaceId: string, id: string): Promise<CaseRow> {
  const [row] = await db
    .select()
    .from(supportCases)
    .where(and(eq(supportCases.id, id), eq(supportCases.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('case', id)
  return row
}

export async function loadTask(workspaceId: string, id: string): Promise<CaseTaskRow> {
  const [row] = await db
    .select()
    .from(supportCaseTasks)
    .where(and(eq(supportCaseTasks.id, id), eq(supportCaseTasks.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('case task', id)
  return row
}

export async function loadSlaPolicy(workspaceId: string, id: string): Promise<SlaPolicyRow> {
  const [row] = await db
    .select()
    .from(supportSlaPolicies)
    .where(and(eq(supportSlaPolicies.id, id), eq(supportSlaPolicies.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('SLA policy', id)
  return row
}

/**
 * Allocate the next per-workspace case number. Upsert bumps `next` atomically;
 * both branches return the post-bump value, so the allocated number is next-1.
 */
export async function nextCaseNumber(workspaceId: string): Promise<number> {
  const [row] = await db
    .insert(supportCaseCounters)
    .values({ workspaceId, next: 2 })
    .onConflictDoUpdate({
      target: supportCaseCounters.workspaceId,
      set: { next: sql`${supportCaseCounters.next} + 1` },
    })
    .returning({ next: supportCaseCounters.next })
  if (!row) throw errors.internal('case number allocation failed')
  return row.next - 1
}

/** Append one immutable timeline row. Fire from every significant change. */
export async function recordCaseEvent(input: {
  workspaceId: string
  caseId: string
  type: string
  actorId?: string | null
  actorName?: string
  message?: string
  data?: Record<string, unknown>
}): Promise<void> {
  await db.insert(supportCaseEvents).values({
    workspaceId: input.workspaceId,
    caseId: input.caseId,
    type: input.type,
    actorId: input.actorId ?? null,
    actorName: input.actorName ?? '',
    message: input.message ?? '',
    data: input.data ?? {},
  })
}

/** Display name for the acting user — timeline rows keep it denormalized. */
export async function userName(userId: string | undefined | null): Promise<string> {
  if (!userId) return ''
  const [row] = await db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1)
  return row?.name ?? ''
}

/** The policy stamped on cases that arrive with no explicit slaPolicyId. */
export async function defaultSlaPolicy(workspaceId: string): Promise<SlaPolicyRow | null> {
  const [row] = await db
    .select()
    .from(supportSlaPolicies)
    .where(
      and(
        eq(supportSlaPolicies.workspaceId, workspaceId),
        eq(supportSlaPolicies.isDefault, true),
        eq(supportSlaPolicies.enabled, true),
      ),
    )
    .limit(1)
  return row ?? null
}

/**
 * Compute due timestamps from a policy's per-priority targets, anchored at the
 * case's creation. Called at create and again on priority/policy change — the
 * anchor never moves, so re-stamping is deterministic.
 */
export function slaDueTimes(
  policy: SlaPolicyRow | null,
  priority: CasePriority,
  anchorIso: string,
): { firstResponseDueAt: string | null; resolutionDueAt: string | null } {
  const target = policy ? (policy.targets as SlaTargets)[priority] : undefined
  if (!policy || !target) return { firstResponseDueAt: null, resolutionDueAt: null }
  const anchor = new Date(anchorIso).getTime()
  return {
    firstResponseDueAt: new Date(anchor + target.firstResponseMinutes * 60_000).toISOString(),
    resolutionDueAt: new Date(anchor + target.resolutionMinutes * 60_000).toISOString(),
  }
}

export type SlaClockState = 'none' | 'ok' | 'at_risk' | 'breached' | 'met'

function clockState(dueAt: string | null, satisfiedAt: string | null, now: number): SlaClockState {
  if (!dueAt) return 'none'
  const due = new Date(dueAt).getTime()
  if (satisfiedAt) return new Date(satisfiedAt).getTime() <= due ? 'met' : 'breached'
  if (now > due) return 'breached'
  // at risk once less than 30 minutes or 20% of the window remains
  const remaining = due - now
  if (remaining < 30 * 60_000) return 'at_risk'
  return 'ok'
}

// PLAN_10 Phase 3 — a connector wired to a support channel cannot be deleted
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({ id: supportChannels.id, name: supportChannels.name })
    .from(supportChannels)
    .where(and(eq(supportChannels.workspaceId, workspaceId), eq(supportChannels.sourceId, sourceId)))
  return rows.map((row) => ({ type: 'support_channel', id: row.id, name: row.name }))
})

/** Live SLA read-model for one case — computed at serialize time, never stored. */
export function slaState(row: CaseRow): { firstResponse: SlaClockState; resolution: SlaClockState } {
  const now = Date.now()
  const terminal = row.status === 'closed' || row.status === 'cancelled'
  return {
    firstResponse: clockState(row.firstResponseDueAt, row.firstResponseAt, now),
    resolution: terminal && !row.resolvedAt ? 'none' : clockState(row.resolutionDueAt, row.resolvedAt, now),
  }
}
