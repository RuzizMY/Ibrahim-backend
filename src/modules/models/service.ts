import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { models } from '../../db/schema.js'
import { esClient, exactFilter } from '../../events/index.js'
import { AppError, errors } from '../../lib/errors.js'
import { assertModelEndpoint } from './egress.js'
import { providerMeta, resolveBaseUrl } from './providers.js'
import { predictionDrivers, type ProbeContext } from './drivers.js'
import { writeAudit } from '../../lib/audit.js'
import { requireMemberRole } from '../../plugins/auth.js'
import {
  BINARY_TYPES,
  type ModelRegistryMetadata,
  type ModelSource,
  type ModelSourceInput,
  type ModelStage,
  type ProviderKind,
  type SchemaField,
} from './schemas.js'

export type ModelRow = typeof models.$inferSelect

/** Vault key for a provider model's API credential (only one per model). */
export const VAULT_CRED_KEY = 'provider-api-key'

// ---- loaders -------------------------------------------------------------------

export async function loadModel(workspaceId: string, id: string): Promise<ModelRow> {
  const [row] = await db
    .select()
    .from(models)
    .where(and(eq(models.id, id), eq(models.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('model', id)
  return row
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Predict resolves by slug (§16.1 endpoint convention); a uuid also works. */
export async function loadModelBySlugOrId(workspaceId: string, ref: string): Promise<ModelRow> {
  const [bySlug] = await db
    .select()
    .from(models)
    .where(and(eq(models.slug, ref), eq(models.workspaceId, workspaceId)))
    .limit(1)
  if (bySlug) return bySlug
  if (UUID_RE.test(ref)) return loadModel(workspaceId, ref)
  throw errors.notFound('model', ref)
}

// ---- lifecycle writes (PLAN_8 P5 / PLAN_9 N6) ----------------------------------

/**
 * Who is acting, for a service function reachable outside the request lifecycle.
 * The role is re-read from the database, never accepted from the caller.
 */
export interface ActorContext {
  workspaceId: string
  userId: string
  ip?: string
}

/**
 * Publish or unpublish a model's predict endpoint.
 *
 * Lifted out of the route so the assistant's approved `enableModelApi` action
 * (PLAN_9 N6) runs the same role gate and writes the same audit row — the action
 * request records intent, this function is the only thing that grants effect.
 */
export async function setModelApiEnabled(ctx: ActorContext, id: string, enabled: boolean): Promise<ModelRow> {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  await loadModel(ctx.workspaceId, id)
  const [row] = await db
    .update(models)
    .set({ apiEnabled: enabled })
    .where(and(eq(models.id, id), eq(models.workspaceId, ctx.workspaceId)))
    .returning()
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: `model.${enabled ? 'enable' : 'disable'}_api`,
    resourceType: 'model',
    resourceId: id,
    ip: ctx.ip,
  })
  return row!
}

/** Stages that change what a model is allowed to serve need the admin role, not editor. */
const PRIVILEGED_STAGES: ModelStage[] = ['production', 'archived']

/**
 * PLAN_9 G14 — the model-promotion record the registry was missing.
 *
 * Before this, a stage moved by a `PATCH /models/:id { registry }` with nothing
 * recording who moved it or what it moved from, which is exactly the debt the
 * assistant would have inherited by calling that route. Promotion is now its own
 * operation with its own gate and its own append-only record:
 *
 *  - promoting *to* production or archived requires admin, because those two
 *    stages are the ones that change what a model may serve;
 *  - `governance.approvalRequired` is honoured — such a model cannot be promoted
 *    to production by anything but an explicit decision, which is what an approved
 *    N6 action request is;
 *  - the from → to transition, the actor and the note land in `audit_logs`, which
 *    is append-only (§22.10) and mirrored to the event store. That is the record;
 *    a dedicated table would only duplicate it until PLAN_8 needs more of it.
 */
export async function promoteModelStage(
  ctx: ActorContext,
  id: string,
  stage: ModelStage,
  note?: string,
): Promise<{ model: ModelRow; from: ModelStage | null }> {
  const model = await loadModel(ctx.workspaceId, id)
  const registry = (model.registry ?? {}) as ModelRegistryMetadata
  const from = registry.stage ?? null
  await requireMemberRole(ctx.workspaceId, ctx.userId, PRIVILEGED_STAGES.includes(stage) ? 'admin' : 'editor')

  if (from === stage) return { model, from }
  if (registry.governance?.approvalRequired && stage === 'production' && !note) {
    throw new AppError(
      'promotion_requires_approval',
      `Model "${model.slug}" is marked as requiring approval — a promotion to production must carry the approval reference`,
      409,
    )
  }

  const [row] = await db
    .update(models)
    .set({ registry: { ...registry, stage } })
    .where(and(eq(models.id, id), eq(models.workspaceId, ctx.workspaceId)))
    .returning()
  await writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'model.stage.promote',
    resourceType: 'model',
    resourceId: id,
    metadata: { from, to: stage, slug: model.slug, note: note ?? null },
    ip: ctx.ip,
  })
  return { model: row!, from }
}

