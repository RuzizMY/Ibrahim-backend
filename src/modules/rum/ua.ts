/**
 * docs/ANALYTICS.md §5.2 — user agent → device / browser / OS, and bot detection.
 *
 * Deliberately small: a regex table answers "chrome on android" for a breakdown chart,
 * and a UA string is client-controlled anyway, so no parser is ever more than a hint. Bots
 * are COUNTED (the usage tally) and never stored as sessions (§5.2).
 */

export interface UaInfo {
  device: 'desktop' | 'mobile' | 'tablet' | 'other'
  browser: string
  browserVersion: string | null
  os: string
}

const BOT_RE =
  /bot\b|bot\/|crawl|spider|slurp|mediapartners|facebookexternalhit|embedly|quora link preview|preview|headlesschrome|phantomjs|puppeteer|playwright|selenium|webdriver|lighthouse|pagespeed|gtmetrix|pingdom|uptimerobot|statuscake|datadogsynthetics|checkly|curl\/|wget\/|python-requests|python-urllib|go-http-client|okhttp|java\/|libwww|httpclient|axios\/|node-fetch|undici/i

/**
 * A request is a bot when its UA says so, when it has no UA at all (every real browser
 * sends one), or when the SDK reported `navigator.webdriver` — the headless signal a UA
 * cannot be trusted to carry.
 */
export function isBot(ua: string, signals: { webdriver?: boolean } = {}): boolean {
  if (signals.webdriver) return true
  if (!ua.trim()) return true
  return BOT_RE.test(ua)
}

const BROWSERS: Array<[string, RegExp]> = [
  ['edge', /edg(?:e|a|ios)?\/([\d.]+)/i],
  ['opera', /(?:opr|opera)\/([\d.]+)/i],
  ['samsung', /samsungbrowser\/([\d.]+)/i],
  ['firefox', /(?:firefox|fxios)\/([\d.]+)/i],
  ['chrome', /(?:chrome|crios)\/([\d.]+)/i],
  ['safari', /version\/([\d.]+).*safari\//i],
]

export function parseUa(ua: string): UaInfo {
  const device: UaInfo['device'] = /ipad|tablet|(android(?!.*mobile))/i.test(ua)
    ? 'tablet'
    : /mobile|iphone|ipod|android/i.test(ua)
      ? 'mobile'
      : /windows|macintosh|x11|linux|cros/i.test(ua)
        ? 'desktop'
        : 'other'
  let browser = 'other'
  let browserVersion: string | null = null
  for (const [name, re] of BROWSERS) {
    const m = re.exec(ua)
    if (m) {
      browser = name
      // major only — a full build number is a fingerprinting dimension we do not need
      browserVersion = m[1]?.split('.')[0] ?? null
      break
    }
  }
  const os = /windows/i.test(ua)
    ? 'windows'
    : /iphone|ipad|ipod/i.test(ua)
      ? 'ios'
      : /android/i.test(ua)
        ? 'android'
        : /mac os x|macintosh/i.test(ua)
          ? 'macos'
          : /cros/i.test(ua)
            ? 'chromeos'
            : /linux/i.test(ua)
              ? 'linux'
              : 'other'
  return { device, browser, browserVersion, os }
}

/**
 * Country from the CDN in front of us, never from a stored IP (§5.1: the IP is used for
 * nothing else, and there is no GeoIP database in the platform). Two letters or nothing.
 */
export function countryFromHeaders(headers: Record<string, string | string[] | undefined>): string | null {
  for (const name of ['cf-ipcountry', 'x-vercel-ip-country', 'cloudfront-viewer-country', 'x-country-code']) {
    const v = headers[name]
    const s = (Array.isArray(v) ? v[0] : v)?.trim().toUpperCase()
    // Cloudflare says XX for unknown and T1 for Tor
    if (s && /^[A-Z]{2}$/.test(s) && s !== 'XX') return s
  }
  return null
}

/**
 * The IP reduced to its network (/24 for IPv4, /48 for IPv6) — used only as an ephemeral
 * rate-limit key, hashed by the caller, and never written anywhere (§5.1).
 */
export function truncateIp(ip: string): string {
  const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.\d+$/i.exec(ip)
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`
  if (ip.includes(':')) {
    const parts = ip.split('::')[0]!.split(':').slice(0, 3)
    while (parts.length < 3) parts.push('0')
    return `${parts.join(':')}::/48`
  }
  return ip
}
