import { index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §15.3 API builder tables (plan 11)

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

export const endpointEnvironmentEnum = dbSchema.enum('endpoint_environment', ['production', 'staging'])
export const endpointStatusEnum = dbSchema.enum('endpoint_status', ['not-deployed', 'deploying', 'deployed'])

/** Postman-like collections; folders/requests live as one jsonb tree (§15.1). */
export const apiCollections = dbSchema.table(
  'api_collections',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** set when this collection was seeded by an app install (plan 14) — removed on uninstall */
    appInstallId: uuid('app_install_id'),
    name: text('name').notNull(),
    items: jsonb('items').notNull().default([]),
    // collection-scoped variables; secret values live in the vault, jsonb keeps metadata only
    variables: jsonb('variables').notNull().default([]),
    // share state: { members: [{ userId, access }], linkToken: string|null }
    share: jsonb('share'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('api_collections_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

/** Postman-style shared environments; `values` is EnvVariable[] — secret values live in the vault (§15.4). */
export const apiEnvironments = dbSchema.table(
  'api_environments',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    values: jsonb('values').notNull().default([]),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('api_environments_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

/** Mock servers — canned-response route groups served at `/m/<slug>` (§15.5). */
export const mockServers = dbSchema.table(
  'mock_servers',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    // globally-unique serving slug so `/m/<slug>` resolves without a workspace header
    slug: text('slug').notNull().unique(),
    routes: jsonb('routes').notNull().default([]),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('mock_servers_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

/** Deployed `/x/*` endpoints (§15.2). Config shapes validated by zod at the route layer. */
export const deployedEndpoints = dbSchema.table(
  'deployed_endpoints',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** set when this endpoint was seeded by an app install (plan 14) — removed on uninstall */
    appInstallId: uuid('app_install_id'),
    requestRef: jsonb('request_ref'),
    path: text('path').notNull(),
    method: text('method').notNull(),
    source: jsonb('source').notNull(),
    auth: jsonb('auth').notNull(),
    cache: jsonb('cache').notNull(),
    cors: jsonb('cors').notNull(),
    environment: endpointEnvironmentEnum('environment').notNull().default('production'),
    status: endpointStatusEnum('status').notNull().default('not-deployed'),
    rateLimitRps: integer('rate_limit_rps').notNull().default(100),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('deployed_endpoints_ws_method_path_idx').on(t.workspaceId, t.method, t.path),
    index('deployed_endpoints_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)
