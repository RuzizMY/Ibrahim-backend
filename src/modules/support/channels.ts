import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import {
  supportCases,
  supportCaseMessages,
  supportChannels,
  supportConversations,
  supportCustomers,
} from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { loadSource, loadSourceSecrets } from '../data-sources/service.js'
import { sendNotificationDetailed, type NotificationMessage, type SendResult } from '../data-sources/senders.js'
import { stripCommitTokens } from './commit-tokens.js'
import { CASE_PRIORITIES, CHANNEL_SOURCE_TYPES, type ChannelKind } from './schemas.js'
import { defaultSlaPolicy, nextCaseNumber, recordCaseEvent, slaDueTimes } from './service.js'
import { caseEventPayload, fireSupportWorkflows } from './workflow-triggers.js'
import { redactString } from './redact.js'

/**
 * PLAN_10 Phase 3 — channel adapters. Every provider webhook is normalized into
 * a SupportEvent here; the case engine below never sees provider payloads, and
 * providers never see case internals. Reply delivery goes back out through the
 * channel's linked dataSources connector via the shared notification senders —
 * support does not own a second credential store or send path.
 */

export type ChannelRow = typeof supportChannels.$inferSelect
export type ConversationRow = typeof supportConversations.$inferSelect

/** the unified event every adapter emits — the only shape the ingest engine accepts */
export interface SupportEvent {
  /** provider message id — dedup key across webhook retries; null when the provider has none */
  externalMessageId: string | null
  /** provider conversation key (chat id, channel:thread, phone). Email resolves via subject/In-Reply-To instead. */
  externalConversationId: string | null
  text: string
  subject?: string
  actor: { name?: string; email?: string; phone?: string; externalId?: string }
  /** whatever a reply needs, persisted on the conversation */
  address: Record<string, string>
  /** email threading header, when present */
  inReplyTo?: string | null
}

const line = (s: string, max = 140): string => {
  const first = s.trim().split('\n')[0] ?? ''
  return first.length > max ? `${first.slice(0, max - 3)}…` : first
}

const stripHtml = (html: string): string =>
  html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .trim()

// ── adapters: provider payload → SupportEvent | null (null = not ingest-worthy) ──

function parseTelegramUpdate(body: Record<string, any>): SupportEvent | null {
  const message = body?.message
  if (!message || message.from?.is_bot) return null
  const chatId = message.chat?.id != null ? String(message.chat.id) : null
  const text = typeof message.text === 'string' ? message.text : message.caption
  if (!chatId || !text) return null
  const from = message.from ?? {}
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || ''
  return {
    externalMessageId: message.message_id != null ? `${chatId}:${message.message_id}` : null,
    externalConversationId: chatId,
    text,
    actor: { name, externalId: from.id != null ? String(from.id) : undefined },
    address: { chatId },
  }
}

function parseSlackEvent(body: Record<string, any>): SupportEvent | null {
  if (body?.type !== 'event_callback') return null
  const event = body.event
  // only fresh human messages — edits, joins and our own bot posts must not loop back in
  if (!event || event.type !== 'message' || event.subtype || event.bot_id) return null
  const text = typeof event.text === 'string' ? event.text : ''
  if (!text || !event.channel || !event.ts) return null
  const threadTs = event.thread_ts ?? event.ts
  return {
    externalMessageId: `${event.channel}:${event.ts}`,
    externalConversationId: `${event.channel}:${threadTs}`,
    text,
    actor: { externalId: event.user ? String(event.user) : undefined },
    address: { channel: String(event.channel), threadTs: String(threadTs) },
  }
}

function parseWhatsAppPayload(body: Record<string, any>): SupportEvent | null {
  const value = body?.entry?.[0]?.changes?.[0]?.value
  const message = value?.messages?.[0]
  if (!message?.from) return null // delivery/read status callbacks carry no message
  const text =
    typeof message.text?.body === 'string' ? message.text.body : `[${message.type ?? 'media'} message]`
  const phone = String(message.from)
  const name = value?.contacts?.[0]?.profile?.name ?? ''
  return {
    externalMessageId: message.id ? String(message.id) : null,
    externalConversationId: phone,
    text,
    actor: { name, phone, externalId: phone },
    address: { phone },
  }
}

/**
 * Generic inbound-email JSON: accepts a flat `{ from, subject, text|html,
 * messageId, inReplyTo }` document and the Resend-style `{ type:
 * 'email.received', data: {...} }` envelope. Any inbound-parse service
 * (Resend, Mailgun routes, SES → lambda) can be pointed at this door.
 */
