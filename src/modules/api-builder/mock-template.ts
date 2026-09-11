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

/** Walk a dotted path (`user.address.city`) through the parsed body. */
export function readPath(source: Record<string, unknown>, path: string): unknown {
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
  body: Record<string, unknown>
  rawBody: string
}

/**
 * Echo request values into the canned body. An unresolved reference renders as
 * an empty string rather than leaking `{{…}}` into somebody's fixture — the
 * mock answers with a value or with nothing, never with its own template.
 */
export function renderBody(body: string, ctx: RequestContext): string {
  if (!body.includes('{{')) return body
  return body.replace(/\{\{\s*(query|path|header|body|rawBody)(?:\.([A-Za-z0-9_.\-]+))?\s*\}\}/g, (_m, scope: string, key?: string) => {
    if (scope === 'rawBody') return ctx.rawBody
    if (!key) return ''
    const value =
      scope === 'body'
        ? readPath(ctx.body, key)
        : (ctx[scope as 'query' | 'path' | 'header'] as Record<string, string>)[key]
    if (value === undefined || value === null) return ''
    return typeof value === 'object' ? JSON.stringify(value) : String(value)
  })
}

/** Declared required inputs that the request did not carry. */
export function missingInputs(route: MockRoute, ctx: RequestContext): string[] {
  const missing: string[] = []
  for (const p of route.request.params) {
    if (!p.required) continue
    const source = p.in === 'query' ? ctx.query : p.in === 'path' ? ctx.path : ctx.header
    const value = source[p.in === 'header' ? p.name.toLowerCase() : p.name]
    if (value === undefined || value === '') missing.push(`${p.in} param "${p.name}"`)
  }
  const kind = route.request.bodyType
  if (kind === 'form-data' || kind === 'x-www-form-urlencoded' || kind === 'json') {
    for (const f of route.request.fields) {
      if (!f.required) continue
      const value = readPath(ctx.body, f.name)
      if (value === undefined || value === null || value === '') missing.push(`body field "${f.name}"`)
    }
  }
  if ((kind === 'raw' || kind === 'xml') && route.request.validate && ctx.rawBody.trim() === '') {
    missing.push('request body')
  }
  return missing
}
