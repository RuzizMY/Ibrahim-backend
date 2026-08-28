import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import multipart from '@fastify/multipart'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { models, modelVersions } from '../../db/schema.js'
import { esClient } from '../../events/index.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { slugify } from '../../lib/ids.js'
import { vault } from '../../lib/vault.js'
import { predictionDrivers } from './drivers.js'
import { findModelService, monitorModel } from './monitor.js'
import { providerCatalog } from './providers.js'
import {
  createModelSchema,
  createVersionSchema,
  patchModelSchema,
  providerTestSchema,
  type ModelRegistryMetadata,
  type ModelSource,
  type SchemaField,
} from './schemas.js'
import {
  VAULT_CRED_KEY,
  loadModel,
  loadModelBySlugOrId,
  modelStats,
  prepareSource,
  probeProvider,
  serializeModel,
  serializeSource,
  setModelApiEnabled,
  statusForSource,
  validateInputs,
  type ModelRow,
} from './service.js'
import { checkUploadType, uploadModelFile } from './storage.js'

/** §16 models registry management routes + provider-proxied predict runtime (plan 12). */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

/** Body of `POST /models/:id/monitor` — every field optional, defaults live in `monitorModel`. */
const monitorModelSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  team: z.string().max(200).nullable().optional(),
  intervalSeconds: z.number().int().min(15).max(3600).optional(),
  slo: z
    .object({
      p95LatencyMs: z.number().positive().max(600_000),
      errorRatePct: z.number().min(0).max(100),
      uptimePct: z.number().min(0).max(100),
    })
    .optional(),
})

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'

// process-wide counter → deterministic payload sampling (every Nth prediction — §16.2 PII)
let predictionSeq = 0

/** Prediction metrics → event store (ibrahim-metrics), aggregated on read by /models/:id/stats. */
function recordPrediction(model: ModelRow, status: number, durationMs: number, inputs: Record<string, unknown>): void {
  predictionSeq++
  const sampled = predictionSeq % config.MODEL_LOG_SAMPLE_EVERY === 1 || config.MODEL_LOG_SAMPLE_EVERY === 1
  void esClient
    .index({
      index: 'ibrahim-metrics',
      op_type: 'create',
      document: {
        '@timestamp': new Date().toISOString(),
        workspaceId: model.workspaceId,
        kind: 'model.predict',
        resourceType: 'model',
        resourceId: model.id,
        status,
        durationMs,
        ...(sampled ? { sampled: true, inputsSample: JSON.stringify(inputs).slice(0, 2_048) } : {}),
      },
    })
    .catch(() => {})
}

/** Fixed 1s window in redis — per-model rps (§16.2, §22.8), fail open when redis is down. */
async function enforceRateLimit(app: FastifyInstance, model: ModelRow): Promise<void> {
  const windowKey = `mrl:${model.id}:${Math.floor(Date.now() / 1000)}`
  let count: number
  try {
    count = await app.redis.incr(windowKey)
    if (count === 1) await app.redis.expire(windowKey, 2)
  } catch {
    return
  }
  if (count > model.rateLimitRps) {
    throw new AppError('rate_limited', 'Rate limit exceeded for this model', 429)
  }
}

/** Multipart predict body: file parts → Buffers (binary fields), value parts → strings. */
async function readMultipartInputs(req: FastifyRequest): Promise<Record<string, unknown>> {
  const raw: Record<string, unknown> = {}
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      raw[part.fieldname] = await part.toBuffer()
    } else {
      raw[part.fieldname] = part.value
    }
  }
  return raw
}

