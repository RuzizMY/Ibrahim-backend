import { z } from 'zod'
import { CASE_STATUSES, type CaseStatus } from '../support/schemas.js'
import type { RemoteRecord } from './provider.js'

/**
 * TRACKER_SYNC.md §5.1 / §7.2 — the sync settings and the two decisions made from
 * them: which remote status a case status becomes, and which case status (if any)
 * a remote status becomes.
 *
 * Stored as ONE JSON string in the connector's flat config (`sync`), the same way
 * Notion's roles are. Absent reads as the defaults below, so a connector saved
 * before step 4 pushes notes, pulls comments, and maps no status at all — a status
 * moves only once somebody mapped it.
 */

const caseStatus = z.enum(CASE_STATUSES)

export const syncSettingsSchema = z
  .object({
    /** case status → remote status id (or name) */
    statusOut: z.record(caseStatus, z.string().max(200)).default({}),
    /** remote status id (or name) → case status */
    statusIn: z.record(z.string().max(200), caseStatus).default({}),
    /** what a remote status in the DONE category does when nothing above maps it */
    onDone: z.enum(['none', 'resolve', 'waiting_customer']).default('none'),
    onDoneFor: z.enum(['incidents', 'all']).default('incidents'),
    /** `poll`: the tracker cannot reach PUBLIC_URL, so reconcile is the only way in */
    mode: z.enum(['webhook', 'poll']).default('webhook'),
    pushNotes: z.boolean().default(true),
    pullComments: z.boolean().default(true),
    pollMinutes: z.number().int().min(2).max(1440).default(10),
  })
  .strict()

export type SyncSettings = z.infer<typeof syncSettingsSchema>

export const DEFAULT_SYNC: SyncSettings = syncSettingsSchema.parse({})

/** A broken or absent `sync` field reads as the defaults — never as a thrown sync. */
export function parseSync(raw: string | undefined): SyncSettings {
  if (!raw) return DEFAULT_SYNC
  try {
    const parsed = syncSettingsSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : DEFAULT_SYNC
  } catch {
    return DEFAULT_SYNC
  }
}

export const FINISHED_STATUSES: CaseStatus[] = ['resolved', 'closed', 'cancelled']

/** case status → what to hand `provider.setStatus`, or null: unmapped sends nothing (§7.2) */
export function outboundRef(s: SyncSettings, status: string): string | null {
  return s.statusOut[status as CaseStatus]?.trim() || null
}

/**
 * A remote status change → the case status it implies, or null for "timeline only".
 *
 * A finished case is never reopened by a tracker. An explicit mapping wins; after
 * that only the DONE category has an opinion, and its default is `none` — a closed
 * tracker row is not a confirmed fix, and for an incident a person decides it is over.
 */
export function inboundCaseStatus(
  s: SyncSettings,
  kase: { status: string; type: string },
  status: NonNullable<RemoteRecord['status']>,
): CaseStatus | null {
  if (FINISHED_STATUSES.includes(kase.status as CaseStatus)) return null
  const byName = Object.entries(s.statusIn).find(([k]) => k.trim().toLowerCase() === status.name.trim().toLowerCase())?.[1]
  const mapped = s.statusIn[status.id] ?? byName
  if (mapped) return mapped === kase.status ? null : mapped
  if (status.category !== 'done' || s.onDone === 'none') return null
  if (s.onDoneFor === 'incidents' && kase.type !== 'incident') return null
  const next: CaseStatus = s.onDone === 'resolve' ? 'resolved' : 'waiting_customer'
  return next === kase.status ? null : next
}
