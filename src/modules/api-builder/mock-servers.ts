import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { mockServers } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { parseOpenApi } from './openapi.js'
import { createMockServerSchema, importMockSchema, patchMockServerSchema, putMockRoutesSchema, type MockRoute } from './schemas.js'
import { loadMockServer, serializeMockServer, uniqueMockSlug, type MockServerRow } from './service.js'

/** §15.5 mock-server management — canned responses served at `/m/<slug>`. */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

/** Two enabled routes on the same method + path can never both match — reject the set. */
export function assertNoRouteConflict(routes: MockRoute[]): void {
  const seen = new Set<string>()
  for (const r of routes) {
    if (!r.enabled) continue
    const key = `${r.method} ${r.path.replace(/\/+$/, '')}`
    if (seen.has(key)) {
      throw errors.conflict('route_conflict', `Duplicate enabled route ${key}`, { method: r.method, path: r.path })
    }
    seen.add(key)
  }
}

/** One create path for the POST route and the assistant's `draftMockServer`. */
export async function createMockServer(
  actor: { workspaceId: string; userId: string },
  body: { name: string; routes: MockRoute[] },
): Promise<MockServerRow> {
  assertNoRouteConflict(body.routes)
  const slug = await uniqueMockSlug(body.name)
  const [row] = await db
    .insert(mockServers)
    .values({ workspaceId: actor.workspaceId, name: body.name, slug, routes: body.routes, createdBy: actor.userId })
    .returning()
  if (!row) throw errors.internal('mock server insert failed')
  return row
}

/** Add routes to a server, keeping what it already serves. A clash with an existing enabled route is refused. */
export async function appendMockRoutes(workspaceId: string, id: string, added: MockRoute[]): Promise<MockServerRow> {
  const existing = await loadMockServer(workspaceId, id)
  const routes = putMockRoutesSchema.parse({ routes: [...((existing.routes as MockRoute[] | null) ?? []), ...added] }).routes
  assertNoRouteConflict(routes)
  const [row] = await db
    .update(mockServers)
    .set({ routes })
    .where(and(eq(mockServers.id, id), eq(mockServers.workspaceId, workspaceId)))
    .returning()
  return row!
}

export async function mockServerRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:endpoints')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:endpoints')]

  app.get('/mock-servers', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(mockServers.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(mockServers.createdAt, c.createdAt), and(eq(mockServers.createdAt, c.createdAt), lt(mockServers.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(mockServers)
      .where(and(...conds))
      .orderBy(desc(mockServers.createdAt), desc(mockServers.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeMockServer), nextCursor: page.nextCursor }
  })

  app.post('/mock-servers', { preHandler: write }, async (req, reply) => {
    const body = createMockServerSchema.parse(req.body)
    const row = await createMockServer({ workspaceId: req.workspaceId!, userId: req.auth!.userId }, body)
    return reply.status(201).send(serializeMockServer(row))
  })

  app.get('/mock-servers/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeMockServer(await loadMockServer(req.workspaceId!, id))
  })

  app.patch('/mock-servers/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchMockServerSchema.parse(req.body)
    await loadMockServer(req.workspaceId!, id)
    const [row] = await db
      .update(mockServers)
      .set({ name: body.name })
      .where(and(eq(mockServers.id, id), eq(mockServers.workspaceId, req.workspaceId!)))
      .returning()
    return serializeMockServer(row!)
  })

  app.delete('/mock-servers/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadMockServer(req.workspaceId!, id)
    await db.delete(mockServers).where(and(eq(mockServers.id, id), eq(mockServers.workspaceId, req.workspaceId!)))
    return reply.status(204).send()
  })

  app.put('/mock-servers/:id/routes', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = putMockRoutesSchema.parse(req.body)
    assertNoRouteConflict(body.routes)
    await loadMockServer(req.workspaceId!, id)
    const [row] = await db
      .update(mockServers)
      .set({ routes: body.routes })
      .where(and(eq(mockServers.id, id), eq(mockServers.workspaceId, req.workspaceId!)))
      .returning()
    return serializeMockServer(row!)
  })

  app.post('/mock-servers/import', { preHandler: write }, async (req, reply) => {
    const body = importMockSchema.parse(req.body)
    const imported = parseOpenApi(body.data)
    assertNoRouteConflict(imported.routes)
    const slug = await uniqueMockSlug(imported.name)
    const [row] = await db
      .insert(mockServers)
      .values({ workspaceId: req.workspaceId!, name: imported.name, slug, routes: imported.routes, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('mock server insert failed')
    return reply.status(201).send(serializeMockServer(row))
  })
}
