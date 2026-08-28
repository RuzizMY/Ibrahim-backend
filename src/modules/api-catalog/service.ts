import { createHash } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import {
  catalogApis,
  catalogEndpoints,
  catalogEvents,
  catalogSchemas,
  catalogSpecVersions,
} from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { slugify } from '../../lib/ids.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { parseSpec } from './parsers/index.js'
import type { UnifiedSpec } from './parsers/types.js'
import type { SpecSource } from './schemas.js'

/** PLAN_4 P1 — API catalog ingest + read helpers. */

export type CatalogApiRow = typeof catalogApis.$inferSelect
export type SpecVersionRow = typeof catalogSpecVersions.$inferSelect
export type CatalogEndpointRow = typeof catalogEndpoints.$inferSelect
export type CatalogSchemaRow = typeof catalogSchemas.$inferSelect
export type CatalogEventRow = typeof catalogEvents.$inferSelect

/** Postgres caps a statement at 65535 bind parameters; endpoints bind ~15 each. */
const INSERT_CHUNK = 400

// ---- loaders ---------------------------------------------------------------------

export async function loadApi(workspaceId: string, id: string): Promise<CatalogApiRow> {
  const [row] = await db
    .select()
    .from(catalogApis)
    .where(and(eq(catalogApis.id, id), eq(catalogApis.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('catalog api', id)
  return row
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The explorer routes by slug; a uuid also resolves. */
export async function loadApiBySlugOrId(workspaceId: string, ref: string): Promise<CatalogApiRow> {
  const [bySlug] = await db
    .select()
    .from(catalogApis)
    .where(and(eq(catalogApis.slug, ref), eq(catalogApis.workspaceId, workspaceId)))
    .limit(1)
  if (bySlug) return bySlug
  if (UUID_RE.test(ref)) return loadApi(workspaceId, ref)
  throw errors.notFound('catalog api', ref)
}

export async function loadSpecVersion(workspaceId: string, id: string): Promise<SpecVersionRow> {
  const [row] = await db
    .select()
    .from(catalogSpecVersions)
    .where(and(eq(catalogSpecVersions.id, id), eq(catalogSpecVersions.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('spec version', id)
  return row
}

/**
 * Resolve the `version` query param: a spec-version id, or "current"/omitted for
 * the API's promoted revision.
 */
export async function resolveVersion(api: CatalogApiRow, ref?: string): Promise<SpecVersionRow> {
  if (ref && ref !== 'current') {
    const row = await loadSpecVersion(api.workspaceId, ref)
    if (row.apiId !== api.id) throw errors.notFound('spec version', ref)
    return row
  }
  if (!api.currentVersionId) {
    throw errors.badRequest('no_current_version', 'This API has no imported specification yet')
  }
  return loadSpecVersion(api.workspaceId, api.currentVersionId)
}

// ---- source fetching ---------------------------------------------------------------

/** Build the raw-file URL for a git source. Public hosts only in P1. */
function gitRawUrl(source: Extract<SpecSource, { kind: 'git' }>): string {
  const repo = source.repo.replace(/^\/+|\/+$/g, '')
  const path = source.path.replace(/^\/+/, '')
  return source.provider === 'github'
    ? `https://raw.githubusercontent.com/${repo}/${source.ref}/${path}`
    : `https://gitlab.com/${repo}/-/raw/${source.ref}/${path}`
}

/** Fetch a spec body through the SSRF guard, refusing anything over the size cap. */
async function fetchSpecBody(workspaceId: string, rawUrl: string): Promise<string> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw errors.badRequest('invalid_url', 'Specification URL is not a valid absolute URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw errors.badRequest('invalid_url', 'Only http(s) specification URLs are supported')
  }

  const res = await guardedFetch(workspaceId, url, {
    method: 'GET',
    headers: { accept: 'application/json, application/yaml, text/yaml, text/plain;q=0.9, */*;q=0.8' },
    timeoutMs: config.API_CATALOG_FETCH_TIMEOUT_MS,
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw errors.badRequest('fetch_failed', `Specification source responded ${res.status}`, { status: res.status })
  }
  const declared = Number(res.headers.get('content-length') ?? '0')
  if (declared > config.API_CATALOG_MAX_BYTES) {
    await res.body?.cancel()
    throw errors.badRequest('spec_too_large', `Specifications are capped at ${config.API_CATALOG_MAX_BYTES} bytes`)
  }
  const text = await res.text()
  assertSize(text)
  return text
}

export function assertSize(raw: string): void {
  if (Buffer.byteLength(raw, 'utf8') > config.API_CATALOG_MAX_BYTES) {
    throw errors.badRequest('spec_too_large', `Specifications are capped at ${config.API_CATALOG_MAX_BYTES} bytes`)
  }
}

/** Resolve any source kind to the spec body plus the metadata stored on the version row. */
export async function readSource(
  workspaceId: string,
  source: SpecSource,
): Promise<{ raw: string; sourceMeta: Record<string, unknown> }> {
  if (source.kind === 'upload') {
    assertSize(source.content)
    return { raw: source.content, sourceMeta: source.filename ? { filename: source.filename } : {} }
  }
  if (source.kind === 'url') {
    return { raw: await fetchSpecBody(workspaceId, source.url), sourceMeta: { url: source.url } }
  }
  const url = gitRawUrl(source)
  return {
    raw: await fetchSpecBody(workspaceId, url),
    sourceMeta: { provider: source.provider, repo: source.repo, path: source.path, ref: source.ref, url },
  }
}

// ---- ingest ---------------------------------------------------------------------------

const sha256 = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('hex')

async function insertChunked<T>(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  table: typeof catalogEndpoints | typeof catalogSchemas | typeof catalogEvents,
  rows: T[],
): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    // drizzle rejects an empty values() array — the loop bound already guarantees non-empty
    await tx.insert(table as never).values(rows.slice(i, i + INSERT_CHUNK) as never)
  }
}

export interface ImportResult {
  api: CatalogApiRow
  version: SpecVersionRow
  apiCreated: boolean
  /** true when the same bytes were already stored under this version */
  unchanged: boolean
  counts: { endpoints: number; schemas: number; events: number }
  warnings: string[]
}

export interface ImportInput {
  workspaceId: string
  userId: string
  apiId?: string
  name?: string
  slug?: string
  format?: UnifiedSpec['format']
  source: SpecSource
  setCurrent: boolean
}

/**
 * Parse a specification and persist it as a spec version plus its normalized
 * children. Revisions are keyed by content hash: identical bytes resolve to the
 * existing revision (`unchanged: true`, children left alone), any change forks a
 * new revision even when `info.version` is unchanged.
 */
export async function importSpec(input: ImportInput): Promise<ImportResult> {
  const { raw, sourceMeta } = await readSource(input.workspaceId, input.source)
  const { spec, rawFormat } = parseSpec(raw, input.format)

  // ---- resolve or create the owning API
  let api: CatalogApiRow
  let apiCreated = false
  if (input.apiId) {
    api = await loadApi(input.workspaceId, input.apiId)
  } else {
    const slug = input.slug ?? slugify(input.name ?? spec.title)
    if (!slug) throw errors.badRequest('invalid_slug', 'Could not derive a slug from the specification title')
    const [existing] = await db
      .select()
      .from(catalogApis)
      .where(and(eq(catalogApis.slug, slug), eq(catalogApis.workspaceId, input.workspaceId)))
      .limit(1)
    if (existing) {
      api = existing
    } else {
      const [created] = await db
        .insert(catalogApis)
        .values({
          workspaceId: input.workspaceId,
          slug,
          name: input.name ?? spec.title,
          description: spec.description ?? null,
          kind: spec.kind,
          createdBy: input.userId,
        })
        .returning()
      if (!created) throw errors.internal('catalog api insert failed')
      api = created
      apiCreated = true
    }
  }

  // revision identity is the content hash — same bytes, same revision, whatever
  // `info.version` says; different bytes always fork a new revision
  const digest = sha256(raw)
  const [priorVersion] = await db
    .select()
    .from(catalogSpecVersions)
    .where(and(eq(catalogSpecVersions.apiId, api.id), eq(catalogSpecVersions.sha256, digest)))
    .limit(1)
  const unchanged = priorVersion !== undefined

  const versionValues = {
    workspaceId: input.workspaceId,
    apiId: api.id,
    version: spec.version,
    format: spec.format,
    specVersion: spec.specVersion,
    sourceKind: input.source.kind,
    source: sourceMeta,
    rawFormat,
    raw,
    sha256: digest,
    title: spec.title,
    description: spec.description ?? null,
    servers: spec.servers,
    securitySchemes: spec.securitySchemes,
    warnings: spec.warnings,
    createdBy: input.userId,
  }

  const version = await db.transaction(async (tx) => {
    let row: SpecVersionRow | undefined
    if (priorVersion) {
      // identical bytes: the normalized children already match, so only the
      // provenance is refreshed (a resync may have moved to a new URL/ref)
      ;[row] = await tx
        .update(catalogSpecVersions)
        .set({ sourceKind: versionValues.sourceKind, source: versionValues.source })
        .where(eq(catalogSpecVersions.id, priorVersion.id))
        .returning()
    } else {
      ;[row] = await tx.insert(catalogSpecVersions).values(versionValues).returning()
    }
    if (!row) throw errors.internal('spec version write failed')
    const versionId = row.id

    if (!unchanged) {
      const base = { workspaceId: input.workspaceId, apiId: api.id, specVersionId: versionId }
      await insertChunked(
        tx,
        catalogEndpoints,
        spec.endpoints.map((e) => ({
          ...base,
          method: e.method,
          path: e.path,
          operationId: e.operationId ?? null,
          summary: e.summary ?? null,
          description: e.description ?? null,
          tags: e.tags,
          deprecated: e.deprecated,
          parameters: e.parameters,
          requestBody: e.requestBody,
          responses: e.responses,
          security: e.security,
          servers: e.servers.length > 0 ? e.servers : spec.servers,
        })),
      )
      await insertChunked(
        tx,
        catalogSchemas,
        spec.schemas.map((s) => ({
          ...base,
          name: s.name,
          ref: s.ref,
          kind: s.kind,
          description: s.description ?? null,
          definition: s.definition ?? {},
          example: s.example ?? null,
        })),
      )
      await insertChunked(
        tx,
        catalogEvents,
        spec.events.map((ev) => ({
          ...base,
          channel: ev.channel,
          operation: ev.operation,
          messageName: ev.messageName,
          summary: ev.summary ?? null,
          description: ev.description ?? null,
          payload: ev.payload ?? {},
          bindings: ev.bindings ?? {},
        })),
      )
    }

    if (input.setCurrent) {
      await tx
        .update(catalogSpecVersions)
        .set({ isCurrent: false })
        .where(eq(catalogSpecVersions.apiId, api.id))
      await tx.update(catalogSpecVersions).set({ isCurrent: true }).where(eq(catalogSpecVersions.id, versionId))
      await tx.update(catalogApis).set({ currentVersionId: versionId }).where(eq(catalogApis.id, api.id))
      row = { ...row, isCurrent: true }
    }
    return row
  })

  // reflect the promotion without a second read
  const finalApi = input.setCurrent ? { ...api, currentVersionId: version.id } : api

  return {
    api: finalApi,
    version,
    apiCreated,
    unchanged,
    counts: { endpoints: spec.endpoints.length, schemas: spec.schemas.length, events: spec.events.length },
    warnings: spec.warnings,
  }
}

/** Promote an already-imported revision to the API's current version. */
export async function promoteVersion(api: CatalogApiRow, version: SpecVersionRow): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.update(catalogSpecVersions).set({ isCurrent: false }).where(eq(catalogSpecVersions.apiId, api.id))
    await tx.update(catalogSpecVersions).set({ isCurrent: true }).where(eq(catalogSpecVersions.id, version.id))
    await tx.update(catalogApis).set({ currentVersionId: version.id }).where(eq(catalogApis.id, api.id))
  })
}

/** Delete a revision and its children, clearing the API pointer when it was current. */
export async function deleteVersion(api: CatalogApiRow, version: SpecVersionRow): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(catalogEndpoints).where(eq(catalogEndpoints.specVersionId, version.id))
    await tx.delete(catalogSchemas).where(eq(catalogSchemas.specVersionId, version.id))
    await tx.delete(catalogEvents).where(eq(catalogEvents.specVersionId, version.id))
    await tx.delete(catalogSpecVersions).where(eq(catalogSpecVersions.id, version.id))
    if (api.currentVersionId === version.id) {
      const [next] = await tx
        .select()
        .from(catalogSpecVersions)
        .where(eq(catalogSpecVersions.apiId, api.id))
        .limit(1)
      if (next) {
        await tx.update(catalogSpecVersions).set({ isCurrent: true }).where(eq(catalogSpecVersions.id, next.id))
      }
      await tx.update(catalogApis).set({ currentVersionId: next?.id ?? null }).where(eq(catalogApis.id, api.id))
    }
  })
}