function parseEmailPayload(body: Record<string, any>): SupportEvent | null {
  const data = body?.type === 'email.received' && body.data ? body.data : body
  if (!data) return null
  const fromRaw = Array.isArray(data.from) ? data.from[0] : data.from
  let email = ''
  let name = ''
  if (typeof fromRaw === 'string') {
    const m = /^\s*(?:"?([^"<]*)"?\s*)?<([^>]+)>\s*$/.exec(fromRaw)
    email = (m?.[2] ?? fromRaw).trim().toLowerCase()
    name = (m?.[1] ?? '').trim()
  } else if (fromRaw && typeof fromRaw === 'object') {
    email = String(fromRaw.email ?? fromRaw.address ?? '').trim().toLowerCase()
    name = String(fromRaw.name ?? '').trim()
  }
  if (!email || !email.includes('@')) return null
  const subject = typeof data.subject === 'string' ? data.subject : ''
  const text =
    typeof data.text === 'string' && data.text.trim()
      ? data.text
      : typeof data.html === 'string'
        ? stripHtml(data.html)
        : ''
  if (!text && !subject) return null
  const messageId = data.messageId ?? data.message_id ?? null
  const inReplyTo = data.inReplyTo ?? data.in_reply_to ?? null
  return {
    externalMessageId: messageId ? String(messageId) : null,
    externalConversationId: null, // resolved by subject tag / In-Reply-To below
    text: text || subject,
    subject,
    actor: { name, email },
    address: { email, name, ...(subject ? { subject } : {}) },
    inReplyTo: inReplyTo ? String(inReplyTo) : null,
  }
}

/** Development adapter — Bot Framework activity shape; real Teams bot auth lands with a later phase. */
function parseTeamsActivity(body: Record<string, any>): SupportEvent | null {
  if (body?.type !== 'message' || typeof body.text !== 'string') return null
  const conversationId = body.conversation?.id ? String(body.conversation.id) : null
  if (!conversationId) return null
  return {
    externalMessageId: body.id ? `${conversationId}:${body.id}` : null,
    externalConversationId: conversationId,
    text: stripHtml(body.text),
    actor: {
      name: body.from?.name ? String(body.from.name) : '',
      externalId: body.from?.id ? String(body.from.id) : undefined,
    },
    address: { conversationId },
  }
}

export function parseChannelEvent(kind: ChannelKind, body: Record<string, any>): SupportEvent | null {
  switch (kind) {
    case 'telegram':
      return parseTelegramUpdate(body)
    case 'slack':
      return parseSlackEvent(body)
    case 'whatsapp':
      return parseWhatsAppPayload(body)
    case 'email':
      return parseEmailPayload(body)
    case 'teams':
      return parseTeamsActivity(body)
  }
}

// ── customer identity mapping ───────────────────────────────────────────────

/** email → phone → externalId lookup, else create. Widened from the Phase 2 email-only matcher. */
export async function matchOrCreateCustomer(
  workspaceId: string,
  actor: SupportEvent['actor'],
): Promise<string | null> {
  const email = actor.email?.trim().toLowerCase() || null
  const phone = actor.phone?.trim() || null
  const externalId = actor.externalId?.trim() || null
  if (!email && !phone && !externalId) return null

  const lookups = [
    email ? eq(supportCustomers.email, email) : null,
    phone ? eq(supportCustomers.phone, phone) : null,
    externalId ? eq(supportCustomers.externalId, externalId) : null,
  ].filter((c): c is NonNullable<typeof c> => c !== null)
  for (const cond of lookups) {
    const [existing] = await db
      .select({ id: supportCustomers.id })
      .from(supportCustomers)
      .where(and(eq(supportCustomers.workspaceId, workspaceId), cond))
      .limit(1)
    if (existing) return existing.id
  }
  const [created] = await db
    .insert(supportCustomers)
    .values({
      workspaceId,
      name: actor.name?.trim() || email || phone || externalId || 'Unknown customer',
      email,
      phone,
      externalId,
    })
    .returning({ id: supportCustomers.id })
  return created?.id ?? null
}

// ── ingest engine: SupportEvent → existing case / new case ──────────────────

export interface IngestResult {
  ignored?: string
  caseId?: string
  caseKey?: string
  messageId?: string
  createdCase?: boolean
}

async function conversationByExternalId(channelId: string, externalId: string): Promise<ConversationRow | null> {
  const [row] = await db
    .select()
    .from(supportConversations)
    .where(and(eq(supportConversations.channelId, channelId), eq(supportConversations.externalId, externalId)))
    .limit(1)
  return row ?? null
}

