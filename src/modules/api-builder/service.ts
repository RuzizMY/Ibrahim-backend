import { and, eq } from 'drizzle-orm'
import { runtimePublicUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { apiCollections, apiEnvironments, deployedEndpoints, mockServers, workspaces } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { slugify } from '../../lib/ids.js'
import { vault } from '../../lib/vault.js'
import type {
  CollectionItem,
  CollectionVariable,
  ApiRequestItem,
  EndpointAuth,
  EndpointParam,
  EndpointSource,
  EnvVariable,
} from './schemas.js'

export type ApiCollectionRow = typeof apiCollections.$inferSelect
export type ApiEnvironmentRow = typeof apiEnvironments.$inferSelect
export type MockServerRow = typeof mockServers.$inferSelect
export type DeployedEndpointRow = typeof deployedEndpoints.$inferSelect

export interface CollectionShare {
  members: Array<{ userId: string; access: 'view' | 'edit' }>
  linkToken: string | null
}

// ---- loaders -------------------------------------------------------------------

export async function loadCollection(workspaceId: string, id: string): Promise<ApiCollectionRow> {
  const [row] = await db
    .select()
    .from(apiCollections)
    .where(and(eq(apiCollections.id, id), eq(apiCollections.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('api collection', id)
  return row
}

export async function loadEnvironment(workspaceId: string, id: string): Promise<ApiEnvironmentRow> {
  const [row] = await db
    .select()
    .from(apiEnvironments)
    .where(and(eq(apiEnvironments.id, id), eq(apiEnvironments.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('api environment', id)
  return row
}

export async function loadMockServer(workspaceId: string, id: string): Promise<MockServerRow> {
  const [row] = await db
    .select()
    .from(mockServers)
    .where(and(eq(mockServers.id, id), eq(mockServers.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('mock server', id)
  return row
}

export async function loadEndpoint(workspaceId: string, id: string): Promise<DeployedEndpointRow> {
  const [row] = await db
    .select()
    .from(deployedEndpoints)
    .where(and(eq(deployedEndpoints.id, id), eq(deployedEndpoints.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('endpoint', id)
  return row
}

/** Find a request item by id across the workspace's collection trees (§15.1). */
export async function findRequest(
  workspaceId: string,
  requestId: string,
): Promise<{ collection: ApiCollectionRow; request: ApiRequestItem }> {
  const rows = await db.select().from(apiCollections).where(eq(apiCollections.workspaceId, workspaceId))
  for (const collection of rows) {
    const request = findInTree((collection.items as CollectionItem[]) ?? [], requestId)
    if (request) return { collection, request }
  }
  throw errors.notFound('api request', requestId)
}

function findInTree(items: CollectionItem[], id: string): ApiRequestItem | null {
  for (const item of items) {
    if (item.type === 'folder') {
      const hit = findInTree(item.children, id)
      if (hit) return hit
    } else if (item.id === id) {
      return item
    }
  }
  return null
}

// ---- path handling (§15.2) -------------------------------------------------------

const SEGMENT_RE = /^[A-Za-z0-9._~-]+$/
const PARAM_SEGMENT_RE = /^:[a-zA-Z_][a-zA-Z0-9_]*$/

/**
 * Canonicalize an endpoint path to `/x/...`: accepts "top-users", "/top-users"
 * or "/x/top-users". Rejects traversal, empty/invalid segments. `:name`
 * segments declare path params.
 */
export function normalizePath(input: string): string {
  let path = input.trim()
  if (!path.startsWith('/')) path = '/' + path
  if (path === '/x' || path === '/x/') throw errors.badRequest('invalid_path', 'Path must have at least one segment')
  if (!path.startsWith('/x/')) path = '/x' + path
  path = path.replace(/\/+$/, '')
  const segments = path.split('/').slice(2) // drop '' and 'x'
  if (segments.length === 0) throw errors.badRequest('invalid_path', 'Path must have at least one segment')
  for (const seg of segments) {
    if (seg === '' ) throw errors.badRequest('invalid_path', 'Path contains an empty segment')
    if (seg === '.' || seg === '..') throw errors.badRequest('invalid_path', 'Path traversal is not allowed')
    if (!SEGMENT_RE.test(seg) && !PARAM_SEGMENT_RE.test(seg)) {
      throw errors.badRequest('invalid_path', `Invalid path segment "${seg}"`)
    }
  }
  return '/x/' + segments.join('/')
}

/** Path-param names declared by `:name` segments. */
export function pathParamNames(path: string): string[] {
  return path
    .split('/')
    .filter((seg) => PARAM_SEGMENT_RE.test(seg))
    .map((seg) => seg.slice(1))
}

/**
 * Match a concrete request path against an endpoint's stored path, binding
 * `:name` segments. Returns null when the shapes differ.
 */
export function matchPath(endpointPath: string, requestPath: string): Record<string, string> | null {
  const pattern = endpointPath.split('/')
  const actual = requestPath.split('/')
  if (pattern.length !== actual.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]!
    const a = actual[i]!
    if (PARAM_SEGMENT_RE.test(p)) {
      if (a === '') return null
      params[p.slice(1)] = decodeURIComponent(a)
    } else if (p !== a) {
      return null
    }
  }
  return params
}

// ---- :param SQL binding (§15.2, §22.5) --------------------------------------------

// :name outside `::type` casts — must start with letter/_ so :1 never matches
const SQL_PARAM_RE = /(?<![:\w]):([a-zA-Z_][a-zA-Z0-9_]*)/g

export function queryParamNames(query: string): string[] {
  const names = new Set<string>()
  for (const match of query.matchAll(SQL_PARAM_RE)) names.add(match[1]!)
  return [...names]
}

/** The SQL text(s) a source runs: one query for read, the ordered statements for write. */
export function sourceStatements(source: EndpointSource): string[] {
  return source.mode === 'write' ? source.statements ?? [] : [source.query]
}

// write statements may only be DML/SELECT — never DDL/DCL (DROP, ALTER, CREATE, TRUNCATE, GRANT…)
const WRITE_VERB_RE = /^\s*(with|select|insert|update|delete)\b/i

/**
 * Deploy-time validation: every declared param must appear as a `:param`
 * placeholder across the source's statement(s), every `:token` used must be
 * declared, and no template interpolation is allowed — bound params only
 * (§22.5). Write statements are additionally restricted to DML/SELECT verbs.
 */
export function validateSource(source: EndpointSource, path: string): void {
  const statements = sourceStatements(source)
  const inQuery = new Set<string>()
  for (const stmt of statements) {
    if (stmt.includes('${')) {
      throw errors.badRequest('interpolated_query', 'Query must use :param placeholders, not string interpolation')
    }
    if (source.mode === 'write' && !WRITE_VERB_RE.test(stmt)) {
      throw errors.badRequest('unsafe_statement', 'Write statements must be INSERT/UPDATE/DELETE/SELECT/WITH — no DDL')
    }
    for (const name of queryParamNames(stmt)) inQuery.add(name)
  }

  const declared = new Set(source.params.map((p) => p.name))
  if (declared.size !== source.params.length) {
    throw errors.badRequest('duplicate_param', 'Duplicate param name in source.params')
  }
  for (const p of source.params) {
    if (!inQuery.has(p.name)) {
      throw errors.badRequest('unbound_param', `Declared param "${p.name}" does not appear as :${p.name} in the query`)
    }
  }
  for (const name of inQuery) {
    if (!declared.has(name)) {
      throw errors.badRequest('undeclared_param', `Query references :${name} but it is not declared in source.params`)
    }
  }
  const pathNames = new Set(pathParamNames(path))
  for (const p of source.params) {
    if (p.in === 'path' && !pathNames.has(p.name)) {
      throw errors.badRequest('missing_path_param', `Param "${p.name}" is declared in:"path" but the path has no :${p.name} segment`)
    }
  }
}

export interface BoundQuery {
  query: string
  params: unknown[]
}

/** Runtime binding: `:name` occurrences become driver placeholders ($N / ?) — never concatenated. */
export function bindQuery(query: string, values: Record<string, unknown>, dialect: 'postgresql' | 'mysql'): BoundQuery {
  const params: unknown[] = []
  const bound = query.replace(SQL_PARAM_RE, (_m, name: string) => {
    if (!(name in values)) throw errors.badRequest('missing_param', `No value for :${name}`)
    params.push(values[name])
    return dialect === 'postgresql' ? `$${params.length}` : '?'
  })
  return { query: bound, params }
}

/** Validate + coerce a raw query/path string per the declared param type. */
export function coerceParam(param: EndpointParam, raw: string): string | number | boolean {
  switch (param.type) {
    case 'number': {
      const n = Number(raw)
      if (raw.trim() === '' || Number.isNaN(n)) {
        throw errors.badRequest('invalid_param', `Param "${param.name}" must be a number`)
      }
      return n
    }
    case 'boolean': {
      if (raw === 'true' || raw === '1') return true
      if (raw === 'false' || raw === '0') return false
      throw errors.badRequest('invalid_param', `Param "${param.name}" must be a boolean`)
    }
    default:
      return raw
  }
}

/** Validate + coerce a raw JSON body value (`in: 'body'`) per the declared param type. */
export function coerceBodyParam(param: EndpointParam, raw: unknown): unknown {
  if (param.type === 'json') {
    if (typeof raw !== 'string') return raw
    try {
      return JSON.parse(raw)
    } catch {
      throw errors.badRequest('invalid_param', `Param "${param.name}" must be valid JSON`)
    }
  }
  if (typeof raw === 'string') return coerceParam(param, raw)
  switch (param.type) {
    case 'number':
      if (typeof raw === 'number' && !Number.isNaN(raw)) return raw
      throw errors.badRequest('invalid_param', `Param "${param.name}" must be a number`)
    case 'boolean':
      if (typeof raw === 'boolean') return raw
      throw errors.badRequest('invalid_param', `Param "${param.name}" must be a boolean`)
    default:
      return String(raw)
  }
}

// ---- serialization ---------------------------------------------------------------

/** Auth for output: secret material never leaves the vault — presence flag only. */
function serializeAuth(auth: EndpointAuth): Record<string, unknown> {
  if (auth.mode === 'jwt') {
    const { secretRef, ...rest } = auth
    return { ...rest, secret: secretRef ? { set: true } : undefined }
  }
  return { ...auth }
}

export async function workspaceSlug(workspaceId: string): Promise<string | null> {
  const [row] = await db
    .select({ slug: workspaces.slug })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1)
  return row?.slug ?? null
}

/** Public URL: workspace-subdomain of the runtime origin (§15.2 `https://<workspace>.ibrahim.app/x/...`). */
export function endpointUrl(slug: string | null, path: string): string {
  const base = new URL(runtimePublicUrl())
  if (slug) base.hostname = `${slug}.${base.hostname}`
  base.pathname = path
  return base.toString()
}

export const serializeEndpoint = (row: DeployedEndpointRow, slug: string | null) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  requestId: (row.requestRef as { requestId?: string } | null)?.requestId ?? null,
  path: row.path,
  method: row.method,
  source: row.source,
  auth: serializeAuth(row.auth as EndpointAuth),
  cache: row.cache,
  cors: row.cors,
  environment: row.environment,
  status: row.status,
  rateLimitRps: row.rateLimitRps,
  url: endpointUrl(slug, row.path),
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Secret variable/env values never serialize — masked as `{ set: true }` (§15.1/§15.4). */
const maskVariable = (v: CollectionVariable | EnvVariable) =>
  v.secret ? { key: v.key, secret: true, enabled: v.enabled, value: { set: true } } : { ...v }

export const serializeCollection = (row: ApiCollectionRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  items: row.items,
  variables: ((row.variables as CollectionVariable[]) ?? []).map(maskVariable),
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export const serializeEnvironment = (row: ApiEnvironmentRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  values: ((row.values as EnvVariable[]) ?? []).map(maskVariable),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Public serving root `<runtime origin>/m/<slug>` (§15.5). */
export function mockBaseUrl(slug: string): string {
  const base = new URL(runtimePublicUrl())
  base.pathname = `/m/${slug}`
  return base.toString().replace(/\/$/, '')
}

export const serializeMockServer = (row: MockServerRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  slug: row.slug,
  baseUrl: mockBaseUrl(row.slug),
  routes: row.routes,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Globally-unique mock slug (the `/m/<slug>` path carries no workspace context). */
export async function uniqueMockSlug(name: string): Promise<string> {
  const base = slugify(name) || 'mock'
  for (let i = 0; i < 50; i++) {
    const slug = i === 0 ? base : `${base}-${i}`
    const [existing] = await db.select({ id: mockServers.id }).from(mockServers).where(eq(mockServers.slug, slug)).limit(1)
    if (!existing) return slug
  }
  return `${base}-${Date.now()}`
}

/** Write secret values to the vault, strip them from the jsonb we persist (§15.1/§15.4). */
export async function splitSecrets<T extends { key: string; value: string; secret: boolean; enabled: boolean }>(
  ownerType: 'api_collection' | 'api_environment',
  workspaceId: string,
  ownerId: string,
  vars: T[],
): Promise<T[]> {
  await vault.removeAll(ownerType, ownerId)
  const stored: T[] = []
  for (const v of vars) {
    if (v.secret) {
      await vault.put(workspaceId, ownerType, ownerId, v.key, v.value)
      stored.push({ ...v, value: '' })
    } else {
      stored.push(v)
    }
  }
  return stored
}

/** Resolve stored variables to a plain key→value map, pulling secret values back from the vault. */
export async function resolveVariables(
  ownerType: 'api_collection' | 'api_environment',
  ownerId: string,
  vars: Array<{ key: string; value: string; secret: boolean; enabled: boolean }>,
): Promise<Record<string, string>> {
  const secrets = vars.some((v) => v.secret && v.enabled)
    ? await vault.getAll(ownerType, ownerId)
    : {}
  const out: Record<string, string> = {}
  for (const v of vars) {
    if (!v.enabled) continue
    out[v.key] = v.secret ? (secrets[v.key] ?? '') : v.value
  }
  return out
}

/** Substitute `{{key}}` occurrences from a resolved variable map (§15.4). Unknown keys stay literal. */
export function substituteVars(input: string, vars: Record<string, string>): string {
  return input.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (m, key: string) =>
    key in vars ? vars[key]! : m,
  )
}
