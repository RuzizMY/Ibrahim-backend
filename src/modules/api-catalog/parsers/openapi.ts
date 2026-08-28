import { errors } from '../../../lib/errors.js'
import {
  UNVERSIONED,
  type ParameterLocation,
  type UnifiedBody,
  type UnifiedEndpoint,
  type UnifiedParameter,
  type UnifiedResponse,
  type UnifiedSchema,
  type UnifiedSpec,
} from './types.js'

/**
 * PLAN_4 P1 — OpenAPI 3.x / Swagger 2.0 → `UnifiedSpec`.
 *
 * Local `$ref`s are resolved only where the normalized model needs a concrete
 * value (parameter objects, response objects, generated examples). Schema
 * fragments themselves are stored WITH their `$ref`s intact so the schema
 * explorer can render clickable cross-links instead of an inlined blob.
 *
 * Distinct from `api-builder/openapi.ts`, which flattens the same input into
 * mock-server routes and keeps no structure.
 */

interface OpenApiDoc {
  openapi?: string
  swagger?: string
  info?: { title?: string; version?: string; description?: string }
  servers?: { url?: string }[]
  host?: string
  basePath?: string
  schemes?: string[]
  consumes?: string[]
  produces?: string[]
  paths?: Record<string, unknown>
  components?: {
    schemas?: Record<string, unknown>
    securitySchemes?: Record<string, unknown>
  }
  definitions?: Record<string, unknown>
  securityDefinitions?: Record<string, unknown>
  security?: unknown[]
  tags?: { name?: string; description?: string }[]
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']
const PARAM_LOCATIONS: ParameterLocation[] = ['path', 'query', 'header', 'cookie']
const MAX_DEPTH = 8
/** guards against a spec (hand-written or generated) blowing up the row count */
const MAX_OPERATIONS = 5_000
const MAX_SCHEMAS = 5_000

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Resolve a local `$ref` (`#/components/schemas/X`, `#/definitions/X`) against the doc. */
function resolveRef(doc: OpenApiDoc, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined // external refs are not followed (P1)
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cur: unknown = doc
  for (const p of parts) {
    if (isRecord(cur) && p in cur) cur = cur[p]
    else return undefined
  }
  return cur
}

/** Follow a chain of `$ref`s until a concrete object is reached (depth-guarded). */
function deref(doc: OpenApiDoc, node: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH || !isRecord(node)) return node
  if (typeof node.$ref === 'string') return deref(doc, resolveRef(doc, node.$ref), depth + 1)
  return node
}

/** Build a representative example value from a JSON schema (depth-guarded). */
function exampleFromSchema(doc: OpenApiDoc, schema: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH || !isRecord(schema)) return null
  if (typeof schema.$ref === 'string') return exampleFromSchema(doc, resolveRef(doc, schema.$ref), depth + 1)
  if ('example' in schema) return schema.example
  if ('default' in schema) return schema.default
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0]
  for (const key of ['allOf', 'oneOf', 'anyOf'] as const) {
    const variants = schema[key]
    if (Array.isArray(variants) && variants.length > 0) {
      if (key !== 'allOf') return exampleFromSchema(doc, variants[0], depth + 1)
      const merged: Record<string, unknown> = {}
      for (const v of variants) {
        const part = exampleFromSchema(doc, v, depth + 1)
        if (isRecord(part)) Object.assign(merged, part)
      }
      return merged
    }
  }
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type
  if (type === 'object' || schema.properties) {
    const props = isRecord(schema.properties) ? schema.properties : {}
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(props)) out[key] = exampleFromSchema(doc, val, depth + 1)
    return out
  }
  if (type === 'array') return [exampleFromSchema(doc, schema.items, depth + 1)]
  switch (type) {
    case 'string':
      return typeof schema.format === 'string' ? schema.format : 'string'
    case 'integer':
    case 'number':
      return 0
    case 'boolean':
      return true
    default:
      return null
  }
}

