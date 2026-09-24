import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { deployedEndpoints, workspaces } from '../../db/schema.js'
import { esClient } from '../../events/index.js'
import { AppError, errors } from '../../lib/errors.js'
import { loadSource } from '../data-sources/service.js'
import { SQL_SOURCE_TYPES, sqlDialectOf, type SqlSourceDialect } from '../data-sources/registry.js'
import { queryProxy } from '../query-proxy/service.js'
import { cacheGet, cacheKey, cacheSet } from './cache.js'
import { verifyEndpointAuth } from './endpoint-auth.js'
import { bodyFields, bodyText, registerRuntimeBodyParsers } from './request-body.js'
import type { EndpointCache, EndpointCors, EndpointSource } from './schemas.js'
import { bindQuery, coerceBodyParam, coerceParam, matchPath, sourceStatements, type DeployedEndpointRow } from './service.js'

/**
 * `checkSource` gates this at write time, but a deployed endpoint outlives the
 * source row — swapping it for a non-SQL connector must refuse the request, not
 * compile Postgres placeholders for whatever is there now.
 */
function requireDialect(type: string): SqlSourceDialect {
  const dialect = sqlDialectOf(type)
  if (!dialect) {
    throw errors.badRequest('wrong_source_type', `this endpoint's data source is a ${type} connector, not a ${SQL_SOURCE_TYPES.join('/')} source`)
  }
  return dialect
}


/**
 * §15.2 runtime router — public `ANY /x/:path`, same process as the management
 * API but a separate root-mounted router (Open Decision #5). Flow: resolve
 * workspace (header or host subdomain) → endpoint (method + path with path
 * params) → CORS → rate limit → auth → param binding → cache → SQL via
 * query-proxy with bound params → JSON.
 *
 * A param binds from the URL (`query` / `path`), from a named field of the
 * parsed body (`body` — JSON, multipart and urlencoded all present fields, so
 * one source covers every shape a client sends) or from the whole unparsed body
 * (`body_raw` — text/plain, XML, anything else).
 */

const RUNTIME_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

interface ResolvedEndpoint {
  row: DeployedEndpointRow
  pathParams: Record<string, string>
}

/** X-Workspace-Id wins; otherwise `<slug>.<domain>` per §15.2 endpoint URLs. */
async function resolveWorkspaceId(req: FastifyRequest): Promise<string | null> {
  if (req.workspaceId) return req.workspaceId
  const host = (req.headers.host ?? '').split(':')[0] ?? ''
  const dot = host.indexOf('.')
  if (dot <= 0) return null
  const slug = host.slice(0, dot)
  const [row] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.slug, slug)).limit(1)
  return row?.id ?? null
}

async function resolveEndpoint(workspaceId: string, method: string, path: string): Promise<ResolvedEndpoint | null> {
  const rows = await db
    .select()
    .from(deployedEndpoints)
    .where(
      and(
        eq(deployedEndpoints.workspaceId, workspaceId),
        eq(deployedEndpoints.method, method),
        eq(deployedEndpoints.status, 'deployed'),
      ),
    )
  // exact match beats path-param match
  for (const row of rows) {
    if (row.path === path) return { row, pathParams: {} }
  }
  for (const row of rows) {
    const pathParams = matchPath(row.path, path)
    if (pathParams) return { row, pathParams }
  }
  return null
}

function allowedOrigin(cors: EndpointCors, origin: string | undefined): string | null {
  if (!origin) return null
  if (cors.origins.includes('*')) return cors.credentials ? origin : '*'
  return cors.origins.some((o) => o.toLowerCase() === origin.toLowerCase()) ? origin : null
}

function applyCors(reply: FastifyReply, cors: EndpointCors, origin: string | undefined): void {
  const allow = allowedOrigin(cors, origin)
  if (!allow) return
  reply.header('access-control-allow-origin', allow)
  reply.header('vary', 'origin')
  if (cors.credentials) reply.header('access-control-allow-credentials', 'true')
}

/** Metrics → event store (ibrahim-metrics), aggregated on read by /endpoints/:id/stats. */
function recordMetric(endpoint: DeployedEndpointRow, status: number, durationMs: number, cacheHit: boolean): void {
  void esClient
    .index({
      index: 'ibrahim-metrics',
      op_type: 'create',
      document: {
        '@timestamp': new Date().toISOString(),
        workspaceId: endpoint.workspaceId,
        kind: 'endpoint.request',
        resourceType: 'deployed_endpoint',
        resourceId: endpoint.id,
        status,
        durationMs,
        cacheHit,
      },
    })
    .catch(() => {})
}

/** Fixed 1s window in redis — per-endpoint, default 100 rps (§15.2, §22.8). */
async function enforceRateLimit(app: FastifyInstance, endpoint: DeployedEndpointRow): Promise<void> {
  const windowKey = `xrl:${endpoint.id}:${Math.floor(Date.now() / 1000)}`
  let count: number
  try {
    count = await app.redis.incr(windowKey)
    if (count === 1) await app.redis.expire(windowKey, 2)
  } catch {
    return // redis down: fail open, availability over throttling
  }
  if (count > endpoint.rateLimitRps) {
    throw new AppError('rate_limited', 'Rate limit exceeded for this endpoint', 429)
  }
}

function singleValueQuery(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries((raw ?? {}) as Record<string, string | string[]>)) {
    out[key] = Array.isArray(value) ? (value[0] ?? '') : value
  }
  return out
}

export async function endpointRuntimeRoutes(app: FastifyInstance): Promise<void> {
  await registerRuntimeBodyParsers(app)
  app.route({
    method: [...RUNTIME_METHODS],
    url: '/x/*',
    handler: async (req, reply) => handle(app, req, reply),
  })
}

