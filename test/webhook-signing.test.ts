import { describe, expect, it } from 'vitest'
import {
  DELIVERY_HEADER,
  EVENT_HEADER,
  SIGNATURE_HEADER,
  signWebhookPayload,
  verifyWebhookSignature,
  webhookHeaders,
} from '../src/lib/webhook-signing.js'

const SECRET = 'whsec_test_0123456789'
const BODY = JSON.stringify({ alertId: 'a1', kind: 'fire', message: 'cpu > 90%' })

describe('webhook signing', () => {
  it('sign → verify roundtrip', () => {
    const header = signWebhookPayload(SECRET, BODY)
    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/)
    expect(verifyWebhookSignature(SECRET, header, BODY)).toBe(true)
    expect(verifyWebhookSignature(SECRET, header, Buffer.from(BODY))).toBe(true)
  })

  it('is deterministic for a fixed timestamp', () => {
    expect(signWebhookPayload(SECRET, BODY, 1_700_000_000)).toBe(signWebhookPayload(SECRET, BODY, 1_700_000_000))
  })

  it('rejects a tampered body, wrong secret, or forged timestamp', () => {
    const header = signWebhookPayload(SECRET, BODY)
    expect(verifyWebhookSignature(SECRET, header, BODY.replace('90', '10'))).toBe(false)
    expect(verifyWebhookSignature('other-secret', header, BODY)).toBe(false)
    // moving t without re-signing breaks the MAC — the timestamp is signed too
    const [t, v1] = header.split(',')
    const shifted = `t=${Number(t!.slice(2)) + 1},${v1}`
    expect(verifyWebhookSignature(SECRET, shifted, BODY)).toBe(false)
  })

  it('rejects a stale or future timestamp beyond the tolerance', () => {
    const now = 1_700_000_000
    const old = signWebhookPayload(SECRET, BODY, now - 301)
    expect(verifyWebhookSignature(SECRET, old, BODY, 300, now)).toBe(false)
    expect(verifyWebhookSignature(SECRET, old, BODY, 600, now)).toBe(true)
    const future = signWebhookPayload(SECRET, BODY, now + 301)
    expect(verifyWebhookSignature(SECRET, future, BODY, 300, now)).toBe(false)
  })

  it('rejects malformed headers', () => {
    for (const h of [undefined, null, '', 'garbage', 't=abc,v1=00', 'v1=' + 'a'.repeat(64), `t=${Math.floor(Date.now() / 1000)}`]) {
      expect(verifyWebhookSignature(SECRET, h, BODY)).toBe(false)
    }
  })

  it('accepts any matching v1 during a secret rotation', () => {
    const t = Math.floor(Date.now() / 1000)
    const good = signWebhookPayload(SECRET, BODY, t).split(',')[1]
    const stale = signWebhookPayload('old-secret', BODY, t).split(',')[1]
    expect(verifyWebhookSignature(SECRET, `t=${t},${stale},${good}`, BODY)).toBe(true)
  })

  it('webhookHeaders: delivery + event always, signature only with a secret', () => {
    const signed = webhookHeaders({ rawBody: BODY, event: 'alert.fire', deliveryId: 'd-1', secret: SECRET })
    expect(signed[DELIVERY_HEADER]).toBe('d-1')
    expect(signed[EVENT_HEADER]).toBe('alert.fire')
    expect(verifyWebhookSignature(SECRET, signed[SIGNATURE_HEADER], BODY)).toBe(true)

    const unsigned = webhookHeaders({ rawBody: BODY, event: 'alert.fire', secret: null })
    expect(unsigned[SIGNATURE_HEADER]).toBeUndefined()
    expect(unsigned[DELIVERY_HEADER]).toMatch(/^[0-9a-f-]{36}$/)
  })
})
