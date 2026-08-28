/**
 * PLAN_10 Phase 2 — server-side redaction for browser diagnostic payloads.
 *
 * The SDK redacts before sending; this pass re-runs on the server so a tampered
 * or outdated client can never land secrets in the evidence store. Applied to
 * every string in the payload, plus key-based removal for known-sensitive keys.
 */

const REDACTED = '[REDACTED]'

/** keys whose values are dropped wholesale, wherever they appear (case-insensitive) */
const SENSITIVE_KEYS = new Set([
  'authorization',
  'cookie',
  'cookies',
  'set-cookie',
  'password',
  'passwd',
  'secret',
  'token',
  'access_token',
  'accesstoken',
  'refresh_token',
  'apikey',
  'api_key',
  'x-api-key',
  'session',
  'sessionid',
  'session_token',
  'cvv',
  'cardnumber',
  'card_number',
])

const STRING_PATTERNS: RegExp[] = [
  // Authorization headers / bearer values inline in text
  /\b(bearer|basic)\s+[a-z0-9._~+/=-]{8,}/gi,
  // JWTs
  /\beyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]{4,}\.[a-zA-Z0-9_-]{4,}\b/g,
  // our own API/agent tokens
  /\bibr_[a-zA-Z0-9_-]{8,}\b/g,
  // key=value credential pairs in URLs / query strings / log lines. The leading
  // alternative matches the *start* of the value too: a captured header value or
  // a log line often begins with `token=…`, and requiring a delimiter in front of
  // it let exactly those through.
  /((?:^|[?&#;,\s])(?:token|key|apikey|api_key|auth|password|secret|session|signature|sig)=)[^\s&#"']+/gim,
  // 13–19 digit card numbers (with optional spaces/dashes)
  /\b(?:\d[ -]?){13,19}\b/g,
]

export function redactString(value: string): string {
  let out = value
  out = out.replace(STRING_PATTERNS[0]!, `$1 ${REDACTED}`)
  out = out.replace(STRING_PATTERNS[1]!, REDACTED)
  out = out.replace(STRING_PATTERNS[2]!, REDACTED)
  out = out.replace(STRING_PATTERNS[3]!, `$1${REDACTED}`)
  out = out.replace(STRING_PATTERNS[4]!, (m) => {
    const digits = m.replace(/[^0-9]/g, '')
    return digits.length >= 13 && digits.length <= 19 ? REDACTED : m
  })
  return out
}

/**
 * Deep-redact a JSON value: sensitive keys are replaced outright, every string
 * is pattern-scrubbed, and depth/size are bounded so a hostile payload cannot
 * stall the event loop.
 */
export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED
  if (typeof value === 'string') return redactString(value)
  if (Array.isArray(value)) return value.slice(0, 500).map((v) => redactDeep(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) out[k] = REDACTED
      else out[k] = redactDeep(v, depth + 1)
    }
    return out
  }
  return value
}
