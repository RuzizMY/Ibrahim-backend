import nodemailer, { type Transporter } from 'nodemailer'
import { config as appConfig } from '../../config.js'
import type { Config, Secrets } from './drivers.js'

/**
 * Notification dispatch for `category: 'notification'` connectors (§5.1, §9.3).
 * One entry point used by alert delivery, workflow email actions, support
 * channel replies, and the "send test message" endpoint — the connector row is
 * the only credential store.
 */

const SEND_TIMEOUT_MS = 15_000

export interface NotificationMessage {
  subject: string
  text: string
  /** overrides the connector's default recipients (email connectors only) */
  to?: string[]
  /**
   * PLAN_10 Phase 3 — delivery target override for a specific conversation.
   * Absent = the connector's own defaults (chatId / channel / toPhone config).
   */
  target?: {
    /** telegram chat id */
    chatId?: string
    /** slack channel id */
    channel?: string
    /** slack thread to reply into */
    threadTs?: string
    /** whatsapp recipient (E.164, no +) */
    phone?: string
    /** email headers for threading */
    inReplyTo?: string
  }
}

export interface SendResult {
  /** provider-side message id when the provider returns one — used for threading/dedup */
  providerMessageId: string | null
  detail: string
}

/** `a@x.com, b@y.com` → ['a@x.com', 'b@y.com'] */
export function parseRecipients(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function fromAddress(config: Config): string {
  const email = config.fromEmail
  if (!email) throw new Error('connector requires `fromEmail` in its config')
  return config.fromName ? `${config.fromName} <${email}>` : email
}

function recipients(config: Config, msg: NotificationMessage): string[] {
  const to = msg.to?.length ? msg.to : parseRecipients(config.toEmail)
  if (to.length === 0) throw new Error('no recipients: set `toEmail` on the connector or pass `to`')
  return to
}

export function buildSmtpTransport(config: Config, secrets: Secrets): Transporter {
  return nodemailer.createTransport({
    host: config.host,
    port: Number(config.port ?? 587),
    secure: config.secure === 'true',
    auth: config.username ? { user: config.username, pass: secrets.password ?? '' } : undefined,
    tls: config.rejectUnauthorized === 'false' ? { rejectUnauthorized: false } : undefined,
    connectionTimeout: SEND_TIMEOUT_MS,
    greetingTimeout: SEND_TIMEOUT_MS,
    socketTimeout: SEND_TIMEOUT_MS,
  })
}

async function sendSmtp(config: Config, secrets: Secrets, msg: NotificationMessage): Promise<SendResult> {
  const transport = buildSmtpTransport(config, secrets)
  try {
    const info = await transport.sendMail({
      from: fromAddress(config),
      to: recipients(config, msg),
      subject: msg.subject,
      text: msg.text,
      ...(msg.target?.inReplyTo
        ? { inReplyTo: msg.target.inReplyTo, references: msg.target.inReplyTo }
        : {}),
    })
    return { providerMessageId: info.messageId ?? null, detail: `queued ${info.messageId ?? 'message'}` }
  } finally {
    transport.close()
  }
}

async function sendResend(config: Config, secrets: Secrets, msg: NotificationMessage): Promise<SendResult> {
  if (!secrets.apiKey) throw new Error('resend connector requires the `apiKey` secret')
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${secrets.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: fromAddress(config),
      to: recipients(config, msg),
      subject: msg.subject,
      text: msg.text,
      ...(config.replyTo ? { reply_to: config.replyTo } : {}),
      ...(msg.target?.inReplyTo
        ? { headers: { 'In-Reply-To': msg.target.inReplyTo, References: msg.target.inReplyTo } }
        : {}),
    }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  })
  const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string }
  if (!res.ok) throw new Error(body.message ?? `resend HTTP ${res.status}`)
  return { providerMessageId: body.id ?? null, detail: `sent ${body.id ?? 'message'}` }
}

