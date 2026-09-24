import { randomBytes } from 'node:crypto'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, inArray, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { apiCollections, deployedEndpoints, users, workspaceMembers } from '../../db/schema.js'
import { esClient } from '../../events/index.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { vault } from '../../lib/vault.js'
import { loadSource } from '../data-sources/service.js'
import { SQL_SOURCE_TYPES, sqlDialectOf } from '../data-sources/registry.js'
import { queryProxy } from '../query-proxy/service.js'
import { importPostman } from './postman.js'
import { VAULT_AUTH_KEY } from './endpoint-auth.js'
import {
  adhocSendSchema,
  createCollectionSchema,
  deployEndpointSchema,
  importCollectionSchema,
  patchCollectionSchema,
  patchEndpointSchema,
  putItemsSchema,
  putVariablesSchema,
  sendRequestSchema,
  shareCollectionSchema,
  type ApiRequestItem,
  type EndpointAuth,
  type EndpointAuthInput,
  type EndpointSource,
  type HttpMethod,
  type ItemAuth,
  type KeyValue,
  type SendOverrides,
} from './schemas.js'
import {
  bindQuery,
  findRequest,
  loadCollection,
  loadEndpoint,
  normalizePath,
  queryParamNames,
  serializeCollection,
  serializeEndpoint,
  splitSecrets,
  substituteVars,
  validateSource,
  workspaceSlug,
  type CollectionShare,
  type DeployedEndpointRow,
} from './service.js'

/** §15 API builder management routes (plan 11) — collections, request send, deploys. */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'

const pathConflict = () =>
  errors.conflict('path_taken', 'An endpoint with this method and path already exists in the workspace')

/**
 * jwt secret material never lands in the row: it moves to the vault and the
 * stored auth carries only `secretRef` (§15.2). Returns the storable auth and
 * the secret to vault (if any).
 */
function prepareAuth(input: EndpointAuthInput, existing?: EndpointAuth): { auth: EndpointAuth; secret: string | null } {
  if (input.mode === 'jwt') {
    const { secret, ...rest } = input
    if (input.algorithm === 'HS256' && !secret && !(existing?.mode === 'jwt' && existing.secretRef)) {
      throw errors.badRequest('missing_secret', 'HS256 requires a shared secret')
    }
    if (input.algorithm !== 'HS256' && !secret && !input.jwksUrl && !(existing?.mode === 'jwt' && existing.secretRef)) {
      throw errors.badRequest('missing_secret', `${input.algorithm} requires a PEM public key (secret) or a jwksUrl`)
    }
    const keepRef = !secret && existing?.mode === 'jwt' ? existing.secretRef : undefined
    return {
      auth: { ...rest, secretRef: secret ? VAULT_AUTH_KEY : keepRef },
      secret: secret ?? null,
    }
  }
  return { auth: { ...input }, secret: null }
}

/** Validate the SQL source: bound `:param` placeholders only, existing pg/mysql datasource. */
async function checkSource(workspaceId: string, source: EndpointSource, path: string): Promise<void> {
  validateSource(source, path)
  const row = await loadSource(workspaceId, source.datasourceId)
  if (!sqlDialectOf(row.type)) {
    throw errors.badRequest('wrong_source_type', `Deployed endpoints require a ${SQL_SOURCE_TYPES.join(', ')} source`)
  }
}

/** term/terms on both `field` and `field.keyword` — unmapped variants simply never match. */
const exactFilter = (field: string, value: string): Record<string, unknown> => ({
  bool: {
    should: [field, `${field}.keyword`].map((f) => ({ term: { [f]: value } })),
    minimum_should_match: 1,
  },
})

