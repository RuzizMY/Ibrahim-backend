import { and, desc, eq, inArray, or } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { workspaceMembers } from '../../db/schema/auth.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { cloudRecommendationStates, cloudSavedViews } from '../../db/schema/cloud-workspace.js'
import { errors } from '../../lib/errors.js'
import type { Provider } from '../cloud-accounts/registry.js'
import type { CloudResource } from '../cloud-accounts/drivers.js'
import { REVIEW_STATES, infraAccountsOf, matchesFilter, readInventory, resourceTags, type OverviewFilter, type ReviewState } from './overview.js'

/**
 * docs/CLOUD.md — what the Cloud workspace REMEMBERS: saved views (a tab plus
 * a filter) and the review state of a finding. Everything else on the page is
 * recomputed from the providers on read; these two are the only rows.
 */

// --- saved views -------------------------------------------------------------

export const CLOUD_TABS = ['overview', 'architecture', 'resources', 'costs', 'compare'] as const

export const viewFilterSchema = z
  .object({
    accountIds: z.array(z.string().uuid()).max(50).optional(),
    regions: z.array(z.string().min(1).max(40)).max(30).optional(),
    types: z.array(z.string().min(1).max(30)).max(10).optional(),
    tags: z
      .array(z.object({ key: z.string().min(1).max(128), value: z.string().max(256).optional() }).strict())
      .max(10)
      .optional(),
    /** Architecture: fade nodes that report a normal status */
    problemsOnly: z.boolean().optional(),
  })
  .strict()

export type ViewFilter = z.infer<typeof viewFilterSchema>

export const createViewSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().max(500).default(''),
    tab: z.enum(CLOUD_TABS).default('overview'),
    filters: viewFilterSchema.default({}),
    shared: z.boolean().default(true),
  })
  .strict()

export const updateViewSchema = createViewSchema.partial().strict()

type ViewRow = typeof cloudSavedViews.$inferSelect

export function serializeView(row: ViewRow, userId: string) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    tab: row.tab,
    filters: row.filters as ViewFilter,
    shared: row.shared,
    createdBy: row.createdBy,
    mine: row.createdBy === userId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** Shared views plus the caller's own private ones. */
export async function listViews(workspaceId: string, userId: string) {
  const rows = await db
    .select()
    .from(cloudSavedViews)
    .where(and(eq(cloudSavedViews.workspaceId, workspaceId), or(eq(cloudSavedViews.shared, true), eq(cloudSavedViews.createdBy, userId))))
    .orderBy(desc(cloudSavedViews.updatedAt))
    .limit(200)
  return rows.map((r) => serializeView(r, userId))
}

/** A private view is invisible to everyone but its author — 404, not 403, so it is not enumerable. */
export async function loadView(workspaceId: string, userId: string, id: string): Promise<ViewRow> {
  const [row] = await db
    .select()
    .from(cloudSavedViews)
    .where(and(eq(cloudSavedViews.id, id), eq(cloudSavedViews.workspaceId, workspaceId)))
    .limit(1)
  if (!row || (!row.shared && row.createdBy !== userId)) throw errors.notFound('cloud_view', id)
  return row
}

/** A filter naming an account must name THIS workspace's accounts. */
export async function assertAccountsInWorkspace(workspaceId: string, ids: string[] | undefined): Promise<void> {
  if (!ids?.length) return
  const rows = await db
    .select({ id: cloudAccounts.id })
    .from(cloudAccounts)
    .where(and(eq(cloudAccounts.workspaceId, workspaceId), inArray(cloudAccounts.id, ids)))
  const found = new Set(rows.map((r) => r.id))
  const missing = ids.filter((id) => !found.has(id))
  if (missing.length) throw errors.badRequest('unknown_cloud_account', 'The view names accounts this workspace does not have', { missing })
}

// --- review state ------------------------------------------------------------