/** Delete an API and everything hanging off it. */
export async function deleteApi(api: CatalogApiRow): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(catalogEndpoints).where(eq(catalogEndpoints.apiId, api.id))
    await tx.delete(catalogSchemas).where(eq(catalogSchemas.apiId, api.id))
    await tx.delete(catalogEvents).where(eq(catalogEvents.apiId, api.id))
    await tx.delete(catalogSpecVersions).where(eq(catalogSpecVersions.apiId, api.id))
    await tx.delete(catalogApis).where(eq(catalogApis.id, api.id))
  })
}

// ---- serializers --------------------------------------------------------------------

export const serializeApi = (row: CatalogApiRow) => ({
  id: row.id,
  slug: row.slug,
  name: row.name,
  description: row.description,
  kind: row.kind,
  observeServiceId: row.observeServiceId,
  currentVersionId: row.currentVersionId,
  tags: row.tags,
  metricsBinding: row.metricsBinding,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** `raw` is deliberately omitted — it is served by the dedicated /raw route. */
export const serializeVersion = (row: SpecVersionRow) => ({
  id: row.id,
  apiId: row.apiId,
  version: row.version,
  format: row.format,
  specVersion: row.specVersion,
  sourceKind: row.sourceKind,
  source: row.source,
  rawFormat: row.rawFormat,
  sha256: row.sha256,
  sizeBytes: Buffer.byteLength(row.raw, 'utf8'),
  title: row.title,
  description: row.description,
  servers: row.servers,
  securitySchemes: row.securitySchemes,
  warnings: row.warnings,
  isCurrent: row.isCurrent,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export const serializeEndpoint = (row: CatalogEndpointRow) => ({
  id: row.id,
  apiId: row.apiId,
  specVersionId: row.specVersionId,
  method: row.method,
  path: row.path,
  operationId: row.operationId,
  summary: row.summary,
  description: row.description,
  tags: row.tags,
  deprecated: row.deprecated,
  parameters: row.parameters,
  requestBody: row.requestBody,
  responses: row.responses,
  security: row.security,
  servers: row.servers,
})

export const serializeSchema = (row: CatalogSchemaRow) => ({
  id: row.id,
  apiId: row.apiId,
  specVersionId: row.specVersionId,
  name: row.name,
  ref: row.ref,
  kind: row.kind,
  description: row.description,
  definition: row.definition,
  example: row.example,
})

export const serializeEvent = (row: CatalogEventRow) => ({
  id: row.id,
  apiId: row.apiId,
  specVersionId: row.specVersionId,
  channel: row.channel,
  operation: row.operation,
  messageName: row.messageName,
  summary: row.summary,
  description: row.description,
  payload: row.payload,
  bindings: row.bindings,
})
