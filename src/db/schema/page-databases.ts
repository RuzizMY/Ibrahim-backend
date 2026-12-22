import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
// bare-package import only — see pages.ts
import { v7 as newId } from 'uuid'

const dbSchema = pgSchema('ibrahim')

// NOTION_STYLE.md milestone 3 — page databases (typed properties, views, rows,
// cells) and workspace-authored, versioned page templates.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

/**
 * A database is hosted by a page: the page's title/icon are the database's,
 * and every row is a child page of it. Archive/restore/delete of the host page
 * therefore carries the database along with no extra bookkeeping.
 */
export const pageDatabases = dbSchema.table(
  'page_databases',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    pageId: uuid('page_id').notNull(),
    /** true when shown as a block inside its parent page rather than full-page */
    inline: boolean('inline').notNull().default(false),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('page_databases_page_idx').on(t.pageId), index('page_databases_ws_idx').on(t.workspaceId)],
)

/**
 * A typed column. `type` is free text validated at the zod layer (not a PG
 * enum) so a new type ships without a migration. The row title is implicit —
 * it is the row page's title, addressed as the pseudo-property `title`.
 */
export const pageDatabaseProperties = dbSchema.table(
  'page_database_properties',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    databaseId: uuid('database_id').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    /** per-type: options for select/status, target for relation, rollup spec, number format */
    config: jsonb('config').notNull().default({}),
    position: text('position').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('page_database_properties_db_idx').on(t.databaseId, t.position)],
)

export const pageDatabaseViews = dbSchema.table(
  'page_database_views',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    databaseId: uuid('database_id').notNull(),
    name: text('name').notNull(),
    /** table | board | calendar | timeline | list | gallery */
    type: text('type').notNull(),
    /** filter tree, sorts, groupBy, date properties, visible properties */
    config: jsonb('config').notNull().default({}),
    position: text('position').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('page_database_views_db_idx').on(t.databaseId, t.position)],
)

/** Membership: the row IS a page (`pageId`), a child of the database's host page. */
export const pageDatabaseRows = dbSchema.table(
  'page_database_rows',
  {
    pageId: uuid('page_id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    databaseId: uuid('database_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('page_database_rows_db_idx').on(t.databaseId)],
)

/**
 * One value per (row, property). `value` is the canonical JSON; the typed
 * columns are projections of it, written in the same statement, so filters and
 * sorts run as indexed SQL instead of jsonb extraction.
 */
export const pageDatabaseCells = dbSchema.table(
  'page_database_cells',
  {
    rowId: uuid('row_id').notNull(),
    propertyId: uuid('property_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    databaseId: uuid('database_id').notNull(),
    value: jsonb('value').notNull(),
    textValue: text('text_value'),
    numberValue: doublePrecision('number_value'),
    dateValue: timestamp('date_value', { withTimezone: true, mode: 'string' }),
    dateEndValue: timestamp('date_end_value', { withTimezone: true, mode: 'string' }),
    boolValue: boolean('bool_value'),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.rowId, t.propertyId] }),
    index('page_database_cells_prop_text_idx').on(t.propertyId, t.textValue),
    index('page_database_cells_prop_number_idx').on(t.propertyId, t.numberValue),
    index('page_database_cells_prop_date_idx').on(t.propertyId, t.dateValue),
    index('page_database_cells_db_idx').on(t.databaseId),
  ],
)

/**
 * Workspace-authored template. Built-in templates stay code fixtures; these
 * live next to them in the gallery. The definition itself is versioned in
 * page_template_versions so re-saving never changes what an older version
 * instantiates.
 */
export const pageTemplates = dbSchema.table(
  'page_templates',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    category: text('category').notNull().default('custom'),
    icon: jsonb('icon'),
    tags: jsonb('tags').notNull().default([]),
    /** the page the latest version was captured from, if it still exists */
    sourcePageId: uuid('source_page_id'),
    latestVersion: integer('latest_version').notNull().default(1),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('page_templates_ws_idx').on(t.workspaceId, t.createdAt)],
)

export const pageTemplateVersions = dbSchema.table(
  'page_template_versions',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    templateId: uuid('template_id').notNull(),
    version: integer('version').notNull(),
    /** a TemplatePage tree — the same shape as the built-in fixtures' `root` */
    definition: jsonb('definition').notNull(),
    variables: jsonb('variables').notNull().default([]),
    pageCount: integer('page_count').notNull().default(0),
    blockCount: integer('block_count').notNull().default(0),
    note: text('note'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('page_template_versions_tpl_version_idx').on(t.templateId, t.version)],
)

/**
 * Database automations: when a row is created or a property changes (and an
 * optional filter matches), set other properties. Runs inside the write's
 * transaction; an automation's own writes never trigger further automations.
 */
export const pageDatabaseAutomations = dbSchema.table(
  'page_database_automations',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    databaseId: uuid('database_id').notNull(),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    trigger: jsonb('trigger').notNull(),
    condition: jsonb('condition'),
    actions: jsonb('actions').notNull().default([]),
    timezone: text('timezone'),
    runCount: integer('run_count').notNull().default(0),
    lastRunAt: timestamp('last_run_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('page_database_automations_db_idx').on(t.databaseId)],
)
