import { boolean, index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §10.4 datasets / visualizations / dashboards tables (plan 08). fields/cache/
// series_keys/graph/variables/panels/time_range are jsonb — shapes validated by
// zod at the route layer (§10.1).

// PLAN_12 D2 — the visualization registry's types. Extending an enum is
// additive: every stored row keeps the type it has. The tail after 'graph' is
// D2's: summaries (kpi · gauge), tabular forms (table · pivot · leaderboard),
// one mixed cartesian form (combo) and the static furniture a dashboard needs
// to read like a document rather than a wall of charts.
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
  'combo',
  'kpi',
  'gauge',
  'table',
  'pivot',
  'leaderboard',
  'text',
  'image',
  'divider',
  'iframe',
  // A panel that reads THIS product — services, apps, workflow runs, cases —
  // instead of a dataset. One value, not eight: which rollup it draws lives in
  // `config.platform.panel`, so another rollup is never another migration.
  'platform',
])

/** `static` is D2: a text/image/divider/iframe panel resolves no data at all. */
export const vizQueryModeEnum = dbSchema.enum('viz_query_mode', ['dataset', 'custom', 'static'])

export const vizCompareEnum = dbSchema.enum('viz_compare', ['overlay', 'side-by-side', 'normalized'])

/**
 * PLAN_12 D0.2 — where a dataset's rows come from. `connection` is every
 * dataset that existed before this: a data source plus a query. The other two
 * carry no connection at all, which is why `source_id` had to become nullable.
 */
export const datasetFileFormatEnum = dbSchema.enum('dataset_file_format', ['csv', 'excel', 'parquet'])

