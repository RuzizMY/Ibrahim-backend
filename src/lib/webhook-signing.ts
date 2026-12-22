import { createHmac, timingSafeEqual } from 'node:crypto'
import { newId } from './ids.js'

/**
 * Outbound webhook signing (Stripe-style). The receiver recomputes
 * HMAC-SHA256(secret, `${t}.${rawBody}`) over the EXACT bytes it received and compares;
 * the timestamp is inside the MAC so a captured delivery can't be replayed later.
 * Docs + a verification example for customers: docs/API_VERSIONING.md.
 */

export const SIGNATURE_HEADER = 'X-Ibrahim-Signature'
export const DELIVERY_HEADER = 'X-Ibrahim-Delivery'
export const EVENT_HEADER = 'X-Ibrahim-Event'

const DEFAULT_TOLERANCE_SEC = 300

function hmacHex(secret: string, timestamp: number, rawBody: string | Buffer): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')
}

/** `t=<unix>,v1=<hex>` — the value of X-Ibrahim-Signature. */
export function signWebhookPayload(secret: string, rawBody: string | Buffer, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${hmacHex(secret, timestamp, rawBody)}`
}

export interface WebhookHeaderInput {
  /** the serialized body that will be sent — sign these bytes, send these bytes */
  rawBody: string
  event: string
  /** reuse across retries of one logical delivery so receivers can dedupe */
  deliveryId?: string
  /** no secret → delivery/event headers only (connector without a signingSecret) */
  secret?: string | null
  timestamp?: number
}

export function webhookHeaders(input: WebhookHeaderInput): Record<string, string> {
  const headers: Record<string, string> = {
    [DELIVERY_HEADER]: input.deliveryId ?? newId(),
    [EVENT_HEADER]: input.event,
  }
  if (input.secret) headers[SIGNATURE_HEADER] = signWebhookPayload(input.secret, input.rawBody, input.timestamp)
  return headers
}

/**
 * Receiver-side check. Accepts any `v1=` entry (a header may carry several during a
 * secret rotation). `now` is injectable for tests.
 */
export function verifyWebhookSignature(
  secret: string,
  header: string | undefined | null,
  rawBody: string | Buffer,
  toleranceSec = DEFAULT_TOLERANCE_SEC,
  now = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !header) return false
  let timestamp: number | null = null
  const candidates: string[] = []
  for (const part of header.split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const key = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (key === 't' && /^\d+$/.test(value)) timestamp = Number(value)
    else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) candidates.push(value.toLowerCase())
  }
  if (timestamp === null || candidates.length === 0) return false
  if (Math.abs(now - timestamp) > toleranceSec) return false
  const expected = Buffer.from(hmacHex(secret, timestamp, rawBody), 'hex')
  return candidates.some((c) => timingSafeEqual(expected, Buffer.from(c, 'hex')))
}
