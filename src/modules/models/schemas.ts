import { z } from 'zod'

/** §16 models registry — source union + input/output schema fields. */

export const providerKindSchema = z.enum([
  'openai',
  'anthropic',
  'hf',
  'replicate',
  'bedrock',
  'vertex',
  // self-hosted / OpenAI-compatible fleet — every one of these takes an optional
  // per-model `baseUrl`; `ollama` and `openai_compatible` are the BYO-endpoint kinds
  'ollama',
  'openai_compatible',
  'gemini',
  'groq',
  'together',
  'openrouter',
  'deepseek',
  'mistral',
  'xai',
  'cohere',
  'azure_openai',
])
export type ProviderKind = z.infer<typeof providerKindSchema>

/** FieldType (§16.2): scalars plus binary kinds accepted as base64 or multipart. */
export const fieldTypeSchema = z.enum(['string', 'number', 'boolean', 'json', 'image', 'audio', 'video', 'file'])
export type FieldType = z.infer<typeof fieldTypeSchema>

export const BINARY_TYPES: ReadonlySet<FieldType> = new Set(['image', 'audio', 'video', 'file'])

export const schemaFieldSchema = z.object({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'field name must be an identifier'),
  type: fieldTypeSchema.default('string'),
  required: z.boolean().default(false),
  description: z.string().max(2_000).optional(),
})
export type SchemaField = z.infer<typeof schemaFieldSchema>

const fieldsSchema = z
  .array(schemaFieldSchema)
  .max(100)
  .refine((fields) => new Set(fields.map((f) => f.name)).size === fields.length, {
    message: 'duplicate field name',
  })

/** http(s) endpoint for a self-hosted or OpenAI-compatible provider; trailing slash trimmed. */
export const baseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(1_000)
  .transform((v) => v.replace(/\/+$/, ''))
  .refine((v) => /^https?:\/\/[^\s]+$/i.test(v), 'baseUrl must be an http(s) URL')

/**
 * provider: raw `apiKey` is moved to the vault on write — the stored source
 * jsonb only ever carries `credRef` (§16.2, mirrors endpoint jwt secretRef).
 * `baseUrl` overrides the provider default (ollama / vLLM / LM Studio / Azure
 * resource / any OpenAI-compatible gateway).
 */
export const modelSourceInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('provider'),
    provider: providerKindSchema,
    modelId: z.string().min(1).max(500),
    apiKey: z.string().min(1).max(10_000).optional(),
    baseUrl: baseUrlSchema.optional(),
  }),
  z.object({
    kind: z.literal('upload'),
    uploadRef: z.string().regex(/^model-uploads\//, 'uploadRef must come from POST /models/uploads'),
  }),
  z.object({ kind: z.literal('path'), path: z.string().min(1).max(2_000) }),
])
export type ModelSourceInput = z.infer<typeof modelSourceInputSchema>

/** Stored shape: `apiKey` replaced by `credRef` (vault key). */
export type ModelSource =
  | { kind: 'provider'; provider: ProviderKind; modelId: string; credRef?: string; baseUrl?: string }
  | { kind: 'upload'; uploadRef: string }
  | { kind: 'path'; path: string }

/** §16.2 provider connectivity probe / model listing (no prediction, no billing). */
export const providerTestSchema = z.object({
  provider: providerKindSchema,
  baseUrl: baseUrlSchema.optional(),
  apiKey: z.string().min(1).max(10_000).optional(),
  modelId: z.string().max(500).optional(),
})
export type ProviderTestInput = z.infer<typeof providerTestSchema>

// ---- registry metadata (PLAN_8 P5) ------------------------------------------------

export const modelStageSchema = z.enum(['development', 'validation', 'staging', 'production', 'archived'])
export type ModelStage = z.infer<typeof modelStageSchema>

export const modelFrameworkSchema = z.enum([
  'onnx',
  'pytorch',
  'tensorflow',
  'sklearn',
  'xgboost',
  'lightgbm',
  'custom_python',
  'hosted_provider',
])

const shortText = z.string().trim().max(500)

/**
 * Registry metadata that hangs off a model version: what it is, where its code
 * came from, what produced it, how it scored, and who may ship it. Lineage ids
 * are stored as free-form strings — the dataset/experiment/training tables land
 * in later PLAN_8 phases, and a reference must not block registration now.
 */
export const modelRegistrySchema = z.object({
  stage: modelStageSchema.optional(),
  framework: modelFrameworkSchema.optional(),
  runtime: shortText.optional(),
  containerImage: shortText.optional(),
  dependencies: z.array(z.string().trim().max(500)).max(500).optional(),
  git: z
    .object({
      connectionId: shortText.optional(),
      repo: shortText.optional(),
      ref: shortText.optional(),
      commitSha: shortText.optional(),
      path: shortText.optional(),
    })
    .optional(),
  lineage: z
    .object({
      datasetVersionId: shortText.optional(),
      featureSetId: shortText.optional(),
      experimentRunId: shortText.optional(),
      trainingJobId: shortText.optional(),
      workflowRunId: shortText.optional(),
    })
    .optional(),
  /** evaluation results: accuracy/f1/auc or any custom key */
  metrics: z.record(z.union([z.number(), z.string().max(200)])).optional(),
  governance: z
    .object({
      owner: shortText.optional(),
      approvalRequired: z.boolean().optional(),
      riskLevel: z.enum(['low', 'medium', 'high']).optional(),
      securityStatus: z.enum(['not_scanned', 'passed', 'warning', 'failed']).optional(),
      deploymentPolicy: z.enum(['manual_approval', 'allow_staging', 'allow_production']).optional(),
    })
    .optional(),
})
export type ModelRegistryMetadata = z.infer<typeof modelRegistrySchema>

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,98}[a-z0-9]$|^[a-z0-9]$/

export const createModelSchema = z.object({
  slug: z.string().regex(SLUG_RE, 'slug must be lowercase alphanumeric with dashes').optional(),
  name: z.string().min(1).max(200),
  description: z.string().max(5_000).optional(),
  task: z.string().max(200).optional(),
  version: z.string().min(1).max(100).default('1'),
  source: modelSourceInputSchema,
  inputs: fieldsSchema.default([]),
  outputs: fieldsSchema.default([]),
  rateLimitRps: z.coerce.number().int().min(1).max(10_000).default(100),
  registry: modelRegistrySchema.optional(),
})
export type CreateModelInput = z.infer<typeof createModelSchema>

export const patchModelSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(5_000).nullable().optional(),
  task: z.string().max(200).nullable().optional(),
  source: modelSourceInputSchema.optional(),
  inputs: fieldsSchema.optional(),
  outputs: fieldsSchema.optional(),
  rateLimitRps: z.coerce.number().int().min(1).max(10_000).optional(),
  /** null clears the metadata; a partial object replaces it wholesale (no deep merge). */
  registry: modelRegistrySchema.nullable().optional(),
})
export type PatchModelInput = z.infer<typeof patchModelSchema>

export const createVersionSchema = z.object({
  version: z.string().min(1).max(100),
  source: modelSourceInputSchema,
  /** omitted → the version inherits the model's current registry metadata */
  registry: modelRegistrySchema.optional(),
})
export type CreateVersionInput = z.infer<typeof createVersionSchema>
