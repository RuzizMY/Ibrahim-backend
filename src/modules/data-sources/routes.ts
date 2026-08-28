import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import { findDependents } from './dependents.js'
import { pingConnector, type Config as DriverConfig } from './drivers.js'
import { removeHealthSchedule, upsertHealthSchedule } from './health.js'
import { describeSqlTable, listEsIndices, listMongoCollections, listSqlSchemas } from './introspection.js'
import { invalidatePool } from './pools.js'
import { CONNECTOR_TYPES, connectorSpec } from './registry.js'
import { canSend, parseRecipients, sendNotification } from './senders.js'
import { loadSource, loadSourceSecrets, serializeSource, type DataSourceRow } from './service.js'

const slugSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase alphanumeric + dashes')

/** PATCH semantics (§5.2): absent = keep, null = clear, string = replace */
const secretsWriteSchema = z.record(z.union([z.string(), z.null()]))

const createSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(120),
  type: z.enum(CONNECTOR_TYPES as [string, ...string[]]),
  config: z.record(z.unknown()).default({}),
  secrets: secretsWriteSchema.default({}),
})

const patchSchema = z.object({
  slug: slugSchema.optional(),
  name: z.string().min(1).max(120).optional(),
  config: z.record(z.unknown()).optional(),
  secrets: secretsWriteSchema.optional(),
})

