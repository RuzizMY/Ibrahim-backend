/**
 * docs/ANALYTICS.md §5.1 — personal data is scrubbed at ingest even though the SDK already
 * scrubbed it: the key is public, so anything can post, and "the SDK does it" is not a
 * control over a payload we did not write. Pure functions, no I/O.
 *
 * Every rule errs toward losing data (fail-safe, §7.6): a path segment that merely LOOKS
 * like an id is templated, a query value not on the allow-list is dropped, a string that
 * looks like a card number is replaced. A wrongly templated segment costs a less specific
 * chart; a wrongly kept one is a leak.
 */

export const DEFAULT_QUERY_ALLOW_LIST = ['utm_*'] as const

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g
const BEARER_RE = /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi
/** `password=…`, `api_key: …`, `"secret":"…"` — the value of a key that names a secret */
const SECRET_KV_RE =
  /((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth(?:orization)?|session(?:id)?|cookie|otp|pin)["']?\s*[:=]\s*["']?)([^\s"'&,;}]+)/gi
/** 13–19 digits with optional spaces/dashes; Luhn-checked before it is replaced */
const CARD_RE = /\b(?:\d[ -]?){12,18}\d\b/g
/** long opaque runs: hex ≥ 32, or base64url-ish ≥ 32 mixing letters and digits */
const OPAQUE_RE = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g

function luhn(digits: string): boolean {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48
    if (double) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
    double = !double
  }
  return sum % 10 === 0
}