async function conversationByCase(channelId: string, caseId: string): Promise<ConversationRow | null> {
  const [row] = await db
    .select()
    .from(supportConversations)
    .where(and(eq(supportConversations.channelId, channelId), eq(supportConversations.caseId, caseId)))
    .orderBy(desc(supportConversations.createdAt))
    .limit(1)
  return row ?? null
}

/** email threading: [SUP-n] subject tag first, then In-Reply-To against a message we stored */
async function resolveEmailCase(channel: ChannelRow, event: SupportEvent): Promise<string | null> {
  const tag = /SUP-(\d+)/i.exec(event.subject ?? '')
  if (tag) {
    const [row] = await db
      .select({ id: supportCases.id })
      .from(supportCases)
      .where(and(eq(supportCases.workspaceId, channel.workspaceId), eq(supportCases.number, Number(tag[1]))))
      .limit(1)
    if (row) return row.id
  }
  if (event.inReplyTo) {
    const [msg] = await db
      .select({ caseId: supportCaseMessages.caseId })
      .from(supportCaseMessages)
      .where(and(eq(supportCaseMessages.channelId, channel.id), eq(supportCaseMessages.externalId, event.inReplyTo)))
      .limit(1)
    if (msg) return msg.caseId
  }
  return null
}

function defaultPriority(channel: ChannelRow): (typeof CASE_PRIORITIES)[number] {
  const configured = (channel.config as Record<string, string>).defaultPriority
  return (CASE_PRIORITIES as readonly string[]).includes(configured ?? '')
    ? (configured as (typeof CASE_PRIORITIES)[number])
    : 'P3'
}

async function openCaseFromEvent(
  channel: ChannelRow,
  event: SupportEvent,
  customerId: string | null,
): Promise<typeof supportCases.$inferSelect> {
  const workspaceId = channel.workspaceId
  const policy = await defaultSlaPolicy(workspaceId)
  const priority = defaultPriority(channel)
  const dues = slaDueTimes(policy, priority, new Date().toISOString())
  const number = await nextCaseNumber(workspaceId)
  const [row] = await db
    .insert(supportCases)
    .values({
      workspaceId,
      number,
      title: line(event.subject?.trim() || event.text) || `${channel.kind} conversation`,
      description: redactString(event.text),
      type: 'ticket',
      status: 'new',
      priority,
      severity: 'medium',
      channel: channel.kind,
      customerId,
      slaPolicyId: policy?.id ?? null,
      ...dues,
    })
    .returning()
  if (!row) throw errors.internal('case insert failed')
  await recordCaseEvent({
    workspaceId,
    caseId: row.id,
    type: 'case.created',
    actorName: event.actor.name || event.actor.email || event.actor.phone || 'customer',
    message: `Case created from ${channel.kind} channel "${channel.name}"`,
    data: { channel: channel.kind, channelId: channel.id },
  })
  return row
}

/**
 * The one door every adapter feeds. Dedup (redis fast path + unique index
 * backstop) → conversation identity → existing case / new case → inbound
 * message + timeline. Idempotent under provider webhook retries.
 */
