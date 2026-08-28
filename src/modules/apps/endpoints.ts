import { and, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { apiCollections, deployedEndpoints } from '../../db/schema/api-builder.js'
import type { CollectionItem, EndpointParam, EndpointSource } from '../api-builder/schemas.js'
import { normalizePath, validateSource } from '../api-builder/service.js'
import type { AppDef, AppEndpointDef, AppEndpointParam } from './catalog.js'
import type { Dialect } from './ddl.js'

/**
 * App API seeding (§18, plan 14) — turn an installed app's `AppEndpointDef`s
 * into live `deployed_endpoints` rows served at `/x/<schema>/<path>`. The
 * `{{schema}}` placeholder is replaced with the install's real, dialect-quoted
 * schema so the seeded SQL targets the freshly-created tables. Rows are tagged
 * with `appInstallId` so uninstall/upgrade can remove them.
 */

type EndpointInsert = typeof deployedEndpoints.$inferInsert

const DEFAULT_CACHE = { enabled: false, ttlSeconds: 60, strategy: 'in-memory', varyByQuery: true, varyByAuth: false }
const DEFAULT_CORS = { origins: [], methods: [], headers: [], credentials: false, maxAgeSeconds: 600 }

const quoteSchema = (schema: string, dialect: Dialect): string =>
  dialect === 'postgresql' ? `"${schema}"` : `\`${schema}\``

/** Substitute `{{schema}}`; MySQL lacks `RETURNING` on DML, so strip it there (row echo degrades to affected count). */
function applySchema(sql: string, schema: string, dialect: Dialect): string {
  const out = sql.replaceAll('{{schema}}', quoteSchema(schema, dialect))
  return dialect === 'mysql' ? out.replace(/\s+returning\s+\*/gi, '') : out
}

function toSource(ep: AppEndpointDef, datasourceId: string, schema: string, dialect: Dialect): EndpointSource {
  const params: EndpointParam[] = (ep.params ?? []).map((p) => ({
    name: p.name,
    in: p.in,
    type: p.type ?? 'string',
    required: p.required ?? false,
  }))
  if (ep.mode === 'write') {
    return {
      kind: 'sql',
      datasourceId,
      mode: 'write',
      query: '',
      statements: (ep.statements ?? []).map((s) => applySchema(s, schema, dialect)),
      params,
    }
  }
  return { kind: 'sql', datasourceId, mode: 'read', query: applySchema(ep.query ?? '', schema, dialect), params }
}

interface SeedInput {
  workspaceId: string
  appInstallId: string
  dataSourceId: string
  schemaName: string
  dialect: Dialect
  createdBy: string | null
}

/** Build the `deployed_endpoints` rows for an app install (validated, ready to insert). */
export function buildInstallEndpoints(app: AppDef, input: SeedInput): EndpointInsert[] {
  return app.endpoints.map((ep) => {
    const path = normalizePath(`${input.schemaName}/${ep.path}`)
    const source = toSource(ep, input.dataSourceId, input.schemaName, input.dialect)
    validateSource(source, path) // fail fast on authoring mistakes (unbound/undeclared params)
    return {
      workspaceId: input.workspaceId,
      appInstallId: input.appInstallId,
      path,
      method: ep.method,
      source,
      auth: { mode: 'none' },
      cache: DEFAULT_CACHE,
      cors: DEFAULT_CORS,
      environment: 'production' as const,
      status: 'deployed' as const,
      rateLimitRps: 100,
      createdBy: input.createdBy,
    }
  })
}

/** Insert the seeded endpoints (called by the installer after DDL verify). */
export async function seedInstallEndpoints(app: AppDef, input: SeedInput): Promise<number> {
  const rows = buildInstallEndpoints(app, input)
  if (rows.length === 0) return 0
  await db.insert(deployedEndpoints).values(rows)
  return rows.length
}

/** Remove every endpoint an install seeded (uninstall, or before re-seeding on upgrade). */
export async function removeInstallEndpoints(workspaceId: string, appInstallId: string): Promise<void> {
  await db
    .delete(deployedEndpoints)
    .where(and(eq(deployedEndpoints.workspaceId, workspaceId), eq(deployedEndpoints.appInstallId, appInstallId)))
}

// ---- API Builder collection (a testable mirror of the seeded API) --------------------

type CollectionInsert = typeof apiCollections.$inferInsert

const itemId = (appId: string, ep: AppEndpointDef): string =>
  `${appId}-${ep.method}-${ep.path}`.replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 100)

/** Placeholder body value per declared type, so write requests come pre-filled with the right shape. */
const sampleValue = (p: AppEndpointParam): string | number | boolean =>
  p.type === 'number' ? 0 : p.type === 'boolean' ? false : ''

/** Turn one seeded endpoint into an HTTP request item that calls the live `/x/...` URL. */
function toRequestItem(app: AppDef, ep: AppEndpointDef, schema: string): CollectionItem {
  const path = normalizePath(`${schema}/${ep.path}`)
  const params = ep.params ?? []
  const headers = [{ name: 'X-Workspace-Id', value: '{{workspaceId}}', enabled: true }]
  if (ep.mode === 'write') headers.push({ name: 'Content-Type', value: 'application/json', enabled: true })
  const bodyParams = params.filter((p) => p.in === 'body')
  const body =
    ep.mode === 'write' && bodyParams.length > 0
      ? JSON.stringify(Object.fromEntries(bodyParams.map((p) => [p.name, sampleValue(p)])), null, 2)
      : undefined
  return {
    type: 'http',
    id: itemId(app.id, ep),
    name: ep.summary,
    method: ep.method,
    // {{baseUrl}} + {{workspaceId}} resolve from the collection variables below (runtime uses the header)
    url: `{{baseUrl}}${path}`,
    headers,
    query: params.filter((p) => p.in === 'query').map((p) => ({ name: p.name, value: '', enabled: true })),
    ...(body !== undefined ? { body } : {}),
    auth: { type: 'none' },
  }
}

/** Build the `api_collections` row mirroring an app install's seeded API (one request per endpoint). */
export function buildInstallCollection(app: AppDef, input: SeedInput): CollectionInsert {
  const baseUrl = config.PUBLIC_URL.replace(/\/$/, '')
  return {
    workspaceId: input.workspaceId,
    appInstallId: input.appInstallId,
    name: `${app.name} (${input.schemaName})`,
    items: app.endpoints.map((ep) => toRequestItem(app, ep, input.schemaName)),
    variables: [
      { key: 'baseUrl', value: baseUrl, secret: false, enabled: true },
      { key: 'workspaceId', value: input.workspaceId, secret: false, enabled: true },
    ],
    createdBy: input.createdBy,
  }
}

/** Insert the mirror collection (called by the installer alongside endpoint seeding). */
export async function seedInstallCollection(app: AppDef, input: SeedInput): Promise<void> {
  await db.insert(apiCollections).values(buildInstallCollection(app, input))
}

/** Remove the mirror collection an install created (uninstall / before re-seed on upgrade). */
export async function removeInstallCollection(workspaceId: string, appInstallId: string): Promise<void> {
  await db
    .delete(apiCollections)
    .where(and(eq(apiCollections.workspaceId, workspaceId), eq(apiCollections.appInstallId, appInstallId)))
}