/** `example` wins over `examples`; fall back to synthesizing one from the schema. */
function mediaExample(doc: OpenApiDoc, media: Record<string, unknown>): unknown {
  if ('example' in media) return media.example
  if (isRecord(media.examples)) {
    const first = Object.values(media.examples)[0]
    const resolved = deref(doc, first)
    if (isRecord(resolved) && 'value' in resolved) return resolved.value
    if (resolved !== undefined) return resolved
  }
  if (media.schema) return exampleFromSchema(doc, media.schema, 0)
  return null
}

// ---- servers -------------------------------------------------------------------

function collectServers(doc: OpenApiDoc): string[] {
  if (Array.isArray(doc.servers)) {
    return doc.servers.map((s) => s?.url).filter((u): u is string => typeof u === 'string' && u.length > 0)
  }
  // Swagger 2: host + basePath + schemes
  if (doc.host) {
    const schemes = Array.isArray(doc.schemes) && doc.schemes.length > 0 ? doc.schemes : ['https']
    return schemes.map((scheme) => `${scheme}://${doc.host}${doc.basePath ?? ''}`)
  }
  return doc.basePath ? [doc.basePath] : []
}

function operationServers(operation: Record<string, unknown>, pathItem: Record<string, unknown>): string[] {
  const raw = (operation.servers ?? pathItem.servers) as { url?: string }[] | undefined
  if (!Array.isArray(raw)) return []
  return raw.map((s) => s?.url).filter((u): u is string => typeof u === 'string')
}

// ---- parameters ---------------------------------------------------------------

function toParameter(doc: OpenApiDoc, node: unknown, swagger2: boolean): UnifiedParameter | null {
  const p = deref(doc, node)
  if (!isRecord(p) || typeof p.name !== 'string') return null
  const location = p.in
  if (typeof location !== 'string' || !PARAM_LOCATIONS.includes(location as ParameterLocation)) return null
  // Swagger 2 keeps the type inline on the parameter; OpenAPI 3 nests it under `schema`
  const schema = swagger2 && !p.schema ? inlineSwaggerType(p) : p.schema
  return {
    name: p.name,
    in: location as ParameterLocation,
    required: p.required === true || location === 'path',
    deprecated: p.deprecated === true,
    ...(typeof p.description === 'string' ? { description: p.description } : {}),
    ...(schema !== undefined ? { schema } : {}),
    ...(p.example !== undefined
      ? { example: p.example }
      : schema !== undefined
        ? { example: exampleFromSchema(doc, schema, 0) }
        : {}),
  }
}

/** Swagger 2 non-body parameters carry type/format/items/enum directly on the object. */
function inlineSwaggerType(p: Record<string, unknown>): Record<string, unknown> | undefined {
  const picked: Record<string, unknown> = {}
  for (const key of ['type', 'format', 'items', 'enum', 'default', 'minimum', 'maximum', 'pattern']) {
    if (key in p) picked[key] = p[key]
  }
  return Object.keys(picked).length > 0 ? picked : undefined
}

/** Path-item parameters are inherited by every operation; the operation's own entry wins. */
function mergeParameters(inherited: UnifiedParameter[], own: UnifiedParameter[]): UnifiedParameter[] {
  const byKey = new Map<string, UnifiedParameter>()
  for (const p of [...inherited, ...own]) byKey.set(`${p.in}:${p.name}`, p)
  return [...byKey.values()]
}

// ---- request body ---------------------------------------------------------------