async function sendTelegram(config: Config, secrets: Secrets, msg: NotificationMessage): Promise<SendResult> {
  if (!secrets.botToken) throw new Error('telegram connector requires the `botToken` secret')
  const chatId = msg.target?.chatId ?? config.chatId
  if (!chatId) throw new Error('telegram connector requires `chatId` in its config')
  const parseMode = config.parseMode && config.parseMode !== 'none' ? config.parseMode : undefined
  const text = msg.subject ? `${msg.subject}\n\n${msg.text}` : msg.text
  const res = await fetch(`${appConfig.TELEGRAM_API_BASE}/bot${secrets.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // a conversation reply is plain text from an agent — never parse it as markup
    body: JSON.stringify({
      chat_id: chatId,
      text,
      ...(parseMode && !msg.target ? { parse_mode: parseMode } : {}),
    }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  })
  const body = (await res.json()) as { ok: boolean; description?: string; result?: { message_id?: number } }
  if (!body.ok) throw new Error(body.description ?? `telegram HTTP ${res.status}`)
  const id = body.result?.message_id != null ? String(body.result.message_id) : null
  return { providerMessageId: id, detail: `sent message ${id ?? ''}`.trim() }
}

async function sendSlack(config: Config, secrets: Secrets, msg: NotificationMessage): Promise<SendResult> {
  const text = msg.subject ? `*${msg.subject}*\n${msg.text}` : msg.text
  const channel = msg.target?.channel ?? config.channel
  if (secrets.botToken && channel) {
    const res = await fetch(`${appConfig.SLACK_API_BASE}/chat.postMessage`, {
      method: 'POST',
      headers: { authorization: `Bearer ${secrets.botToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel,
        text,
        ...(msg.target?.threadTs ? { thread_ts: msg.target.threadTs } : {}),
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; ts?: string }
    if (!res.ok || body.ok === false) throw new Error(body.error ?? `slack HTTP ${res.status}`)
    return { providerMessageId: body.ts ?? null, detail: `posted ${body.ts ?? 'message'}` }
  }
  if (!secrets.webhookUrl) {
    throw new Error('slack connector requires the `botToken` secret (+ a channel) or a `webhookUrl` secret')
  }
  const res = await fetch(secrets.webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`slack webhook HTTP ${res.status}`)
  return { providerMessageId: null, detail: 'posted via incoming webhook' }
}

async function sendWhatsApp(config: Config, secrets: Secrets, msg: NotificationMessage): Promise<SendResult> {
  if (!secrets.accessToken) throw new Error('whatsapp connector requires the `accessToken` secret')
  if (!secrets.phoneNumberId) throw new Error('whatsapp connector requires the `phoneNumberId` secret')
  const to = msg.target?.phone ?? config.toPhone
  if (!to) throw new Error('whatsapp send needs a recipient: set `toPhone` on the connector or reply to a conversation')
  const text = msg.subject ? `${msg.subject}\n\n${msg.text}` : msg.text
  const res = await fetch(`${appConfig.WHATSAPP_API_BASE}/${secrets.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secrets.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  })
  const body = (await res.json().catch(() => ({}))) as {
    messages?: Array<{ id?: string }>
    error?: { message?: string }
  }
  if (!res.ok) throw new Error(body.error?.message ?? `whatsapp HTTP ${res.status}`)
  const id = body.messages?.[0]?.id ?? null
  return { providerMessageId: id, detail: `sent ${id ?? 'message'}` }
}

async function sendTeams(_config: Config, secrets: Secrets, msg: NotificationMessage): Promise<SendResult> {
  if (!secrets.webhookUrl) throw new Error('teams connector requires the `webhookUrl` secret')
  const text = msg.subject ? `**${msg.subject}**\n\n${msg.text}` : msg.text
  const res = await fetch(secrets.webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`teams webhook HTTP ${res.status}`)
  return { providerMessageId: null, detail: 'posted via incoming webhook' }
}

/** Types this module can actually deliver through. */
export const NOTIFICATION_SENDER_TYPES = ['email_smtp', 'resend', 'telegram', 'slack', 'whatsapp', 'teams'] as const

export function canSend(type: string): boolean {
  return (NOTIFICATION_SENDER_TYPES as readonly string[]).includes(type)
}

/** Like sendNotification, but keeps the provider message id (threading/dedup). */
export async function sendNotificationDetailed(
  type: string,
  config: Config,
  secrets: Secrets,
  msg: NotificationMessage,
): Promise<SendResult> {
  switch (type) {
    case 'email_smtp':
      return sendSmtp(config, secrets, msg)
    case 'resend':
      return sendResend(config, secrets, msg)
    case 'telegram':
      return sendTelegram(config, secrets, msg)
    case 'slack':
      return sendSlack(config, secrets, msg)
    case 'whatsapp':
      return sendWhatsApp(config, secrets, msg)
    case 'teams':
      return sendTeams(config, secrets, msg)
    default:
      throw new Error(`connector type "${type}" cannot send notifications`)
  }
}

/** Throws on delivery failure — callers own retry/logging semantics. */
export async function sendNotification(
  type: string,
  config: Config,
  secrets: Secrets,
  msg: NotificationMessage,
): Promise<string> {
  return (await sendNotificationDetailed(type, config, secrets, msg)).detail
}
