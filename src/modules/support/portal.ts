import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import {
  supportCaseMessages,
  supportCaseTasks,
  supportCases,
  supportChannels,
  supportContacts,
  supportCustomers,
  supportPortalSettings,
  supportPortalTokens,
} from '../../db/schema/support.js'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { loadSource, loadSourceSecrets } from '../data-sources/service.js'
import { sendNotificationDetailed } from '../data-sources/senders.js'
import { stripCommitTokens } from './commit-tokens.js'
import type { CaseRow } from './service.js'

/**
 * PLAN_10 Phase 7 — the customer-facing side of the support domain.
 *
 * Two rules hold everywhere in this file and its routes:
 *
 *   1. **A portal caller is not a workspace member.** The session carries a
 *      customer id, never a user id and never a role, so no amount of confusion
 *      downstream can turn a portal request into a staff request. The workspace
 *      is read from the session, never from a header the caller controls.
 *
 *   2. **Customer-safe is a serializer property, not a flag.** The functions
 *      below build the customer's view by *listing what is safe*, so a column
 *      added to `support_cases` later is invisible to the portal until someone
 *      deliberately adds it here. Internal notes, evidence, technical links, AI
 *      analysis, assignee identity and SLA internals never pass through.
 */

export const PORTAL_COOKIE = 'ibrahim_portal_sid'
const SESSION_PREFIX = 'psess:'
/** Portal sessions are shorter-lived than staff sessions by design. */
const SESSION_TTL_SECONDS = 12 * 3600
const MAX_LINK_TTL_MINUTES = 24 * 60

export interface PortalSession {
  workspaceId: string
  customerId: string
  contactId: string | null
  email: string
  createdAt: string
}

export type PortalSettingsRow = typeof supportPortalSettings.$inferSelect

// ── settings ────────────────────────────────────────────────────────────────

/** The workspace's portal config, materialised on first read. */
export async function loadPortalSettings(workspaceId: string): Promise<PortalSettingsRow> {
  const [existing] = await db
    .select()
    .from(supportPortalSettings)
    .where(eq(supportPortalSettings.workspaceId, workspaceId))
    .limit(1)
  if (existing) return existing
  const [created] = await db
    .insert(supportPortalSettings)
    .values({ workspaceId })
    .onConflictDoNothing({ target: supportPortalSettings.workspaceId })
    .returning()
  if (created) return created
  const [row] = await db
    .select()
    .from(supportPortalSettings)
    .where(eq(supportPortalSettings.workspaceId, workspaceId))
    .limit(1)
  if (!row) throw errors.internal('portal settings load failed')
  return row
}

/**
 * What an anonymous visitor may know before signing in: enough to render the
 * sign-in page under the tenant's branding, and nothing about the tenant's
 * customers. A disabled portal answers this too — with `enabled: false` — because
 * the alternative is a 404 that leaks nothing but also helps nobody.
 */
export const publicPortalSettings = (row: PortalSettingsRow) => ({
  enabled: row.enabled,
  brandName: row.brandName,
  brandColor: row.brandColor,
  welcomeMessage: row.welcomeMessage,
  allowCaseCreation: row.allowCaseCreation,
  knowledgeEnabled: row.knowledgeEnabled,
  /** false when no email channel is wired — the UI says so instead of failing on submit */
  signInAvailable: Boolean(row.loginChannelId),
})

export const adminPortalSettings = (row: PortalSettingsRow) => ({
  workspaceId: row.workspaceId,
  enabled: row.enabled,
  brandName: row.brandName,
  brandColor: row.brandColor,
  welcomeMessage: row.welcomeMessage,
  allowCaseCreation: row.allowCaseCreation,
  showTasks: row.showTasks,
  knowledgeEnabled: row.knowledgeEnabled,
  loginChannelId: row.loginChannelId,
  linkTtlMinutes: row.linkTtlMinutes,
  portalUrl: `${config.PORTAL_URL.replace(/\/$/, '')}/portal/support?workspace=${row.workspaceId}`,
  updatedBy: row.updatedBy,
  updatedAt: row.updatedAt,
})

// ── sessions ────────────────────────────────────────────────────────────────

export async function createPortalSession(
  redis: Redis,
  data: Omit<PortalSession, 'createdAt'>,
): Promise<string> {
  const sid = randomBytes(32).toString('base64url')
  await redis.set(
    SESSION_PREFIX + sid,
    JSON.stringify({ ...data, createdAt: new Date().toISOString() } satisfies PortalSession),
    'EX',
    SESSION_TTL_SECONDS,
  )
  return sid
}