export async function ingestChannelEvent(redis: Redis, channel: ChannelRow, event: SupportEvent): Promise<IngestResult> {
  const workspaceId = channel.workspaceId

  if (event.externalMessageId) {
    const fresh = await redis.set(`suphook:${channel.id}:${event.externalMessageId}`, '1', 'EX', 172_800, 'NX')
    if (!fresh) return { ignored: 'duplicate delivery' }
  }

  // conversation identity
  let conversation: ConversationRow | null = null
  let conversationKey = event.externalConversationId
  if (channel.kind === 'email') {
    const caseId = await resolveEmailCase(channel, event)
    if (caseId) conversation = await conversationByCase(channel.id, caseId)
    conversationKey = conversation?.externalId ?? event.inReplyTo ?? event.externalMessageId ?? crypto.randomUUID()
    if (!conversation && caseId) {
      // matched a case (subject tag / reply header) that has no conversation row yet
      const [created] = await db
        .insert(supportConversations)
        .values({ workspaceId, channelId: channel.id, caseId, externalId: conversationKey, address: event.address })
        .onConflictDoNothing()
        .returning()
      conversation = created ?? (await conversationByCase(channel.id, caseId))
    }
  } else if (conversationKey) {
    conversation = await conversationByExternalId(channel.id, conversationKey)
  }
  if (!conversationKey) return { ignored: 'no conversation key' }

  // case: reuse the conversation's, unless it was closed — then open a fresh one
  let caseRow: typeof supportCases.$inferSelect | null = null
  let createdCase = false
  let customerId = conversation?.customerId ?? null
  if (conversation) {
    const [existing] = await db
      .select()
      .from(supportCases)
      .where(and(eq(supportCases.id, conversation.caseId), eq(supportCases.workspaceId, workspaceId)))
      .limit(1)
    caseRow = existing ?? null
    if (caseRow && (caseRow.status === 'closed' || caseRow.status === 'cancelled')) caseRow = null
  }
  if (!caseRow) {
    if (!customerId) customerId = await matchOrCreateCustomer(workspaceId, event.actor)
    caseRow = await openCaseFromEvent(channel, event, customerId)
    createdCase = true
  } else if (!customerId) {
    customerId = caseRow.customerId ?? (await matchOrCreateCustomer(workspaceId, event.actor))
  }

  // conversation row: create or repoint + refresh the reply address
  const nowIso = new Date().toISOString()
  if (!conversation) {
    const [created] = await db
      .insert(supportConversations)
      .values({
        workspaceId,
        channelId: channel.id,
        caseId: caseRow.id,
        customerId,
        externalId: conversationKey,
        address: event.address,
        lastInboundAt: nowIso,
      })
      .onConflictDoNothing()
      .returning()
    conversation = created ?? (await conversationByExternalId(channel.id, conversationKey))
  } else {
    await db
      .update(supportConversations)
      .set({
        caseId: caseRow.id,
        customerId: customerId ?? conversation.customerId,
        // merge so email keeps the latest Message-ID/subject for reply threading
        address: { ...(conversation.address as Record<string, string>), ...event.address },
        lastInboundAt: nowIso,
      })
      .where(eq(supportConversations.id, conversation.id))
  }
  if (channel.kind === 'email' && event.externalMessageId && conversation) {
    await db
      .update(supportConversations)
      .set({ address: { ...(conversation.address as Record<string, string>), ...event.address, lastMessageId: event.externalMessageId } })
      .where(eq(supportConversations.id, conversation.id))
  }

  // inbound message — unique (channelId, externalId) is the retry backstop
  const [message] = await db
    .insert(supportCaseMessages)
    .values({
      workspaceId,
      caseId: caseRow.id,
      direction: 'inbound',
      authorType: 'customer',
      authorId: null,
      authorName: event.actor.name || event.actor.email || event.actor.phone || 'customer',
      body: redactString(event.text),
      channel: channel.kind,
      channelId: channel.id,
      externalId: event.externalMessageId,
      metadata: { ...(event.subject ? { subject: event.subject } : {}), conversationId: conversation?.id },
    })
    .onConflictDoNothing()
    .returning()
  if (!message) return { ignored: 'duplicate delivery' }

  await recordCaseEvent({
    workspaceId,
    caseId: caseRow.id,
    type: 'message.added',
    actorName: message.authorName,
    message: `Message received via ${channel.kind}`,
    data: { direction: 'inbound', messageId: message.id, channelId: channel.id },
  })
  await db.update(supportChannels).set({ lastEventAt: nowIso }).where(eq(supportChannels.id, channel.id))

  // Phase 5 — fan out to subscribed workflows. Post-dedup, so exactly once per
  // real inbound message; a fresh case fires case.created as well.
  if (createdCase) {
    await fireSupportWorkflows(
      redis,
      workspaceId,
      caseEventPayload('case.created', caseRow, { channelId: channel.id, messageId: message.id }),
    )
  }
  await fireSupportWorkflows(
    redis,
    workspaceId,
    caseEventPayload('message.received', caseRow, {
      messageId: message.id,
      channelId: channel.id,
      authorName: message.authorName,
      body: message.body.slice(0, 2_000),
    }),
  )

  return { caseId: caseRow.id, caseKey: `SUP-${caseRow.number}`, messageId: message.id, createdCase }
}

// ── outbound: reply to a case through its original channel ──────────────────

