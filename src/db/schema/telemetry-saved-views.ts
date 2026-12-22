import { check, index, pgSchema, text, timestamp, uniqueIndex, uuid, jsonb } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// Saved views over the platform telemetry store (`/logs` → Advanced, later traces
// and events). Deliberately NOT a `saved_searches` row: that table is bound to a
// connected Elasticsearch SOURCE (source_id NOT NULL, its delete guard, the query
// proxy at execute time) and stores filters as field/value/negate, so a log view
// saved there would lose every operator but eq/neq and restore no columns and no
// window. A view here restores exactly what was on screen: the query text, every
// filter with its operator, the picked columns and the time window as the same
// `now-…` / ISO expressions the telemetry query guard already accepts.

export const telemetrySavedViews = dbSchema.table(
  'telemetry_saved_views',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    /** which explorer the view belongs to: logs · traces · events */
    signal: text('signal').notNull(),
    name: text('name').notNull(),
    /** the query bar text, as typed */
    query: text('query').notNull().default(''),
    /** [{ column, op, value }] — the explorer's own filter model */
    filters: jsonb('filters').notNull().default([]),
    /** picked table columns, in order; empty = the default document summary */
    columns: jsonb('columns').notNull().default([]),
    /** { from, to } — `now-24h` or an ISO instant; to null = now */
    range: jsonb('range').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('telemetry_saved_views_ws_signal_idx').on(t.workspaceId, t.signal, t.updatedAt),
    // unique per explorer, so Save over an existing name is a deliberate overwrite
    uniqueIndex('telemetry_saved_views_ws_signal_name_idx').on(t.workspaceId, t.signal, t.name),
    check('telemetry_saved_views_signal_chk', sql`${t.signal} in ('logs', 'traces', 'events')`),
  ],
)
