import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { VerifyOutcome } from '../support/webhook-verify.js'

/**
 * TRACKER_SYNC.md §8.3 — HMAC-SHA256 over the RAW bytes, compared in constant time.
 * No secret configured is `unverifiable`, never assumed valid: the workspace's
 * `requireWebhookSignature` setting is what turns that into a refusal.
 */
export function verifyHmacSha256(raw: Buffer, secret: string | undefined, provided: string | undefined, opts: { header: string; prefix?: string }): VerifyOutcome {
  if (!secret) return { status: 'unverifiable', reason: 'no webhook secret is configured for this connector' }
  if (!provided) return { status: 'failed', reason: `missing ${opts.header}` }
  const expected = Buffer.from(`${opts.prefix ?? ''}${createHmac('sha256', secret).update(raw).digest('hex')}`)
  const got = Buffer.from(provided.trim())
  return got.length === expected.length && timingSafeEqual(got, expected)
    ? { status: 'verified' }
    : { status: 'failed', reason: 'signature mismatch' }
}

/** a stable id for a delivery that carries none of its own */
export const bodyDigest = (raw: Buffer) => createHash('sha1').update(raw).digest('hex')

export function parseJson(raw: Buffer): Record<string, any> {
  const v = JSON.parse(raw.toString('utf8') || '{}')
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}
