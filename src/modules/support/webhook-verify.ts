import { createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import type { ChannelKind } from './schemas.js'

/**
 * PLAN_10 Phase 8 — inbound webhook authenticity.
 *
 * The path token proves the caller knows a URL. A signature proves the caller
 * holds the provider's shared secret and that these exact bytes are what the
 * provider sent — which is a different, stronger claim, and the one that makes a
 * replayed or forged body detectable.
 *
 * Three rules hold here:
 *
 *   1. **The secret lives on the connector, in the vault.** There is no
 *      support-side credential store, so a channel with no connector (the generic
 *      email door) signs with its own webhook token instead.
 *   2. **A missing secret is reported, never assumed valid.** `verifyChannelWebhook`
 *      distinguishes "verified" from "not verifiable", and the caller decides what
 *      to do with the second — the workspace's `requireWebhookSignature` setting is
 *      what turns an unverifiable door into a refusal.
 *   3. **Every comparison is constant time, over the raw bytes.** Re-serializing
 *      parsed JSON would change the bytes and break every signature that is
 *      actually correct.
 */

export type VerifyOutcome =
  /** the signature checked out */
  | { status: 'verified' }
  /** no shared secret is configured for this channel — nothing to check against */
  | { status: 'unverifiable'; reason: string }
  /** a secret exists and the request failed the check */
  | { status: 'failed'; reason: string }

/** Slack, and our own generic door, refuse anything older than this. */
export const SIGNATURE_MAX_AGE_SECONDS = 300

const safeEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

const header = (req: FastifyRequest, name: string): string | undefined => {
  const value = req.headers[name]
  return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
}

const hmacHex = (secret: string, data: string | Buffer): string =>
  createHmac('sha256', secret).update(data).digest('hex')

/** `sha256=<hex>` over the raw body — GitHub's scheme, which Meta also uses. */
function verifyHubSignature(raw: Buffer, secret: string, provided: string | undefined): VerifyOutcome {
  if (!provided) return { status: 'failed', reason: 'missing X-Hub-Signature-256' }
  const expected = `sha256=${hmacHex(secret, raw)}`
  return safeEqual(provided, expected)
    ? { status: 'verified' }
    : { status: 'failed', reason: 'signature mismatch' }
}

/**
 * Slack: `v0=<hex>` over `v0:<timestamp>:<raw body>`, with the timestamp carried
 * in its own header. The timestamp is inside the signed string, so a replayer
 * cannot move the request forward in time without invalidating the signature —
 * checking its age is therefore a real replay defence and not a formality.
 */
function verifySlack(raw: Buffer, secret: string, req: FastifyRequest, now: number): VerifyOutcome {
  const provided = header(req, 'x-slack-signature')
  const timestamp = header(req, 'x-slack-request-timestamp')
  if (!provided || !timestamp) return { status: 'failed', reason: 'missing slack signature headers' }
  const age = Math.abs(now / 1000 - Number(timestamp))
  if (!Number.isFinite(age) || age > SIGNATURE_MAX_AGE_SECONDS) {
    return { status: 'failed', reason: 'signature timestamp outside the replay window' }
  }
  const expected = `v0=${hmacHex(secret, `v0:${timestamp}:${raw.toString('utf8')}`)}`
  return safeEqual(provided, expected) ? { status: 'verified' } : { status: 'failed', reason: 'signature mismatch' }
}

/**
 * Telegram has no body signature: `setWebhook` takes a `secret_token` which it
 * echoes in a header. That authenticates the caller but not the bytes, so the
 * body-hash replay guard in the ingest path still matters here.
 */
function verifyTelegram(secret: string, req: FastifyRequest): VerifyOutcome {
  const provided = header(req, 'x-telegram-bot-api-secret-token')
  if (!provided) return { status: 'failed', reason: 'missing X-Telegram-Bot-Api-Secret-Token' }
  return safeEqual(provided, secret) ? { status: 'verified' } : { status: 'failed', reason: 'secret token mismatch' }
}

/** Teams outgoing webhooks: `Authorization: HMAC <base64 hmac of the raw body>`. */
function verifyTeams(raw: Buffer, secret: string, req: FastifyRequest): VerifyOutcome {
  const provided = header(req, 'authorization')
  if (!provided?.startsWith('HMAC ')) return { status: 'failed', reason: 'missing HMAC authorization header' }
  // Teams' security token is base64; the HMAC key is the decoded bytes
  const expected = createHmac('sha256', Buffer.from(secret, 'base64')).update(raw).digest('base64')
  return safeEqual(provided.slice('HMAC '.length), expected)
    ? { status: 'verified' }
    : { status: 'failed', reason: 'signature mismatch' }
}

/**
 * Our own door, for the inbound-email parse services that have no scheme of their
 * own (Mailgun routes, an SES lambda, a bespoke forwarder). The sender signs with
 * the channel's webhook token, which it already holds because it is in the URL —
 * so this adds no new secret to distribute, and still proves the bytes are intact
 * and fresh.
 */
function verifyIbrahimSignature(raw: Buffer, secret: string, req: FastifyRequest, now: number): VerifyOutcome {
  const provided = header(req, 'x-ibrahim-signature')
  const timestamp = header(req, 'x-ibrahim-timestamp')
  if (!provided) return { status: 'unverifiable', reason: 'no X-Ibrahim-Signature on the request' }
  if (!timestamp) return { status: 'failed', reason: 'missing X-Ibrahim-Timestamp' }
  const age = Math.abs(now / 1000 - Number(timestamp))
  if (!Number.isFinite(age) || age > SIGNATURE_MAX_AGE_SECONDS) {
    return { status: 'failed', reason: 'signature timestamp outside the replay window' }
  }
  const expected = `sha256=${hmacHex(secret, `${timestamp}.${raw.toString('utf8')}`)}`
  return safeEqual(provided, expected) ? { status: 'verified' } : { status: 'failed', reason: 'signature mismatch' }
}

/** Which vault key each provider's inbound signature is checked against. */
export const SIGNING_SECRET_KEY: Record<ChannelKind, string | null> = {
  slack: 'signingSecret',
  whatsapp: 'appSecret',
  telegram: 'webhookSecretToken',
  teams: 'securityToken',
  // the generic email door signs with the channel's own webhook token
  email: null,
}

export interface VerifyInput {
  kind: ChannelKind
  req: FastifyRequest
  raw: Buffer
  /** decrypted connector secrets, or {} when the channel has no connector */
  secrets: Record<string, string>
  /** the channel's path token — the fallback signing key for the generic door */
  webhookToken: string
  /** injectable for tests; defaults to now */
  now?: number
}

export function verifyChannelWebhook(input: VerifyInput): VerifyOutcome {
  const { kind, req, raw, secrets, webhookToken } = input
  const now = input.now ?? Date.now()
  const key = SIGNING_SECRET_KEY[kind]
  const secret = key ? secrets[key] : webhookToken

  if (!secret) {
    return {
      status: 'unverifiable',
      reason: `no ${key ?? 'signing'} secret configured on this channel's connector`,
    }
  }

  switch (kind) {
    case 'slack':
      return verifySlack(raw, secret, req, now)
    case 'whatsapp':
      return verifyHubSignature(raw, secret, header(req, 'x-hub-signature-256'))
    case 'telegram':
      return verifyTelegram(secret, req)
    case 'teams':
      return verifyTeams(raw, secret, req)
    case 'email':
      return verifyIbrahimSignature(raw, secret, req, now)
    default:
      return { status: 'unverifiable', reason: 'no verification scheme for this channel kind' }
  }
}
