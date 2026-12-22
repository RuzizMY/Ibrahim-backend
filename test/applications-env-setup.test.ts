import { describe, expect, it } from 'vitest'
import { environmentWord, settingHint, suggestHostname } from '../src/modules/applications/env-setup.js'

/**
 * The guided "New environment" wizard — the pure half: which settings it flags
 * as "probably different here", what it proposes instead, and the web address it
 * starts from. These are the sentences a non-technical user acts on.
 */

const prod = { name: 'Production', slot: 'production' as const }

describe('settingHint', () => {
  it('flags a value that names the source environment and swaps the word', () => {
    const h = settingHint({ key: 'API_BASE', isSecret: false, value: 'https://api-prod.shop.com' }, prod, 'Staging')
    expect(h.likelyPerEnvironment).toBe(true)
    expect(h.suggestedValue).toBe('https://api-staging.shop.com')
  })

  it('swaps "production" whole, never leaving "stagingduction"', () => {
    const h = settingHint(
      { key: 'OTEL_RESOURCE_ATTRIBUTES', isSecret: false, value: 'deployment.environment=production' },
      prod,
      'Staging',
    )
    expect(h.suggestedValue).toBe('deployment.environment=staging')
  })

  it('does not match the word inside another word', () => {
    const h = settingHint({ key: 'GREETING', isSecret: false, value: 'products page' }, prod, 'Staging')
    expect(h.likelyPerEnvironment).toBe(false)
  })

  it('flags a connection key by name and never reads a secret value', () => {
    const h = settingHint({ key: 'DATABASE_URL', isSecret: true, value: null }, prod, 'Staging')
    expect(h.likelyPerEnvironment).toBe(true)
    expect(h.suggestedValue).toBeNull()
  })

  it('leaves NODE_ENV alone — a staging build still runs production mode', () => {
    const h = settingHint({ key: 'NODE_ENV', isSecret: false, value: 'production' }, prod, 'Staging')
    expect(h).toEqual({ likelyPerEnvironment: false, reason: null, suggestedValue: null })
  })

  it('leaves an ordinary setting unflagged', () => {
    const h = settingHint({ key: 'LOG_LEVEL', isSecret: false, value: 'info' }, prod, 'Staging')
    expect(h).toEqual({ likelyPerEnvironment: false, reason: null, suggestedValue: null })
  })
})

describe('suggestHostname', () => {
  it('puts the environment in front of an apex or www', () => {
    expect(suggestHostname('shop.com', 'Staging')).toBe('staging.shop.com')
    expect(suggestHostname('www.shop.com', 'Staging')).toBe('staging.shop.com')
  })

  it('keeps a subdomain one level deep so a wildcard certificate still covers it', () => {
    expect(suggestHostname('api.shop.com', 'Staging')).toBe('api-staging.shop.com')
  })

  it('knows a two-part country suffix is still an apex', () => {
    expect(suggestHostname('shop.com.my', 'UAT')).toBe('uat.shop.com.my')
    expect(suggestHostname('app.shop.com.my', 'UAT')).toBe('app-uat.shop.com.my')
  })

  it('refuses to guess for an already nested name', () => {
    expect(suggestHostname('a.b.shop.com', 'Staging')).toBeNull()
  })

  it('slugs the environment name', () => {
    expect(environmentWord('Pre staging!')).toBe('pre-staging')
  })
})
