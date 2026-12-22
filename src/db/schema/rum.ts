import { bigint, boolean, doublePrecision, index, integer, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

/**
 * docs/ANALYTICS.md §7.4 — the RUM ingest key. A credential of its own kind, NOT an
 * `api_tokens` row with a scope:
 *
 *   - it is PUBLIC (it sits in page source), so it is stored in the clear and shown again
 *     on the Install page — hashing a value anyone can read off the customer's site buys
 *     nothing and would make "what key is on my page" unanswerable;
 *   - it is bound to ONE application and an origin allow-list, which an API token has no
 *     place for;
 *   - no auth plugin knows the `rum_` prefix, so it can never authorize a read or any
 *     route but the RUM ingest — "never accepted elsewhere" holds by construction.
 *
 * Event data never lands in Postgres (§3); these two tables are configuration only.
 */
export const rumKeys = dbSchema.table(
  'rum_keys',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    applicationId: uuid('application_id').notNull(),
    name: text('name').notNull().default('Browser'),
    /** `rum_` + 32 url-safe chars */
    key: text('key').notNull(),
    /** exact origins (`https://shop.example.com`) or one-label wildcards (`https://*.example.com`) */
    origins: text('origins').array().notNull().default([]),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  },
  (t) => [uniqueIndex('rum_keys_key_idx').on(t.key), index('rum_keys_app_idx').on(t.workspaceId, t.applicationId)],
)

/**
 * Per-application RUM settings and limits. One row per app, absent = every default.
 *
 * Two kinds of column on purpose:
 *   - settings the app's editors change (`query_allow_list`) through the API;
 *   - limits (`events_per_day`, `events_per_second`) that have NO write route — operators
 *     set them, the O2 reasoning: a tenant able to raise its own quota makes it decorative.
 * `null` resolves to the RUM_DEFAULT_* env value; `0` means unlimited.
 */
export const rumAppSettings = dbSchema.table(
  'rum_app_settings',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    applicationId: uuid('application_id').notNull(),
    /** query keys kept on page/resource URLs; `*` suffix globs. null = the default (`utm_*`) */
    queryAllowList: text('query_allow_list').array(),
    eventsPerDay: bigint('events_per_day', { mode: 'number' }),
    eventsPerSecond: integer('events_per_second'),
    /**
     * docs/ANALYTICS.md R4 — session replay. OFF by default (§7.6): recording a person's screen
     * is the site owner's legal decision, so only an admin turns it on, and it is audited.
     * `replay_sample_rate` records whole sessions; `replay_on_error_sample_rate` keeps a
     * rolling minute in memory and uploads it only when an error happens.
     */
    replayEnabled: boolean('replay_enabled').notNull().default(false),
    replaySampleRate: doublePrecision('replay_sample_rate').notNull().default(0),
    replayOnErrorSampleRate: doublePrecision('replay_on_error_sample_rate').notNull().default(0.1),
    /** whether `data-rum-unmask` on the customer's page is honoured; false = everything stays masked */
    replayAllowUnmask: boolean('replay_allow_unmask').notNull().default(false),
    /** the lowest workspace role that may WATCH a replay: 'admin' (default) or 'editor' */
    replayViewerRole: text('replay_viewer_role').notNull().default('admin'),
    /** operator-owned, like the event limits; null = RUM_DEFAULT_REPLAY_*, 0 = unlimited */
    replaySessionsPerDay: integer('replay_sessions_per_day'),
    replayBytesPerDay: bigint('replay_bytes_per_day', { mode: 'number' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex('rum_app_settings_app_idx').on(t.applicationId)],
)
