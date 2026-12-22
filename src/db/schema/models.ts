import { boolean, index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §16.2 models registry tables (plan 12)

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

/** provider models are servable now → ready; upload/path wait for phase-5 serving → deploying. */
export const modelStatusEnum = dbSchema.enum('model_status', ['deploying', 'ready', 'error'])

/** Registered models (§16.2). source/inputs/outputs shapes validated by zod at the route layer. */
export const models = dbSchema.table(
  'models',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    task: text('task'),
    version: text('version').notNull().default('1'),
    source: jsonb('source').notNull(),
    inputs: jsonb('inputs').notNull().default([]),
    outputs: jsonb('outputs').notNull().default([]),
    /** PLAN_8 P5 registry metadata: stage, framework/runtime, git, lineage, metrics, governance. */
    registry: jsonb('registry'),
    apiEnabled: boolean('api_enabled').notNull().default(false),
    status: modelStatusEnum('status').notNull().default('deploying'),
    rateLimitRps: integer('rate_limit_rps').notNull().default(100),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('models_ws_slug_idx').on(t.workspaceId, t.slug),
    index('models_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

/** Version history (§16.1 POST /models/:id/versions); the model row points at the current one. */
export const modelVersions = dbSchema.table(
  'model_versions',
  {
    id: id(),
    modelId: uuid('model_id').notNull(),
    version: text('version').notNull(),
    source: jsonb('source').notNull(),
    /** Registry metadata as of this version — metrics and lineage are version facts. */
    registry: jsonb('registry'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('model_versions_model_version_idx').on(t.modelId, t.version),
    index('model_versions_model_created_idx').on(t.modelId, t.createdAt),
  ],
)