const listQuerySchema = z.object({
  type: z.string().optional(),
  status: z.enum(['connected', 'error', 'unknown']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

function parseConfig(type: string, raw: unknown): Record<string, string> {
  const spec = connectorSpec(type)
  if (!spec) throw errors.badRequest('unknown_connector_type', `Unknown connector type "${type}"`)
  const parsed = spec.config.safeParse(raw ?? {})
  if (!parsed.success) {
    throw errors.badRequest('invalid_config', `Invalid ${type} config`, { issues: parsed.error.issues })
  }
  return parsed.data
}

function validateSecretKeys(type: string, secretsBody: Record<string, string | null>): void {
  const spec = connectorSpec(type)!
  const unknown = Object.keys(secretsBody).filter((k) => !spec.secretKeys.includes(k))
  if (unknown.length > 0) {
    throw errors.badRequest('unknown_secret_keys', `Unknown secret keys for ${type}: ${unknown.join(', ')}`, {
      allowed: [...spec.secretKeys],
    })
  }
}

async function applySecretWrites(
  workspaceId: string,
  sourceId: string,
  writes: Record<string, string | null>,
): Promise<void> {
  for (const [key, value] of Object.entries(writes)) {
    if (value === null) await vault.remove('data_source', sourceId, key)
    else await vault.put(workspaceId, 'data_source', sourceId, key, value)
  }
}

const isSlugConflict = (err: unknown): boolean =>
  err instanceof Error && 'code' in err && (err as { code: string }).code === '23505'

export async function dataSourceRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:connectors')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:connectors')]

  // --- CRUD (§5.2) --------------------------------------------------------

  app.get('/data-sources', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(dataSources.workspaceId, req.workspaceId!)]
    if (query.type) conds.push(eq(dataSources.type, query.type))
    if (query.status) conds.push(eq(dataSources.status, query.status))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(dataSources.createdAt, c.createdAt),
          and(eq(dataSources.createdAt, c.createdAt), lt(dataSources.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(dataSources)
      .where(and(...conds))
      .orderBy(desc(dataSources.createdAt), desc(dataSources.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: await Promise.all(page.items.map(serializeSource)), nextCursor: page.nextCursor }
  })

  app.post('/data-sources', { preHandler: write }, async (req, reply) => {
    const body = createSchema.parse(req.body)
    const spec = connectorSpec(body.type)!
    const config = parseConfig(body.type, body.config)
    validateSecretKeys(body.type, body.secrets)

    let row: DataSourceRow | undefined
    try {
      ;[row] = await db
        .insert(dataSources)
        .values({
          workspaceId: req.workspaceId!,
          slug: body.slug,
          name: body.name,
          type: body.type,
          category: spec.category, // derived, never client-supplied (§5.1)
          config,
          createdBy: req.auth!.userId,
        })
        .returning()
    } catch (err) {
      if (isSlugConflict(err)) throw errors.conflict('slug_taken', `Slug "${body.slug}" is already in use`)
      throw err
    }
    if (!row) throw errors.internal('data source insert failed')

    await applySecretWrites(req.workspaceId!, row.id, body.secrets)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'connector.create',
      resourceType: 'data_source',
      resourceId: row.id,
      metadata: { slug: body.slug, type: body.type },
      ip: req.ip,
    })
    // schedule recurring health checks; best-effort (worker reconciles on lead)
    await upsertHealthSchedule(req.workspaceId!, row.id).catch(() => {})
    return reply.status(201).send(await serializeSource(row))
  })

  app.get('/data-sources/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeSource(await loadSource(req.workspaceId!, id))
  })

  app.patch('/data-sources/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchSchema.parse(req.body)
    if ('type' in ((req.body ?? {}) as object)) {
      throw errors.badRequest('type_immutable', 'Connector type cannot be changed; create a new source')
    }
    const existing = await loadSource(req.workspaceId!, id)

    const set: Partial<typeof dataSources.$inferInsert> = {}
    if (body.name !== undefined) set.name = body.name
    if (body.slug !== undefined) set.slug = body.slug
    if (body.config !== undefined) {
      // merge + re-validate: PATCH updates provided keys, keeps the rest
      set.config = parseConfig(existing.type, { ...(existing.config as Record<string, unknown>), ...body.config })
    }
    const credentialsChanged = body.config !== undefined || (body.secrets && Object.keys(body.secrets).length > 0)
    if (credentialsChanged) {
      set.status = 'unknown' // stale until next health check
      set.statusMessage = null
    }

    if (body.secrets) {
      validateSecretKeys(existing.type, body.secrets)
      await applySecretWrites(req.workspaceId!, id, body.secrets)
    }

    let row = existing
    if (Object.keys(set).length > 0) {
      try {
        const [updated] = await db
          .update(dataSources)
          .set(set)
          .where(and(eq(dataSources.id, id), eq(dataSources.workspaceId, req.workspaceId!)))
          .returning()
        row = updated ?? existing
      } catch (err) {
        if (isSlugConflict(err)) throw errors.conflict('slug_taken', `Slug "${body.slug}" is already in use`)
        throw err
      }
    }

    if (credentialsChanged) await invalidatePool(id)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'connector.update',
      resourceType: 'data_source',
      resourceId: id,
      metadata: {
        fields: Object.keys(body).filter((k) => k !== 'secrets'),
        secretKeys: body.secrets ? Object.keys(body.secrets) : [],
      },
      ip: req.ip,
    })
    return serializeSource(row)
  })

  app.delete('/data-sources/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadSource(req.workspaceId!, id)

    const dependents = await findDependents(req.workspaceId!, id)
    if (dependents.length > 0) {
      throw errors.conflict('source_in_use', 'Data source is referenced by other resources', { dependents })
    }

    await db.delete(dataSources).where(and(eq(dataSources.id, id), eq(dataSources.workspaceId, req.workspaceId!)))
    await vault.removeAll('data_source', id)
    await invalidatePool(id)
    await removeHealthSchedule(id).catch(() => {})
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'connector.delete',
      resourceType: 'data_source',
      resourceId: id,
      metadata: { slug: row.slug, type: row.type },
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  // --- test connection + status (§5.2) --------------------------------------

  app.post('/data-sources/:id/test', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadSource(req.workspaceId!, id)
    const secrets = await loadSourceSecrets(id)
    const result = await pingConnector(row.type, row.config as DriverConfig, secrets)
    // a manual test is fresh health info — reflect it (§5.2 live indicator)
    await db
      .update(dataSources)
      .set({
        status: result.ok ? 'connected' : 'error',
        statusMessage: result.message,
        lastCheckedAt: new Date().toISOString(),
      })
      .where(eq(dataSources.id, id))
    return result
  })

  // pre-save test: config + secrets in body, nothing persisted
  app.post('/data-sources/test', { preHandler: write }, async (req) => {
    const body = z
      .object({
        type: z.enum(CONNECTOR_TYPES as [string, ...string[]]),
        config: z.record(z.unknown()).default({}),
        secrets: z.record(z.string()).default({}),
      })
      .parse(req.body)
    validateSecretKeys(body.type, body.secrets)
    return pingConnector(body.type, parseConfig(body.type, body.config), body.secrets)
  })

  // --- notification channels (§9.3): send a real test message ---------------

  const testMessageSchema = z.object({
    to: z.union([z.string(), z.array(z.string())]).optional(),
    subject: z.string().max(200).default('Ibrahim test notification'),
    message: z.string().max(4000).default('This is a test message from Ibrahim. Your channel works.'),
  })

  app.post('/data-sources/:id/test-message', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = testMessageSchema.parse(req.body ?? {})
    const row = await loadSource(req.workspaceId!, id)
    if (!canSend(row.type)) {
      throw errors.badRequest('wrong_source_type', `Connector type "${row.type}" cannot send notifications`)
    }
    const secrets = await loadSourceSecrets(id)
    const to = typeof body.to === 'string' ? parseRecipients(body.to) : body.to
    const started = Date.now()
    try {
      const message = await sendNotification(row.type, row.config as DriverConfig, secrets, {
        subject: body.subject,
        text: body.message,
        to,
      })
      await writeAudit({
        workspaceId: req.workspaceId!,
        actorId: req.auth!.userId,
        action: 'connector.test_message',
        resourceType: 'data_source',
        resourceId: id,
        metadata: { type: row.type },
        ip: req.ip,
      })
      return { ok: true, latencyMs: Date.now() - started, message }
    } catch (err) {
      // mirrors /test: delivery failure is a result, not a 500 (NFR 7.3)
      return { ok: false, latencyMs: Date.now() - started, message: err instanceof Error ? err.message : String(err) }
    }
  })

  app.get('/data-sources/:id/status', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadSource(req.workspaceId!, id)
    return { status: row.status, statusMessage: row.statusMessage, lastCheckedAt: row.lastCheckedAt }
  })

  // --- introspection (§5.3) -------------------------------------------------

  const wrongType = (expected: string) => errors.badRequest('wrong_source_type', `Endpoint requires a ${expected} source`)
  const unreachable = (err: unknown) =>
    new AppError('connector_unreachable', err instanceof Error ? err.message : String(err), 502)

  app.get('/data-sources/:id/es/indices', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadSource(req.workspaceId!, id)
    if (row.type !== 'elasticsearch') throw wrongType('elasticsearch')
    const secrets = await loadSourceSecrets(id)
    try {
      return { items: await listEsIndices({ id, type: row.type, config: row.config as DriverConfig }, secrets) }
    } catch (err) {
      throw unreachable(err)
    }
  })

  app.get('/data-sources/:id/sql/schemas', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadSource(req.workspaceId!, id)
    if (row.type !== 'postgresql' && row.type !== 'mysql') throw wrongType('postgresql or mysql')
    const secrets = await loadSourceSecrets(id)
    try {
      return { items: await listSqlSchemas({ id, type: row.type, config: row.config as DriverConfig }, secrets) }
    } catch (err) {
      throw unreachable(err)
    }
  })

  app.get('/data-sources/:id/sql/tables/:schema/:table', { preHandler: read }, async (req) => {
    const { id, schema, table } = req.params as { id: string; schema: string; table: string }
    const row = await loadSource(req.workspaceId!, id)
    if (row.type !== 'postgresql' && row.type !== 'mysql') throw wrongType('postgresql or mysql')
    const secrets = await loadSourceSecrets(id)
    try {
      return describeSqlTable({ id, type: row.type, config: row.config as DriverConfig }, secrets, schema, table)
    } catch (err) {
      throw unreachable(err)
    }
  })

  app.get('/data-sources/:id/mongo/collections', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadSource(req.workspaceId!, id)
    if (row.type !== 'mongodb') throw wrongType('mongodb')
    const secrets = await loadSourceSecrets(id)
    try {
      return { items: await listMongoCollections({ id, type: row.type, config: row.config as DriverConfig }, secrets) }
    } catch (err) {
      throw unreachable(err)
    }
  })
}
