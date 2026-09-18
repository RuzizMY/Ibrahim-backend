import { z } from 'zod'
import { MAX_KEY_LEN_ACCEPTED, POSITION_RE } from '../../lib/fracindex.js'
import { DEFAULT_LIMIT, MAX_LIMIT } from '../../lib/pagination.js'

/** plan 18 — pages/blocks request schemas. */

/**
 * BlockNote's own block id. Deliberately not `uuid`: BlockNote generates these
 * with its own generator and the format is not a contract across versions.
 */
export const blockIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'block id must be [A-Za-z0-9_-]{1,64}')

export const positionSchema = z.string().min(1).max(MAX_KEY_LEN_ACCEPTED).regex(POSITION_RE, 'invalid position key')

export const pageIconSchema = z.union([
  z.object({ kind: z.literal('emoji'), value: z.string().min(1).max(16) }),
  z.object({ kind: z.literal('image'), attachmentId: z.string().uuid(), url: z.string().max(2048) }),
])

export const pageCoverSchema = z.object({
  attachmentId: z.string().uuid(),
  url: z.string().max(2048),
  offsetY: z.number().min(0).max(100).default(50),
})

export const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
  parentId: z.string().uuid().optional(),
  /** 'root' restricts to top-level pages — parentId cannot express "is null" as a query param */
  scope: z.enum(['all', 'root']).default('all'),
  archived: z.coerce.boolean().default(false),
})

export const treeQuerySchema = z.object({
  rootId: z.string().uuid().optional(),
  depth: z.coerce.number().int().min(1).max(50).default(50),
  archived: z.coerce.boolean().default(false),
})

export const createPageSchema = z.object({
  title: z.string().max(2000).optional(),
  icon: pageIconSchema.nullish(),
  cover: pageCoverSchema.nullish(),
  parentId: z.string().uuid().nullish(),
  beforeId: z.string().uuid().optional(),
  afterId: z.string().uuid().optional(),
})

export const patchPageSchema = z
  .object({
    title: z.string().max(2000).optional(),
    icon: pageIconSchema.nullish(),
    cover: pageCoverSchema.nullish(),
    properties: z.record(z.unknown()).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'empty patch' })

export const movePageSchema = z.object({
  parentId: z.string().uuid().nullable(),
  beforeId: z.string().uuid().optional(),
  afterId: z.string().uuid().optional(),
})

export const duplicatePageSchema = z.object({
  parentId: z.string().uuid().nullish(),
  includeChildren: z.boolean().default(false),
})

/** A full block row as the client persists it. `children` is never accepted. */
export const blockUpsertSchema = z.object({
  id: blockIdSchema,
  parentId: blockIdSchema.nullable(),
  type: z.string().min(1).max(64),
  props: z.record(z.unknown()).default({}),
  /** BlockNote inline content: an array, or a table-content object */
  content: z.unknown().default([]),
  position: positionSchema,
})

export const blockMoveSchema = z.object({
  id: blockIdSchema,
  parentId: blockIdSchema.nullable(),
  position: positionSchema,
})

export const blockBatchSchema = z.object({
  /** page.version the client diffed against; null skips the stale check (first write) */
  baseVersion: z.number().int().min(0).nullable().default(null),
  /** overrides the stale check — set only after the client re-diffed against fresh rows */
  force: z.boolean().default(false),
  /** echo-suppression id so the sender ignores its own SSE frames */
  clientId: z.string().min(1).max(64),
  ops: z.object({
    upserts: z.array(blockUpsertSchema).max(2000).default([]),
    moves: z.array(blockMoveSchema).max(2000).default([]),
    deletes: z.array(blockIdSchema).max(2000).default([]),
  }),
})

export const createVersionSchema = z.object({ label: z.string().max(200).optional() })

export const versionListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

export const searchQuerySchema = z.object({
  q: z.string().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  parentId: z.string().uuid().optional(),
  includeArchived: z.coerce.boolean().default(false),
})

export const attachmentQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

export const downloadQuerySchema = z.object({
  t: z.string().optional(),
  disposition: z.enum(['inline', 'attachment']).optional(),
})

export const presenceSchema = z.object({ name: z.string().max(200).optional() })

export const templateIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/, 'template id must be [a-z0-9-]{1,64}')

export const templateListQuerySchema = z.object({
  q: z.string().max(200).optional(),
  category: z.string().max(64).optional(),
})

export const instantiateTemplateSchema = z.object({
  parentId: z.string().uuid().nullish(),
  title: z.string().max(2000).optional(),
  variables: z.record(z.string().max(200)).default({}),
  /** workspace templates: pin an older version; defaults to the latest */
  version: z.number().int().min(1).optional(),
})

export const templatePreviewQuerySchema = z.object({
  version: z.coerce.number().int().min(1).optional(),
})

export type BlockUpsert = z.infer<typeof blockUpsertSchema>
export type BlockMove = z.infer<typeof blockMoveSchema>
export type BlockBatch = z.infer<typeof blockBatchSchema>
export type PageIcon = z.infer<typeof pageIconSchema>
export type PageCover = z.infer<typeof pageCoverSchema>
