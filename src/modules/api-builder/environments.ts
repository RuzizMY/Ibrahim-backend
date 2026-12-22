import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { apiEnvironments } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import { createEnvironmentSchema, patchEnvironmentSchema } from './schemas.js'
import { loadEnvironment, serializeEnvironment, splitSecrets } from './service.js'

/** §15.4 shared environments — Postman-style variable sets, server-resolved at send time. */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

export async function apiEnvironmentRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:endpoints')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:endpoints')]

  app.get('/api-environments', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(apiEnvironments.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(apiEnvironments.createdAt, c.createdAt),
          and(eq(apiEnvironments.createdAt, c.createdAt), lt(apiEnvironments.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(apiEnvironments)
      .where(and(...conds))
      .orderBy(desc(apiEnvironments.createdAt), desc(apiEnvironments.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeEnvironment), nextCursor: page.nextCursor }
  })

  app.post('/api-environments', { preHandler: write }, async (req, reply) => {
    const body = createEnvironmentSchema.parse(req.body)
    let [row] = await db
      .insert(apiEnvironments)
      .values({ workspaceId: req.workspaceId!, name: body.name, values: [], createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('environment insert failed')
    const stored = await splitSecrets('api_environment', req.workspaceId!, row.id, body.values)
    ;[row] = await db
      .update(apiEnvironments)
      .set({ values: stored })
      .where(eq(apiEnvironments.id, row.id))
      .returning()
    return reply.status(201).send(serializeEnvironment(row!))
  })

  app.patch('/api-environments/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchEnvironmentSchema.parse(req.body)
    await loadEnvironment(req.workspaceId!, id)
    const set: Record<string, unknown> = {}
    if (body.name !== undefined) set.name = body.name
    if (body.values !== undefined) set.values = await splitSecrets('api_environment', req.workspaceId!, id, body.values)
    const [row] = await db
      .update(apiEnvironments)
      .set(set)
      .where(and(eq(apiEnvironments.id, id), eq(apiEnvironments.workspaceId, req.workspaceId!)))
      .returning()
    return serializeEnvironment(row!)
  })

  app.delete('/api-environments/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadEnvironment(req.workspaceId!, id)
    await db.delete(apiEnvironments).where(and(eq(apiEnvironments.id, id), eq(apiEnvironments.workspaceId, req.workspaceId!)))
    await vault.removeAll('api_environment', id)
    return reply.status(204).send()
  })
}
