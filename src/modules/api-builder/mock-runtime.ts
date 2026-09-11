import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { mockServers } from '../../db/schema.js'
import { esClient } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { missingInputs, renderBody, singleValueQuery, type RequestContext } from './mock-template.js'
import { bodyFields, bodyText, registerRuntimeBodyParsers } from './request-body.js'
import { matchPath, type MockServerRow } from './service.js'
import type { MockRoute } from './schemas.js'

/**
 * §15.5 mock runtime — root-mounted `ANY /m/*`. The wildcard is
 * `<serverSlug>/<route path>`; the slug (globally unique) resolves the server,
 * then the route is matched by (method, path) with exact match preferred over a
 * `:param` match and HEAD falling back to GET. On match: wait `delayMs`, then
 * respond with the route status/headers/body (file bodies decode a `data:` URL).
 * No auth — mocks are public on the serving host.
 *
 * A route may also DECLARE what it accepts (`route.request`): query/path/header
 * params and a body in any of the shapes a real client sends. Declared inputs
 * are echoable from the response body (`{{query.q}}`, `{{body.user.id}}`) and,
 * with `request.validate`, a missing required one answers 400 instead of the
 * canned body. A route that declares nothing behaves exactly as before.
 */

const RUNTIME_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

const CONTENT_TYPE_DEFAULTS: Record<MockRoute['bodyType'], string> = {
  json: 'application/json',
  text: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  xml: 'application/xml',
  raw: 'application/octet-stream',
  file: 'application/octet-stream',
}

const normalize = (p: string): string => {
  const withLead = p.startsWith('/') ? p : `/${p}`
  return withLead.replace(/\/+$/, '') || '/'
}

interface RouteMatch {
  route: MockRoute
  pathParams: Record<string, string>
}

function matchRoute(routes: MockRoute[], method: string, path: string): RouteMatch | null {
  const enabled = routes.filter((r) => r.enabled && r.method === method)
  for (const r of enabled) {
    if (normalize(r.path) === path) return { route: r, pathParams: {} }
  }
  for (const r of enabled) {
    const pathParams = matchPath(normalize(r.path), path)
    if (pathParams) return { route: r, pathParams }
  }
  return null
}

/** Decode a `data:[<mime>][;base64],<payload>` URL to raw bytes + mime. */
function decodeDataUrl(input: string): { mime: string | null; bytes: Buffer } {
  const match = /^data:([^;,]*)?(;base64)?,([\s\S]*)$/.exec(input)
  if (!match) return { mime: null, bytes: Buffer.from(input) }
  const mime = match[1] || null
  const isBase64 = Boolean(match[2])
  const payload = match[3] ?? ''
  const bytes = isBase64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8')
  return { mime, bytes }
}

function recordMetric(server: MockServerRow, route: MockRoute | null, status: number, durationMs: number): void {
  void esClient
    .index({
      index: 'ibrahim-metrics',
      op_type: 'create',
      document: {
        '@timestamp': new Date().toISOString(),
        workspaceId: server.workspaceId,
        kind: 'mock.request',
        resourceType: 'mock_server',
        resourceId: server.id,
        routeId: route?.id ?? null,
        status,
        durationMs,
        cacheHit: false,
      },
    })
    .catch(() => {})
}

async function loadServerBySlug(slug: string): Promise<MockServerRow | null> {
  const [row] = await db.select().from(mockServers).where(eq(mockServers.slug, slug)).limit(1)
  return row ?? null
}

export async function mockRuntimeRoutes(app: FastifyInstance): Promise<void> {
  await registerRuntimeBodyParsers(app)
  app.route({
    method: [...RUNTIME_METHODS],
    url: '/m/*',
    handler: async (req, reply) => handle(req, reply),
  })
}

async function handle(req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  const wildcard = (req.params as Record<string, string>)['*'] ?? ''
  const slash = wildcard.indexOf('/')
  const slug = slash === -1 ? wildcard : wildcard.slice(0, slash)
  const routePath = normalize(slash === -1 ? '/' : wildcard.slice(slash))
  if (!slug) throw errors.notFound('mock route')

  const server = await loadServerBySlug(slug)
  if (!server) throw errors.notFound('mock route')

  const method = req.method === 'HEAD' ? 'GET' : req.method
  const matched = matchRoute(server.routes as MockRoute[], method, routePath)

  const started = Date.now()
  if (!matched) {
    recordMetric(server, null, 404, Date.now() - started)
    throw errors.notFound('mock route')
  }
  const route = matched.route

  const ctx: RequestContext = {
    query: singleValueQuery(req.query),
    path: matched.pathParams,
    header: req.headers as Record<string, string>,
    body: bodyFields(req.body),
    rawBody: bodyText(req.body),
  }

  if (route.request.validate) {
    const missing = missingInputs(route, ctx)
    if (missing.length > 0) {
      recordMetric(server, route, 400, Date.now() - started)
      throw errors.badRequest('missing_param', `Request is missing ${missing.join(', ')}`)
    }
  }

  if (route.delayMs > 0) await new Promise((r) => setTimeout(r, route.delayMs))

  for (const h of route.headers) {
    if (h.enabled) reply.header(h.name, h.value)
  }

  reply.status(route.status)
  recordMetric(server, route, route.status, Date.now() - started)

  if (route.bodyType === 'file') {
    const { mime, bytes } = decodeDataUrl(route.body)
    reply.header('content-type', route.contentType ?? mime ?? 'application/octet-stream')
    reply.header('content-disposition', `attachment; filename="${route.fileName ?? 'download'}"`)
    return req.method === 'HEAD' ? reply.send() : reply.send(bytes)
  }

  reply.header('content-type', route.contentType ?? CONTENT_TYPE_DEFAULTS[route.bodyType])
  if (req.method === 'HEAD') return reply.send()
  return reply.send(renderBody(route.body, ctx))
}
