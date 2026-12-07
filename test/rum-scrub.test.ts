import { describe, expect, it } from 'vitest'
import { normalizeBatch, rumDocId, type RumIngestContext } from '../src/modules/rum/normalize.js'
import { normalizeOrigin, originAllowed } from '../src/modules/rum/keys.js'
import { errorGroup, scrubProps, scrubText, scrubUrl, templatePath } from '../src/modules/rum/scrub.js'
import { countryFromHeaders, isBot, parseUa, truncateIp } from '../src/modules/rum/ua.js'

/**
 * docs/ANALYTICS.md R0 — the privacy layer, unit by unit. No infrastructure.
 *
 * The exit check is "events from a test page land scrubbed"; what that means is spelled
 * out here: no email, token, card or query value outside the allow-list survives into a
 * stored document, and ids in paths become templates.
 */

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

describe('scrubText', () => {
  it('replaces emails, JWTs, bearer tokens, secret key/values and Luhn-valid cards', () => {
    const out = scrubText(
      'user jane.doe@example.com failed with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdefghij, Bearer abcdef123456789, password=hunter2 card 4242 4242 4242 4242',
      2000,
    )
    expect(out).not.toContain('jane.doe')
    expect(out).not.toContain('eyJ')
    expect(out).not.toContain('abcdef123456789')
    expect(out).not.toContain('hunter2')
    expect(out).not.toContain('4242 4242')
    expect(out).toContain('[email]')
    expect(out).toContain('[card]')
  })

  it('keeps a number that is not a card, and strips query strings from URLs in a stack', () => {
    expect(scrubText('order 1234567890123 total', 200)).toContain('1234567890123')
    expect(scrubText('at https://shop.test/app.js?v=1&token=x:10:5', 200)).toBe('at https://shop.test/app.js:10:5')
  })

  it('clamps', () => {
    expect(scrubText('x'.repeat(50), 10)).toHaveLength(10)
  })
})

describe('URL scrubbing', () => {
  it('templates ids, emails and tokens in path segments', () => {
    expect(templatePath('/users/42/orders/0193a9e2-7b4c-7c1d-9f00-1234567890ab')).toBe('/users/:id/orders/:id')
    expect(templatePath('/invite/jane%40example.com')).toBe('/invite/:email')
    expect(templatePath('/reset/Xk29aLqP0vZt7RmN2cYw')).toBe('/reset/:token')
    expect(templatePath('/products/blue-shoes')).toBe('/products/blue-shoes')
  })

  it('keeps only allow-listed query keys and drops the fragment', () => {
    const u = scrubUrl('https://shop.test/checkout?email=a@b.co&utm_source=news&ref=x#token=abc', ['utm_*'])!
    expect(u.path).toBe('/checkout')
    expect(u.query).toBe('utm_source=news')
    expect(u.host).toBe('shop.test')
  })

  it('refuses non-http schemes', () => {
    expect(scrubUrl('javascript:alert(1)', [])).toBeNull()
  })
})

describe('scrubProps', () => {
  it('redacts values under personal-data keys, bounds size and depth', () => {
    const big: Record<string, number> = {}
    for (let i = 0; i < 100; i++) big[`k${i}`] = i
    expect(Object.keys(scrubProps(big)!)).toHaveLength(32)
    const p = scrubProps({ plan: 'pro', email: 'a@b.co', nested: { a: { b: { c: 1 } } }, note: 'mail me at a@b.co' })!
    expect(p.plan).toBe('pro')
    expect(p.email).toBe('[redacted]')
    expect(p.note).toBe('mail me at [email]')
    // three levels of keys: `nested.a.b` is an object one level too deep, so it is cut
    expect(p.nested).toEqual({ a: {} })
  })
})

describe('origins', () => {
  it('normalises and refuses what is not an origin', () => {
    expect(normalizeOrigin('https://Shop.Example.com:443/')).toBe('https://shop.example.com')
    expect(normalizeOrigin('http://localhost:5173')).toBe('http://localhost:5173')
    expect(normalizeOrigin('https://*.example.com')).toBe('https://*.example.com')
    expect(normalizeOrigin('https://*.com')).toBeNull()
    expect(normalizeOrigin('shop.example.com')).toBeNull()
    expect(normalizeOrigin('https://example.com/path')).toBeNull()
  })

  it('matches exact origins and one-label wildcards; a missing Origin never matches', () => {
    const allow = ['https://shop.example.com', 'https://*.preview.example.com']
    expect(originAllowed('https://shop.example.com', allow)).toBe(true)
    expect(originAllowed('http://shop.example.com', allow)).toBe(false)
    expect(originAllowed('https://pr-1.preview.example.com', allow)).toBe(true)
    expect(originAllowed('https://a.b.preview.example.com', allow)).toBe(false)
    expect(originAllowed('https://preview.example.com', allow)).toBe(false)
    expect(originAllowed('https://evilshop.example.com', allow)).toBe(false)
    expect(originAllowed(undefined, allow)).toBe(false)
    expect(originAllowed('null', allow)).toBe(false)
  })
})

