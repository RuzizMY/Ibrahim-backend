import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { consoleRequiresAdmin, indexActionRequiresAdmin } from './es.js'
import { MAX_ROWS_CAP, TIMEOUT_CAP_MS } from './sql.js'
import { queryProxy } from './service.js'

/**
 * Query-proxy routes (§6) — the browser never talks to a data source
 * directly. Reads are Viewer+; SQL mutate and Admin-gated console verbs are
 * privileged and audit-logged (§22.10).
 */

const timeRangeSchema = z.object({
  field: z.string().min(1),
  from: z.string().optional(),
  to: z.string().optional(),
})

const esSearchSchema = z.object({
  index: z.string().min(1),
  query: z.unknown().optional(),
  from: z.number().int().min(0).optional(),
  size: z.number().int().min(0).max(10_000).optional(),
  sort: z.unknown().optional(),
  timeRange: timeRangeSchema.optional(),
})

const esConsoleSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE']),
  path: z.string().min(1),
  body: z.record(z.unknown()).optional(),
})

const esHistogramSchema = z.object({
  index: z.string().min(1),
  query: z.unknown().optional(),
  interval: z.string().min(1),
  timeRange: timeRangeSchema,
})

// §6.1 index administration — only dynamic settings are representable here.
const esIndexSettingsSchema = z.object({
  index: z.string().min(1),
  settings: z
    .object({
      numberOfReplicas: z.number().int().min(0).max(100).optional(),
      autoExpandReplicas: z.string().min(1).nullable().optional(),
      refreshInterval: z.string().min(1).optional(),
      lifecycleName: z.string().min(1).nullable().optional(),
      lifecycleRolloverAlias: z.string().min(1).nullable().optional(),
      maxResultWindow: z.number().int().min(1).max(1_000_000).optional(),
      totalFieldsLimit: z.number().int().min(1).max(1_000_000).optional(),
      totalShardsPerNode: z.number().int().min(-1).max(10_000).nullable().optional(),
      translogDurability: z.enum(['request', 'async']).optional(),
      translogSyncInterval: z.string().min(1).optional(),
      defaultPipeline: z.string().min(1).nullable().optional(),
      priority: z.number().int().min(0).nullable().optional(),
      delayedTimeout: z.string().min(1).optional(),
      searchSlowlogQueryWarn: z.string().min(1).nullable().optional(),
      indexingSlowlogWarn: z.string().min(1).nullable().optional(),
      blocksRead: z.boolean().optional(),
      blocksWrite: z.boolean().optional(),
      blocksReadOnly: z.boolean().optional(),
      blocksMetadata: z.boolean().optional(),
    })
    .strict(),
})

const esIndexActionSchema = z.object({
  action: z.enum(['refresh', 'flush', 'clear_cache', 'forcemerge', 'open', 'close', 'rollover', 'split', 'shrink']),
  index: z.string().min(1),
  maxNumSegments: z.number().int().min(1).max(1000).optional(),
  onlyExpungeDeletes: z.boolean().optional(),
  alias: z.string().min(1).optional(),
  target: z.string().min(1).optional(),
  shards: z.number().int().min(1).max(1024).optional(),
})

const sqlExecuteSchema = z.object({
  query: z.string().min(1),
  params: z.array(z.unknown()).default([]),
  maxRows: z.number().int().min(1).max(MAX_ROWS_CAP).optional(),
  timeoutMs: z.number().int().min(1).max(TIMEOUT_CAP_MS).optional(),
})

const identSchema = z.string().min(1).max(128)

// §22.5: statement type is a closed enum — DDL is unrepresentable
const mutateStatementSchema = z.object({
  type: z.enum(['insert', 'update', 'delete']),
  schema: identSchema,
  table: identSchema,
  values: z.record(z.unknown()).optional(),
  where: z.record(z.unknown()).optional(),
})

const sqlMutateSchema = z.object({
  statements: z.array(mutateStatementSchema).min(1).max(50),
})

const mongoFindSchema = z.object({
  collection: z.string().min(1),
  filter: z.record(z.unknown()).default({}),
  projection: z.record(z.unknown()).optional(),
  sort: z.record(z.unknown()).optional(),
  limit: z.number().int().min(1).max(MAX_ROWS_CAP).optional(),
  skip: z.number().int().min(0).optional(),
})

const mongoAggregateSchema = z.object({
  collection: z.string().min(1),
  pipeline: z.array(z.record(z.unknown())).min(1),
})

const mongoUpdateSchema = z
  .object({
    collection: z.string().min(1),
    filter: z.record(z.unknown()),
    set: z.record(z.unknown()).optional(),
    unset: z.array(z.string()).optional(),
  })
  .refine((b) => (b.set && Object.keys(b.set).length > 0) || (b.unset && b.unset.length > 0), {
    message: 'Update requires at least one set or unset field',
  })

const httpRequestSchema = z.object({
  method: z.string().optional(),
  path: z.string().optional(),
  headers: z.record(z.string()).optional(),
  query: z.record(z.string()).optional(),
  body: z.unknown().optional(),
})

