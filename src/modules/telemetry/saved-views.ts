import type { FastifyInstance, preValidationHookHandler } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { telemetrySavedViews } from '../../db/schema/telemetry-saved-views.js'
import { errors } from '../../lib/errors.js'
import { idParams } from '../../lib/route-schemas.js'

/**
 * Saved views for the telemetry explorers (`/logs` → Advanced). A view restores
 * what was on screen — query text, every filter with its operator, the picked
 * columns and the window — and runs nothing itself: opening one is an ordinary
 * search through the query guard, so a stored `now-30d` is refused at search time
 * exactly as a typed one would be.
 *
 * Rides `read:searches` / `write:searches` (the saved-search and SQL-script
 * precedent): a view is a saved query, and minting a new scope would lock every
 * API token already issued out of it. Reads Viewer+, writes Editor+.
 */

export const SAVED_VIEW_SIGNALS = ['logs', 'traces', 'events'] as const

const filterSchema = z.object({
  column: z.string().min(1).max(256),
  op: z.enum(['eq', 'neq', 'gt', 'lt', 'gte', 'lte', 'like', 'ilike', 'in', 'is']),
  value: z.string().max(4096),
})

/** `now`, `now-15m`, `now-7d` or an ISO instant — the shapes the query guard reads. */
const boundSchema = z
  .string()
  .max(64)
  .refine((v) => /^now(-\d+[smhdw])?$/.test(v) || !Number.isNaN(Date.parse(v)), 'expected now-<n><unit> or an ISO time')

const createSchema = z.object({
  signal: z.enum(SAVED_VIEW_SIGNALS),
  name: z.string().trim().min(1).max(120),
  query: z.string().max(10_000).default(''),
  filters: z.array(filterSchema).max(50).default([]),
  columns: z.array(z.string().min(1).max(256)).max(50).default([]),
  range: z.object({ from: boundSchema, to: boundSchema.nullable().default(null) }),
})

const patchSchema = createSchema.omit({ signal: true }).partial()

const listQuerySchema = z.object({ signal: z.enum(SAVED_VIEW_SIGNALS) })

type Row = typeof telemetrySavedViews.$inferSelect

const serialize = (row: Row) => ({
  id: row.id,
  signal: row.signal,
  name: row.name,
  query: row.query,
  filters: row.filters,
  columns: row.columns,
  range: row.range,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const isDuplicateName = (e: unknown) =>
  !!e && typeof e === 'object' && (e as { code?: string }).code === '23505'

async function loadView(workspaceId: string, id: string): Promise<Row> {
  const [row] = await db
    .select()
    .from(telemetrySavedViews)
    .where(and(eq(telemetrySavedViews.id, id), eq(telemetrySavedViews.workspaceId, workspaceId)))
  if (!row) throw errors.notFound('saved view', id)
  return row
}

const tags = ['telemetry']

export async function registerTelemetrySavedViewRoutes(base: FastifyInstance): Promise<void> {
  const app = base.withTypeProvider<ZodTypeProvider>()
  const read: preValidationHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:searches')]
  const write: preValidationHookHandler[] = [app.requireRole('editor'), app.requireScope('write:searches')]

  // Most recently used first: a view is re-saved when somebody tunes it.
  // Capped at 200 per explorer — a list longer than that is not a menu anybody reads.
  app.get('/telemetry/saved-views', { preValidation: read, schema: { tags, querystring: listQuerySchema } }, async (req) => {
    const rows = await db
      .select()
      .from(telemetrySavedViews)
      .where(and(eq(telemetrySavedViews.workspaceId, req.workspaceId!), eq(telemetrySavedViews.signal, req.query.signal)))
      .orderBy(desc(telemetrySavedViews.updatedAt), desc(telemetrySavedViews.id))
      .limit(200)
    return { items: rows.map(serialize) }
  })

  app.post('/telemetry/saved-views', { preValidation: write, schema: { tags, body: createSchema } }, async (req, reply) => {
    const body = req.body
    try {
      const [row] = await db
        .insert(telemetrySavedViews)
        .values({
          workspaceId: req.workspaceId!,
          signal: body.signal,
          name: body.name,
          query: body.query,
          filters: body.filters,
          columns: body.columns,
          range: body.range,
          createdBy: req.auth!.userId,
        })
        .returning()
      if (!row) throw errors.internal('saved view insert failed')
      return reply.status(201).send(serialize(row))
    } catch (e) {
      if (isDuplicateName(e)) throw errors.conflict('view_name_taken', `A view named "${body.name}" already exists`)
      throw e
    }
  })

  app.patch(
    '/telemetry/saved-views/:id',
    { preValidation: write, schema: { tags, params: idParams, body: patchSchema } },
    async (req) => {
      const existing = await loadView(req.workspaceId!, req.params.id)
      if (Object.keys(req.body).length === 0) return serialize(existing)
      try {
        const [row] = await db
          .update(telemetrySavedViews)
          .set(req.body)
          .where(and(eq(telemetrySavedViews.id, existing.id), eq(telemetrySavedViews.workspaceId, req.workspaceId!)))
          .returning()
        return serialize(row ?? existing)
      } catch (e) {
        if (isDuplicateName(e)) throw errors.conflict('view_name_taken', `A view named "${req.body.name}" already exists`)
        throw e
      }
    },
  )

  app.delete('/telemetry/saved-views/:id', { preValidation: write, schema: { tags, params: idParams } }, async (req, reply) => {
    const existing = await loadView(req.workspaceId!, req.params.id)
    await db
      .delete(telemetrySavedViews)
      .where(and(eq(telemetrySavedViews.id, existing.id), eq(telemetrySavedViews.workspaceId, req.workspaceId!)))
    return reply.status(204).send()
  })
}