export async function modelRoutes(app: FastifyInstance): Promise<void> {
  // content-type parsers are plugin-scoped: multipart applies to /models/* only
  await app.register(multipart, {
    limits: { fileSize: config.MODEL_UPLOAD_MAX_BYTES, files: 20, fields: 100 },
  })

  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:models')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:models')]
  const predictGuard: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('predict:models')]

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
      resourceType: 'model',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- provider catalog + connectivity (§16.2) ---------------------------------
  // static paths, so they resolve ahead of /models/:id in the router

  /** What the source picker renders: auth requirement, default endpoint, listing support. */
  app.get('/models/providers', { preHandler: read }, async () => ({ items: providerCatalog() }))

  /**
   * Probe an endpoint with credentials supplied in the request (before the model
   * exists). Lists models — no prediction, no token spend. Provider-side failures
   * come back as `status: "error"` with the upstream reason, not a 5xx.
   */
  app.post('/models/providers/test', { preHandler: write }, async (req) => {
    const body = providerTestSchema.parse(req.body)
    return probeProvider({ ...body, timeoutMs: config.MODEL_PROVIDER_TEST_TIMEOUT_MS })
  })

  /** Same probe for a saved model, using its stored source + vaulted credential. */
  app.post('/models/:id/test', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const model = await loadModelBySlugOrId(req.workspaceId!, id)
    const source = model.source as ModelSource
    if (source.kind !== 'provider') {
      throw errors.conflict('not_a_provider_model', 'Only provider-backed models have a remote endpoint to test')
    }
    const apiKey = source.credRef ? await vault.get('model', model.id, source.credRef) : null
    return probeProvider({
      provider: source.provider,
      baseUrl: source.baseUrl ?? null,
      apiKey,
      modelId: source.modelId,
      timeoutMs: config.MODEL_PROVIDER_TEST_TIMEOUT_MS,
    })
  })

  // ---- registry CRUD (§16.1) ---------------------------------------------------

  app.get('/models', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(models.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(or(lt(models.createdAt, c.createdAt), and(eq(models.createdAt, c.createdAt), lt(models.id, c.id)))!)
    }
    const rows = await db
      .select()
      .from(models)
      .where(and(...conds))
      .orderBy(desc(models.createdAt), desc(models.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeModel), nextCursor: page.nextCursor }
  })

  app.post('/models', { preHandler: write }, async (req, reply) => {
    const body = createModelSchema.parse(req.body)
    const slug = body.slug ?? slugify(body.name)
    if (!slug) throw errors.badRequest('invalid_slug', 'Could not derive a slug from the model name')
    const { source, apiKey } = await prepareSource(body.source)

    let row: ModelRow | undefined
    try {
      ;[row] = await db
        .insert(models)
        .values({
          workspaceId: req.workspaceId!,
          slug,
          name: body.name,
          description: body.description,
          task: body.task,
          version: body.version,
          source,
          inputs: body.inputs,
          outputs: body.outputs,
          registry: body.registry ?? null,
          status: statusForSource(source),
          rateLimitRps: body.rateLimitRps,
          createdBy: req.auth!.userId,
        })
        .returning()
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw errors.conflict('slug_taken', `A model with slug "${slug}" already exists in the workspace`)
      }
      throw err
    }
    if (!row) throw errors.internal('model insert failed')
    if (apiKey) await vault.put(req.workspaceId!, 'model', row.id, VAULT_CRED_KEY, apiKey)

    await db
      .insert(modelVersions)
      .values({
        modelId: row.id,
        version: body.version,
        source,
        registry: body.registry ?? null,
        createdBy: req.auth!.userId,
      })

    await audit(req, 'model.create', row.id, { slug, source: source.kind, stage: body.registry?.stage })
    return reply.status(201).send(serializeModel(row))
  })

  app.get('/models/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeModel(await loadModel(req.workspaceId!, id))
  })

  app.patch('/models/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchModelSchema.parse(req.body)
    const existing = await loadModel(req.workspaceId!, id)

    let source = existing.source as ModelSource
    let apiKey: string | null = null
    if (body.source) ({ source, apiKey } = await prepareSource(body.source, existing.source as ModelSource))

    const [row] = await db
      .update(models)
      .set({
        ...(body.name ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.task !== undefined ? { task: body.task } : {}),
        ...(body.inputs ? { inputs: body.inputs } : {}),
        ...(body.outputs ? { outputs: body.outputs } : {}),
        ...(body.rateLimitRps !== undefined ? { rateLimitRps: body.rateLimitRps } : {}),
        ...(body.registry !== undefined ? { registry: body.registry } : {}),
        ...(body.source ? { source, status: statusForSource(source) } : {}),
      })
      .where(and(eq(models.id, id), eq(models.workspaceId, req.workspaceId!)))
      .returning()
    if (apiKey) await vault.put(req.workspaceId!, 'model', id, VAULT_CRED_KEY, apiKey)
    if (body.source && body.source.kind !== 'provider') await vault.remove('model', id, VAULT_CRED_KEY)

    await audit(req, 'model.update', id)
    return serializeModel(row!)
  })

  app.delete('/models/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadModel(req.workspaceId!, id)
    await db.delete(modelVersions).where(eq(modelVersions.modelId, id))
    await db.delete(models).where(and(eq(models.id, id), eq(models.workspaceId, req.workspaceId!)))
    await vault.removeAll('model', id)
    await audit(req, 'model.delete', id)
    return reply.status(204).send()
  })

  // ---- uploads (§16.1) ------------------------------------------------------------

  app.post('/models/uploads', { preHandler: write }, async (req, reply) => {
    if (!req.isMultipart()) throw errors.badRequest('invalid_body', 'Expected a multipart file upload')
    const file = await req.file()
    if (!file) throw errors.badRequest('missing_file', 'Multipart body has no file part')
    checkUploadType(file.filename, file.mimetype)
    let body: Buffer
    try {
      body = await file.toBuffer()
    } catch {
      // fastify-multipart throws when the part exceeds limits.fileSize
      throw errors.badRequest('file_too_large', `Model files are capped at ${config.MODEL_UPLOAD_MAX_BYTES} bytes`)
    }
    const uploadRef = await uploadModelFile(req.workspaceId!, file.filename, file.mimetype, body)
    await audit(req, 'model.upload', uploadRef, { filename: file.filename, sizeBytes: body.length })
    return reply.status(201).send({ uploadRef, filename: file.filename, sizeBytes: body.length })
  })

  // ---- versions (§16.1) -------------------------------------------------------------

  app.post('/models/:id/versions', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createVersionSchema.parse(req.body)
    const existing = await loadModel(req.workspaceId!, id)
    const { source, apiKey } = await prepareSource(body.source, existing.source as ModelSource)

    const registry = body.registry ?? (existing.registry as ModelRegistryMetadata | null)
    try {
      await db
        .insert(modelVersions)
        .values({ modelId: id, version: body.version, source, registry, createdBy: req.auth!.userId })
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw errors.conflict('version_exists', `Version "${body.version}" already exists for this model`)
      }
      throw err
    }
    if (apiKey) await vault.put(req.workspaceId!, 'model', id, VAULT_CRED_KEY, apiKey)

    // new version becomes current (§16.2: model row carries the pointer)
    const [row] = await db
      .update(models)
      .set({ version: body.version, source, registry, status: statusForSource(source) })
      .where(and(eq(models.id, id), eq(models.workspaceId, req.workspaceId!)))
      .returning()

    await audit(req, 'model.version.create', id, {
      version: body.version,
      source: source.kind,
      stage: registry?.stage,
    })
    return reply.status(201).send(serializeModel(row!))
  })

  app.get('/models/:id/versions', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadModel(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(modelVersions)
      .where(eq(modelVersions.modelId, id))
      .orderBy(desc(modelVersions.createdAt), desc(modelVersions.id))
    return {
      items: rows.map((v) => ({
        id: v.id,
        version: v.version,
        source: serializeSource(v.source as ModelSource),
        registry: v.registry ?? null,
        createdAt: v.createdAt,
      })),
    }
  })

  // ---- enable/disable API (§16.1) ----------------------------------------------------

  for (const [action, enabled] of [
    ['enable-api', true],
    ['disable-api', false],
  ] as const) {
    app.post(`/models/:id/${action}`, { preHandler: write }, async (req) => {
      const { id } = req.params as { id: string }
      // publishing lives in the service so the assistant's approved action
      // (PLAN_9 N6) runs exactly this code path, role gate included
      const row = await setModelApiEnabled(
        { workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip },
        id,
        enabled,
      )
      return serializeModel(row)
    })
  }

  // ---- stats (§16.1) ------------------------------------------------------------------

  /** Aggregated in the service, so the assistant's getModelStats tool sees the same numbers. */
  app.get('/models/:id/stats', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadModel(req.workspaceId!, id)
    return modelStats(req.workspaceId!, id)
  })

  // ---- monitoring (Observe seam) --------------------------------------------------------

  /** Whether this model is already an Observe service, and which one. */
  app.get('/models/:id/monitor', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const model = await loadModel(req.workspaceId!, id)
    const service = await findModelService(req.workspaceId!, model.id)
    return { monitored: !!service, serviceId: service?.id ?? null }
  })

  /**
   * Create the Observe service for this model — SLO status, uptime, panels and
   * alert rules over the call traffic it already writes. Idempotent: pressing it
   * twice returns the service the first press created.
   */
  app.post('/models/:id/monitor', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const model = await loadModel(req.workspaceId!, id)
    const result = await monitorModel({
      workspaceId: req.workspaceId!,
      model,
      input: monitorModelSchema.parse(req.body ?? {}),
      actorId: req.auth!.userId,
    })
    if (result.created) {
      await writeAudit({
        workspaceId: req.workspaceId!,
        actorId: req.auth!.userId,
        action: 'monitored_service.create',
        resourceType: 'monitored_service',
        resourceId: result.serviceId,
        metadata: { name: model.name, source: 'model', modelId: model.id },
        ip: req.ip,
      })
    }
    return reply.status(result.created ? 201 : 200).send(result)
  })

  // ---- predict runtime (§16.1–16.2) ----------------------------------------------------

  app.post('/models/:id/predict', { preHandler: predictGuard }, async (req) => {
    const ref = (req.params as { id: string }).id // slug per frontend convention; uuid also accepted
    const model = await loadModelBySlugOrId(req.workspaceId!, ref)
    if (!model.apiEnabled) throw errors.conflict('api_disabled', 'The prediction API is disabled for this model')
    if (model.status !== 'ready') {
      throw errors.conflict('model_not_ready', `Model is ${model.status}; only provider models serve in this phase`)
    }
    const source = model.source as ModelSource
    if (source.kind !== 'provider') {
      throw errors.conflict('model_not_ready', 'Self-hosted serving lands in phase 5 — only provider models serve now')
    }

    await enforceRateLimit(app, model)

    const multipartBody = req.isMultipart()
    const raw = multipartBody ? await readMultipartInputs(req) : ((req.body ?? {}) as Record<string, unknown>)
    const inputs = validateInputs(model.inputs as SchemaField[], raw, { coerce: multipartBody })

    const apiKey = source.credRef ? await vault.get('model', model.id, source.credRef) : null
    const driver = predictionDrivers[source.provider]

    const started = Date.now()
    try {
      const outputs = await driver.predict({
        modelId: source.modelId,
        inputs,
        outputs: model.outputs as SchemaField[],
        apiKey,
        baseUrl: source.baseUrl ?? null,
        timeoutMs: config.MODEL_PREDICT_TIMEOUT_MS,
      })
      const latency = Date.now() - started
      recordPrediction(model, 200, latency, inputs)
      return { outputs, model: `${model.slug}@${model.version}`, latency_ms: latency }
    } catch (err) {
      const status = err instanceof AppError ? err.statusCode : 500
      recordPrediction(model, status, Date.now() - started, inputs)
      throw err
    }
  })
}
