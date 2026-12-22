/**
 * Server-owned application catalog (§18, plan 14) — single source of truth for
 * installable apps. The frontend `lib/applications.ts` copy becomes a
 * fetch of `GET /apps/catalog`. DDL is generated from these `TableDef`/
 * `ColumnDef` shapes per dialect (see ddl.ts).
 *
 * The registry is a mutable export (like the deploy driver registry) so tests
 * can bump an app's `version`/`tables` to exercise the upgrade diff path.
 */

export type ColumnType =
  | 'uuid'
  | 'text'
  | 'varchar'
  | 'integer'
  | 'bigint'
  | 'serial'
  | 'boolean'
  | 'timestamp'
  | 'date'
  | 'numeric'
  | 'json'

/** `now` → dialect current-timestamp; `uuid` → dialect uuid generator; else a literal. */
export type ColumnDefault = 'now' | 'uuid' | { literal: string | number | boolean }

export interface ColumnDef {
  name: string
  type: ColumnType
  /** varchar length */
  length?: number
  /** numeric precision/scale */
  precision?: number
  scale?: number
  nullable?: boolean // default false
  primaryKey?: boolean
  unique?: boolean
  default?: ColumnDefault
  /** FK to another table in the same app (column defaults to that table's single-column PK) */
  references?: { table: string; column?: string }
}

export interface IndexDef {
  columns: string[]
  unique?: boolean
}

export interface TableDef {
  name: string
  columns: ColumnDef[]
  indexes?: IndexDef[]
}

export type EndpointMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface AppEndpointParam {
  name: string
  /** `body` reads a JSON field of the request body (write endpoints); `path`/`query` read the URL. */
  in: 'query' | 'path' | 'body'
  type?: 'string' | 'number' | 'boolean' | 'json'
  required?: boolean
}

/**
 * A ready-to-serve API endpoint bundled with the app. On install these become
 * `deployed_endpoints` rows served at `/x/<schema>/<path>` (see apps/endpoints.ts).
 * SQL uses the `{{schema}}` placeholder (replaced with the install's real,
 * dialect-quoted schema) and `:param` bindings. `read` runs a single SELECT;
 * `write` runs `statements` in one transaction (CRUD + business logic).
 */
export interface AppEndpointDef {
  method: EndpointMethod
  /** path relative to the app root, e.g. `accounts/:id` — served at `/x/<schema>/accounts/:id` */
  path: string
  summary: string
  mode: 'read' | 'write'
  query?: string
  statements?: string[]
  params?: AppEndpointParam[]
}

export interface AppDocLink {
  label: string
  url: string
}

export interface AppInstallOption {
  kind: 'fleet_agent' | 'docker_compose' | 'helm' | 'source' | 'managed_external'
  label: string
  url?: string
  notes?: string
}

export interface AppApiProfile {
  kind: 'rest' | 'graphql' | 'grpc'
  basePath?: string
  auth?: string
  docsUrl?: string
  openApiUrl?: string
  connectorType?: string
  resources?: string[]
}

export interface AppStreamingProfile {
  role: 'source' | 'sink' | 'source_sink'
  transports: string[]
  fromDataSources: boolean
  stagingTables?: string[]
  notes?: string
}

export interface AppDef {
  id: string
  name: string
  description: string
  category: string
  sourceKind?: 'template' | 'open_source'
  license?: string
  homepageUrl?: string
  sourceUrl?: string
  docsUrl?: string
  tags?: string[]
  docs?: AppDocLink[]
  installOptions?: AppInstallOption[]
  api?: AppApiProfile
  streaming?: AppStreamingProfile
  version: number
  tables: TableDef[]
  endpoints: AppEndpointDef[]
}

// ---- column helpers -----------------------------------------------------------------

const pk = (): ColumnDef => ({ name: 'id', type: 'uuid', primaryKey: true, default: 'uuid' })
const created = (): ColumnDef => ({ name: 'created_at', type: 'timestamp', nullable: false, default: 'now' })

// ---- endpoint helpers ---------------------------------------------------------------
// Generate the uniform CRUD an installed app exposes over a table; apps append
// custom business-logic endpoints alongside.

interface Field {
  name: string
  type?: 'string' | 'number' | 'boolean' | 'json'
  required?: boolean
}

/** GET /<table> — list rows, newest first when the table has a sort column. */
const listEp = (table: string, orderBy?: string): AppEndpointDef => ({
  method: 'GET',
  path: table,
  summary: `List ${table}`,
  mode: 'read',
  query: `SELECT * FROM {{schema}}.${table}${orderBy ? ` ORDER BY ${orderBy} DESC` : ''}`,
})

