import { describe, expect, it } from 'vitest'
import { copiedRuleName } from '../src/modules/alerts/create.js'

describe('copiedRuleName', () => {
  it('swaps the source service name for the target', () => {
    expect(copiedRuleName('Checkout CPU high', 'Checkout', 'Billing')).toBe('Billing CPU high')
  })
  it('appends the target when the name does not mention the source', () => {
    expect(copiedRuleName('CPU high', 'Checkout', 'Billing')).toBe('CPU high — Billing')
  })
  it('matches the service name regardless of case and escapes it', () => {
    expect(copiedRuleName('api.v2 latency', 'API.V2', 'web')).toBe('web latency')
  })
  it('never exceeds the 120-character limit', () => {
    expect(copiedRuleName('x'.repeat(118), null, 'Billing').length).toBe(120)
  })
})
