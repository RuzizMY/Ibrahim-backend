import type { FastifyInstance, preValidationHookHandler } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { savedSearches } from '../../db/schema/saved-searches.js'
import { errors } from '../../lib/errors.js'
import { idParams } from '../../lib/route-schemas.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { loadSource } from '../data-sources/service.js'
import { loadSavedSearch, parseDslQueryText, type SavedSearchRow } from './service.js'

/** Saved-search CRUD (§7). Reads are Viewer+, writes Editor+. */

const filterSchema = z.object({
  field: z.string().min(1),
  value: z.union([z.string(), z.number(), z.boolean()]),
  negate: z.boolean().optional(),
})

const timeRangeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('relative'), value: z.enum(['15m', '1h', '6h', '24h', '7d']) }),
  z.object({ type: z.literal('absolute'), from: z.string().min(1), to: z.string().min(1) }),
])

const createSchema = z.object({
  name: z.string().min(1).max(120),
  sourceId: z.string().uuid(),
  indexPattern: z.string().min(1).max(512),
  queryLanguage: z.enum(['kql', 'lucene', 'dsl']),
  queryText: z.string().default(''),
  filters: z.array(filterSchema).default([]),
  columns: z.array(z.string().min(1)).default([]),
  timeField: z.string().min(1).default('@timestamp'),
  timeRange: timeRangeSchema,
})

const patchSchema = createSchema.partial()

const listQuerySchema = z.object({
  sourceId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

/** kql/lucene are validated lazily at execute time; dsl must be a JSON object up front. */
function validateQueryText(language: string, queryText: string): void {
  if (language === 'dsl') parseDslQueryText(queryText)
}

async function requireEsSource(workspaceId: string, sourceId: string): Promise<void> {
  const source = await loadSource(workspaceId, sourceId)
  if (source.type !== 'elasticsearch') {
    throw errors.badRequest('wrong_source_type', 'Saved searches require an elasticsearch source')
  }
}

const serialize = (row: SavedSearchRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  sourceId: row.sourceId,
  indexPattern: row.indexPattern,
  queryLanguage: row.queryLanguage,
  queryText: row.queryText,
  filters: row.filters,
  columns: row.columns,
  timeField: row.timeField,
  timeRange: row.timeRange,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const tags = ['saved-searches']

export async function savedSearchRoutes(base: FastifyInstance): Promise<void> {
  const app = base.withTypeProvider<ZodTypeProvider>()
  // preValidation, not preHandler: the guards answer 401/403 before the route schema answers 400
  const read: preValidationHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:searches')]
  const write: preValidationHookHandler[] = [app.requireRole('editor'), app.requireScope('write:searches')]

  app.get('/saved-searches', { preValidation: read, schema: { tags, querystring: listQuerySchema } }, async (req) => {
    const query = req.query
    const conds = [eq(savedSearches.workspaceId, req.workspaceId!)]
    if (query.sourceId) conds.push(eq(savedSearches.sourceId, query.sourceId))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(savedSearches.createdAt, c.createdAt),
          and(eq(savedSearches.createdAt, c.createdAt), lt(savedSearches.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(savedSearches)
      .where(and(...conds))
      .orderBy(desc(savedSearches.createdAt), desc(savedSearches.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serialize), nextCursor: page.nextCursor }
  })

  app.post('/saved-searches', { preValidation: write, schema: { tags, body: createSchema } }, async (req, reply) => {
    const body = req.body
    await requireEsSource(req.workspaceId!, body.sourceId)
    validateQueryText(body.queryLanguage, body.queryText)
    const [row] = await db
      .insert(savedSearches)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        sourceId: body.sourceId,
        indexPattern: body.indexPattern,
        queryLanguage: body.queryLanguage,
        queryText: body.queryText,
        filters: body.filters,
        columns: body.columns,
        timeField: body.timeField,
        timeRange: body.timeRange,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('saved search insert failed')
    return reply.status(201).send(serialize(row))
  })

  app.get('/saved-searches/:id', { preValidation: read, schema: { tags, params: idParams } }, async (req) => {
    const { id } = req.params
    return serialize(await loadSavedSearch(req.workspaceId!, id))
  })

  app.patch('/saved-searches/:id', { preValidation: write, schema: { tags, params: idParams, body: patchSchema } }, async (req) => {
    const { id } = req.params
    const body = req.body
    const existing = await loadSavedSearch(req.workspaceId!, id)
    if (body.sourceId !== undefined && body.sourceId !== existing.sourceId) {
      await requireEsSource(req.workspaceId!, body.sourceId)
    }
    // validate the EFFECTIVE language/text pair, not just the patched half
    validateQueryText(body.queryLanguage ?? existing.queryLanguage, body.queryText ?? existing.queryText)

    if (Object.keys(body).length === 0) return serialize(existing)
    const [row] = await db
      .update(savedSearches)
      .set(body)
      .where(and(eq(savedSearches.id, id), eq(savedSearches.workspaceId, req.workspaceId!)))
      .returning()
    return serialize(row ?? existing)
  })

  app.delete('/saved-searches/:id', { preValidation: write, schema: { tags, params: idParams } }, async (req, reply) => {
    const { id } = req.params
    await loadSavedSearch(req.workspaceId!, id)
    await db
      .delete(savedSearches)
      .where(and(eq(savedSearches.id, id), eq(savedSearches.workspaceId, req.workspaceId!)))
    return reply.status(204).send()
  })
}
