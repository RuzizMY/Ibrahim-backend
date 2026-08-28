import { index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §10.4 datasets / visualizations / dashboards tables (plan 08). fields/cache/
// series_keys/graph/variables/panels/time_range are jsonb — shapes validated by
// zod at the route layer (§10.1).

export const vizTypeEnum = dbSchema.enum('viz_type', [
  'line',
  'area',
  'bar',
  'stacked-bar',
  'pie',
  'donut',
  'scatter',
  'radar',
  'radial',
  'treemap',
  'funnel',
  'heatmap',
  'graph',
])

export const vizQueryModeEnum = dbSchema.enum('viz_query_mode', ['dataset', 'custom'])

export const vizCompareEnum = dbSchema.enum('viz_compare', ['overlay', 'side-by-side', 'normalized'])

export const datasets = dbSchema.table(
  'datasets',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    label: text('label').notNull(),
    sourceId: uuid('source_id').notNull(),
    query: text('query').notNull(),
    /** [{ key, label, kind: dimension|metric }] — empty ⇒ derived from the result */
    fields: jsonb('fields').notNull().default([]),
    /** { ttlSeconds } | null — null ⇒ never cached (§10.1) */
    cache: jsonb('cache'),
    refreshedAt: timestamp('refreshed_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [index('datasets_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

export const visualizations = dbSchema.table(
  'visualizations',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    type: vizTypeEnum('type').notNull(),
    queryMode: vizQueryModeEnum('query_mode').notNull(),
    /** queryMode=dataset — references datasets.id */
    datasetId: uuid('dataset_id'),
    /** queryMode=custom — direct source + query */
    sourceId: uuid('source_id'),
    customQuery: text('custom_query'),
    xKey: text('x_key').notNull().default(''),
    seriesKeys: jsonb('series_keys').notNull().default([]),
    compare: vizCompareEnum('compare').notNull().default('overlay'),
    /** graph chart mapping { sourceKey, targetKey, labelKey?, valueKey? } | null */
    graph: jsonb('graph'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [index('visualizations_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

export const dashboards = dbSchema.table(
  'dashboards',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    tags: text('tags').array().notNull().default([]),
    /** [{ name "$host", label, source: static|query, defaultValue }] */
    variables: jsonb('variables').notNull().default([]),
    /** [{ id, title, vizId?|inline, layout {x,y,w,h}, timeOverride? }] */
    panels: jsonb('panels').notNull().default([]),
    /** seconds | null */
    refreshInterval: integer('refresh_interval'),
    timeRange: jsonb('time_range').notNull().default({ type: 'relative', value: '24h' }),
    /** read-only share-link capability — null ⇒ not shared; regenerating revokes (§10.2) */
    shareToken: text('share_token'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('dashboards_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('dashboards_share_token_idx').on(t.shareToken),
  ],
)
