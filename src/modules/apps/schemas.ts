import { z } from 'zod'
import { IDENTIFIER_RE } from './ddl.js'

/** Plan 14 request schemas (§18). */

const RESERVED_SCHEMAS = new Set([
  'public',
  'pg_catalog',
  'information_schema',
  'pg_toast',
  'mysql',
  'performance_schema',
  'sys',
])

export const schemaNameSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(IDENTIFIER_RE, 'schema name must be a SQL identifier (letters, digits, underscore)')
  .refine((s) => !RESERVED_SCHEMAS.has(s.toLowerCase()), 'schema name is reserved')

export const dialectSchema = z.enum(['postgresql', 'mysql'])

export const catalogDdlQuerySchema = z.object({
  dialect: dialectSchema.default('postgresql'),
  /** preview uses this schema name; defaults to the appId */
  schema: z
    .string()
    .max(63)
    .regex(IDENTIFIER_RE)
    .optional(),
})

export const installSchema = z.object({
  appId: z.string().min(1),
  dataSourceId: z.string().uuid(),
  schemaName: schemaNameSchema,
})

export const uninstallSchema = z.object({
  dropSchema: z.boolean().default(false),
})

export const installsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
  status: z.enum(['installing', 'installed', 'failed', 'removed']).optional(),
})

export type Dialect = z.infer<typeof dialectSchema>