export const reviewBodySchema = z
  .object({
    state: z.enum(REVIEW_STATES),
    assigneeId: z.string().uuid().nullable().optional(),
    note: z.string().max(2000).optional(),
    /** dismiss for N days; absent with `dismissed` = for good */
    snoozeDays: z.number().int().min(1).max(365).optional(),
    /** Schedule is a plan, not proof a cloud change has happened. */
    scheduledFor: z.string().datetime({ offset: true }).nullable().optional(),
    estimatedMonthlySaving: z.number().nonnegative().nullable().optional(),
    realizedMonthlySaving: z.number().nonnegative().nullable().optional(),
    savingCurrency: z.string().trim().length(3).toUpperCase().nullable().optional(),
    // snapshot labels — what the decision was about, as it read at the time
    kind: z.string().min(1).max(60),
    title: z.string().min(1).max(500),
    accountId: z.string().uuid().nullable().optional(),
    resourceId: z.string().max(512).nullable().optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (b.state === 'assigned' && !b.assigneeId) {
      ctx.addIssue({ code: 'custom', path: ['assigneeId'], message: 'Assigning needs an assignee' })
    }
    if (b.snoozeDays && b.state !== 'dismissed') {
      ctx.addIssue({ code: 'custom', path: ['snoozeDays'], message: 'Only a dismissal can be snoozed' })
    }
    if (b.state === 'scheduled' && !b.scheduledFor) {
      ctx.addIssue({ code: 'custom', path: ['scheduledFor'], message: 'Scheduling needs a date and time' })
    }
    if (b.state === 'verified' && b.realizedMonthlySaving == null) {
      ctx.addIssue({ code: 'custom', path: ['realizedMonthlySaving'], message: 'Verification needs a measured monthly saving' })
    }
    if ((b.estimatedMonthlySaving != null || b.realizedMonthlySaving != null) && !b.savingCurrency) {
      ctx.addIssue({ code: 'custom', path: ['savingCurrency'], message: 'A saving needs its currency' })
    }
  })

/** Fingerprints are server-derived and opaque; this only keeps them well-formed. */
export const fingerprintSchema = z.string().min(3).max(600).regex(/^[a-z-]+:[^\s]+$/)

export async function reviewMap(workspaceId: string): Promise<Map<string, ReviewState>> {
  const rows = await db
    .select()
    .from(cloudRecommendationStates)
    .where(eq(cloudRecommendationStates.workspaceId, workspaceId))
    .limit(5000)
  return new Map(
    rows.map((r) => [
      r.fingerprint,
      {
        state: r.state as ReviewState['state'],
        assigneeId: r.assigneeId,
        note: r.note,
        snoozedUntil: r.snoozedUntil,
        decidedBy: r.decidedBy,
        decidedAt: r.decidedAt,
        scheduledFor: r.scheduledFor,
        implementedAt: r.implementedAt,
        verifiedAt: r.verifiedAt,
        estimatedMonthlySaving: r.estimatedMonthlySaving,
        realizedMonthlySaving: r.realizedMonthlySaving,
        savingCurrency: r.savingCurrency,
      },
    ]),
  )
}

export async function assertMember(workspaceId: string, userId: string): Promise<void> {
  const [row] = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .limit(1)
  if (!row) throw errors.badRequest('assignee_not_member', 'The assignee is not a member of this workspace')
}

export async function setReview(
  workspaceId: string,
  actorId: string,
  fingerprint: string,
  body: z.infer<typeof reviewBodySchema>,
) {
  if (body.accountId) await assertAccountsInWorkspace(workspaceId, [body.accountId])
  if (body.assigneeId) await assertMember(workspaceId, body.assigneeId)
  const [previous] = await db
    .select()
    .from(cloudRecommendationStates)
    .where(and(eq(cloudRecommendationStates.workspaceId, workspaceId), eq(cloudRecommendationStates.fingerprint, fingerprint)))
    .limit(1)
  const now = new Date()
  const values = {
    workspaceId,
    fingerprint,
    accountId: body.accountId ?? null,
    resourceId: body.resourceId ?? null,
    kind: body.kind,
    title: body.title,
    state: body.state,
    // reopening clears the assignee; assigning keeps it; other states keep whoever had it
    assigneeId: body.state === 'open' ? null : (body.assigneeId ?? null),
    note: body.note ?? '',
    snoozedUntil:
      body.state === 'dismissed' && body.snoozeDays ? new Date(now.getTime() + body.snoozeDays * 86_400_000).toISOString() : null,
    decidedBy: actorId,
    decidedAt: now.toISOString(),
    scheduledFor: body.state === 'scheduled' ? body.scheduledFor! : (previous?.scheduledFor ?? null),
    implementedAt: body.state === 'implemented' ? now.toISOString() : (previous?.implementedAt ?? null),
    verifiedAt: body.state === 'verified' ? now.toISOString() : (previous?.verifiedAt ?? null),
    estimatedMonthlySaving: body.estimatedMonthlySaving ?? previous?.estimatedMonthlySaving ?? null,
    realizedMonthlySaving: body.realizedMonthlySaving ?? previous?.realizedMonthlySaving ?? null,
    savingCurrency: body.savingCurrency ?? previous?.savingCurrency ?? null,
  }
  const [row] = await db
    .insert(cloudRecommendationStates)
    .values(values)
    .onConflictDoUpdate({
      target: [cloudRecommendationStates.workspaceId, cloudRecommendationStates.fingerprint],
      set: { ...values, updatedAt: now.toISOString() },
    })
    .returning()
  return row!
}

