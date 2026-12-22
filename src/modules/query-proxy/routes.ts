import { isIP } from 'node:net'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { egressAllowlist } from '../../db/schema/query-proxy.js'
import { writeAudit } from '../../lib/audit.js'
import { cached, queryCacheKey } from '../../lib/cache.js'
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

const esDataStreamRetentionSchema = z.object({
  name: z.string().min(1),
  /** an ES duration; null = keep forever */
  retention: z.string().min(1).nullable(),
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

/**
 * §22.4 egress allow-list — the one way a private host is opted back in for
 * server-side fetches (the API builder's send, webhook actions, http-test).
 *
 * It exists because the guard is right by default and wrong in exactly one
 * situation: a service on the operator's own machine or LAN that they are
 * deliberately testing against. The browser send answers reachability but is
 * subject to CORS, so a target that returns no `Access-Control-Allow-Origin`
 * cannot be read there at all — this is the other half of that answer.
 *
 * Admin-gated and audited, because an entry genuinely widens what the SERVER
 * can be made to fetch on a member's behalf.
 */
const egressEntrySchema = z.object({
  /** hostname (exact, case-insensitive), IP literal, or IPv4 CIDR block */
  host: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .transform((v) => v.toLowerCase()),
})

/** 169.254.0.0/16 and the cloud metadata names: never allow-listable. */
const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])

const v4ToInt = (ip: string): number => ip.split('.').reduce((acc, oct) => (acc << 8) + Number(oct), 0) >>> 0

/**
 * What an entry may not be.
 *
 * Link-local is the SSRF payoff — 169.254.169.254 is a cloud instance's
 * credential endpoint and is never somebody's dev server — so it stays refused
 * no matter who asks; the same for a CIDR wide enough to contain it, and for a
 * prefix so short that the entry would switch the guard off rather than open a
 * host. Everything else an admin may take responsibility for.
 */
function assertAllowlistable(host: string): void {
  if (METADATA_HOSTS.has(host)) {
    throw errors.badRequest('host_refused', `${host} is a cloud metadata endpoint and cannot be allow-listed`)
  }
  const [literal, prefixRaw] = host.split('/')
  const cidr = prefixRaw !== undefined
  if (cidr) {
    const prefix = Number(prefixRaw)
    if (isIP(literal ?? '') !== 4 || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
      throw errors.badRequest('invalid_host', `"${host}" is not an IPv4 CIDR block`)
    }
    if (prefix < 8) {
      throw errors.badRequest(
        'host_refused',
        `/${prefix} covers most of the internet — allow-list the host or a narrower block (/8 or longer)`,
      )
    }
    // does the block contain 169.254.0.0/16?
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0
    if ((v4ToInt(literal!) & mask) === (v4ToInt('169.254.0.0') & mask)) {
      throw errors.badRequest('host_refused', `${host} contains the link-local range (169.254.0.0/16)`)
    }
    return
  }
  if (isIP(literal ?? '') === 4 && /^169\.254\./.test(literal!)) {
    throw errors.badRequest('host_refused', `${host} is link-local and cannot be allow-listed`)
  }
  if (isIP(literal ?? '') === 0 && !/^[a-z0-9._-]+$/.test(literal ?? '')) {
    throw errors.badRequest('invalid_host', `"${host}" is not a hostname, IP address or CIDR block`)
  }
}

export async function queryProxyRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:query')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:query')]
  // Widening what the server may fetch is an admin act, not an editor one.
  const govern: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:query')]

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

  // Retention lives on the data stream, not the backing index — a per-index edit dies at
  // rollover. `name` may be the stream or one of its `.ds-` backing indices.
  app.get('/query/es/:sourceId/data-stream-retention', { preHandler: read }, async (req) => {
    const name = (req.query as { name?: string }).name?.trim() ?? ''
    return queryProxy.es.dataStreamRetention(req.workspaceId!, sourceId(req), name)
  })

  app.put('/query/es/:sourceId/data-stream-retention', { preHandler: write }, async (req) => {
    const body = esDataStreamRetentionSchema.parse(req.body)
    // shortening retention deletes backing indices — the same gate as the destructive verbs
    if (req.memberRole !== 'admin' && req.memberRole !== 'owner') {
      throw errors.forbidden('Changing data stream retention requires the admin role')
    }
    const result = await queryProxy.es.updateDataStreamRetention(req.workspaceId!, sourceId(req), body.name, body.retention)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'query.es_data_stream_retention',
      resourceType: 'data_source',
      resourceId: sourceId(req),
      metadata: { dataStream: result.dataStream, retention: body.retention, ...result.applied },
      ip: req.ip,
    })
    return result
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
    // P1: the Discover/dashboard histogram is a time-bucketed read — shared Redis
    // cache (short TTL, now rounded to the TTL bucket). Only this route caches: the
    // proxy SERVICE also answers alerts and workflows, which must always read live.
    const ttl = config.QUERY_CACHE_TTL_SECONDS
    const id = sourceId(req)
    const key = queryCacheKey(req.workspaceId!, 'es-histogram', { sourceId: id, ...body }, body.timeRange, ttl)
    return { items: await cached(app.redis, key, ttl, () => queryProxy.es.histogram(req.workspaceId!, id, body)) }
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

  // --- egress allow-list (§22.4) ---------------------------------------------

  app.get('/egress-allowlist', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(egressAllowlist)
      .where(eq(egressAllowlist.workspaceId, req.workspaceId!))
      .orderBy(desc(egressAllowlist.createdAt))
    return { items: rows.map((r) => ({ id: r.id, host: r.host, createdBy: r.createdBy, createdAt: r.createdAt })) }
  })

  app.post('/egress-allowlist', { preHandler: govern }, async (req, reply) => {
    const { host } = egressEntrySchema.parse(req.body)
    assertAllowlistable(host)
    const [row] = await db
      .insert(egressAllowlist)
      .values({ workspaceId: req.workspaceId!, host, createdBy: req.auth!.userId })
      .onConflictDoNothing({ target: [egressAllowlist.workspaceId, egressAllowlist.host] })
      .returning()
    // Already allow-listed is the same end state, so it answers 200 with the
    // existing row rather than a conflict the caller would have to interpret.
    if (!row) {
      const [existing] = await db
        .select()
        .from(egressAllowlist)
        .where(and(eq(egressAllowlist.workspaceId, req.workspaceId!), eq(egressAllowlist.host, host)))
      return reply.status(200).send({ id: existing!.id, host: existing!.host, createdBy: existing!.createdBy, createdAt: existing!.createdAt })
    }
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'egress.allow',
      resourceType: 'egress_allowlist',
      resourceId: row.id,
      metadata: { host },
      ip: req.ip,
    })
    return reply.status(201).send({ id: row.id, host: row.host, createdBy: row.createdBy, createdAt: row.createdAt })
  })

  app.delete('/egress-allowlist/:id', { preHandler: govern }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .delete(egressAllowlist)
      .where(and(eq(egressAllowlist.workspaceId, req.workspaceId!), eq(egressAllowlist.id, id)))
      .returning()
    if (!row) throw errors.notFound('egress allowlist entry')
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'egress.revoke',
      resourceType: 'egress_allowlist',
      resourceId: id,
      metadata: { host: row.host },
      ip: req.ip,
    })
    return reply.status(204).send()
  })
}
