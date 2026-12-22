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
  // Wave 1 (`AI_ASSISTANT_TOOLS.md` §10.1) — one Fleet Agent host, from /infrastructure
  'node',
  // Wave 5 — one Cloudflare zone, from /cloudflare/[zoneId]
  'cloudflare_zone',
  // PLAN_10 Phase 4 — the support case drawer + triage/investigation endpoints
  'support_case',
  // the /cloud Cost tab's "Explain this" — one connected provider account
  'cloud_account',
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
  /**
   * Tool-output clamps. `null` hands the setting back to the deployment's env
   * value, which is the only way to spell "stop overriding this" — an omitted key
   * means "leave it as it is", the PATCH semantics every other field here uses.
   *
   * The bounds are absolute rather than relative to the env value: an operator
   * lowering `ASSISTANT_MAX_TOOL_OUTPUT_BYTES` next month must not silently
   * invalidate a number a workspace already stored and can still see.
   */
  toolStringLimit: z.coerce.number().int().min(100).max(20_000).nullable().optional(),
  maxToolResultRows: z.coerce.number().int().min(1).max(1_000).nullable().optional(),
  maxToolOutputBytes: z.coerce.number().int().min(1_000).max(200_000).nullable().optional(),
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
export const contextSourceKindSchema = z.enum(['filesystem', 's3', 'r2', 'minio'])
export const contextMemoryTierSchema = z.enum(['working', 'episodic', 'semantic', 'procedural'])

const filesystemSourceConfigSchema = z.object({
  root: z.string().min(1).max(2000),
})

const objectSourceConfigSchema = z.object({
  bucket: z.string().min(3).max(63).regex(/^[a-zA-Z0-9._-]+$/, 'invalid bucket name'),
  prefix: z.string().max(1000).default(''),
})

const sourceConfigFor = (kind: z.infer<typeof contextSourceKindSchema>) =>
  kind === 'filesystem' ? filesystemSourceConfigSchema : objectSourceConfigSchema

const contextSourceBodySchema = z.object({
  name: z.string().min(1).max(120),
  kind: contextSourceKindSchema.default('filesystem'),
  source: contextSourceSchema.default('repo'),
  memoryTier: contextMemoryTierSchema.default('semantic'),
  enabled: z.boolean().default(true),
  visibility: z.enum(['internal', 'portal']).default('internal'),
  pinned: z.boolean().default(false),
  priority: z.coerce.number().int().min(-100).max(100).default(0),
  staleAfterDays: z.coerce.number().int().min(1).max(3650).nullable().default(null),
  reindexEveryHours: z.coerce.number().int().min(1).max(8760).nullable().default(null),
  config: z.record(z.unknown()).default({}),
})

export const createContextSourceSchema = contextSourceBodySchema
  .superRefine((value, ctx) => {
    const parsed = sourceConfigFor(value.kind).safeParse(value.config)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) ctx.addIssue({ ...issue, path: ['config', ...issue.path] })
      return
    }
    value.config = parsed.data
  })

export const patchContextSourceSchema = contextSourceBodySchema.partial().superRefine((value, ctx) => {
  if (Object.keys(value).length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'empty patch' })
    return
  }
  if (value.kind && value.config) {
    const parsed = sourceConfigFor(value.kind).safeParse(value.config)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) ctx.addIssue({ ...issue, path: ['config', ...issue.path] })
    } else {
      value.config = parsed.data
    }
  }
})

export type CreateContextSourceInput = z.infer<typeof createContextSourceSchema>
export type PatchContextSourceInput = z.infer<typeof patchContextSourceSchema>

/**
 * A hand-written document. `source` is limited to the kinds a human authors —
 * `repo` and `api` belong to the indexer, and letting the API write them would
 * make the next index run delete them as "no longer on disk".
 */
export const createDocumentSchema = z.object({
  title: z.string().min(1).max(200),
  content: z.string().min(1).max(400_000),
  source: z.enum(['runbook', 'incident', 'schema', 'user_note']).default('user_note'),
  memoryTier: contextMemoryTierSchema.optional(),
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

// ---- procedural skills ---------------------------------------------------------------

export const assistantSkillStatusSchema = z.enum(['draft', 'published', 'archived'])

const skillStepSchema = z.object({
  title: z.string().min(1).max(160),
  detail: z.string().max(2_000).default(''),
})

export const createSkillSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2_000).default(''),
  trigger: z.string().max(2_000).default(''),
  steps: z.array(skillStepSchema).min(1).max(20),
  tools: z.array(z.string().min(1).max(120)).max(20).default([]),
  tags: z.array(z.string().min(1).max(60)).max(20).default([]),
  sourceRefs: z.array(z.string().min(1).max(300)).max(20).default([]),
  confidence: z.coerce.number().int().min(0).max(100).default(50),
  createdFrom: z.record(z.unknown()).nullable().optional(),
})

export const patchSkillSchema = createSkillSchema.partial().extend({
  status: assistantSkillStatusSchema.optional(),
}).refine((value) => Object.keys(value).length > 0, { message: 'empty patch' })

export const skillListQuerySchema = z.object({
  status: assistantSkillStatusSchema.optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

export const skillFeedbackSchema = z.object({
  outcome: z.enum(['success', 'failure']),
})

export type CreateSkillInput = z.infer<typeof createSkillSchema>
export type PatchSkillInput = z.infer<typeof patchSkillSchema>
