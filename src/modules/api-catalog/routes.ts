import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, asc, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import {
  catalogApis,
  catalogEndpoints,
  catalogEvents,
  catalogSchemas,
  catalogSpecVersions,
} from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { slugify } from '../../lib/ids.js'
import {
  createApiSchema,
  importSpecSchema,
  listQuerySchema,
  overlayQuerySchema,
  patchApiSchema,
  versionRefSchema,
} from './schemas.js'
import type { SpecSource } from './schemas.js'
import { apiOverlay, endpointOverlay, versionEndpoints } from './metrics.js'
import {
  deleteApi,
  deleteVersion,
  importSpec,
  loadApi,
  loadApiBySlugOrId,
  loadSpecVersion,
  promoteVersion,
  resolveVersion,
  serializeApi,
  serializeEndpoint,
  serializeEvent,
  serializeSchema,
  serializeVersion,
  type CatalogApiRow,
} from './service.js'

/**
 * PLAN_4 P1 — API catalog routes: ingest specifications and read the normalized
 * model back. Everything downstream (explorer UI, validation, diff, SDK gen,
 * the observability overlay) reads these endpoints, never a raw spec file.
 */

const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const childQuerySchema = pageQuerySchema.extend({
  /** spec version id, or "current" (default) */
  version: z.string().max(100).optional(),
})

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'