function collectRequestBody(
  doc: OpenApiDoc,
  operation: Record<string, unknown>,
  swagger2: boolean,
): UnifiedBody[] {
  if (swagger2) {
    const params = Array.isArray(operation.parameters) ? operation.parameters : []
    const contentTypes =
      (Array.isArray(operation.consumes) ? (operation.consumes as string[]) : undefined) ??
      (Array.isArray(doc.consumes) ? doc.consumes : ['application/json'])
    const bodies: UnifiedBody[] = []
    for (const raw of params) {
      const p = deref(doc, raw)
      if (!isRecord(p)) continue
      if (p.in === 'body') {
        for (const ct of contentTypes) {
          bodies.push({
            contentType: ct,
            required: p.required === true,
            schema: p.schema,
            example: exampleFromSchema(doc, p.schema, 0),
          })
        }
      } else if (p.in === 'formData') {
        bodies.push({
          contentType: contentTypes[0] ?? 'application/x-www-form-urlencoded',
          required: p.required === true,
          schema: { type: 'object', properties: { [String(p.name)]: inlineSwaggerType(p) ?? {} } },
        })
      }
    }
    return bodies
  }

  const body = deref(doc, operation.requestBody)
  if (!isRecord(body) || !isRecord(body.content)) return []
  const required = body.required === true
  return Object.entries(body.content).map(([contentType, mediaRaw]) => {
    const media = isRecord(mediaRaw) ? mediaRaw : {}
    return {
      contentType,
      required,
      ...(media.schema !== undefined ? { schema: media.schema } : {}),
      example: mediaExample(doc, media),
    }
  })
}

// ---- responses -------------------------------------------------------------------

function collectResponses(doc: OpenApiDoc, operation: Record<string, unknown>, swagger2: boolean): UnifiedResponse[] {
  const responses = isRecord(operation.responses) ? operation.responses : {}
  const out: UnifiedResponse[] = []
  for (const [status, raw] of Object.entries(responses)) {
    const resp = deref(doc, raw)
    if (!isRecord(resp)) {
      out.push({ status })
      continue
    }
    const description = typeof resp.description === 'string' ? resp.description : undefined
    const headers = isRecord(resp.headers) ? resp.headers : undefined

    if (isRecord(resp.content)) {
      const entries = Object.entries(resp.content)
      if (entries.length === 0) {
        out.push({ status, ...(description ? { description } : {}), ...(headers ? { headers } : {}) })
        continue
      }
      for (const [contentType, mediaRaw] of entries) {
        const media = isRecord(mediaRaw) ? mediaRaw : {}
        out.push({
          status,
          ...(description ? { description } : {}),
          contentType,
          ...(media.schema !== undefined ? { schema: media.schema } : {}),
          example: mediaExample(doc, media),
          ...(headers ? { headers } : {}),
        })
      }
      continue
    }

    // Swagger 2: schema sits directly on the response, content types come from `produces`
    const contentType = swagger2
      ? ((Array.isArray(operation.produces) ? (operation.produces as string[])[0] : undefined) ??
        (Array.isArray(doc.produces) ? doc.produces[0] : undefined) ??
        'application/json')
      : undefined
    out.push({
      status,
      ...(description ? { description } : {}),
      ...(contentType ? { contentType } : {}),
      ...(resp.schema !== undefined ? { schema: resp.schema } : {}),
      ...(resp.schema !== undefined ? { example: exampleFromSchema(doc, resp.schema, 0) } : {}),
      ...(headers ? { headers } : {}),
    })
  }
  return out
}

// ---- schemas ---------------------------------------------------------------------

function collectSchemas(doc: OpenApiDoc, warnings: string[]): UnifiedSchema[] {
  const swagger2 = Boolean(doc.swagger)
  const source = swagger2 ? doc.definitions : doc.components?.schemas
  if (!isRecord(source)) return []
  const prefix = swagger2 ? '#/definitions/' : '#/components/schemas/'
  const out: UnifiedSchema[] = []
  for (const [name, definition] of Object.entries(source)) {
    if (out.length >= MAX_SCHEMAS) {
      warnings.push(`Schema count capped at ${MAX_SCHEMAS}; the remainder was not indexed`)
      break
    }
    const def = isRecord(definition) ? definition : {}
    const type = Array.isArray(def.type) ? def.type[0] : def.type
    out.push({
      name,
      ref: `${prefix}${name}`,
      kind: typeof type === 'string' ? type : def.properties ? 'object' : 'unknown',
      ...(typeof def.description === 'string' ? { description: def.description } : {}),
      definition,
      example: exampleFromSchema(doc, definition, 0),
    })
  }
  return out
}

