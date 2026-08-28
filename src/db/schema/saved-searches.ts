import { index, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §7 saved searches (Discover) — consumed by workflows as a source (plan 06).
// source_id → data_sources.id: the FK constraint is added by hand in the
// migration (schema files cannot import each other), and deletion is guarded
// first by the dependents registry (§5.2 409).

export const savedSearchQueryLanguageEnum = dbSchema.enum('saved_search_query_language', ['kql', 'lucene', 'dsl'])

export const savedSearches = dbSchema.table(
  'saved_searches',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    sourceId: uuid('source_id').notNull(),
    indexPattern: text('index_pattern').notNull(),
    queryLanguage: savedSearchQueryLanguageEnum('query_language').notNull(),
    queryText: text('query_text').notNull().default(''),
    /** [{ field, value, negate? }] */
    filters: jsonb('filters').notNull().default([]),
    columns: jsonb('columns').notNull().default([]),
    timeField: text('time_field').notNull(),
    /** { type: "relative", value } | { type: "absolute", from, to } */
    timeRange: jsonb('time_range').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('saved_searches_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('saved_searches_source_idx').on(t.sourceId),
  ],
)