/** GET /<table>/:id — fetch one row by primary key. */
const getEp = (table: string): AppEndpointDef => ({
  method: 'GET',
  path: `${table}/:id`,
  summary: `Get a ${table} row by id`,
  mode: 'read',
  query: `SELECT * FROM {{schema}}.${table} WHERE id = :id`,
  params: [{ name: 'id', in: 'path', required: true }],
})

/** POST /<table> — insert a row from the JSON body, returning the created row. */
const createEp = (table: string, fields: Field[]): AppEndpointDef => {
  const cols = fields.map((f) => f.name).join(', ')
  const vals = fields.map((f) => `:${f.name}`).join(', ')
  return {
    method: 'POST',
    path: table,
    summary: `Create a ${table} row`,
    mode: 'write',
    statements: [`INSERT INTO {{schema}}.${table} (${cols}) VALUES (${vals}) RETURNING *`],
    params: fields.map((f) => ({ name: f.name, in: 'body', type: f.type ?? 'string', required: f.required ?? true })),
  }
}

// ---- the apps ----------------------------------------------------------------------

const apacheFineract: AppDef = {
  id: 'apache-fineract',
  name: 'Apache Fineract',
  description:
    'Open-source digital financial services core with REST APIs, deployment docs and an event-stream staging layer for syncing data into Fineract.',
  category: 'finance',
  sourceKind: 'open_source',
  license: 'Apache-2.0',
  homepageUrl: 'https://fineract.apache.org/',
  sourceUrl: 'https://github.com/apache/fineract',
  docsUrl: 'https://fineract.apache.org/docs/',
  tags: ['open-source', 'core-banking', 'microfinance', 'event-streaming', 'rest-api'],
  docs: [
    { label: 'Platform docs', url: 'https://fineract.apache.org/docs/' },
    { label: 'REST API docs', url: 'https://fineract.apache.org/docs/legacy/' },
    { label: 'Source repository', url: 'https://github.com/apache/fineract' },
  ],
  installOptions: [
    {
      kind: 'fleet_agent',
      label: 'Deploy to a fleet server',
      notes:
        'POST /apps/fineract/deploy runs Fineract + MariaDB/PostgreSQL with docker compose on an enrolled node via run-script, then creates the apache_fineract connector.',
    },
    {
      kind: 'docker_compose',
      label: 'Docker Compose (manual)',
      url: 'https://github.com/apache/fineract/blob/develop/docker-compose.yml',
      notes:
        'GET /apps/fineract/manual returns the same generated stack for copy-paste. Suited to evaluation; production needs TLS in front and a hardened Fineract environment.',
    },
    {
      kind: 'source',
      label: 'Build from source',
      url: 'https://github.com/apache/fineract',
      notes: 'The upstream project provides Gradle build and container image workflows.',
    },
    {
      kind: 'managed_external',
      label: 'Connect an existing Fineract API',
      notes: 'Create an apache_fineract connector with the API base URL, tenant and credentials.',
    },
  ],
  api: {
    kind: 'rest',
    basePath: '/fineract-provider/api/v1',
    auth: 'Basic/OAuth2 depending on Fineract deployment',
    docsUrl: 'https://fineract.apache.org/docs/legacy/',
    connectorType: 'apache_fineract',
    resources: ['clients', 'savingsaccounts', 'loans', 'transactions', 'accounttransfers', 'jobs'],
  },
  streaming: {
    role: 'sink',
    transports: ['platform-event-ingest', 'webhook', 'kafka', 'activemq'],
    fromDataSources: true,
    stagingTables: ['stream_events', 'api_mappings', 'sync_runs'],
    notes:
      'Install this app into PostgreSQL/MySQL to stage normalized events from platform data sources, map them to Fineract REST resources and track delivery.',
  },
  version: 1,
  tables: [
    {
      name: 'stream_events',
      columns: [
        pk(),
        { name: 'source_type', type: 'varchar', length: 80 },
        { name: 'source_ref', type: 'varchar', length: 200, nullable: true },
        { name: 'event_type', type: 'varchar', length: 120 },
        { name: 'aggregate_type', type: 'varchar', length: 80 },
        { name: 'aggregate_id', type: 'varchar', length: 120, nullable: true },
        { name: 'idempotency_key', type: 'varchar', length: 160, nullable: true, unique: true },
        { name: 'payload', type: 'json' },
        { name: 'target_endpoint', type: 'varchar', length: 255 },
        { name: 'status', type: 'varchar', length: 24, default: { literal: 'queued' } },
        { name: 'received_at', type: 'timestamp', default: 'now' },
        { name: 'delivered_at', type: 'timestamp', nullable: true },
        { name: 'error', type: 'text', nullable: true },
      ],
      indexes: [{ columns: ['status', 'received_at'] }, { columns: ['event_type'] }],
    },
    {
      name: 'api_mappings',
      columns: [
        pk(),
        { name: 'event_type', type: 'varchar', length: 120, unique: true },
        { name: 'fineract_resource', type: 'varchar', length: 80 },
        { name: 'fineract_method', type: 'varchar', length: 8 },
        { name: 'fineract_path', type: 'varchar', length: 255 },
        { name: 'transform', type: 'json', nullable: true },
        { name: 'enabled', type: 'boolean', default: { literal: true } },
        created(),
      ],
    },
    {
      name: 'sync_runs',
      columns: [
        pk(),
        { name: 'source_ref', type: 'varchar', length: 200, nullable: true },
        { name: 'status', type: 'varchar', length: 24, default: { literal: 'running' } },
        { name: 'started_at', type: 'timestamp', default: 'now' },
        { name: 'finished_at', type: 'timestamp', nullable: true },
        { name: 'counts', type: 'json', nullable: true },
        { name: 'error', type: 'text', nullable: true },
      ],
      indexes: [{ columns: ['status', 'started_at'] }],
    },
  ],
  endpoints: [
    listEp('stream_events', 'received_at'),
    getEp('stream_events'),
    {
      method: 'POST',
      path: 'stream_events',
      summary: 'Queue a normalized event for delivery to Apache Fineract',
      mode: 'write',
      statements: [
        `INSERT INTO {{schema}}.stream_events
          (source_type, source_ref, event_type, aggregate_type, aggregate_id, idempotency_key, payload, target_endpoint)
         VALUES
          (:source_type, :source_ref, :event_type, :aggregate_type, :aggregate_id, :idempotency_key, :payload, :target_endpoint)
         RETURNING *`,
      ],
      params: [
        { name: 'source_type', in: 'body', required: true },
        { name: 'source_ref', in: 'body', required: false },
        { name: 'event_type', in: 'body', required: true },
        { name: 'aggregate_type', in: 'body', required: true },
        { name: 'aggregate_id', in: 'body', required: false },
        { name: 'idempotency_key', in: 'body', required: false },
        { name: 'payload', in: 'body', type: 'json', required: true },
        { name: 'target_endpoint', in: 'body', required: true },
      ],
    },
    {
      method: 'POST',
      path: 'stream_events/:id/mark-delivered',
      summary: 'Mark a Fineract stream event as delivered',
      mode: 'write',
      statements: [
        `UPDATE {{schema}}.stream_events
            SET status = 'delivered', delivered_at = now(), error = null
          WHERE id = :id
          RETURNING *`,
      ],
      params: [{ name: 'id', in: 'path', required: true }],
    },
    listEp('api_mappings', 'created_at'),
    createEp('api_mappings', [
      { name: 'event_type' },
      { name: 'fineract_resource' },
      { name: 'fineract_method' },
      { name: 'fineract_path' },
      { name: 'transform', type: 'json', required: false },
    ]),
    listEp('sync_runs', 'started_at'),
    {
      method: 'POST',
      path: 'sync_runs',
      summary: 'Start a data-source to Fineract sync run',
      mode: 'write',
      statements: [`INSERT INTO {{schema}}.sync_runs (source_ref) VALUES (:source_ref) RETURNING *`],
      params: [{ name: 'source_ref', in: 'body', required: false }],
    },
    {
      method: 'POST',
      path: 'sync_runs/:id/finish',
      summary: 'Finish a Fineract sync run with counts and final status',
      mode: 'write',
      statements: [
        `UPDATE {{schema}}.sync_runs
            SET status = :status, counts = :counts, error = :error, finished_at = now()
          WHERE id = :id
          RETURNING *`,
      ],
      params: [
        { name: 'id', in: 'path', required: true },
        { name: 'status', in: 'body', required: true },
        { name: 'counts', in: 'body', type: 'json', required: false },
        { name: 'error', in: 'body', required: false },
      ],
    },
  ],
}

/** Mutable so tests can override versions/tables to drive the upgrade diff path. */
export const APP_CATALOG: Record<string, AppDef> = {
  'apache-fineract': apacheFineract,
}

export function getApp(appId: string): AppDef | null {
  return APP_CATALOG[appId] ?? null
}

export function listApps(): AppDef[] {
  return Object.values(APP_CATALOG)
}