export async function listReviews(workspaceId: string, q: { state?: string; assigneeId?: string }) {
  const where = [eq(cloudRecommendationStates.workspaceId, workspaceId)]
  if (q.state) where.push(eq(cloudRecommendationStates.state, q.state))
  if (q.assigneeId) where.push(eq(cloudRecommendationStates.assigneeId, q.assigneeId))
  return db
    .select()
    .from(cloudRecommendationStates)
    .where(and(...where))
    .orderBy(desc(cloudRecommendationStates.decidedAt))
    .limit(500)
}

// --- cross-account resource search ------------------------------------------------

export interface SearchHit {
  accountId: string
  accountName: string
  provider: Provider
  resource: CloudResource
  /** which field matched — the reader sees why it is in the list */
  matched: 'name' | 'id' | 'type' | 'region' | 'tag'
}

/** Pure: does `r` match `q`, and on what. Tags match `key=value` or a bare value. */
export function matchResource(r: CloudResource, q: string): SearchHit['matched'] | null {
  const needle = q.trim().toLowerCase()
  if (!needle) return null
  if (r.name.toLowerCase().includes(needle)) return 'name'
  if (r.id.toLowerCase().includes(needle)) return 'id'
  const service = typeof r.metadata?.service === 'string' ? r.metadata.service : ''
  if (r.type === needle || service.toLowerCase() === needle) return 'type'
  if ((r.region ?? '').toLowerCase().startsWith(needle)) return 'region'
  const [k, v] = needle.includes('=') ? needle.split('=', 2) : [null, needle]
  for (const [tk, tv] of Object.entries(resourceTags(r))) {
    if (k != null ? tk.toLowerCase() === k && tv.toLowerCase().includes(v!) : tv.toLowerCase().includes(v!)) return 'tag'
  }
  return null
}

/**
 * Searches every account's CACHED inventory (the overview's read), so typing
 * in a box never fans out to six providers per keystroke. An account that
 * cannot be read is named in `unreadable`, never silently missing.
 */
export async function searchResources(redis: Redis, workspaceId: string, q: string, filter: OverviewFilter, limit: number) {
  let rows = await db.select().from(cloudAccounts).where(infraAccountsOf(workspaceId)).limit(50)
  if (filter.accountIds?.length) rows = rows.filter((r) => filter.accountIds!.includes(r.id))
  const reads = await Promise.allSettled(rows.map((row) => readInventory(redis, row)))
  const hits: SearchHit[] = []
  const unreadable: Array<{ accountId: string; name: string; error: string }> = []
  let total = 0
  reads.forEach((read, i) => {
    const row = rows[i]!
    if (read.status === 'rejected') {
      unreadable.push({ accountId: row.id, name: row.name, error: read.reason instanceof Error ? read.reason.message : String(read.reason) })
      return
    }
    for (const r of read.value.items) {
      if (!matchesFilter(r, filter)) continue
      const matched = matchResource(r, q)
      if (!matched) continue
      total++
      if (hits.length < limit) hits.push({ accountId: row.id, accountName: row.name, provider: row.provider as Provider, resource: r, matched })
    }
  })
  return { items: hits, total, unreadable }
}