export async function loadChannel(workspaceId: string, id: string): Promise<ChannelRow> {
  const [row] = await db
    .select()
    .from(supportChannels)
    .where(and(eq(supportChannels.id, id), eq(supportChannels.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('support channel', id)
  return row
}

function channelConfigFlag(channel: ChannelRow, key: string): string {
  return String((channel.config as Record<string, unknown>)[key] ?? '').trim().toLowerCase()
}

export function isChannelReadOnly(channel: ChannelRow): boolean {
  const readOnly = channelConfigFlag(channel, 'readOnly')
  const inboundOnly = channelConfigFlag(channel, 'inboundOnly')
  const outboundEnabled = channelConfigFlag(channel, 'outboundEnabled')
  return (
    ['1', 'true', 'yes', 'on'].includes(readOnly)
    || ['1', 'true', 'yes', 'on'].includes(inboundOnly)
    || ['0', 'false', 'no', 'off'].includes(outboundEnabled)
  )
}

/**
 * Deliver an agent reply through the channel's connector. Resolves the target
 * from the case's conversation on that channel; email falls back to the
 * customer's address when no conversation exists yet. Throws AppError on
 * anything the agent can fix (no recipient, disabled channel, wrong source).
 */
export async function deliverReply(
  workspaceId: string,
  channel: ChannelRow,
  caseRow: typeof supportCases.$inferSelect,
  rawText: string,
): Promise<{ result: SendResult; conversationId: string | null }> {
  // Stripped here rather than at the call sites, so every caller — the message
  // route, the `support` workflow action, and whatever calls this next — is
  // covered by one edit. A commit reference is never the customer's to read.
  const text = stripCommitTokens(rawText)
  if (!channel.enabled) throw errors.badRequest('channel_disabled', `Channel "${channel.name}" is disabled`)
  if (isChannelReadOnly(channel)) {
    throw errors.badRequest('channel_read_only', `Channel "${channel.name}" is read-only`)
  }
  if (!channel.sourceId) {
    throw errors.badRequest('channel_not_configured', `Channel "${channel.name}" has no connector for outbound delivery`)
  }
  const source = await loadSource(workspaceId, channel.sourceId)
  const kind = channel.kind as ChannelKind
  if (!CHANNEL_SOURCE_TYPES[kind]?.includes(source.type)) {
    throw errors.badRequest('wrong_source_type', `A ${kind} channel cannot send through a ${source.type} connector`)
  }
  const secrets = await loadSourceSecrets(source.id)
  const conversation = await conversationByCase(channel.id, caseRow.id)
  const address = (conversation?.address ?? {}) as Record<string, string>

  const msg: NotificationMessage = { subject: '', text }
  switch (kind) {
    case 'email': {
      let to = address.email ?? null
      if (!to && caseRow.customerId) {
        const [customer] = await db
          .select({ email: supportCustomers.email })
          .from(supportCustomers)
          .where(and(eq(supportCustomers.id, caseRow.customerId), eq(supportCustomers.workspaceId, workspaceId)))
          .limit(1)
        to = customer?.email ?? null
      }
      if (!to) throw errors.badRequest('no_recipient', 'No customer email address to reply to')
      msg.to = [to]
      // the [SUP-n] tag is what threads the customer's next reply back onto this case
      msg.subject = `Re: ${caseRow.title} [SUP-${caseRow.number}]`
      if (address.lastMessageId) msg.target = { inReplyTo: address.lastMessageId }
      break
    }
    case 'telegram': {
      if (!address.chatId) throw errors.badRequest('no_conversation', 'No telegram conversation on this case yet')
      msg.target = { chatId: address.chatId }
      break
    }
    case 'slack': {
      const slackChannel = address.channel ?? (source.config as Record<string, string>).channel
      if (!slackChannel && !secrets.webhookUrl) {
        throw errors.badRequest('no_conversation', 'No slack conversation on this case yet')
      }
      msg.target = {
        ...(slackChannel ? { channel: slackChannel } : {}),
        ...(address.threadTs ? { threadTs: address.threadTs } : {}),
      }
      break
    }
    case 'whatsapp': {
      let phone = address.phone ?? null
      if (!phone && caseRow.customerId) {
        const [customer] = await db
          .select({ phone: supportCustomers.phone })
          .from(supportCustomers)
          .where(and(eq(supportCustomers.id, caseRow.customerId), eq(supportCustomers.workspaceId, workspaceId)))
          .limit(1)
        phone = customer?.phone ?? null
      }
      if (!phone) throw errors.badRequest('no_recipient', 'No whatsapp number to reply to')
      msg.target = { phone }
      break
    }
    case 'teams':
      break // incoming-webhook broadcast — no per-conversation target yet (dev adapter)
  }

  const result = await sendNotificationDetailed(source.type, source.config as Record<string, string>, secrets, msg)
  return { result, conversationId: conversation?.id ?? null }
}
