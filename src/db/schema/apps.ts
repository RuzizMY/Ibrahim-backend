import { index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §18 applications marketplace (plan 14). The catalog itself is server-owned
// code (modules/apps/catalog.ts), not a table; only INSTALLS are persisted.
// `catalog` snapshots the app's table defs at install time so upgrades can diff
// the installed shape against the current catalog without re-introspecting.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

export const appInstallStatusEnum = dbSchema.enum('app_install_status', ['installing', 'installed', 'failed', 'removed'])

export const appInstalls = dbSchema.table(
  'app_installs',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    appId: text('app_id').notNull(),
    appVersion: integer('app_version').notNull(),
    dataSourceId: uuid('data_source_id').notNull(),
    schemaName: text('schema_name').notNull(),
    status: appInstallStatusEnum('status').notNull().default('installing'),
    error: text('error'),
    /** snapshot of the catalog table defs at install time — upgrade diffs against this */
    catalog: jsonb('catalog').notNull(),
    installedAt: timestamp('installed_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('app_installs_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('app_installs_source_idx').on(t.dataSourceId),
  ],
)
