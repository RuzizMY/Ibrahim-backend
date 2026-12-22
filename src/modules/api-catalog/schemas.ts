import { z } from 'zod'

/** PLAN_4 P1 — API catalog request shapes. */

export const specFormatSchema = z.enum(['openapi', 'asyncapi', 'graphql', 'protobuf', 'typespec'])
export const apiKindSchema = z.enum(['rest', 'graphql', 'async', 'grpc'])

/**
 * Where a spec revision came from. `upload` carries the body inline; `url` and
 * `git` are re-fetchable, which is what makes `/resync` possible. No credential
 * ever lands here — private sources are a later phase.
 */
export const specSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('upload'),
    filename: z.string().max(400).optional(),
    content: z.string().min(1).max(20 * 1024 * 1024),
  }),
  z.object({
    kind: z.literal('url'),
    url: z.string().url().max(2_000),
  }),
  z.object({
    kind: z.literal('git'),
    provider: z.enum(['github', 'gitlab']),
    /** "owner/name" */
    repo: z.string().min(3).max(400),
    /** path to the spec file inside the repo */
    path: z.string().min(1).max(1_000),
    ref: z.string().min(1).max(200).default('main'),
  }),
])
export type SpecSource = z.infer<typeof specSourceSchema>

export const createApiSchema = z.object({
  name: z.string().min(1).max(200),
  slug: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug must be lowercase alphanumeric with dashes')
    .optional(),
  description: z.string().max(4_000).optional(),
  kind: apiKindSchema.default('rest'),
  observeServiceId: z.string().uuid().nullable().optional(),
  tags: z.array(z.string().min(1).max(100)).max(50).default([]),
})

/**
 * PLAN_4 §20 overlay tuning. Empty/omitted lists fall back to the defaults in
 * `metrics.ts` — set these only when the service's instrumentation uses label
 * names outside the common conventions.
 */
const labelList = z.array(z.string().min(1).max(100)).max(8)
export const metricsBindingSchema = z.object({
  pathLabels: labelList.optional(),
  methodLabels: labelList.optional(),
  statusLabels: labelList.optional(),
})

export const patchApiSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(4_000).nullable().optional(),
  kind: apiKindSchema.optional(),
  observeServiceId: z.string().uuid().nullable().optional(),
  tags: z.array(z.string().min(1).max(100)).max(50).optional(),
  metricsBinding: metricsBindingSchema.optional(),
})

/** Overlay reads share the observe module's range vocabulary. */
export const overlayQuerySchema = z.object({
  range: z.enum(['15m', '1h', '6h', '24h', '7d']).default('24h'),
  /** spec version id, or "current" (default) — API-level overlay only */
  version: z.string().max(100).optional(),
})

export const importSpecSchema = z.object({
  /** import into an existing API; omitted → resolved/created by slug */
  apiId: z.string().uuid().optional(),
  /** overrides the title from the document when creating the API */
  name: z.string().min(1).max(200).optional(),
  slug: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug must be lowercase alphanumeric with dashes')
    .optional(),
  /** skip format detection (useful for extensionless or ambiguous bodies) */
  format: specFormatSchema.optional(),
  source: specSourceSchema,
  /** promote the imported revision to the API's current version */
  setCurrent: z.boolean().default(true),
})

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
})

export const versionRefSchema = z.object({
  /** a spec version id, or "current" (the default) */
  version: z.string().max(100).optional(),
})
