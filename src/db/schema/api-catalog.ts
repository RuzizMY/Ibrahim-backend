import { boolean, index, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// PLAN_4 P1 — API catalog: the normalized spec store.
//
// Every uploaded/fetched specification is kept twice: the untouched source blob
// on `catalog_spec_versions.raw` (round-trips, diffing, re-parse after a parser
// fix) and a normalized projection in the child tables (search, governance,
// version diff, and the P3 observability join). Child rows always belong to one
// spec version — a re-import rewrites them wholesale rather than merging.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

export const catalogApiKindEnum = dbSchema.enum('catalog_api_kind', ['rest', 'graphql', 'async', 'grpc'])
export const catalogSpecFormatEnum = dbSchema.enum('catalog_spec_format', [
  'openapi',
  'asyncapi',
  'graphql',
  'protobuf',
  'typespec',
])
export const catalogSourceKindEnum = dbSchema.enum('catalog_source_kind', ['upload', 'url', 'git'])
export const catalogEventOperationEnum = dbSchema.enum('catalog_event_operation', ['publish', 'subscribe'])

/**
 * A logical API in the catalog (one service / one spec lineage). `observeServiceId`
 * is the join key for the PLAN_4 §20 metrics overlay — nullable until an operator
 * links the doc to a monitored service.
 */
export const catalogApis = dbSchema.table(
  'catalog_apis',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    kind: catalogApiKindEnum('kind').notNull().default('rest'),
    /** observe_services.id — powers the live latency/error overlay on endpoint docs */
    observeServiceId: uuid('observe_service_id'),
    /** points at the catalog_spec_versions row served as "current" */
    currentVersionId: uuid('current_version_id'),
    tags: jsonb('tags').notNull().default([]),
    /**
     * PLAN_4 §20 overlay tuning: which scraped metric labels carry the route and
     * method for this API, and which metric names hold requests/errors/latency.
     * Empty object means "use the defaults" — see api-catalog/metrics.ts.
     */
    metricsBinding: jsonb('metrics_binding').notNull().default({}),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('catalog_apis_ws_slug_idx').on(t.workspaceId, t.slug),
    index('catalog_apis_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

/**
 * One ingested revision of an API's specification. `raw` keeps the original bytes
 * exactly as supplied; `source` records where it came from so `/resync` can
 * re-fetch it.
 *
 * Revision identity is the CONTENT hash, not `info.version`: two uploads that
 * differ by a single description are two revisions even when both declare
 * `1.0.0`, and a re-import of identical bytes is a no-op. `version` is therefore
 * a label that may repeat across revisions of the same API.
 */
export const catalogSpecVersions = dbSchema.table(
  'catalog_spec_versions',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    apiId: uuid('api_id').notNull(),
    /** info.version from the document (or "unversioned") */
    version: text('version').notNull(),
    format: catalogSpecFormatEnum('format').notNull(),
    /** dialect version inside the format — "3.0.3", "2.0", ... */
    specVersion: text('spec_version'),
    sourceKind: catalogSourceKindEnum('source_kind').notNull(),
    /** { url } | { provider, repo, path, ref } | { filename } — never holds credentials */
    source: jsonb('source').notNull().default({}),
    /** how `raw` is encoded, so the UI renders the original form */
    rawFormat: text('raw_format').notNull().default('json'),
    raw: text('raw').notNull(),
    sha256: text('sha256').notNull(),
    title: text('title'),
    description: text('description'),
    servers: jsonb('servers').notNull().default([]),
    securitySchemes: jsonb('security_schemes').notNull().default({}),
    /** non-fatal parser complaints — surfaced by the validation view (P4) */
    warnings: jsonb('warnings').notNull().default([]),
    isCurrent: boolean('is_current').notNull().default(false),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('catalog_spec_versions_api_sha_idx').on(t.apiId, t.sha256),
    index('catalog_spec_versions_api_version_idx').on(t.apiId, t.version),
    index('catalog_spec_versions_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('catalog_spec_versions_api_created_idx').on(t.apiId, t.createdAt),
  ],
)

/** One operation (method + path) of one spec version. */
export const catalogEndpoints = dbSchema.table(
  'catalog_endpoints',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    apiId: uuid('api_id').notNull(),
    specVersionId: uuid('spec_version_id').notNull(),
    method: text('method').notNull(),
    /** template form as written in the spec ("/users/{id}") — the P3 metrics join key */
    path: text('path').notNull(),
    operationId: text('operation_id'),
    summary: text('summary'),
    description: text('description'),
    tags: jsonb('tags').notNull().default([]),
    deprecated: boolean('deprecated').notNull().default(false),
    parameters: jsonb('parameters').notNull().default([]),
    requestBody: jsonb('request_body').notNull().default([]),
    responses: jsonb('responses').notNull().default([]),
    security: jsonb('security').notNull().default([]),
    servers: jsonb('servers').notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('catalog_endpoints_version_method_path_idx').on(t.specVersionId, t.method, t.path),
    index('catalog_endpoints_api_idx').on(t.apiId),
    index('catalog_endpoints_ws_path_idx').on(t.workspaceId, t.path),
  ],
)

/** A named model/definition of one spec version (components.schemas, definitions, ...). */
export const catalogSchemas = dbSchema.table(
  'catalog_schemas',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    apiId: uuid('api_id').notNull(),
    specVersionId: uuid('spec_version_id').notNull(),
    name: text('name').notNull(),
    /** JSON-pointer this model is referenced by ("#/components/schemas/User") */
    ref: text('ref').notNull(),
    kind: text('kind').notNull().default('object'),
    description: text('description'),
    /** the JSON-schema fragment, `$ref`s left intact so the explorer can cross-link */
    definition: jsonb('definition').notNull().default({}),
    example: jsonb('example'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('catalog_schemas_version_name_idx').on(t.specVersionId, t.name),
    index('catalog_schemas_api_idx').on(t.apiId),
  ],
)

/** An AsyncAPI channel operation of one spec version (unused until P6 lands the parser). */
export const catalogEvents = dbSchema.table(
  'catalog_events',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    apiId: uuid('api_id').notNull(),
    specVersionId: uuid('spec_version_id').notNull(),
    channel: text('channel').notNull(),
    operation: catalogEventOperationEnum('operation').notNull(),
    messageName: text('message_name').notNull(),
    summary: text('summary'),
    description: text('description'),
    payload: jsonb('payload').notNull().default({}),
    bindings: jsonb('bindings').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('catalog_events_version_channel_op_msg_idx').on(
      t.specVersionId,
      t.channel,
      t.operation,
      t.messageName,
    ),
    index('catalog_events_api_idx').on(t.apiId),
  ],
)