export const datasets = dbSchema.table(
  'datasets',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    label: text('label').notNull(),
    /** null for a file / object-storage dataset — those name no connection */
    sourceId: uuid('source_id'),
    query: text('query').notNull().default(''),
    /**
     * PLAN_12 D0.2 — the source object:
     *   { kind: 'connection', sourceId, query }
     *   { kind: 'file', uploadRef, filename, format, sheet?, delimiter? }
     *   { kind: 'object_storage', provider, uri, format, sheet?, delimiter? }
     * Null on every row written before this column existed, which reads as the
     * connection shape built from `source_id` + `query` — no backfill, the
     * WORKFLOW_DAG legacy-row precedent.
     */
    source: jsonb('source'),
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

/**
 * PLAN_12 D0.2 — an uploaded file, before any dataset claims it.
 *
 * The RAW bytes are what is stored, not a parsed copy: the dialog uploads the
 * file first and only afterwards says how to read it (sheet, delimiter), so a
 * normalization done at upload time would bake in options the author had not
 * chosen yet. Parsing happens on read and is cached in front of storage.
 */
export const datasetUploads = dbSchema.table(
  'dataset_uploads',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    filename: text('filename').notNull(),
    /** what the extension said at upload time — the dataset's own source may override it */
    format: datasetFileFormatEnum('format').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    /** object key of the raw upload in the platform's own bucket */
    objectKey: text('object_key').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('dataset_uploads_ws_created_idx').on(t.workspaceId, t.createdAt)],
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
    /**
     * PLAN_12 D2 §11 — presentation: legend, axes, labels, tooltip, colours,
     * number formatting and the per-type block (kpi/table/pivot/…). How it is
     * DRAWN. Validated by `vizPanelConfigSchema` at the route layer.
     */
    config: jsonb('config').notNull().default({}),
    /**
     * PLAN_12 D2 — an analytics query model (D0) minus its datasetId, which is
     * the column beside it. What is ASKED. Null ⇒ the legacy path: run the
     * dataset's own query and chart whatever columns come back.
     */
    query: jsonb('query'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [index('visualizations_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

// PLAN_12 D0 — semantic layer. A dataset stays a raw query; these rows say what
// its columns MEAN, so a chart can ask for "revenue by month" instead of naming
// two column keys and hoping. A dataset with no rows here still works: the
// planner falls back to the derived `datasets.fields`.

export const semanticFieldKindEnum = dbSchema.enum('semantic_field_kind', ['dimension', 'metric'])

export const semanticAggEnum = dbSchema.enum('semantic_agg', [
  'sum',
  'count',
  'count_distinct',
  'avg',
  'min',
  'max',
  'median',
  'percentile',
])

export const semanticTypeEnum = dbSchema.enum('semantic_type', [
  'text',
  'number',
  'currency',
  'percentage',
  'date',
  'datetime',
  'boolean',
  'geo',
  'email',
  'phone',
  'id',
])

export const datasetJoinKindEnum = dbSchema.enum('dataset_join_kind', ['inner', 'left', 'full'])

export const semanticFields = dbSchema.table(
  'semantic_fields',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    datasetId: uuid('dataset_id').notNull(),
    /** stable identifier a query model references */
    key: text('key').notNull(),
    label: text('label').notNull(),
    description: text('description').notNull().default(''),
    kind: semanticFieldKindEnum('kind').notNull(),
    /**
     * A column reference or a calculated expression, validated by
     * `analytics/expr.ts` before it is ever stored. May reference a join alias
     * (`_j0."col"`) when the dataset declares that join.
     */
    expression: text('expression').notNull(),
    /** metric only — how rows collapse; ignored for dimensions */
    agg: semanticAggEnum('agg'),
    /** agg = percentile only, 0 < p < 1 */
    percentile: text('percentile'),
    semanticType: semanticTypeEnum('semantic_type').notNull().default('text'),
    /** { currency, decimals, unit, dateFormat, prefix, suffix } */
    format: jsonb('format'),
    /** D5 masks these per policy; already excluded from pickers when true */
    sensitive: boolean('sensitive').notNull().default(false),
    /** hidden from pickers, still resolvable for charts that already use it */
    hidden: boolean('hidden').notNull().default(false),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('semantic_fields_dataset_idx').on(t.datasetId),
    uniqueIndex('semantic_fields_dataset_key_idx').on(t.datasetId, t.key),
  ],
)

export const datasetJoins = dbSchema.table(
  'dataset_joins',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    datasetId: uuid('dataset_id').notNull(),
    targetDatasetId: uuid('target_dataset_id').notNull(),
    /** alias the compiled FROM clause exposes — `_j0`, `_j1`, … */
    alias: text('alias').notNull(),
    kind: datasetJoinKindEnum('kind').notNull().default('left'),
    /** [{ left: "col_on_dataset", right: "col_on_target" }] */
    on: jsonb('on').notNull().default([]),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    index('dataset_joins_dataset_idx').on(t.datasetId),
    uniqueIndex('dataset_joins_dataset_alias_idx').on(t.datasetId, t.alias),
  ],
)

// PLAN_12 D4 — per-dashboard sharing (§17) and signed embedding (§18).

export const dashboardSubjectEnum = dbSchema.enum('dashboard_subject_type', ['user', 'workspace'])

export const dashboardAccessEnum = dbSchema.enum('dashboard_access', ['view', 'edit', 'admin'])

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
    /**
     * [{ id, title, vizId?|inline, layout {x,y,w,h}, timeOverride? }]
     *
     * PLAN_12 D3: `pages` is the truth once it is non-empty, and this stays the
     * FLATTENED view of it — derived on write, never read back into pages. A
     * client that has not learned about pages still renders every panel.
     */
    panels: jsonb('panels').notNull().default([]),
    /**
     * PLAN_12 D3 §14 — [{ id, name, order, panels[] }]. Empty ⇒ a legacy
     * dashboard, compiled at load time into one page named "Overview". The
     * WORKFLOW_DAG precedent: compile the old shape, never migrate it.
     */
    pages: jsonb('pages').notNull().default([]),
    /**
     * PLAN_12 D3 §12 — [{ id, label, kind, datasetId, field, scope, … }]. The
     * DEFINITION lives here and only values arrive per request, so a filter's
     * field, operator and scope cannot be chosen by the caller.
     */
    filters: jsonb('filters').notNull().default([]),
    /** seconds | null */
    refreshInterval: integer('refresh_interval'),
    timeRange: jsonb('time_range').notNull().default({ type: 'relative', value: '24h' }),
    /** read-only share-link capability — null ⇒ not shared; regenerating revokes (§10.2) */
    shareToken: text('share_token'),
    /**
     * PLAN_12 D6 §25 — the version last published, or null. It is NOT a serving
     * switch for members: the row is always what an editor and a viewer inside
     * the workspace see. What it changes is the OUTSIDE — a share link and a
     * signed embed serve the published definition when one exists, so external
     * readers see what someone deliberately published rather than whatever was
     * mid-edit. A dashboard that has never been published keeps serving the row
     * to everyone, which is why nothing that exists today goes blank.
     */
    publishedVersion: integer('published_version'),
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

/**
 * PLAN_12 D4 §17 — who may reach one dashboard, and how far.
 *
 * Effective access is the workspace role INTERSECTED with the grant: a grant
 * narrows, never widens, which is the rule the assistant's scoped sessions
 * already follow. A dashboard with no rows here behaves exactly as it did
 * before D4 — the role alone decides — so nothing that exists today changes
 * visibility because this table appeared.
 */
export const dashboardGrants = dbSchema.table(
  'dashboard_grants',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    dashboardId: uuid('dashboard_id').notNull(),
    /** `workspace` is "everyone in this workspace", at this access and no further */
    subjectType: dashboardSubjectEnum('subject_type').notNull(),
    subjectId: uuid('subject_id').notNull(),
    access: dashboardAccessEnum('access').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    index('dashboard_grants_dashboard_idx').on(t.dashboardId),
    uniqueIndex('dashboard_grants_subject_idx').on(t.dashboardId, t.subjectType, t.subjectId),
  ],
)

/**
 * PLAN_12 D4 §18 — a signed embed.
 *
 * The host application mints a short-lived HMAC token from this embed's signing
 * key; we verify it and serve the dashboard read-only. There is no `secret_ref`
 * column on purpose: the vault is addressed by (ownerType, ownerId, key), so
 * this row's own id IS the reference, and a second copy of it could go stale.
 */
export const dashboardEmbeds = dbSchema.table(
  'dashboard_embeds',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    dashboardId: uuid('dashboard_id').notNull(),
    name: text('name').notNull(),
    /** { hideToolbar, hideFilters, theme, logoUrl, lockedFilters } */
    options: jsonb('options').notNull().default({}),
    /** set ⇒ every token signed by this embed stops verifying, including live ones */
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('dashboard_embeds_dashboard_idx').on(t.dashboardId)],
)