/** Replace anything that reads as personal data or a credential inside free text. */
export function scrubText(value: string, max: number): string {
  let s = value
  // URLs inside a message or a stack frame: keep the location (and a frame's `:line:col`),
  // drop the query and fragment — first, so the rules below never see half a query
  s = s.replace(/(https?:\/\/[^\s?#)'"]+)[?#][^\s)'"]*?((?::\d+){1,2})?(?=[\s)'"]|$)/g, '$1$2')
  s = s.replace(JWT_RE, '[token]')
  s = s.replace(BEARER_RE, (_m, kind: string) => `${kind} [token]`)
  s = s.replace(SECRET_KV_RE, (_m, key: string) => `${key}[redacted]`)
  s = s.replace(EMAIL_RE, '[email]')
  s = s.replace(CARD_RE, (m) => {
    const digits = m.replace(/[ -]/g, '')
    return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? '[card]' : m
  })
  s = s.replace(OPAQUE_RE, '[token]')
  return clamp(s, max)
}

export function clamp(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

// ---- URLs ---------------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i
const NUMERIC_RE = /^\d+$/
const HEX_RE = /^[0-9a-f]{12,}$/i
const EMAIL_SEGMENT_RE = /^[^@/]+@[^@/]+\.[^@/]+$/
/** a segment mixing letters and digits, at least 16 long — reset tokens, slugs with ids, keys */
const TOKEN_SEGMENT_RE = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_\-.~=+]{16,}$/

/**
 * One path segment → itself or a template. Order matters: a UUID is also hex, an email
 * would otherwise survive as a token-ish string.
 */
export function templateSegment(raw: string): string {
  if (!raw) return raw
  let seg = raw
  try {
    seg = decodeURIComponent(raw)
  } catch {
    // a malformed escape is not a reason to keep it verbatim
    return ':token'
  }
  if (EMAIL_SEGMENT_RE.test(seg)) return ':email'
  if (UUID_RE.test(seg)) return ':id'
  if (NUMERIC_RE.test(seg)) return ':id'
  if (HEX_RE.test(seg)) return ':hash'
  if (JWT_RE.test(seg)) {
    JWT_RE.lastIndex = 0
    return ':token'
  }
  JWT_RE.lastIndex = 0
  if (TOKEN_SEGMENT_RE.test(seg)) return ':token'
  if (seg.length > 64) return ':token'
  return raw
}

export function templatePath(pathname: string): string {
  const path = pathname
    .split('/')
    .map((s) => templateSegment(s))
    .join('/')
  return clamp(path || '/', 512)
}

/** `utm_*` style globs; matched against the lower-cased key. */
export function queryKeyAllowed(key: string, allow: readonly string[]): boolean {
  const k = key.toLowerCase()
  for (const rule of allow) {
    const r = rule.toLowerCase()
    if (r.endsWith('*') ? k.startsWith(r.slice(0, -1)) : k === r) return true
  }
  return false
}

/**
 * Query string → only allow-listed keys, values scrubbed too (a `utm_content` can carry an
 * email as easily as anything else). Everything else is dropped — key and value — since a
 * key alone (`?reset_token`) can already say more than we want to hold.
 */
export function scrubQuery(search: URLSearchParams, allow: readonly string[]): string {
  const kept: string[] = []
  for (const [k, v] of search) {
    if (!queryKeyAllowed(k, allow)) continue
    kept.push(`${encodeURIComponent(k)}=${encodeURIComponent(scrubText(v, 128))}`)
  }
  return clamp(kept.join('&'), 512)
}

export interface ScrubbedUrl {
  /** scheme + host, or '' for a relative URL */
  origin: string
  path: string
  query: string
  host: string
}

/** Parse anything a browser might send; a URL that does not parse keeps nothing. */
export function scrubUrl(raw: string, allow: readonly string[]): ScrubbedUrl | null {
  if (!raw) return null
  let url: URL
  const relative = raw.startsWith('/') && !raw.startsWith('//')
  try {
    url = new URL(raw, 'http://relative.invalid')
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return {
    origin: relative ? '' : url.origin,
    host: relative ? '' : url.hostname.toLowerCase(),
    path: templatePath(url.pathname),
    query: scrubQuery(url.searchParams, allow),
  }
}

// ---- props --------------------------------------------------------------------------------

const MAX_PROPS = 32
const MAX_DEPTH = 3
const SENSITIVE_KEY_RE =
  /pass(word|wd)?|secret|token|api[_-]?key|auth|cookie|session|ssn|nric|mykad|passport|card|cvv|cvc|iban|account[_-]?(no|number)|email|e-mail|phone|mobile|address|dob|birth/i

/**
 * Customer JSON → a bounded, flat-ish object for the `flattened` mapping: at most 32 leaf
 * values, three levels deep, strings scrubbed and clamped, values under a key that names
 * personal data replaced outright. Arrays keep their first 10 scalar items.
 */
export function scrubProps(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  let budget = MAX_PROPS
  const walk = (value: unknown, key: string, depth: number): unknown => {
    if (budget <= 0) return undefined
    if (SENSITIVE_KEY_RE.test(key)) {
      budget--
      return '[redacted]'
    }
    if (value === null || typeof value === 'boolean') {
      budget--
      return value
    }
    if (typeof value === 'number') {
      budget--
      return Number.isFinite(value) ? value : null
    }
    if (typeof value === 'string') {
      budget--
      return scrubText(value, 256)
    }
    if (Array.isArray(value)) {
      const out: unknown[] = []
      for (const item of value.slice(0, 10)) {
        if (budget <= 0) break
        if (item === null || ['string', 'number', 'boolean'].includes(typeof item)) out.push(walk(item, '', depth + 1))
      }
      return out
    }
    if (typeof value === 'object') {
      if (depth >= MAX_DEPTH) return undefined
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (budget <= 0) break
        const safeKey = clamp(k.replace(/[^\w.-]/g, '_'), 64)
        if (!safeKey) continue
        const next = walk(v, safeKey, depth + 1)
        if (next !== undefined) out[safeKey] = next
      }
      return out
    }
    return undefined
  }
  const out = walk(input, '', 0) as Record<string, unknown>
  return Object.keys(out).length ? out : undefined
}

/**
 * `action.target`: a CSS selector or `data-rum-name`, never element text. Attribute values
 * inside the selector are scrubbed like any other text (`[data-email="…"]`).
 */
export function scrubSelector(raw: string): string {
  return scrubText(raw, 256)
}

/**
 * docs/ANALYTICS.md R2 — the key one error is grouped by on the Errors view (`error.group`,
 * a keyword; `error.message` is `match_only_text` and cannot be aggregated). The first line
 * of the already-scrubbed message, with the parts that differ between two occurrences of
 * the same bug — numbers, hex ids, quoted values — folded, so "Cannot read 'x' of
 * undefined at 3:14" and "… at 9:2" count as one. Prefixed with the error type.
 */
export function errorGroup(type: string | undefined, message: string): string {
  const first = (message.split(/\r?\n/, 1)[0] ?? '').trim()
  const folded = first
    .replace(/(["'`])(?:(?!\1).){0,200}\1/g, '$1…$1')
    .replace(/\b(?:0x)?[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
  return clamp(`${type || 'Error'}: ${folded || '(no message)'}`, 256)
}