async function handle(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  const wildcard = (req.params as Record<string, string>)['*'] ?? ''
  const path = ('/x/' + wildcard).replace(/\/+$/, '') || '/x'
  const workspaceId = await resolveWorkspaceId(req)
  if (!workspaceId) throw errors.notFound('endpoint')

  const origin = req.headers.origin
  const requestedMethod = req.headers['access-control-request-method']

  // CORS preflight — honors configured origins only (§15.2)
  if (req.method === 'OPTIONS' && typeof requestedMethod === 'string') {
    const resolved = await resolveEndpoint(workspaceId, requestedMethod.toUpperCase(), path)
    if (resolved) {
      const cors = resolved.row.cors as EndpointCors
      const allow = allowedOrigin(cors, origin)
      if (allow) {
        reply.header('access-control-allow-origin', allow)
        reply.header('vary', 'origin')
        reply.header('access-control-allow-methods', cors.methods.length > 0 ? cors.methods.join(', ') : resolved.row.method)
        const reqHeaders = req.headers['access-control-request-headers']
        reply.header(
          'access-control-allow-headers',
          cors.headers.length > 0 ? cors.headers.join(', ') : typeof reqHeaders === 'string' ? reqHeaders : 'content-type',
        )
        reply.header('access-control-max-age', String(cors.maxAgeSeconds))
        if (cors.credentials) reply.header('access-control-allow-credentials', 'true')
      }
    }
    return reply.status(204).send()
  }

  const resolved = await resolveEndpoint(workspaceId, req.method === 'HEAD' ? 'GET' : req.method, path)
  if (!resolved) throw errors.notFound('endpoint')
  const endpoint = resolved.row
  const cors = endpoint.cors as EndpointCors
  applyCors(reply, cors, origin)

  const started = Date.now()
  try {
    const result = await execute(app, req, reply, endpoint, resolved.pathParams)
    recordMetric(endpoint, reply.statusCode, Date.now() - started, result.cacheHit)
    return result.body
  } catch (err) {
    const status = err instanceof AppError ? err.statusCode : 500
    recordMetric(endpoint, status, Date.now() - started, false)
    throw err
  }
}

async function execute(
  app: FastifyInstance,
  req: FastifyRequest,
  reply: FastifyReply,
  endpoint: DeployedEndpointRow,
  pathParams: Record<string, string>,
): Promise<{ body: unknown; cacheHit: boolean }> {
  await enforceRateLimit(app, endpoint)
  await verifyEndpointAuth(endpoint, req.headers.authorization)

  const source = endpoint.source as EndpointSource
  const cache = endpoint.cache as EndpointCache
  const query = singleValueQuery(req.query)
  const body = bodyFields(req.body)
  const rawBody = bodyText(req.body)

  // declared params only, validated per type/required → bound SQL params (§22.5)
  const values: Record<string, unknown> = {}
  for (const param of source.params) {
    if (param.in === 'body' || param.in === 'body_raw') {
      const raw = param.in === 'body_raw' ? rawBody : body[param.name]
      if (raw === undefined || raw === null || raw === '') {
        if (param.required) throw errors.badRequest('missing_param', `Required param "${param.name}" is missing`)
        values[param.name] = null
        continue
      }
      values[param.name] = coerceBodyParam(param, raw)
      continue
    }
    const raw = param.in === 'path' ? pathParams[param.name] : query[param.name]
    if (raw === undefined || raw === '') {
      if (param.required) throw errors.badRequest('missing_param', `Required param "${param.name}" is missing`)
      values[param.name] = null
      continue
    }
    values[param.name] = coerceParam(param, raw)
  }

  // write endpoints (§15.2): ordered statements in one transaction, never cached
  if (source.mode === 'write') {
    const dialectRow = await loadSource(endpoint.workspaceId, source.datasourceId)
    const dialect = requireDialect(dialectRow.type)
    const statements = sourceStatements(source).map((stmt) => bindQuery(stmt, values, dialect))
    const result = await queryProxy.sql.write(endpoint.workspaceId, source.datasourceId, statements)
    const data = result.rows.map((row) =>
      Object.fromEntries(result.columns.map((col, i) => [col.name, (row as unknown[])[i]])),
    )
    reply.header('x-cache', 'bypass')
    return { body: { data, rowCount: result.rowCount, affected: result.affected, cacheHit: false }, cacheHit: false }
  }

  const token = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice('Bearer '.length)
    : null
  const cacheable = cache.enabled && (req.method === 'GET' || req.method === 'HEAD')
  const key = cacheable ? cacheKey(endpoint, cache, query, pathParams, cache.varyByAuth ? token : null) : null

  if (key) {
    const hit = await cacheGet(cache.strategy, app.redis, key)
    if (hit !== null) {
      reply.header('x-cache', 'hit')
      return { body: { ...(JSON.parse(hit) as Record<string, unknown>), cacheHit: true }, cacheHit: true }
    }
  }

  const dialectRow = await loadSource(endpoint.workspaceId, source.datasourceId)
  const bound = bindQuery(source.query, values, requireDialect(dialectRow.type))
  const result = await queryProxy.sql.execute(endpoint.workspaceId, source.datasourceId, {
    query: bound.query,
    params: bound.params,
  })
  const data = result.rows.map((row) =>
    Object.fromEntries(result.columns.map((col, i) => [col.name, (row as unknown[])[i]])),
  )
  const payload = { data, rowCount: result.rowCount, truncated: result.truncated }

  if (key) await cacheSet(cache.strategy, app.redis, key, JSON.stringify(payload), cache.ttlSeconds)
  reply.header('x-cache', 'miss')
  return { body: { ...payload, cacheHit: false }, cacheHit: false }
}