// ---- entry point ------------------------------------------------------------------

export function parseOpenApiSpec(data: Record<string, unknown>): UnifiedSpec {
  const doc = data as OpenApiDoc
  const swagger2 = typeof doc.swagger === 'string' && doc.swagger.startsWith('2')
  if (!doc.openapi && !swagger2) {
    throw errors.badRequest('invalid_openapi', 'Document has neither an `openapi` nor a `swagger: 2.x` version field')
  }
  if (!isRecord(doc.paths)) {
    throw errors.badRequest('invalid_openapi', 'Expected an OpenAPI 3 / Swagger 2 document with a `paths` object')
  }

  const warnings: string[] = []
  const docServers = collectServers(doc)
  const docSecurity = Array.isArray(doc.security) ? doc.security : []
  const endpoints: UnifiedEndpoint[] = []

  for (const [path, pathItemRaw] of Object.entries(doc.paths)) {
    const pathItem = deref(doc, pathItemRaw)
    if (!isRecord(pathItem)) continue
    const inherited = (Array.isArray(pathItem.parameters) ? pathItem.parameters : [])
      .map((p) => toParameter(doc, p, swagger2))
      .filter((p): p is UnifiedParameter => p !== null)

    for (const method of METHODS) {
      const operation = pathItem[method]
      if (!isRecord(operation)) continue
      if (endpoints.length >= MAX_OPERATIONS) {
        warnings.push(`Operation count capped at ${MAX_OPERATIONS}; the remainder was not indexed`)
        break
      }
      const own = (Array.isArray(operation.parameters) ? operation.parameters : [])
        .map((p) => toParameter(doc, p, swagger2))
        .filter((p): p is UnifiedParameter => p !== null)
      const responses = collectResponses(doc, operation, swagger2)
      if (responses.length === 0) warnings.push(`${method.toUpperCase()} ${path} declares no responses`)

      endpoints.push({
        method: method.toUpperCase(),
        path,
        ...(typeof operation.operationId === 'string' ? { operationId: operation.operationId } : {}),
        ...(typeof operation.summary === 'string' ? { summary: operation.summary } : {}),
        ...(typeof operation.description === 'string' ? { description: operation.description } : {}),
        tags: Array.isArray(operation.tags) ? operation.tags.filter((t): t is string => typeof t === 'string') : [],
        deprecated: operation.deprecated === true,
        parameters: mergeParameters(inherited, own),
        requestBody: collectRequestBody(doc, operation, swagger2),
        responses,
        security: Array.isArray(operation.security) ? operation.security : docSecurity,
        servers: operationServers(operation, pathItem),
      })
    }
  }

  if (endpoints.length === 0) warnings.push('The document declares no operations')

  const securitySchemes = swagger2 ? doc.securityDefinitions : doc.components?.securitySchemes

  return {
    kind: 'rest',
    format: 'openapi',
    specVersion: doc.openapi ?? doc.swagger ?? null,
    title: doc.info?.title?.trim() || 'Untitled API',
    version: doc.info?.version?.trim() || UNVERSIONED,
    ...(doc.info?.description ? { description: doc.info.description } : {}),
    servers: docServers,
    tags: Array.isArray(doc.tags)
      ? doc.tags
          .filter((t): t is { name?: string; description?: string } => isRecord(t))
          .map((t) => ({ name: String(t.name ?? ''), ...(t.description ? { description: t.description } : {}) }))
          .filter((t) => t.name.length > 0)
      : [],
    securitySchemes: isRecord(securitySchemes) ? securitySchemes : {},
    endpoints,
    schemas: collectSchemas(doc, warnings),
    events: [],
    warnings,
  }
}