/**
 * PLAN_12 D5 §27 — row-level and column-level security.
 *
 * A policy is a RESTRICTION on one dataset for one subject. Two rules decide
 * everything else about this table.
 *
 * **Restrictions compose by AND.** A caller matched by two policies gets both,
 * because if they were OR'd, adding a policy could hand somebody rows they
 * could not see a moment earlier — which would make "add a policy" an unsafe
 * operation, and nobody would ever add the second one.
 *
 * **A policy names its subjects; nobody is implicitly exempt and nobody is
 * implicitly covered.** A dataset with no rows here behaves exactly as it did
 * before D5, the same shape `dashboard_grants` takes. An admin is unaffected
 * unless a policy names the admin role or their user id, so the table never
 * quietly locks the workspace out of its own data.
 *
 * `row_filter` is a query-model filter list — never a SQL string — so the
 * planner appends it in the same compilation pass as everything else and it
 * cannot express anything a chart could not.
 */
export const datasetPolicySubjectEnum = dbSchema.enum('dataset_policy_subject', ['role', 'user', 'embed'])

export const datasetPolicies = dbSchema.table(
  'dataset_policies',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    datasetId: uuid('dataset_id').notNull(),
    name: text('name').notNull().default(''),
    /**
     * `role` → a workspace role name; `user` → a user id; `embed` → a
     * `dashboard_embeds` id. An embed is its own subject kind because it has
     * neither a user nor a role, and inventing one for it would mean guessing.
     */
    subjectType: datasetPolicySubjectEnum('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    /**
     * [{ field, operator, value }] — an AnalyticsFilter list, except that a
     * value may be `{ claim: "<name>" }`, read from the caller's security
     * context (a signed embed's `rls`). A claim the context does not carry
     * REFUSES the query; a policy that silently drops is not a policy.
     */
    rowFilter: jsonb('row_filter').notNull().default([]),
    /** semantic field keys this subject may not read at all */
    maskedFields: text('masked_fields').array().notNull().default([]),
    /** mask every field flagged `sensitive`, without listing columns that will grow */
    maskSensitive: boolean('mask_sensitive').notNull().default(false),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('dataset_policies_dataset_idx').on(t.datasetId),
    uniqueIndex('dataset_policies_subject_idx').on(t.datasetId, t.subjectType, t.subjectId),
  ],
)

/**
 * PLAN_12 D6 §25 — dashboard history, copying the workflow version/diff/rollback
 * shape rather than inventing a second one.
 *
 * A version is cut DELIBERATELY — a snapshot, a publish, or the automatic one
 * taken before a restore overwrites the row. The studio's debounced autosave
 * does not cut one: a history with forty entries between lunch and dinner is a
 * history nobody reads, and in-session undo already covers that ground.
 */
export const dashboardVersionStatusEnum = dbSchema.enum('dashboard_version_status', [
  'draft',
  'published',
  'archived',
])

export const dashboardVersions = dbSchema.table(
  'dashboard_versions',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    dashboardId: uuid('dashboard_id').notNull(),
    version: integer('version').notNull(),
    status: dashboardVersionStatusEnum('status').notNull().default('draft'),
    /**
     * The dashboard's CONTENT — name, description, tags, variables, pages,
     * panels, filters, refresh and time range. Never its access: grants, embeds
     * and the share token are who may look, not what they look at, and rolling
     * back a layout must not roll back a revocation.
     */
    definition: jsonb('definition').notNull(),
    note: text('note').notNull().default(''),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    index('dashboard_versions_dashboard_idx').on(t.dashboardId),
    uniqueIndex('dashboard_versions_number_idx').on(t.dashboardId, t.version),
  ],
)