/** Apply `{{var}}` substitution to every string field of an item auth (§15.4). */
function substituteAuth(auth: ItemAuth, vars: Record<string, string>): ItemAuth {
  const s = (v: string) => substituteVars(v, vars)
  switch (auth.type) {
    case 'bearer':
      return { type: 'bearer', token: s(auth.token) }
    case 'basic':
      return { type: 'basic', username: s(auth.username), password: s(auth.password) }
    case 'apiKey':
      return { type: 'apiKey', key: s(auth.key), value: s(auth.value), in: auth.in }
    case 'oauth2':
      return {
        type: 'oauth2',
        accessToken: auth.accessToken ? s(auth.accessToken) : undefined,
        tokenUrl: auth.tokenUrl,
        clientId: auth.clientId ? s(auth.clientId) : undefined,
        clientSecret: auth.clientSecret ? s(auth.clientSecret) : undefined,
        scope: auth.scope,
      }
    default:
      return { type: 'none' }
  }
}

interface EffectiveHttp {
  method: HttpMethod
  url: string
  headers: KeyValue[]
  query: KeyValue[]
  body: string | undefined
  auth: ItemAuth
}

/**
 * Merge overrides (already resolved client-side) over the stored request, or —
 * absent overrides — substitute the resolved variable map into the stored one.
 */
function effectiveRequest(
  request: Extract<ApiRequestItem, { type: 'http' }>,
  overrides: SendOverrides | undefined,
  vars: Record<string, string>,
): EffectiveHttp {
  const s = (v: string) => substituteVars(v, vars)
  const mapKV = (kvs: KeyValue[]) => kvs.map((kv) => ({ name: s(kv.name), value: s(kv.value), enabled: kv.enabled }))
  return {
    method: overrides?.method ?? request.method,
    url: overrides?.url ?? s(request.url),
    headers: overrides?.headers ?? mapKV(request.headers),
    query: overrides?.query ?? mapKV(request.query),
    body: overrides?.body ?? (request.body !== undefined ? s(request.body) : undefined),
    auth: overrides?.auth ?? substituteAuth(request.auth, vars),
  }
}

/** Resolve an oauth2 access token: explicit token, else client-credentials grant. */
async function oauth2Token(workspaceId: string, auth: Extract<ItemAuth, { type: 'oauth2' }>): Promise<string | null> {
  if (auth.accessToken) return auth.accessToken
  if (auth.tokenUrl && auth.clientId && auth.clientSecret) {
    const form = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: auth.clientId,
      client_secret: auth.clientSecret,
    })
    if (auth.scope) form.set('scope', auth.scope)
    const res = await guardedFetch(workspaceId, new URL(auth.tokenUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      timeoutMs: 15_000,
    })
    const json = (await res.json().catch(() => null)) as { access_token?: string } | null
    return json?.access_token ?? null
  }
  return null
}

