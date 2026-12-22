import { boolean, index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

/**
 * docs/PLATFORM_SETTINGS.md P0 — deployment-wide settings edited from /settings →
 * Platform. Not workspace-scoped: these are the same `config` values every process
 * reads, overlaid onto it at boot and on change.
 *
 * `value` is the setting in ENV FORM (`"900000"`, `"true"`, `"buildkit"`), parsed
 * by the same zod field `config.ts` uses for the env variable, so a database value
 * can never mean something the env value would not. Only keys named in
 * `lib/platform-settings/registry.ts` are ever written. A key the environment sets
 * is pinned and never stored here.
 */
export const platformSettings = dbSchema.table('platform_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  version: integer('version').notNull().default(1),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
})

/** Append-only history of every change, for "who changed this" and revert. `null` = reset to default. */
export const platformSettingVersions = dbSchema.table(
  'platform_setting_versions',
  {
    id: uuid('id').primaryKey().$defaultFn(() => newId()),
    key: text('key').notNull(),
    oldValue: text('old_value'),
    newValue: text('new_value'),
    changedBy: uuid('changed_by'),
    changedAt: timestamp('changed_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('platform_setting_versions_key_idx').on(t.key, t.changedAt)],
)

/**
 * docs/PLATFORM_SETTINGS.md P1 — machines pipeline runs are placed on. Empty table =
 * every run uses DOCKER_HOST exactly as before. The SSH private key and passphrase
 * live in the vault (`owner_type = 'build_host'`, owner id = this row's id), never here.
 */
export const buildHosts = dbSchema.table(
  'build_hosts',
  {
    id: uuid('id').primaryKey().$defaultFn(() => newId()),
    name: text('name').notNull(),
    /** ssh://user@host[:port] · tcp://host:port · unix:///path */
    dockerHost: text('docker_host').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** no new runs; runs already placed finish */
    draining: boolean('draining').notNull().default(false),
    /** pipeline runs placed here at once */
    maxRuns: integer('max_runs').notNull().default(3),
    /** classic-builder `docker-build` steps at once on this daemon (0 = no lock) */
    buildSlots: integer('build_slots').notNull().default(1),
    /** buildkitd as the helper container dials it ON THIS HOST; blank = global BuildKit settings */
    buildkitAddr: text('buildkit_addr').notNull().default(''),
    buildkitNetwork: text('buildkit_network').notNull().default(''),
    /** null = PIPELINE_BUILDKIT_CONCURRENCY */
    buildkitConcurrency: integer('buildkit_concurrency'),
    /** the last Test: { ok, at, error?, serverVersion?, cpus?, memoryBytes?, os?, buildkitNetwork? } */
    lastCheck: jsonb('last_check'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('build_hosts_name_idx').on(t.name)],
)

export type PlatformSettingRow = typeof platformSettings.$inferSelect
export type BuildHostRow = typeof buildHosts.$inferSelect
