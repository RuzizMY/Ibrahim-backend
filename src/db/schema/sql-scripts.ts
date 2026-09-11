import { index, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// Saved SQL scripts — the SQL console's counterpart to `saved_searches`.
// Deliberately NOT a saved_searches row: that table is Elasticsearch-shaped
// (index pattern, time field, query language, filter pills), and widening it to
// carry SQL would mean half its columns are meaningless for half its rows.
//
// source_id is NULLABLE and only remembers which connection the script was last
// run against. It is deliberately NOT registered with the §5.2 dependents guard
// the way `saved_searches` is: a saved search cannot execute without its source,
// but a script is TEXT — it outlives the connection it was drafted on, and
// refusing to delete a data source forever because somebody once saved a query
// against it trades a real operation for a hint. A dangling id reads as "pick a
// connection" in the console.

export const sqlScripts = dbSchema.table(
  'sql_scripts',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** the script itself — one or more statements, exactly as typed */
    sql: text('sql').notNull().default(''),
    /** the connection it was written against, or null once that source is gone */
    sourceId: uuid('source_id'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('sql_scripts_ws_updated_idx').on(t.workspaceId, t.updatedAt),
    index('sql_scripts_source_idx').on(t.sourceId),
    uniqueIndex('sql_scripts_ws_name_idx').on(t.workspaceId, t.name),
  ],
)