// ---- prediction stats (§16.1) --------------------------------------------------

export interface ModelStats {
  predictions24h: number
  p95LatencyMs: number
  errorRate: number
  /** the same total split by caller, so "unused" and "only the assistant uses it" differ */
  predictRequests24h: number
  assistantTurns24h: number
  /** calls made by a workflow `model` task */
  workflowCalls24h: number
}

/**
 * A workflow `model` task called this model. Same document shape as the predict
 * route's `model.predict` writer, one kind along, so every reader that already
 * aggregates model traffic — `modelStats` below, the `model` scrape driver, the
 * SLO built on top of it — counts a workflow call without learning a new shape.
 *
 * Fire-and-forget: a workflow task must never fail because the event store is
 * down (§21/NFR 7.3).
 */
export function recordWorkflowModelCall(args: {
  workspaceId: string
  modelId: string
  status: number
  durationMs: number
  workflowId: string
  runId: string
  taskId: string
  tokensIn?: number | null
  tokensOut?: number | null
  error?: string | null
}): void {
  const { workspaceId, modelId, ...rest } = args
  void esClient
    .index({
      index: 'ibrahim-metrics',
      op_type: 'create',
      document: {
        '@timestamp': new Date().toISOString(),
        workspaceId,
        kind: 'model.workflow_call',
        resourceType: 'model',
        resourceId: modelId,
        ...rest,
      },
    })
    .catch(() => {})
}

/**
 * Prediction metrics live in the event store; aggregate on read (§16.2). Lives in
 * the service rather than the route because the assistant's `getModelStats` tool
 * reads it too, and both must see exactly the same numbers.
 *
 * Three document kinds count as use of a model, because there are three ways to
 * call one: `/models/:id/predict` writes `model.predict` against the model's own id, and
 * an assistant turn (PLAN_9) writes `assistant.message` against its *session* id
 * with the model in a `modelId` field, and a workflow `model` task writes
 * `model.workflow_call` against the model's own id. Reading only the first reports a model the
 * assistant is answering every question with as completely unused — the assistant's
 * metric writer already shapes `status` and `durationMs` for this aggregation.
 */
export async function modelStats(workspaceId: string, modelId: string): Promise<ModelStats> {
  try {
    const res = await esClient.search({
      index: 'ibrahim-metrics*',
      size: 0,
      track_total_hits: true,
      query: {
        bool: {
          filter: [
            exactFilter('workspaceId', workspaceId),
            { range: { '@timestamp': { gte: 'now-24h' } } },
            {
              bool: {
                minimum_should_match: 1,
                should: [
                  {
                    bool: {
                      filter: [exactFilter('kind', 'model.predict'), exactFilter('resourceId', modelId)],
                    },
                  },
                  {
                    bool: {
                      filter: [exactFilter('kind', 'assistant.message'), exactFilter('modelId', modelId)],
                    },
                  },
                  {
                    bool: {
                      filter: [exactFilter('kind', 'model.workflow_call'), exactFilter('resourceId', modelId)],
                    },
                  },
                ],
              },
            },
          ],
        },
      },
      aggregations: {
        p95: { percentiles: { field: 'durationMs', percents: [95] } },
        errors: { filter: { range: { status: { gte: 400 } } } },
        byKind: { terms: { field: 'kind', size: 5 } },
      },
    })
    const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
    const aggs = res.aggregations as
      | {
          p95?: { values?: Record<string, number | null> }
          errors?: { doc_count?: number }
          byKind?: { buckets?: Array<{ key: string; doc_count: number }> }
        }
      | undefined
    const errorCount = aggs?.errors?.doc_count ?? 0
    const kindCount = (kind: string): number =>
      aggs?.byKind?.buckets?.find((bucket) => bucket.key === kind)?.doc_count ?? 0
    return {
      predictions24h: total,
      p95LatencyMs: Math.round(aggs?.p95?.values?.['95.0'] ?? 0),
      errorRate: total > 0 ? Math.round((errorCount / total) * 1000) / 1000 : 0,
      predictRequests24h: kindCount('model.predict'),
      assistantTurns24h: kindCount('assistant.message'),
      workflowCalls24h: kindCount('model.workflow_call'),
    }
  } catch {
    // §21/NFR 7.3: event store down degrades stats, never the API
    return {
      predictions24h: 0,
      p95LatencyMs: 0,
      errorRate: 0,
      predictRequests24h: 0,
      assistantTurns24h: 0,
      workflowCalls24h: 0,
    }
  }
}

