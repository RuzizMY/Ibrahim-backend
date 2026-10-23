import type { FastifyInstance, onSendHookHandler } from 'fastify'

/**
 * API deprecation signalling (docs/API_VERSIONING.md). A route marked
 * `config: { deprecated: { since, sunset?, link? } }` answers with:
 *   Deprecation: @<unix seconds>         (RFC 9745)
 *   Sunset: <IMF-fixdate>                (RFC 8594)
 *   Link: <url>; rel="deprecation"       (RFC 9745 §3)
 * and shows as `deprecated: true` in the OpenAPI document.
 */

export interface RouteDeprecation {
  /** ISO date the route became deprecated */
  since: string
  /** ISO date after which it may be removed — at least 6 months after `since` */
  sunset?: string
  /** human-readable migration notes */
  link?: string
}

declare module 'fastify' {
  interface FastifyContextConfig {
    deprecated?: RouteDeprecation
  }
}

interface DeprecationHeaders {
  Deprecation: string
  Sunset?: string
  Link?: string
}

function parseDate(value: string, field: string, url: string): Date {
  const date = new Date(value)
  // a typo here would silently ship a bogus header on every response — fail at boot
  if (Number.isNaN(date.getTime())) throw new Error(`route ${url}: deprecated.${field} "${value}" is not a valid date`)
  return date
}

export function deprecationHeaders(dep: RouteDeprecation, url = '?'): DeprecationHeaders {
  const headers: DeprecationHeaders = { Deprecation: `@${Math.floor(parseDate(dep.since, 'since', url).getTime() / 1000)}` }
  if (dep.sunset) headers.Sunset = parseDate(dep.sunset, 'sunset', url).toUTCString()
  if (dep.link) headers.Link = `<${dep.link}>; rel="deprecation"`
  return headers
}

/** Register BEFORE any routes — onRoute only sees routes added after it. */
export function registerDeprecation(app: FastifyInstance): void {
  app.addHook('onRoute', (route) => {
    const dep = route.config?.deprecated
    if (!dep) return
    const headers = deprecationHeaders(dep, route.url)
    // @fastify/swagger reads schema.deprecated → operation.deprecated
    route.schema = { ...(route.schema ?? {}), deprecated: true } as typeof route.schema

    const onSend: onSendHookHandler = async (_req, reply, payload) => {
      reply.header('Deprecation', headers.Deprecation)
      if (headers.Sunset) reply.header('Sunset', headers.Sunset)
      if (headers.Link) {
        // keep any Link the handler set (pagination) — append ours
        const existing = reply.getHeader('Link')
        reply.header('Link', existing ? `${String(existing)}, ${headers.Link}` : headers.Link)
      }
      return payload
    }
    const prior = route.onSend
    route.onSend = prior ? [...(Array.isArray(prior) ? prior : [prior]), onSend] : [onSend]
  })
}