/** Sliding expiry, same as the staff session. */
export async function getPortalSession(redis: Redis, sid: string): Promise<PortalSession | null> {
  const raw = await redis.get(SESSION_PREFIX + sid)
  if (!raw) return null
  await redis.expire(SESSION_PREFIX + sid, SESSION_TTL_SECONDS)
  return JSON.parse(raw) as PortalSession
}

export async function destroyPortalSession(redis: Redis, sid: string): Promise<void> {
  await redis.del(SESSION_PREFIX + sid)
}

// ── magic link ──────────────────────────────────────────────────────────────

const hashLinkToken = (token: string): string => createHash('sha256').update(token).digest('hex')

export interface PortalIdentity {
  customerId: string
  contactId: string | null
  email: string
  name: string
}

/**
 * Resolve an email address to a customer this workspace already knows. The portal
 * never creates a customer: a stranger who guesses an address must not be able to
 * make themselves one, and a customer who genuinely needs access is created by an
 * agent (or by the first email/SDK report they send).
 */
export async function identityByEmail(workspaceId: string, emailInput: string): Promise<PortalIdentity | null> {
  const email = emailInput.trim().toLowerCase()
  if (!email) return null

  const [customer] = await db
    .select({ id: supportCustomers.id, name: supportCustomers.name, email: supportCustomers.email })
    .from(supportCustomers)
    .where(and(eq(supportCustomers.workspaceId, workspaceId), eq(supportCustomers.email, email)))
    .limit(1)
  if (customer) return { customerId: customer.id, contactId: null, email, name: customer.name }

  const [contact] = await db
    .select({ id: supportContacts.id, customerId: supportContacts.customerId, name: supportContacts.name })
    .from(supportContacts)
    .where(and(eq(supportContacts.workspaceId, workspaceId), eq(supportContacts.email, email)))
    .limit(1)
  if (contact) return { customerId: contact.customerId, contactId: contact.id, email, name: contact.name }

  return null
}

/**
 * Mint a single-use sign-in link and mail it through the workspace's configured
 * email channel. Returns quietly on every failure the caller must not be able to
 * distinguish (unknown address, portal off) — the route answers 202 either way,
 * so the portal cannot be used to enumerate a tenant's customer list.
 */
export async function issueMagicLink(
  workspaceId: string,
  settings: PortalSettingsRow,
  identity: PortalIdentity,
  requestedIp: string,
): Promise<{ sent: boolean; reason?: string }> {
  if (!settings.loginChannelId) return { sent: false, reason: 'no login channel configured' }

  const [channel] = await db
    .select()
    .from(supportChannels)
    .where(and(eq(supportChannels.id, settings.loginChannelId), eq(supportChannels.workspaceId, workspaceId)))
    .limit(1)
  if (!channel || !channel.enabled || channel.kind !== 'email' || !channel.sourceId) {
    return { sent: false, reason: 'login channel is not a usable email channel' }
  }

  const token = randomBytes(32).toString('base64url')
  const ttl = Math.min(Math.max(settings.linkTtlMinutes, 1), MAX_LINK_TTL_MINUTES)
  await db.insert(supportPortalTokens).values({
    workspaceId,
    customerId: identity.customerId,
    contactId: identity.contactId,
    email: identity.email,
    tokenHash: hashLinkToken(token),
    expiresAt: new Date(Date.now() + ttl * 60_000).toISOString(),
    requestedIp,
  })

  const base = config.PORTAL_URL.replace(/\/$/, '')
  const url = `${base}/portal/support/verify?workspace=${workspaceId}&token=${encodeURIComponent(token)}`
  const brand = settings.brandName || 'Support'

  const source = await loadSource(workspaceId, channel.sourceId)
  const secrets = await loadSourceSecrets(source.id)
  await sendNotificationDetailed(source.type, source.config as Record<string, string>, secrets, {
    to: [identity.email],
    subject: `${brand} — your sign-in link`,
    text: [
      `Hello ${identity.name || ''}`.trim(),
      '',
      `Use this link to open your ${brand} portal. It works once and expires in ${ttl} minutes.`,
      '',
      url,
      '',
      'If you did not ask for this link, you can ignore this message.',
    ].join('\n'),
  })
  return { sent: true }
}

/**
 * Consume a link token. The lookup is by hash, and the single-use claim is the
 * conditional UPDATE — checking `usedAt` and then writing it would let two
 * concurrent verifies both succeed.
 */