// ---- source handling (§16.2) ------------------------------------------------------

/** §16.2 status rules: provider kind is servable now; upload/path queue for phase-5 serving. */
export function statusForSource(source: ModelSource): 'ready' | 'deploying' {
  return source.kind === 'provider' ? 'ready' : 'deploying'
}

/**
 * apiKey never lands in the row: it moves to the vault and the stored source
 * carries only `credRef`. Returns the storable source and the secret to vault.
 */
export async function prepareSource(
  input: ModelSourceInput,
  existing?: ModelSource,
): Promise<{ source: ModelSource; apiKey: string | null }> {
  if (input.kind === 'provider') {
    const { apiKey, ...rest } = input
    // fail at write time, not at the first prediction: openai_compatible/azure
    // have no platform default, so the model must carry its own endpoint, and a
    // link-local endpoint (cloud metadata) is refused outright
    await assertModelEndpoint(resolveBaseUrl(input.provider, input.baseUrl))
    const keepRef = !apiKey && existing?.kind === 'provider' ? existing.credRef : undefined
    return { source: { ...rest, credRef: apiKey ? VAULT_CRED_KEY : keepRef }, apiKey: apiKey ?? null }
  }
  return { source: { ...input }, apiKey: null }
}

// ---- provider connectivity probe (§16.2) -------------------------------------------

export interface ProviderProbeResult {
  provider: ProviderKind
  /** endpoint actually contacted, after the model override / platform default */
  baseUrl: string
  /** ok = reachable and credentialed · unsupported = endpoint cannot be probed without a prediction */
  status: 'ok' | 'error' | 'unsupported'
  latencyMs: number
  models: string[]
  /** only set when the caller passed a modelId and the endpoint could enumerate */
  modelIdFound?: boolean
  error?: { code: string; message: string }
}

/**
 * Lists the endpoint's models — a credential + reachability check that costs no
 * tokens and runs no inference. Provider-side failures come back in the result
 * so the UI can show them inline; only a malformed request (no baseUrl) throws.
 */
export async function probeProvider(input: {
  provider: ProviderKind
  baseUrl?: string | null
  apiKey?: string | null
  modelId?: string | null
  timeoutMs: number
}): Promise<ProviderProbeResult> {
  const meta = providerMeta(input.provider)
  const baseUrl = resolveBaseUrl(input.provider, input.baseUrl)
  const base: ProviderProbeResult = { provider: input.provider, baseUrl, status: 'ok', latencyMs: 0, models: [] }

  const driver = predictionDrivers[input.provider]
  if (!driver.listModels) {
    return {
      ...base,
      status: 'unsupported',
      error: {
        code: 'listing_unsupported',
        message: `${meta.label} cannot enumerate models — verify it by running a prediction`,
      },
    }
  }
  if (meta.auth === 'required' && !input.apiKey) {
    return { ...base, status: 'error', error: { code: 'missing_credentials', message: `${meta.label} needs an API key` } }
  }

  const ctx: ProbeContext = { baseUrl, apiKey: input.apiKey ?? null, timeoutMs: input.timeoutMs }
  const started = Date.now()
  try {
    const models = await driver.listModels(ctx)
    const wanted = input.modelId?.trim()
    return {
      ...base,
      latencyMs: Date.now() - started,
      models: models.slice(0, 500),
      ...(wanted ? { modelIdFound: models.includes(wanted) } : {}),
    }
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'provider_error'
    return {
      ...base,
      status: 'error',
      latencyMs: Date.now() - started,
      error: { code, message: (err as Error).message },
    }
  }
}