/** Apply the resolved item auth onto the outbound request (headers/query). */
async function applyItemAuth(
  workspaceId: string,
  url: URL,
  headers: Record<string, string>,
  auth: ItemAuth,
): Promise<void> {
  switch (auth.type) {
    case 'bearer':
      if (auth.token) headers['authorization'] = `Bearer ${auth.token}`
      return
    case 'basic':
      headers['authorization'] = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`
      return
    case 'apiKey':
      if (!auth.key) return
      if (auth.in === 'query') url.searchParams.append(auth.key, auth.value)
      else headers[auth.key] = auth.value
      return
    case 'oauth2': {
      const token = await oauth2Token(workspaceId, auth)
      if (token) headers['authorization'] = `Bearer ${token}`
      return
    }
    default:
      return
  }
}

export async function apiBuilderRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:endpoints')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:endpoints')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    resourceType: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType,
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- collections (§15.1) ---------------------------------------------------

  app.get('/api-collections', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(apiCollections.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(apiCollections.createdAt, c.createdAt), and(eq(apiCollections.createdAt, c.createdAt), lt(apiCollections.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(apiCollections)
      .where(and(...conds))
      .orderBy(desc(apiCollections.createdAt), desc(apiCollections.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeCollection), nextCursor: page.nextCursor }
  })

  app.post('/api-collections', { preHandler: write }, async (req, reply) => {
    const body = createCollectionSchema.parse(req.body)
    let [row] = await db
      .insert(apiCollections)
      .values({ workspaceId: req.workspaceId!, name: body.name, items: body.items, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('collection insert failed')
    if (body.variables && body.variables.length > 0) {
      const stored = await splitSecrets('api_collection', req.workspaceId!, row.id, body.variables)
      ;[row] = await db
        .update(apiCollections)
        .set({ variables: stored })
        .where(eq(apiCollections.id, row.id))
        .returning()
    }
    return reply.status(201).send(serializeCollection(row!))
  })

  app.get('/api-collections/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeCollection(await loadCollection(req.workspaceId!, id))
  })

  app.patch('/api-collections/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchCollectionSchema.parse(req.body)
    await loadCollection(req.workspaceId!, id)
    const [row] = await db
      .update(apiCollections)
      .set({ ...(body.name ? { name: body.name } : {}) })
      .where(and(eq(apiCollections.id, id), eq(apiCollections.workspaceId, req.workspaceId!)))
      .returning()
    return serializeCollection(row!)
  })

  app.delete('/api-collections/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCollection(req.workspaceId!, id)
    await db.delete(apiCollections).where(and(eq(apiCollections.id, id), eq(apiCollections.workspaceId, req.workspaceId!)))
    await vault.removeAll('api_collection', id)
    return reply.status(204).send()
  })

  /** Full-tree replace — matches the frontend editing model (§15.1). */
  app.put('/api-collections/:id/items', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = putItemsSchema.parse(req.body)
    await loadCollection(req.workspaceId!, id)
    const [row] = await db
      .update(apiCollections)
      .set({ items: body.items })
      .where(and(eq(apiCollections.id, id), eq(apiCollections.workspaceId, req.workspaceId!)))
      .returning()
    return serializeCollection(row!)
  })

  /** Wholesale replace of collection-scoped variables; secrets go to the vault, masked on read (§15.1). */
  app.put('/api-collections/:id/variables', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = putVariablesSchema.parse(req.body)
    await loadCollection(req.workspaceId!, id)
    const stored = await splitSecrets('api_collection', req.workspaceId!, id, body.variables)
    const [row] = await db
      .update(apiCollections)
      .set({ variables: stored })
      .where(and(eq(apiCollections.id, id), eq(apiCollections.workspaceId, req.workspaceId!)))
      .returning()
    return serializeCollection(row!)
  })

  // ---- collection sharing (§15.1) --------------------------------------------

  const readShare = (row: { share: unknown }): CollectionShare => {
    const s = (row.share as CollectionShare | null) ?? { members: [], linkToken: null }
    return { members: s.members ?? [], linkToken: s.linkToken ?? null }
  }

  /** Resolve member emails for the share response. */
  async function serializeShare(collectionId: string, share: CollectionShare) {
    const ids = share.members.map((m) => m.userId)
    const emailById = new Map<string, string>()
    if (ids.length > 0) {
      const rows = await db.select({ id: users.id, email: users.email }).from(users).where(inArray(users.id, ids))
      for (const r of rows) emailById.set(r.id, r.email)
    }
    return {
      collectionId,
      members: share.members.map((m) => ({ userId: m.userId, email: emailById.get(m.userId) ?? null, access: m.access })),
      linkToken: share.linkToken,
    }
  }

  app.post('/api-collections/:id/share', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = shareCollectionSchema.parse(req.body ?? {})
    const collection = await loadCollection(req.workspaceId!, id)
    const share = readShare(collection)

    if (body.email) {
      const [member] = await db
        .select({ userId: users.id })
        .from(users)
        .innerJoin(workspaceMembers, eq(workspaceMembers.userId, users.id))
        .where(and(eq(users.email, body.email), eq(workspaceMembers.workspaceId, req.workspaceId!)))
        .limit(1)
      if (!member) throw errors.notFound('user', body.email)
      const existing = share.members.find((m) => m.userId === member.userId)
      if (existing) existing.access = body.access
      else share.members.push({ userId: member.userId, access: body.access })
    } else if (body.link && !share.linkToken) {
      share.linkToken = randomBytes(24).toString('base64url')
    }

    const [row] = await db
      .update(apiCollections)
      .set({ share })
      .where(and(eq(apiCollections.id, id), eq(apiCollections.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'collection.share', 'api_collection', id, { email: body.email ?? null, link: body.link })
    return serializeShare(id, readShare(row!))
  })

  app.get('/api-collections/:id/share', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const collection = await loadCollection(req.workspaceId!, id)
    return serializeShare(id, readShare(collection))
  })

  app.delete('/api-collections/:id/share/:userId', { preHandler: write }, async (req) => {
    const { id, userId } = req.params as { id: string; userId: string }
    const collection = await loadCollection(req.workspaceId!, id)
    const share = readShare(collection)
    if (userId === 'link') share.linkToken = null
    else share.members = share.members.filter((m) => m.userId !== userId)
    const [row] = await db
      .update(apiCollections)
      .set({ share })
      .where(and(eq(apiCollections.id, id), eq(apiCollections.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'collection.share', 'api_collection', id, { revoke: userId })
    return serializeShare(id, readShare(row!))
  })

  app.post('/api-collections/import', { preHandler: write }, async (req, reply) => {
    const body = importCollectionSchema.parse(req.body)
    const imported = importPostman(body.data)
    const [row] = await db
      .insert(apiCollections)
      .values({ workspaceId: req.workspaceId!, name: imported.name, items: imported.items, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('collection insert failed')
    return reply.status(201).send(serializeCollection(row))
  })

  // ---- request send (§15.1, §6.4 proxy rules) ----------------------------------

  /**
   * Ad-hoc send — the request is in the body, nothing is stored (§15.1). The API
   * catalog's "Try it" needs a server-side send for an operation that has no
   * collection item: reading a spec must not write a request into somebody's
   * collection as the price of exercising it. It runs the SAME `sendHttp` as the
   * stored path, so the SSRF guard, auth application and timeout are unchanged —
   * there is deliberately no second outbound path.
   */
  app.post('/api-requests/send', { preHandler: write }, async (req) => {
    const body = adhocSendSchema.parse(req.body ?? {})
    return sendHttp(
      req.workspaceId!,
      {
        type: 'http',
        id: 'adhoc',
        name: 'ad-hoc',
        method: body.method,
        url: body.url,
        headers: body.headers,
        query: body.query,
        body: body.body,
        auth: body.auth,
      },
      { variables: body.variables, timeoutMs: body.timeoutMs },
    )
  })

  app.post('/api-requests/:id/send', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = sendRequestSchema.parse(req.body ?? {})
    const { request } = await findRequest(req.workspaceId!, id)
    if (request.type === 'sql') return sendSql(req.workspaceId!, request, body.params, body.timeoutMs)
    return sendHttp(req.workspaceId!, request, body)
  })

  async function sendSql(
    workspaceId: string,
    request: Extract<ApiRequestItem, { type: 'sql' }>,
    overrides: Record<string, string | number | boolean>,
    timeoutMs?: number,
  ) {
    const values = { ...request.params, ...overrides }
    const names = queryParamNames(request.query)
    let query = request.query
    let params: unknown[] = []
    if (names.length > 0) {
      const source = await loadSource(workspaceId, request.datasourceId)
      const dialect = sqlDialectOf(source.type)
      if (!dialect) {
        throw errors.badRequest('wrong_source_type', `sql requests require a ${SQL_SOURCE_TYPES.join(', ')} source`)
      }
      ;({ query, params } = bindQuery(request.query, values, dialect))
    }
    return queryProxy.sql.execute(workspaceId, request.datasourceId, { query, params, timeoutMs })
  }

  /**
   * Explicit targets allowed; SSRF guard denies private ranges unless allowlisted
   * (§6.4/§22.4). When `overrides` are supplied the caller already resolved
   * `{{vars}}` client-side, so the server applies them verbatim; otherwise it
   * substitutes `variables` into the stored request (§15.1).
   */
  async function sendHttp(
    workspaceId: string,
    request: Extract<ApiRequestItem, { type: 'http' }>,
    body: { variables?: Record<string, string>; overrides?: SendOverrides; timeoutMs?: number },
  ) {
    const eff = effectiveRequest(request, body.overrides, body.variables ?? {})
    let url: URL
    try {
      url = new URL(eff.url)
    } catch {
      throw errors.badRequest('invalid_url', `"${eff.url}" is not a valid absolute URL`)
    }
    for (const q of eff.query) {
      if (q.enabled) url.searchParams.append(q.name, q.value)
    }
    const headers: Record<string, string> = {}
    for (const h of eff.headers) {
      if (h.enabled) headers[h.name] = h.value
    }
    await applyItemAuth(workspaceId, url, headers, eff.auth)

    const hasBody = eff.body !== undefined && !['GET', 'HEAD'].includes(eff.method)
    const started = Date.now()
    const res = await guardedFetch(workspaceId, url, {
      method: eff.method,
      headers,
      body: hasBody ? eff.body : undefined,
      timeoutMs: body.timeoutMs ?? 30_000,
    })
    const text = await res.text()
    return {
      status: res.status,
      statusText: res.statusText,
      headers: Object.fromEntries(res.headers.entries()),
      body: text,
      elapsedMs: Date.now() - started,
      sizeBytes: Buffer.byteLength(text),
    }
  }

  // ---- deployed endpoints (§15.2) ----------------------------------------------

  app.post('/endpoints', { preHandler: write }, async (req, reply) => {
    const body = deployEndpointSchema.parse(req.body)
    const path = normalizePath(body.path)
    await checkSource(req.workspaceId!, body.source, path)
    const { auth, secret } = prepareAuth(body.auth)

    let row: DeployedEndpointRow | undefined
    try {
      ;[row] = await db
        .insert(deployedEndpoints)
        .values({
          workspaceId: req.workspaceId!,
          requestRef: body.requestId ? { requestId: body.requestId } : null,
          path,
          method: body.method,
          source: body.source,
          auth,
          cache: body.cache,
          cors: body.cors,
          environment: body.environment,
          status: 'deploying',
          rateLimitRps: body.rateLimitRps,
          createdBy: req.auth!.userId,
        })
        .returning()
    } catch (err) {
      if (isUniqueViolation(err)) throw pathConflict()
      throw err
    }
    if (!row) throw errors.internal('endpoint insert failed')
    if (secret) await vault.put(req.workspaceId!, 'endpoint', row.id, VAULT_AUTH_KEY, secret)

    // config validated + secrets stored → live (not-deployed → deploying → deployed)
    const [deployed] = await db
      .update(deployedEndpoints)
      .set({ status: 'deployed' })
      .where(eq(deployedEndpoints.id, row.id))
      .returning()

    await audit(req, 'endpoint.deploy', 'deployed_endpoint', row.id, { path, method: body.method })
    return reply.status(201).send(serializeEndpoint(deployed!, await workspaceSlug(req.workspaceId!)))
  })

  app.get('/endpoints', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(deployedEndpoints.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(deployedEndpoints.createdAt, c.createdAt),
          and(eq(deployedEndpoints.createdAt, c.createdAt), lt(deployedEndpoints.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(deployedEndpoints)
      .where(and(...conds))
      .orderBy(desc(deployedEndpoints.createdAt), desc(deployedEndpoints.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    const slug = await workspaceSlug(req.workspaceId!)
    return { items: page.items.map((row) => serializeEndpoint(row, slug)), nextCursor: page.nextCursor }
  })

  app.get('/endpoints/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadEndpoint(req.workspaceId!, id)
    return serializeEndpoint(row, await workspaceSlug(req.workspaceId!))
  })

  app.patch('/endpoints/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchEndpointSchema.parse(req.body)
    const existing = await loadEndpoint(req.workspaceId!, id)

    const path = body.path ? normalizePath(body.path) : existing.path
    const method = body.method ?? existing.method
    const source = body.source ?? (existing.source as EndpointSource)
    await checkSource(req.workspaceId!, source, path)

    let auth = existing.auth as EndpointAuth
    let secret: string | null = null
    if (body.auth) ({ auth, secret } = prepareAuth(body.auth, existing.auth as EndpointAuth))

    let row: DeployedEndpointRow | undefined
    try {
      ;[row] = await db
        .update(deployedEndpoints)
        .set({
          path,
          method,
          source,
          auth,
          ...(body.cache ? { cache: body.cache } : {}),
          ...(body.cors ? { cors: body.cors } : {}),
          ...(body.environment ? { environment: body.environment } : {}),
          ...(body.rateLimitRps !== undefined ? { rateLimitRps: body.rateLimitRps } : {}),
        })
        .where(and(eq(deployedEndpoints.id, id), eq(deployedEndpoints.workspaceId, req.workspaceId!)))
        .returning()
    } catch (err) {
      if (isUniqueViolation(err)) throw pathConflict()
      throw err
    }
    if (secret) await vault.put(req.workspaceId!, 'endpoint', id, VAULT_AUTH_KEY, secret)
    if (body.auth && body.auth.mode !== 'jwt') await vault.remove('endpoint', id, VAULT_AUTH_KEY)

    await audit(req, 'endpoint.update', 'deployed_endpoint', id, { path, method })
    return serializeEndpoint(row!, await workspaceSlug(req.workspaceId!))
  })

  app.post('/endpoints/:id/undeploy', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    await loadEndpoint(req.workspaceId!, id)
    const [row] = await db
      .update(deployedEndpoints)
      .set({ status: 'not-deployed' })
      .where(and(eq(deployedEndpoints.id, id), eq(deployedEndpoints.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'endpoint.undeploy', 'deployed_endpoint', id)
    return serializeEndpoint(row!, await workspaceSlug(req.workspaceId!))
  })

  /** Request metrics live in the event store; aggregate on read (§15.2). */
  app.get('/endpoints/:id/stats', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadEndpoint(req.workspaceId!, id)
    try {
      const res = await esClient.search({
        index: 'ibrahim-metrics*',
        size: 0,
        track_total_hits: true,
        query: {
          bool: {
            filter: [
              exactFilter('workspaceId', req.workspaceId!),
              exactFilter('resourceId', id),
              { range: { '@timestamp': { gte: 'now-24h' } } },
            ],
          },
        },
        aggregations: {
          p95: { percentiles: { field: 'durationMs', percents: [95] } },
          cacheHits: { filter: { term: { cacheHit: true } } },
          errors: { filter: { range: { status: { gte: 400 } } } },
        },
      })
      const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
      const aggs = res.aggregations as
        | {
            p95?: { values?: Record<string, number | null> }
            cacheHits?: { doc_count?: number }
            errors?: { doc_count?: number }
          }
        | undefined
      const hits = aggs?.cacheHits?.doc_count ?? 0
      return {
        requests24h: total,
        p95Ms: Math.round(aggs?.p95?.values?.['95.0'] ?? 0),
        cacheHitPct: total > 0 ? Math.round((hits / total) * 100) : 0,
        errors: aggs?.errors?.doc_count ?? 0,
      }
    } catch {
      // §21/NFR 7.3: event store down degrades stats, never the API
      return { requests24h: 0, p95Ms: 0, cacheHitPct: 0, errors: 0 }
    }
  })
}
