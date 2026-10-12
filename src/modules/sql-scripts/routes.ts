import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, ilike, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { sqlScripts } from '../../db/schema/sql-scripts.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, encodeCursor } from '../../lib/pagination.js'
import { isSqlConsoleType, SQL_CONSOLE_TYPES } from '../data-sources/registry.js'
import { loadSource } from '../data-sources/service.js'
import { isDuplicateName, loadSqlScript, type SqlScriptRow } from './service.js'

/**
 * Saved SQL script CRUD. Reads Viewer+, writes Editor+, and it rides the
 * `read:searches` / `write:searches` scopes rather than minting a pair of its
 * own: a saved script is a saved query, and a new scope token would silently
 * lock every API token already issued out of it.
 */

const createSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  sql: z.string().max(200_000).default(''),
  /** the connection it was written against — a hint, so it may be cleared */
  sourceId: z.string().uuid().nullable().optional(),
})

const patchSchema = createSchema.partial()

const listQuerySchema = z.object({
  sourceId: z.string().uuid().optional(),
  /** substring match on the name, so the library stays findable once it grows */
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

/** A source the SQL console can run against — a script is no use against Elasticsearch. */
async function requireSqlSource(workspaceId: string, sourceId: string): Promise<void> {
  const source = await loadSource(workspaceId, sourceId)
  if (!isSqlConsoleType(source.type)) {
    throw errors.badRequest('wrong_source_type', `SQL scripts require a ${SQL_CONSOLE_TYPES.join(', ')} source`)
  }
}

const serialize = (row: SqlScriptRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  description: row.description,
  sql: row.sql,
  sourceId: row.sourceId,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export async function sqlScriptRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:searches')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:searches')]

  // Most-recently-edited first: the console's library is a "what did I write
  // last" list, so the cursor pages on updated_at, not created_at.
  app.get('/sql-scripts', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(sqlScripts.workspaceId, req.workspaceId!)]
    if (query.sourceId) conds.push(eq(sqlScripts.sourceId, query.sourceId))
    if (query.q) conds.push(ilike(sqlScripts.name, `%${query.q}%`))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(sqlScripts.updatedAt, c.createdAt),
          and(eq(sqlScripts.updatedAt, c.createdAt), lt(sqlScripts.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(sqlScripts)
      .where(and(...conds))
      .orderBy(desc(sqlScripts.updatedAt), desc(sqlScripts.id))
      .limit(query.limit + 1)
    // toPage() cursors on createdAt; this list is ordered by updatedAt, so the
    // cursor is built here rather than by handing toPage a rewritten row (which
    // would put updatedAt into the serialized createdAt).
    const items = rows.slice(0, query.limit)
    const last = items[items.length - 1]
    const nextCursor =
      rows.length > query.limit && last
        ? encodeCursor({ id: last.id, createdAt: new Date(last.updatedAt).toISOString() })
        : null
    return { items: items.map(serialize), nextCursor }
  })

  app.post('/sql-scripts', { preHandler: write }, async (req, reply) => {
    const body = createSchema.parse(req.body)
    if (body.sourceId) await requireSqlSource(req.workspaceId!, body.sourceId)
    try {
      const [row] = await db
        .insert(sqlScripts)
        .values({
          workspaceId: req.workspaceId!,
          name: body.name,
          description: body.description,
          sql: body.sql,
          sourceId: body.sourceId ?? null,
          createdBy: req.auth!.userId,
        })
        .returning()
      if (!row) throw errors.internal('sql script insert failed')
      return reply.status(201).send(serialize(row))
    } catch (e) {
      if (isDuplicateName(e)) {
        throw errors.conflict('script_name_taken', `A script named "${body.name}" already exists`)
      }
      throw e
    }
  })

  app.get('/sql-scripts/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serialize(await loadSqlScript(req.workspaceId!, id))
  })

  app.patch('/sql-scripts/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchSchema.parse(req.body)
    const existing = await loadSqlScript(req.workspaceId!, id)
    if (body.sourceId) await requireSqlSource(req.workspaceId!, body.sourceId)
    if (Object.keys(body).length === 0) return serialize(existing)
    try {
      const [row] = await db
        .update(sqlScripts)
        .set(body)
        .where(and(eq(sqlScripts.id, id), eq(sqlScripts.workspaceId, req.workspaceId!)))
        .returning()
      return serialize(row ?? existing)
    } catch (e) {
      if (isDuplicateName(e)) {
        throw errors.conflict('script_name_taken', `A script named "${body.name}" already exists`)
      }
      throw e
    }
  })

  app.delete('/sql-scripts/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadSqlScript(req.workspaceId!, id)
    await db
      .delete(sqlScripts)
      .where(and(eq(sqlScripts.id, id), eq(sqlScripts.workspaceId, req.workspaceId!)))
    return reply.status(204).send()
  })
}