export async function queryProxyRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:query')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:query')]

  const sourceId = (req: { params: unknown }): string => (req.params as { sourceId: string }).sourceId

  // --- ES (§6.1) ------------------------------------------------------------

  app.post('/query/es/:sourceId/search', { preHandler: read }, async (req) => {
    const body = esSearchSchema.parse(req.body)
    return queryProxy.es.search(req.workspaceId!, sourceId(req), body)
  })

  app.post('/query/es/:sourceId/console', { preHandler: write }, async (req) => {
    const body = esConsoleSchema.parse(req.body)
    const privileged = consoleRequiresAdmin(body.method, body.path)
    if (privileged) {
      if (req.memberRole !== 'admin' && req.memberRole !== 'owner') {
        throw errors.forbidden(`Console path ${body.path} requires the admin role`)
      }
      await writeAudit({
        workspaceId: req.workspaceId!,
        actorId: req.auth!.userId,
        action: 'query.es_console_admin',
        resourceType: 'data_source',
        resourceId: sourceId(req),
        metadata: { method: body.method, path: body.path },
        ip: req.ip,
      })
    }
    return queryProxy.es.console(req.workspaceId!, sourceId(req), body)
  })

  app.get('/query/es/:sourceId/indices', { preHandler: read }, async (req) => {
    return { items: await queryProxy.es.indices(req.workspaceId!, sourceId(req)) }
  })

  app.get('/query/es/:sourceId/health', { preHandler: read }, async (req) => {
    return queryProxy.es.health(req.workspaceId!, sourceId(req))
  })

  app.get('/query/es/:sourceId/fields', { preHandler: read }, async (req) => {
    const index = (req.query as { index?: string }).index?.trim() || '*'
    return { items: await queryProxy.es.fields(req.workspaceId!, sourceId(req), index) }
  })

  app.get('/query/es/:sourceId/index-meta', { preHandler: read }, async (req) => {
    const index = (req.query as { index?: string }).index?.trim() || '*'
    return queryProxy.es.indexMeta(req.workspaceId!, sourceId(req), index)
  })

  app.get('/query/es/:sourceId/search-stats', { preHandler: read }, async (req) => {
    return queryProxy.es.searchStats(req.workspaceId!, sourceId(req))
  })

  app.get('/query/es/:sourceId/index-settings', { preHandler: read }, async (req) => {
    const index = (req.query as { index?: string }).index?.trim() || '*'
    return { items: await queryProxy.es.indexSettings(req.workspaceId!, sourceId(req), index) }
  })

  app.put('/query/es/:sourceId/index-settings', { preHandler: write }, async (req) => {
    const body = esIndexSettingsSchema.parse(req.body)
    const result = await queryProxy.es.updateIndexSettings(
      req.workspaceId!,
      sourceId(req),
      body.index,
      body.settings,
    )
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'query.es_index_settings',
      resourceType: 'data_source',
      resourceId: sourceId(req),
      metadata: { index: body.index, applied: result.applied },
      ip: req.ip,
    })
    return result
  })

  app.get('/query/es/:sourceId/ilm-policies', { preHandler: read }, async (req) => {
    return { items: await queryProxy.es.ilmPolicies(req.workspaceId!, sourceId(req)) }
  })

  app.post('/query/es/:sourceId/index-action', { preHandler: write }, async (req) => {
    const body = esIndexActionSchema.parse(req.body)
    // Closing, reopening or rewriting shards is a availability-affecting change,
    // so it carries the same admin gate as the destructive console verbs.
    if (indexActionRequiresAdmin(body.action)) {
      if (req.memberRole !== 'admin' && req.memberRole !== 'owner') {
        throw errors.forbidden(`Index action ${body.action} requires the admin role`)
      }
    }
    const result = await queryProxy.es.indexAction(req.workspaceId!, sourceId(req), body)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'query.es_index_action',
      resourceType: 'data_source',
      resourceId: sourceId(req),
      metadata: { action: body.action, index: body.index, target: body.target ?? null },
      ip: req.ip,
    })
    return result
  })

  app.post('/query/es/:sourceId/histogram', { preHandler: read }, async (req) => {
    const body = esHistogramSchema.parse(req.body)
    return { items: await queryProxy.es.histogram(req.workspaceId!, sourceId(req), body) }
  })

  // --- SQL (§6.2) -----------------------------------------------------------

  app.post('/query/sql/:sourceId/execute', { preHandler: read }, async (req) => {
    const body = sqlExecuteSchema.parse(req.body)
    return queryProxy.sql.execute(req.workspaceId!, sourceId(req), body)
  })

  app.post('/query/sql/:sourceId/mutate', { preHandler: write }, async (req) => {
    const body = sqlMutateSchema.parse(req.body)
    const result = await queryProxy.sql.mutate(req.workspaceId!, sourceId(req), body.statements)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'query.sql_mutate',
      resourceType: 'data_source',
      resourceId: sourceId(req),
      metadata: {
        statements: body.statements.map((s) => ({ type: s.type, schema: s.schema, table: s.table })),
        applied: result.applied,
      },
      ip: req.ip,
    })
    return result
  })

  // --- Mongo (§6.3) ----------------------------------------------------------

  app.post('/query/mongo/:sourceId/find', { preHandler: read }, async (req) => {
    const body = mongoFindSchema.parse(req.body)
    return queryProxy.mongo.find(req.workspaceId!, sourceId(req), body)
  })

  app.post('/query/mongo/:sourceId/aggregate', { preHandler: read }, async (req) => {
    const body = mongoAggregateSchema.parse(req.body)
    return queryProxy.mongo.aggregate(req.workspaceId!, sourceId(req), body)
  })

  app.post('/query/mongo/:sourceId/update', { preHandler: write }, async (req) => {
    const body = mongoUpdateSchema.parse(req.body)
    const result = await queryProxy.mongo.update(req.workspaceId!, sourceId(req), body)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'query.mongo_update',
      resourceType: 'data_source',
      resourceId: sourceId(req),
      metadata: {
        collection: body.collection,
        matched: result.matched,
        modified: result.modified,
      },
      ip: req.ip,
    })
    return result
  })

  // --- HTTP (§6.4) -----------------------------------------------------------

  app.post('/query/http/:sourceId/request', { preHandler: read }, async (req) => {
    const body = httpRequestSchema.parse(req.body)
    return queryProxy.http.request(req.workspaceId!, sourceId(req), body)
  })
}
