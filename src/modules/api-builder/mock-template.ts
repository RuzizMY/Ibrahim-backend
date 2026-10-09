import { randomInt, randomUUID } from 'node:crypto'
import type { MockRoute } from './schemas.js'

/**
 * Echoing declared inputs back out of a canned response, and deciding whether a
 * request carried what the route says it needs. Kept apart from the runtime so
 * both are testable without a database behind them.
 */

export function singleValueQuery(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries((raw ?? {}) as Record<string, string | string[]>)) {
    out[key] = Array.isArray(value) ? (value[0] ?? '') : value
  }
  return out
}

/** `Cookie: a=1; b=2` → `{ a: '1', b: '2' }`. Parsed here: the runtime process loads no cookie plugin. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const raw = pair.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1')
    if (!name || name in out) continue
    try {
      out[name] = decodeURIComponent(raw)
    } catch {
      out[name] = raw
    }
  }
  return out
}

/**
 * The parsed body as the mock sees it. A JSON array stays an array (`{{body.0.id}}`),
 * and an uploaded file part becomes a description of itself — a mock echoes values,
 * it never needs the bytes.
 */
export function mockBody(body: unknown): Record<string, unknown> | unknown[] {
  if (Array.isArray(body)) return body
  if (body == null || typeof body !== 'object' || Buffer.isBuffer(body)) return {}
  const describe = (v: unknown): unknown => (Buffer.isBuffer(v) ? { file: true, size: v.length } : v)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    out[key] = Array.isArray(value) ? value.map(describe) : describe(value)
  }
  return out
}

