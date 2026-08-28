import { z } from 'zod'

/** PLAN_9 N1 — assistant request shapes. Modes are PLAN_9 §5, scope kinds are §N7. */

export const assistantModeSchema = z.enum([
  'ops',
  'logs',
  'metrics',
  'traces',
  'datasource',
  'model_registry',
  'incident',
  'analysis',
  'workflow_builder',
  'dashboard_builder',
])
export type AssistantMode = z.infer<typeof assistantModeSchema>

/**
 * What the session is about. Stored from N1 so a session opened from a page keeps
 * its subject; the retrieval recipes and default tool subsets that read it land in N7.
 */
export const assistantScopeKindSchema = z.enum([
  'global',
  'application',
  'cluster',
  'alert',
  'service',
  'page',
  'model',
  'datasource',
  'trace',
  'log',
  'workflow',
  // PLAN_10 Phase 4 — the support case drawer + triage/investigation endpoints
  'support_case',
])
export type AssistantScopeKind = z.infer<typeof assistantScopeKindSchema>

export const assistantScopeSchema = z.object({
  kind: assistantScopeKindSchema,
  id: z.string().max(200).optional(),
  label: z.string().max(200).optional(),
})
export type AssistantScope = z.infer<typeof assistantScopeSchema>

export const createSessionSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  mode: assistantModeSchema.default('ops'),
  scope: assistantScopeSchema.optional(),
  /** omitted → `assistant_settings.defaultModelId` */
  modelId: z.string().uuid().optional(),
})
export type CreateSessionInput = z.infer<typeof createSessionSchema>

export const patchSessionSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  mode: assistantModeSchema.optional(),
  modelId: z.string().uuid().optional(),
  /**
   * N7: re-pointing a drawer at another subject of the same kind. The kind is part
   * of the object, so a session cannot be quietly converted into a different sort
   * of conversation with a different tool set — that is a new session.
   */
  scope: assistantScopeSchema.optional(),
})

export const createMessageSchema = z.object({
  content: z.string().min(1).max(32_000),
})

const modelRef = z.string().uuid().nullable().optional()

export const putSettingsSchema = z.object({
  defaultModelId: modelRef,
  fallbackModelId: modelRef,
  embeddingModelId: modelRef,
  allowCloudModels: z.boolean().optional(),
  maxToolCallsPerTurn: z.coerce.number().int().min(0).max(50).optional(),
  maxContextChunks: z.coerce.number().int().min(0).max(100).optional(),
  enabled: z.boolean().optional(),
  /** N5 retention: 0 keeps conversations forever, which is the default */
  retentionDays: z.coerce.number().int().min(0).max(3_650).optional(),
})
export type PutSettingsInput = z.infer<typeof putSettingsSchema>

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

/**
 * N7 — a contextual drawer asks "is there already a conversation about *this*?"
 * before it starts one, so reopening the panel on an alert continues the thread
 * instead of stacking a new empty session behind it every time.
 */
export const sessionListQuerySchema = listQuerySchema.extend({
  scopeKind: assistantScopeKindSchema.optional(),
  scopeId: z.string().max(200).optional(),
})

/** `GET /assistant/tools?scope=alert` — the subset that scope would actually offer. */
export const toolsQuerySchema = z.object({
  scope: assistantScopeKindSchema.optional(),
})

// ---- N4 context / RAG -----------------------------------------------------------

export const contextSourceSchema = z.enum(['repo', 'runbook', 'incident', 'schema', 'api', 'user_note'])

/**
 * A hand-written document. `source` is limited to the kinds a human authors —
 * `repo` and `api` belong to the indexer, and letting the API write them would
 * make the next index run delete them as "no longer on disk".
 */
export const createDocumentSchema = z.object({
  title: z.string().min(1).max(200),
  content: z.string().min(1).max(400_000),
  source: z.enum(['runbook', 'incident', 'schema', 'user_note']).default('user_note'),
  /**
   * PLAN_10 Phase 7 — who may read this article. `internal` (the default, and what
   * every already-indexed document is) keeps it to the assistant and to staff;
   * `portal` additionally exposes it to signed-in customers on the support portal.
   * Defaulting to internal is the whole safety property: publishing to customers
   * has to be an explicit act at write time.
   */
  visibility: z.enum(['internal', 'portal']).default('internal'),
})

/** The only field of an indexed document that can be changed without re-indexing. */
export const patchDocumentVisibilitySchema = z.object({
  visibility: z.enum(['internal', 'portal']),
})
export type CreateDocumentInput = z.infer<typeof createDocumentSchema>

export const contextListQuerySchema = z.object({
  source: contextSourceSchema.optional(),
  /** substring match on title or path — browsing aid, not retrieval */
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

// ---- N6 action requests ---------------------------------------------------------

export const actionRequestQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'failed']).optional(),
  sessionId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

export const rejectActionSchema = z.object({
  reason: z.string().max(1_000).optional(),
})

/** PLAN_9 N5 — the ranges the stats aggregation buckets sensibly. */
export const statsQuerySchema = z.object({
  range: z.enum(['1h', '6h', '24h', '7d', '30d']).default('24h'),
})

export const contextSearchSchema = z.object({
  query: z.string().min(1).max(2_000),
  limit: z.coerce.number().int().min(1).max(50).optional(),
})