// ---- input validation (§16.2) -----------------------------------------------------

const BASE64_RE = /^[A-Za-z0-9+/\r\n]+={0,2}$/

const invalid = (name: string, expected: string) =>
  errors.badRequest('validation_error', `Field "${name}" must be ${expected}`, { field: name })

/**
 * Validate a request body against the model's declared `inputs` SchemaField[]:
 * reject unknown fields, enforce required, type-check per FieldType (§16.2).
 * `coerce` is set for multipart bodies, where every non-file value arrives as a
 * string; binary fields normalize to base64 strings either way.
 */
export function validateInputs(
  fields: SchemaField[],
  raw: Record<string, unknown>,
  opts: { coerce?: boolean } = {},
): Record<string, unknown> {
  const declared = new Map(fields.map((f) => [f.name, f]))
  const unknown = Object.keys(raw).filter((k) => !declared.has(k))
  if (unknown.length > 0) {
    throw errors.badRequest('validation_error', `Unknown input field(s): ${unknown.join(', ')}`, { fields: unknown })
  }

  const out: Record<string, unknown> = {}
  for (const field of fields) {
    const value = raw[field.name]
    if (value === undefined || value === null || value === '') {
      if (field.required) {
        throw errors.badRequest('validation_error', `Required field "${field.name}" is missing`, { field: field.name })
      }
      continue
    }
    out[field.name] = checkField(field, value, opts.coerce ?? false)
  }
  return out
}

function checkField(field: SchemaField, value: unknown, coerce: boolean): unknown {
  if (BINARY_TYPES.has(field.type)) {
    if (Buffer.isBuffer(value)) return value.toString('base64')
    if (typeof value === 'string' && BASE64_RE.test(value.replace(/\s/g, ''))) return value
    throw invalid(field.name, `${field.type} content as base64 or a multipart file`)
  }
  switch (field.type) {
    case 'string':
      if (typeof value !== 'string') throw invalid(field.name, 'a string')
      return value
    case 'number': {
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (coerce && typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) return Number(value)
      throw invalid(field.name, 'a number')
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value
      if (coerce && (value === 'true' || value === 'false')) return value === 'true'
      throw invalid(field.name, 'a boolean')
    }
    case 'json': {
      if (coerce && typeof value === 'string') {
        try {
          return JSON.parse(value)
        } catch {
          throw invalid(field.name, 'valid JSON')
        }
      }
      if (typeof value === 'object') return value
      throw invalid(field.name, 'a JSON object or array')
    }
    default:
      return value
  }
}

// ---- serialization ---------------------------------------------------------------

/** Source for output: credential material stays in the vault — presence flag only. */
export function serializeSource(source: ModelSource): Record<string, unknown> {
  if (source.kind === 'provider') {
    const { credRef, ...rest } = source
    // resolvedBaseUrl is what the driver will actually call — the UI shows it so
    // a self-hosted endpoint is visible without opening the edit form
    let resolvedBaseUrl: string | undefined
    try {
      resolvedBaseUrl = resolveBaseUrl(source.provider, source.baseUrl)
    } catch {
      resolvedBaseUrl = undefined
    }
    return { ...rest, resolvedBaseUrl, apiKey: credRef ? { set: true } : undefined }
  }
  return { ...source }
}

export const serializeModel = (row: ModelRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  slug: row.slug,
  name: row.name,
  description: row.description,
  task: row.task,
  version: row.version,
  source: serializeSource(row.source as ModelSource),
  inputs: row.inputs,
  outputs: row.outputs,
  registry: row.registry ?? null,
  apiEnabled: row.apiEnabled,
  status: row.status,
  rateLimitRps: row.rateLimitRps,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})