/** Walk a dotted path (`user.address.city`, `items.0.sku`) through the parsed body. */
export function readPath(source: Record<string, unknown> | unknown[], path: string): unknown {
  let cur: unknown = source
  for (const part of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

export interface RequestContext {
  query: Record<string, string>
  path: Record<string, string>
  header: Record<string, string>
  cookie?: Record<string, string>
  body: Record<string, unknown> | unknown[]
  rawBody: string
}

/** `{{$name}}` — values minted per response, so a mock can answer with a fresh id or time. */
const DYNAMIC: Record<string, () => string> = {
  uuid: () => randomUUID(),
  guid: () => randomUUID(),
  timestamp: () => String(Math.floor(Date.now() / 1000)),
  isoTimestamp: () => new Date().toISOString(),
  randomInt: () => String(randomInt(0, 1001)),
  randomBoolean: () => String(randomInt(0, 2) === 1),
}

const TEMPLATE_RE = /\{\{\s*(?:\$([A-Za-z]+)|(query|path|header|cookie|body|rawBody)(?:\.([A-Za-z0-9_.\-]+))?)\s*\}\}/g

/**
 * Echo request values into a canned response. An unresolved reference renders as
 * an empty string rather than leaking `{{…}}` into somebody's fixture — the
 * mock answers with a value or with nothing, never with its own template.
 *
 * A scope with no key (`{{body}}`, `{{query}}`) renders the whole thing as JSON.
 * With `escape: 'json'`, a string value landing INSIDE a JSON string literal is
 * escaped for it, so a caller sending `a"b` does not break the response. Outside
 * a literal (`{"echo": {{rawBody}}}`) the value is the JSON and goes in as it is.
 */
export function renderBody(body: string, ctx: RequestContext, escape?: 'json'): string {
  if (!body.includes('{{')) return body

  // matches arrive left to right, so one forward scan tracks "inside a string literal"
  let scanned = 0
  let inString = false
  const insideString = (offset: number): boolean => {
    for (; scanned < offset; scanned++) {
      const ch = body[scanned]
      if (ch === '\\' && inString) scanned++
      else if (ch === '"') inString = !inString
    }
    return inString
  }

  return body.replace(TEMPLATE_RE, (_m, dynamic: string | undefined, scope: string, key: string | undefined, offset: number) => {
    const text = (value: string): string =>
      escape === 'json' && insideString(offset) ? JSON.stringify(value).slice(1, -1) : value
    if (dynamic) return DYNAMIC[dynamic]?.() ?? ''
    if (scope === 'rawBody') return text(ctx.rawBody)
    const source = scope === 'cookie' ? (ctx.cookie ?? {}) : ctx[scope as 'query' | 'path' | 'header' | 'body']
    if (!key) return JSON.stringify(source)
    const value =
      scope === 'body'
        ? readPath(ctx.body, key)
        : (source as Record<string, string>)[scope === 'header' ? key.toLowerCase() : key]
    if (value === undefined || value === null) return ''
    return typeof value === 'object' ? JSON.stringify(value) : text(String(value))
  })
}

/** A templated response header: rendered, then stripped of what a header value may not carry. */
export function renderHeader(value: string, ctx: RequestContext): string {
  if (!value.includes('{{')) return value
  return renderBody(value, ctx).replace(/[^\t\x20-\x7e\x80-\xff]/g, '')
}

type ParamSource = 'query' | 'path' | 'header' | 'cookie'

const paramValue = (ctx: RequestContext, where: ParamSource, name: string): string | undefined => {
  const source = where === 'cookie' ? (ctx.cookie ?? {}) : ctx[where]
  return source[where === 'header' ? name.toLowerCase() : name]
}

const usesFields = (route: MockRoute): boolean => {
  const kind = route.request.bodyType
  return kind === 'form-data' || kind === 'x-www-form-urlencoded' || kind === 'json'
}

const isAbsent = (value: unknown): boolean => value === undefined || value === null || value === ''

/** Declared required inputs that the request did not carry. */
export function missingInputs(route: MockRoute, ctx: RequestContext): string[] {
  const missing: string[] = []
  for (const p of route.request.params) {
    if (!p.required) continue
    if (isAbsent(paramValue(ctx, p.in, p.name))) missing.push(`${p.in} param "${p.name}"`)
  }
  if (usesFields(route)) {
    for (const f of route.request.fields) {
      if (!f.required) continue
      if (isAbsent(readPath(ctx.body, f.name))) missing.push(`body field "${f.name}"`)
    }
  }
  const kind = route.request.bodyType
  if ((kind === 'raw' || kind === 'xml') && route.request.validate && ctx.rawBody.trim() === '') {
    missing.push('request body')
  }
  return missing
}

/**
 * Does the value fit the declared type? Query, path, header, cookie and form
 * values always arrive as text, so `number` accepts `"42"` as readily as `42`.
 */
function fitsType(type: string, value: unknown): boolean {
  const numeric = (v: unknown): number =>
    typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  switch (type) {
    case 'number':
      return Number.isFinite(numeric(value))
    case 'integer':
      return Number.isInteger(numeric(value))
    case 'boolean':
      return typeof value === 'boolean' || (typeof value === 'string' && /^(true|false)$/i.test(value))
    case 'array':
      return Array.isArray(value)
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    default:
      // string and file: presence is all there is to check
      return true
  }
}

/** Declared inputs the request DID carry, but as the wrong type. Absent ones are `missingInputs`' business. */
export function invalidInputs(route: MockRoute, ctx: RequestContext): string[] {
  const invalid: string[] = []
  for (const p of route.request.params) {
    const value = paramValue(ctx, p.in, p.name)
    if (!isAbsent(value) && !fitsType(p.type, value)) invalid.push(`${p.in} param "${p.name}" must be ${p.type}`)
  }
  if (usesFields(route)) {
    for (const f of route.request.fields) {
      const value = readPath(ctx.body, f.name)
      if (!isAbsent(value) && !fitsType(f.type, value)) invalid.push(`body field "${f.name}" must be ${f.type}`)
    }
  }
  return invalid
}

const CONTENT_TYPE_MARKERS: Partial<Record<MockRoute['request']['bodyType'], string>> = {
  json: 'json',
  'form-data': 'multipart/form-data',
  'x-www-form-urlencoded': 'application/x-www-form-urlencoded',
  xml: 'xml',
}

/**
 * `strictContentType` only: the content type the route declared, when the request
 * named a different one. A request with no Content-Type is not a mismatch — it sent no body to mislabel,
 * and a required field it therefore lacks is reported as missing instead.
 */
export function unexpectedContentType(route: MockRoute, contentType: string | undefined): string | null {
  const marker = CONTENT_TYPE_MARKERS[route.request.bodyType]
  if (!route.request.strictContentType || !marker || !contentType) return null
  return contentType.toLowerCase().includes(marker) ? null : route.request.bodyType
}