export async function consumeMagicLink(
  workspaceId: string,
  token: string,
): Promise<PortalIdentity> {
  const hash = hashLinkToken(token)
  const [row] = await db
    .update(supportPortalTokens)
    .set({ usedAt: new Date().toISOString() })
    .where(
      and(
        eq(supportPortalTokens.tokenHash, hash),
        eq(supportPortalTokens.workspaceId, workspaceId),
        isNull(supportPortalTokens.usedAt),
        gt(supportPortalTokens.expiresAt, new Date().toISOString()),
      ),
    )
    .returning()
  if (!row) throw errors.unauthorized('This sign-in link is no longer valid. Request a new one.')

  // the hash comparison above is an index lookup, not a secret comparison; this
  // keeps the constant-time habit for the value we did carry around in memory
  const provided = Buffer.from(hash)
  const stored = Buffer.from(row.tokenHash)
  if (provided.length !== stored.length || !timingSafeEqual(provided, stored)) {
    throw errors.unauthorized('This sign-in link is no longer valid. Request a new one.')
  }

  const [customer] = await db
    .select({ name: supportCustomers.name })
    .from(supportCustomers)
    .where(and(eq(supportCustomers.id, row.customerId), eq(supportCustomers.workspaceId, workspaceId)))
    .limit(1)
  if (!customer) throw errors.unauthorized('This account is no longer available.')

  return { customerId: row.customerId, contactId: row.contactId, email: row.email, name: customer.name }
}

// ── customer-safe serializers ───────────────────────────────────────────────

/** Statuses the customer sees, collapsed from the internal set. */
const PUBLIC_STATUS: Record<string, string> = {
  new: 'received',
  triaged: 'received',
  assigned: 'in_progress',
  investigating: 'in_progress',
  waiting_customer: 'waiting_on_you',
  waiting_engineering: 'in_progress',
  waiting_approval: 'in_progress',
  resolved: 'resolved',
  closed: 'closed',
  cancelled: 'closed',
}

/**
 * The case as the customer may see it. Note what is *absent*: assignee, severity,
 * SLA due times, tags, metadata (which is where the AI analysis lives), the
 * internal status, and every outward id into the technical platform.
 *
 * Both free-text fields are stripped of commit tokens: `description` is editable
 * through `patchCaseSchema` and `resolutionSummary` is where an engineer names
 * what fixed it, and neither our repository layout nor a sha is the customer's.
 */
export const portalCase = (row: CaseRow) => ({
  id: row.id,
  key: `SUP-${row.number}`,
  title: row.title,
  description: stripCommitTokens(row.description),
  status: PUBLIC_STATUS[row.status] ?? 'in_progress',
  /** true while we are the ones who owe a reply — drives the portal's own nudge */
  awaitingYou: row.status === 'waiting_customer',
  priority: row.priority,
  channel: row.channel,
  resolutionSummary:
    row.status === 'resolved' || row.status === 'closed' ? stripCommitTokens(row.resolutionSummary) : '',
  resolvedAt: row.resolvedAt,
  closedAt: row.closedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  /** first-response promise, as a plain deadline — no clock state, no breach flag */
  firstResponseDueAt: row.firstResponseDueAt,
  /** kept internal-only on purpose; exposed here as a boolean the customer can act on */
  answered: Boolean(row.firstResponseAt),
})

/** Only the two directions the customer is part of. Internal notes never appear. */
export const portalMessage = (row: typeof supportCaseMessages.$inferSelect) => ({
  id: row.id,
  direction: row.direction as 'inbound' | 'outbound',
  /** "you" or the tenant's brand — never the agent's name or user id */
  author: row.direction === 'inbound' ? 'you' : 'support',
  /** internal notes never reach here, so this only ever catches an outbound body written elsewhere */
  body: stripCommitTokens(row.body),
  attachments: row.attachments,
  createdAt: row.createdAt,
})

/** Titles and done-state only — no assignee, no internal description. */
export const portalTask = (row: typeof supportCaseTasks.$inferSelect) => ({
  id: row.id,
  title: row.title,
  done: row.status === 'done',
  dueAt: row.dueAt,
})

/** The portal's own case list query — always narrowed to the session's customer. */
export async function portalCases(session: PortalSession, limit: number): Promise<CaseRow[]> {
  return db
    .select()
    .from(supportCases)
    .where(and(eq(supportCases.workspaceId, session.workspaceId), eq(supportCases.customerId, session.customerId)))
    .orderBy(desc(supportCases.createdAt))
    .limit(limit)
}

/**
 * Load one of the session customer's cases. A case belonging to another customer
 * is a 404, not a 403 — the portal must not confirm that a case number exists.
 */
export async function portalLoadCase(session: PortalSession, caseId: string): Promise<CaseRow> {
  const [row] = await db
    .select()
    .from(supportCases)
    .where(
      and(
        eq(supportCases.id, caseId),
        eq(supportCases.workspaceId, session.workspaceId),
        eq(supportCases.customerId, session.customerId),
      ),
    )
    .limit(1)
  if (!row) throw errors.notFound('case')
  return row
}