describe('UA, bots, geo, IP', () => {
  it('parses device / browser (major only) / os', () => {
    expect(parseUa(CHROME)).toEqual({ device: 'desktop', browser: 'chrome', browserVersion: '131', os: 'macos' })
    expect(parseUa(IPHONE)).toMatchObject({ device: 'mobile', browser: 'safari', os: 'ios' })
  })

  it('flags bots, headless browsers, empty UAs and navigator.webdriver', () => {
    expect(isBot('Googlebot/2.1 (+http://www.google.com/bot.html)')).toBe(true)
    expect(isBot(CHROME.replace('Chrome', 'HeadlessChrome'))).toBe(true)
    expect(isBot('')).toBe(true)
    expect(isBot(CHROME, { webdriver: true })).toBe(true)
    expect(isBot(CHROME)).toBe(false)
  })

  it('reads country from CDN headers only, and truncates IPs', () => {
    expect(countryFromHeaders({ 'cf-ipcountry': 'my' })).toBe('MY')
    expect(countryFromHeaders({ 'cf-ipcountry': 'XX' })).toBeNull()
    expect(countryFromHeaders({})).toBeNull()
    expect(truncateIp('203.0.113.77')).toBe('203.0.113.0/24')
    expect(truncateIp('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::/48')
  })
})

describe('normalizeBatch', () => {
  const now = Date.parse('2026-12-07T10:00:00Z')
  const ctx: RumIngestContext = {
    workspaceId: 'ws',
    appId: 'app-1',
    originHost: 'shop.test',
    ua: parseUa(CHROME),
    country: 'MY',
    queryAllowList: ['utm_*'],
    receivedAt: now,
  }

  it('lands a page view scrubbed, with tenant from the context and never the payload', () => {
    const { docs, invalid } = normalizeBatch(
      {
        session: { id: 'sess-0001' },
        app: { env: 'production', version: '1.4.0' },
        events: [
          {
            id: 'evt-0001-aaaa',
            type: 'page_view',
            ts: now - 1000,
            page: { url: 'https://shop.test/users/99?email=a@b.co&utm_medium=mail', referrer: 'https://www.google.com/search?q=me' },
            props: { workspaceId: 'someone-else', plan: 'pro' },
          },
        ],
      },
      ctx,
    )
    expect(invalid).toBe(0)
    const [d] = docs
    expect(d!.workspaceId).toBe('ws')
    expect(d!.app).toEqual({ id: 'app-1', env: 'production', version: '1.4.0' })
    expect(d!.page).toEqual({ path: '/users/:id', query: 'utm_medium=mail', referrer: 'www.google.com' })
    expect(d!['@timestamp']).toBe(new Date(now - 1000).toISOString())
    expect(d!.geo).toEqual({ country: 'MY' })
    expect(d!._id).toBe(rumDocId('app-1', 'evt-0001-aaaa'))
    expect(JSON.stringify(d)).not.toContain('a@b.co')
  })

  it('drops a same-site referrer, replaces a skewed clock and flags it', () => {
    const { docs } = normalizeBatch(
      {
        session: { id: 'sess-0001' },
        events: [{ id: 'evt-0002-aaaa', type: 'page_view', ts: now - 3_600_000, page: { url: '/a', referrer: 'https://shop.test/b' } }],
      },
      ctx,
    )
    expect(docs[0]!.page).toEqual({ path: '/a' })
    expect(docs[0]!.clock_skewed).toBe(true)
    expect(docs[0]!['@timestamp']).toBe(new Date(now).toISOString())
  })

  it('keeps view_end at leave time with its duration, and drops one without a duration', () => {
    const { docs, invalid } = normalizeBatch(
      {
        session: { id: 'sess-0001' },
        events: [
          { id: 'evt-0010-aaaa', type: 'view_end', ts: now, page: { url: '/a' }, view: { duration_ms: 600_000 } },
          { id: 'evt-0011-aaaa', type: 'view_end', ts: now, page: { url: '/a' } },
        ],
      },
      ctx,
    )
    expect(invalid).toBe(1)
    expect(docs[0]).toMatchObject({ event: { type: 'view_end' }, view: { duration_ms: 600_000 }, page: { path: '/a' } })
    expect(docs[0]!.clock_skewed).toBeUndefined()
  })

  it('scrubs errors and resources; drops events that do not validate or lack their body', () => {
    const { docs, invalid } = normalizeBatch(
      {
        session: { id: 'sess-0001' },
        events: [
          { id: 'evt-0003-aaaa', type: 'error', ts: now, error: { message: 'no account for x@y.io', stack: 'at https://shop.test/a.js?t=1:1:1' } },
          { id: 'evt-0004-aaaa', type: 'resource', ts: now, resource: { url: 'https://api.shop.test/orders/123?token=abc', duration_ms: 2400, status: 500, method: 'post' }, trace: { id: 'A'.repeat(32) } },
          { id: 'evt-0005-aaaa', type: 'error', ts: now },
          { id: 'bad id!', type: 'page_view', ts: now },
          { type: 'nope' },
        ],
      },
      ctx,
    )
    expect(invalid).toBe(3)
    expect(docs[0]!.error).toEqual({
      message: 'no account for [email]',
      group: 'Error: no account for [email]',
      stack: 'at https://shop.test/a.js:1:1',
    })
    expect(docs[1]!.resource).toEqual({ url: 'https://api.shop.test/orders/:id', duration_ms: 2400, status: 500, method: 'POST' })
    expect(docs[1]!.trace).toEqual({ id: 'a'.repeat(32) })
  })
})

describe('errorGroup (R2 Errors view key)', () => {
  it('folds what differs between two occurrences of one bug', () => {
    const a = errorGroup('TypeError', "Cannot read properties of undefined (reading 'total') at 3:14")
    const b = errorGroup('TypeError', "Cannot read properties of undefined (reading 'items') at 9:2")
    expect(a).toBe(b)
    expect(a).toBe("TypeError: Cannot read properties of undefined (reading '…') at N:N")
  })
  it('keeps only the first line, folds hex ids, and names a missing type or message', () => {
    expect(errorGroup(undefined, 'chunk 3fa9c0d1e2 failed\n  at load (a.js:1:1)')).toBe('Error: chunk <id> failed')
    expect(errorGroup('Error', '')).toBe('Error: (no message)')
  })
  it('is bounded', () => {
    expect(errorGroup('E', 'x'.repeat(1000)).length).toBeLessThanOrEqual(256)
  })
})