export async function apiCatalogRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:api-catalog')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:api-catalog')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'catalog_api',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  /** Child listings are always scoped to one spec version — resolve it once per request. */
  const scopeToVersion = async (workspaceId: string, ref: string, version?: string) => {
    const api = await loadApiBySlugOrId(workspaceId, ref)
    return { api, version: await resolveVersion(api, version) }
  }

  // ---- APIs ---------------------------------------------------------------------

  app.get('/catalog/apis', { preHandler: read }, async (req) => {
    const query = pageQuerySchema.parse(req.query)
    const conds = [eq(catalogApis.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(catalogApis.createdAt, c.createdAt), and(eq(catalogApis.createdAt, c.createdAt), lt(catalogApis.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(catalogApis)
      .where(and(...conds))
      .orderBy(desc(catalogApis.createdAt), desc(catalogApis.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeApi), nextCursor: page.nextCursor }
  })

  app.post('/catalog/apis', { preHandler: write }, async (req, reply) => {
    const body = createApiSchema.parse(req.body)
    const slug = body.slug ?? slugify(body.name)
    if (!slug) throw errors.badRequest('invalid_slug', 'Could not derive a slug from the API name')
    let row: CatalogApiRow | undefined
    try {
      ;[row] = await db
        .insert(catalogApis)
        .values({
          workspaceId: req.workspaceId!,
          slug,
          name: body.name,
          description: body.description ?? null,
          kind: body.kind,
          observeServiceId: body.observeServiceId ?? null,
          tags: body.tags,
          createdBy: req.auth!.userId,
        })
        .returning()
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw errors.conflict('slug_taken', `A catalog API with slug "${slug}" already exists in the workspace`)
      }
      throw err
    }
    if (!row) throw errors.internal('catalog api insert failed')
    await audit(req, 'catalog.api.create', row.id, { slug })
    return reply.status(201).send(serializeApi(row))
  })

  app.get('/catalog/apis/:ref', { preHandler: read }, async (req) => {
    const { ref } = req.params as { ref: string }
    const api = await loadApiBySlugOrId(req.workspaceId!, ref)
    const [current] = api.currentVersionId
      ? await db.select().from(catalogSpecVersions).where(eq(catalogSpecVersions.id, api.currentVersionId)).limit(1)
      : []
    return { ...serializeApi(api), currentVersion: current ? serializeVersion(current) : null }
  })

  app.patch('/catalog/apis/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchApiSchema.parse(req.body)
    await loadApi(req.workspaceId!, id)
    const [row] = await db
      .update(catalogApis)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.observeServiceId !== undefined ? { observeServiceId: body.observeServiceId } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
        ...(body.metricsBinding !== undefined ? { metricsBinding: body.metricsBinding } : {}),
      })
      .where(and(eq(catalogApis.id, id), eq(catalogApis.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'catalog.api.update', id)
    return serializeApi(row!)
  })

  app.delete('/catalog/apis/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const api = await loadApi(req.workspaceId!, id)
    await deleteApi(api)
    await audit(req, 'catalog.api.delete', id, { slug: api.slug })
    return reply.status(204).send()
  })

  // ---- ingest ---------------------------------------------------------------------

  app.post('/catalog/apis/import', { preHandler: write }, async (req, reply) => {
    const body = importSpecSchema.parse(req.body)
    const result = await importSpec({
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      ...(body.apiId ? { apiId: body.apiId } : {}),
      ...(body.name ? { name: body.name } : {}),
      ...(body.slug ? { slug: body.slug } : {}),
      ...(body.format ? { format: body.format } : {}),
      source: body.source,
      setCurrent: body.setCurrent,
    })
    await audit(req, 'catalog.spec.import', result.api.id, {
      versionId: result.version.id,
      version: result.version.version,
      sourceKind: body.source.kind,
      unchanged: result.unchanged,
      ...result.counts,
    })
    return reply.status(result.apiCreated ? 201 : 200).send({
      api: serializeApi(result.api),
      version: serializeVersion(result.version),
      apiCreated: result.apiCreated,
      unchanged: result.unchanged,
      counts: result.counts,
      warnings: result.warnings,
    })
  })

  /** Re-fetch a revision from the source it was imported from (url / git only). */
  app.post('/catalog/apis/:id/resync', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const { version: versionRef } = versionRefSchema.parse(req.body ?? {})
    const api = await loadApi(req.workspaceId!, id)
    const version = await resolveVersion(api, versionRef)
    if (version.sourceKind === 'upload') {
      throw errors.badRequest('not_resyncable', 'This revision was uploaded directly and has no source to re-fetch')
    }
    const stored = version.source as Record<string, unknown>
    const source: SpecSource =
      version.sourceKind === 'url'
        ? { kind: 'url', url: String(stored.url ?? '') }
        : {
            kind: 'git',
            provider: (stored.provider === 'gitlab' ? 'gitlab' : 'github') as 'github' | 'gitlab',
            repo: String(stored.repo ?? ''),
            path: String(stored.path ?? ''),
            ref: String(stored.ref ?? 'main'),
          }

    const result = await importSpec({
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      apiId: api.id,
      source,
      setCurrent: version.isCurrent,
    })
    await audit(req, 'catalog.spec.resync', api.id, {
      versionId: result.version.id,
      unchanged: result.unchanged,
      ...result.counts,
    })
    return {
      version: serializeVersion(result.version),
      unchanged: result.unchanged,
      counts: result.counts,
      warnings: result.warnings,
    }
  })

  // ---- versions -----------------------------------------------------------------------

  app.get('/catalog/apis/:ref/versions', { preHandler: read }, async (req) => {
    const { ref } = req.params as { ref: string }
    const query = listQuerySchema.parse(req.query)
    const api = await loadApiBySlugOrId(req.workspaceId!, ref)
    const rows = await db
      .select()
      .from(catalogSpecVersions)
      .where(eq(catalogSpecVersions.apiId, api.id))
      .orderBy(desc(catalogSpecVersions.createdAt), desc(catalogSpecVersions.id))
      .limit(query.limit ?? MAX_LIMIT)
    return { items: rows.map(serializeVersion) }
  })

  app.get('/catalog/versions/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeVersion(await loadSpecVersion(req.workspaceId!, id))
  })

  /** The untouched source document — what the spec editor and the diff view load. */
  app.get('/catalog/versions/:id/raw', { preHandler: read }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadSpecVersion(req.workspaceId!, id)
    return reply
      .type(row.rawFormat === 'yaml' ? 'application/yaml; charset=utf-8' : 'application/json; charset=utf-8')
      .send(row.raw)
  })

  app.post('/catalog/versions/:id/promote', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const version = await loadSpecVersion(req.workspaceId!, id)
    const api = await loadApi(req.workspaceId!, version.apiId)
    await promoteVersion(api, version)
    await audit(req, 'catalog.spec.promote', api.id, { versionId: id, version: version.version })
    return { ...serializeVersion(version), isCurrent: true }
  })

  app.delete('/catalog/versions/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const version = await loadSpecVersion(req.workspaceId!, id)
    const api = await loadApi(req.workspaceId!, version.apiId)
    await deleteVersion(api, version)
    await audit(req, 'catalog.spec.delete', api.id, { versionId: id, version: version.version })
    return reply.status(204).send()
  })

  // ---- normalized children ---------------------------------------------------------------

  app.get('/catalog/apis/:ref/endpoints', { preHandler: read }, async (req) => {
    const { ref } = req.params as { ref: string }
    const query = childQuerySchema.parse(req.query)
    const { version } = await scopeToVersion(req.workspaceId!, ref, query.version)
    const conds = [eq(catalogEndpoints.specVersionId, version.id)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(lt(catalogEndpoints.id, c.id))
    }
    const rows = await db
      .select()
      .from(catalogEndpoints)
      .where(and(...conds))
      .orderBy(desc(catalogEndpoints.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { specVersionId: version.id, items: page.items.map(serializeEndpoint), nextCursor: page.nextCursor }
  })

  app.get('/catalog/endpoints/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(catalogEndpoints)
      .where(and(eq(catalogEndpoints.id, id), eq(catalogEndpoints.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('catalog endpoint', id)
    return serializeEndpoint(row)
  })

  app.get('/catalog/apis/:ref/schemas', { preHandler: read }, async (req) => {
    const { ref } = req.params as { ref: string }
    const query = childQuerySchema.parse(req.query)
    const { version } = await scopeToVersion(req.workspaceId!, ref, query.version)
    const conds = [eq(catalogSchemas.specVersionId, version.id)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(lt(catalogSchemas.id, c.id))
    }
    const rows = await db
      .select()
      .from(catalogSchemas)
      .where(and(...conds))
      .orderBy(desc(catalogSchemas.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { specVersionId: version.id, items: page.items.map(serializeSchema), nextCursor: page.nextCursor }
  })

  app.get('/catalog/schemas/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(catalogSchemas)
      .where(and(eq(catalogSchemas.id, id), eq(catalogSchemas.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('catalog schema', id)
    return serializeSchema(row)
  })

  // ---- observability overlay (PLAN_4 P3) ---------------------------------------------------

  /**
   * Live operational view of every documented operation in one revision. The
   * heavy lifting is two aggregations, not one query per endpoint.
   */
  app.get('/catalog/apis/:ref/metrics', { preHandler: read }, async (req) => {
    const { ref } = req.params as { ref: string }
    const query = overlayQuerySchema.parse(req.query)
    const { api, version } = await scopeToVersion(req.workspaceId!, ref, query.version)
    const endpoints = await versionEndpoints(version.id)
    const overlay = await apiOverlay(api, endpoints, query.range)
    return { apiId: api.id, specVersionId: version.id, ...overlay }
  })

  /** Latency/error/volume detail plus a trend series for one documented operation. */
  app.get('/catalog/endpoints/:id/metrics', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = overlayQuerySchema.parse(req.query)
    const [endpoint] = await db
      .select()
      .from(catalogEndpoints)
      .where(and(eq(catalogEndpoints.id, id), eq(catalogEndpoints.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!endpoint) throw errors.notFound('catalog endpoint', id)
    const api = await loadApi(req.workspaceId!, endpoint.apiId)
    return endpointOverlay(api, endpoint, query.range)
  })

  app.get('/catalog/apis/:ref/events', { preHandler: read }, async (req) => {
    const { ref } = req.params as { ref: string }
    const query = childQuerySchema.parse(req.query)
    const { version } = await scopeToVersion(req.workspaceId!, ref, query.version)
    const rows = await db
      .select()
      .from(catalogEvents)
      .where(eq(catalogEvents.specVersionId, version.id))
      .orderBy(asc(catalogEvents.channel), asc(catalogEvents.messageName))
      .limit(query.limit)
    return { specVersionId: version.id, items: rows.map(serializeEvent) }
  })
}
