import { v7 as newId } from 'uuid'
import { errors } from '../../lib/errors.js'
import { httpMethodSchema, type MockRequest, type MockRoute } from './schemas.js'

/**
 * §15.5 OpenAPI 3 / Swagger 2 → mock-server routes. For each operation, pick the
 * first 2xx response (else `default`), resolve an example from
 * example/examples/schema (following local `$ref`s, depth-guarded), map the
 * content-type to a bodyType, and convert `{param}` → `:param`.
 */

interface OpenApiDoc {
  info?: { title?: string }
  paths?: Record<string, Record<string, unknown>>
  components?: { schemas?: Record<string, unknown> }
  definitions?: Record<string, unknown>
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']
const MAX_DEPTH = 8

/** Resolve a local `$ref` (`#/components/schemas/X` or `#/definitions/X`) against the doc. */
function resolveRef(doc: OpenApiDoc, ref: string): unknown {
  const parts = ref.replace(/^#\//, '').split('/')
  let cur: unknown = doc
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p]
    } else {
      return undefined
    }
  }
  return cur
}

/** Build a representative example value from a JSON schema (depth-guarded). */
function exampleFromSchema(doc: OpenApiDoc, schema: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH || !schema || typeof schema !== 'object') return null
  const s = schema as Record<string, unknown>
  if (typeof s.$ref === 'string') return exampleFromSchema(doc, resolveRef(doc, s.$ref), depth + 1)
  if ('example' in s) return s.example
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0]
  const type = s.type as string | undefined
  if (type === 'object' || s.properties) {
    const props = (s.properties ?? {}) as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(props)) out[key] = exampleFromSchema(doc, val, depth + 1)
    return out
  }
  if (type === 'array') return [exampleFromSchema(doc, s.items, depth + 1)]
  switch (type) {
    case 'string':
      return typeof s.format === 'string' ? s.format : 'string'
    case 'integer':
    case 'number':
      return 0
    case 'boolean':
      return true
    default:
      return null
  }
}

/** Map a content-type to a mock bodyType. */
function bodyTypeFor(contentType: string): MockRoute['bodyType'] {
  const ct = contentType.toLowerCase()
  if (ct.includes('json')) return 'json'
  if (ct.includes('html')) return 'html'
  if (ct.includes('xml')) return 'xml'
  if (ct.includes('text/plain')) return 'text'
  return 'raw'
}

interface PickedResponse {
  status: number
  contentType: string
  example: unknown
}

function pickResponse(doc: OpenApiDoc, operation: Record<string, unknown>): PickedResponse | null {
  const responses = operation.responses as Record<string, unknown> | undefined
  if (!responses) return null
  const keys = Object.keys(responses)
  const code = keys.find((k) => /^2\d\d$/.test(k)) ?? (keys.includes('default') ? 'default' : keys[0])
  if (!code) return null
  const status = /^\d+$/.test(code) ? Number(code) : 200
  let resp = responses[code] as Record<string, unknown> | undefined
  if (resp && typeof resp.$ref === 'string') resp = resolveRef(doc, resp.$ref) as Record<string, unknown> | undefined
  if (!resp) return { status, contentType: 'application/json', example: null }

  // OpenAPI 3: content[<ct>].{example|examples|schema}. Swagger 2: schema + examples.
  const content = resp.content as Record<string, Record<string, unknown>> | undefined
  if (content) {
    const ct = Object.keys(content)[0] ?? 'application/json'
    const media = content[ct] ?? {}
    return { status, contentType: ct, example: mediaExample(doc, media) }
  }
  // Swagger 2 shape
  const example = resp.examples && typeof resp.examples === 'object'
    ? (Object.values(resp.examples as Record<string, unknown>)[0] ?? null)
    : resp.schema
      ? exampleFromSchema(doc, resp.schema, 0)
      : null
  return { status, contentType: 'application/json', example }
}

function mediaExample(doc: OpenApiDoc, media: Record<string, unknown>): unknown {
  if ('example' in media) return media.example
  if (media.examples && typeof media.examples === 'object') {
    const first = Object.values(media.examples as Record<string, unknown>)[0] as Record<string, unknown> | undefined
    if (first && 'value' in first) return first.value
    if (first !== undefined) return first
  }
  if (media.schema) return exampleFromSchema(doc, media.schema, 0)
  return null
}

/** `{param}` → `:param` (converts OpenAPI path templates to the mock matcher form). */
function convertPath(path: string): string {
  return path.replace(/\{([^}]+)\}/g, (_m, name: string) => `:${name.replace(/[^a-zA-Z0-9_]/g, '_')}`)
}

/** The JSON-schema type of a declared input, as the mock validates it (`$ref`s followed). */
function declaredType(doc: OpenApiDoc, schema: unknown, depth = 0): MockRequest['fields'][number]['type'] {
  if (depth > MAX_DEPTH || !schema || typeof schema !== 'object') return 'string'
  const s = schema as Record<string, unknown>
  if (typeof s.$ref === 'string') return declaredType(doc, resolveRef(doc, s.$ref), depth + 1)
  if (s.type === 'file' || (s.type === 'string' && s.format === 'binary')) return 'file'
  if (s.type === 'integer' || s.type === 'number' || s.type === 'boolean' || s.type === 'array') return s.type
  if (s.type === 'object' || s.properties) return 'object'
  return 'string'
}

/** Params travel as text, so only the scalar types mean anything for them. */
function paramType(doc: OpenApiDoc, schema: unknown): MockRequest['params'][number]['type'] {
  const type = declaredType(doc, schema)
  return type === 'number' || type === 'integer' || type === 'boolean' ? type : 'string'
}

/** Map a request content type to the body kind the mock editor shows. */
function requestBodyKind(contentType: string): MockRequest['bodyType'] {
  if (contentType.includes('json')) return 'json'
  if (contentType.includes('x-www-form-urlencoded')) return 'x-www-form-urlencoded'
  if (contentType.includes('multipart/form-data')) return 'form-data'
  if (contentType.includes('xml')) return 'xml'
  return 'raw'
}

/**
 * What the operation says it ACCEPTS — parameters and request body. Swagger 2
 * spells a body as a `body` parameter; OpenAPI 3 gives it its own object.
 */
function requestFromOperation(doc: OpenApiDoc, pathItem: Record<string, unknown>, operation: Record<string, unknown>): MockRequest {
  const request: MockRequest = { params: [], bodyType: 'none', fields: [], example: '', validate: false, strictContentType: false }
  const declared = [
    ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(operation.parameters) ? operation.parameters : []),
  ]

  for (const raw of declared) {
    const p = (typeof raw === 'object' && raw !== null && typeof (raw as { $ref?: string }).$ref === 'string'
      ? resolveRef(doc, (raw as { $ref: string }).$ref)
      : raw) as Record<string, unknown> | undefined
    if (!p || typeof p.name !== 'string') continue
    const where = p.in
    if (where === 'query' || where === 'path' || where === 'header' || where === 'cookie') {
      if (request.params.length >= 50) break
      const example = exampleFromSchema(doc, p.schema ?? p, 0)
      request.params.push({
        name: p.name,
        in: where,
        type: paramType(doc, p.schema ?? p),
        required: p.required === true,
        example: example == null ? '' : String(typeof example === 'object' ? JSON.stringify(example) : example),
      })
    } else if (where === 'body') {
      // Swagger 2
      request.bodyType = 'json'
      request.example = serializeBody('json', exampleFromSchema(doc, p.schema, 0))
    } else if (where === 'formData') {
      request.bodyType = 'form-data'
      if (request.fields.length < 50) request.fields.push({ name: p.name, type: declaredType(doc, p), required: p.required === true, example: '' })
    }
  }

  const body = operation.requestBody as { content?: Record<string, Record<string, unknown>> } | undefined
  const content = body?.content
  if (content) {
    const ct = Object.keys(content).find((k) => k.includes('json')) ?? Object.keys(content)[0]
    if (ct) {
      const media = content[ct] ?? {}
      request.bodyType = requestBodyKind(ct)
      const example = mediaExample(doc, media)
      if (request.bodyType === 'form-data' || request.bodyType === 'x-www-form-urlencoded') {
        const obj = example && typeof example === 'object' ? (example as Record<string, unknown>) : {}
        const rawSchema = media.schema as { $ref?: string } | undefined
        const schema = (typeof rawSchema?.$ref === 'string' ? resolveRef(doc, rawSchema.$ref) : rawSchema) as
          | { properties?: Record<string, unknown>; required?: unknown }
          | undefined
        const required = new Set(Array.isArray(schema?.required) ? (schema.required as string[]) : [])
        request.fields = Object.keys(obj)
          .slice(0, 50)
          .map((name) => {
            const type = declaredType(doc, schema?.properties?.[name])
            // a file part's example is its format name ("binary"), not a value worth showing
            return { name, type, required: required.has(name), example: type === 'file' ? '' : String(obj[name] ?? '') }
          })
      } else {
        request.example = serializeBody(request.bodyType === 'json' ? 'json' : 'text', example)
      }
    }
  }
  return request
}

function serializeBody(bodyType: MockRoute['bodyType'], example: unknown): string {
  if (example === null || example === undefined) return ''
  if (bodyType === 'json') return JSON.stringify(example, null, 2)
  return typeof example === 'string' ? example : JSON.stringify(example)
}

export function parseOpenApi(data: Record<string, unknown>): { name: string; routes: MockRoute[] } {
  const doc = data as OpenApiDoc
  if (!doc.paths || typeof doc.paths !== 'object') {
    throw errors.badRequest('invalid_openapi', 'Expected an OpenAPI 3 / Swagger 2 document with a paths object')
  }
  const routes: MockRoute[] = []
  for (const [rawPath, pathItem] of Object.entries(doc.paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue
    for (const method of METHODS) {
      const operation = (pathItem as Record<string, unknown>)[method]
      if (!operation || typeof operation !== 'object') continue
      const picked = pickResponse(doc, operation as Record<string, unknown>)
      if (!picked) continue
      const bodyType = bodyTypeFor(picked.contentType)
      const parsedMethod = httpMethodSchema.safeParse(method.toUpperCase())
      routes.push({
        id: newId(),
        name: (operation as { summary?: string; operationId?: string }).summary
          ?? (operation as { operationId?: string }).operationId
          ?? `${method.toUpperCase()} ${rawPath}`,
        method: parsedMethod.success ? parsedMethod.data : 'GET',
        path: convertPath(rawPath),
        status: picked.status,
        delayMs: 0,
        bodyType,
        body: serializeBody(bodyType, picked.example),
        contentType: picked.contentType,
        headers: [],
        enabled: true,
        request: requestFromOperation(doc, pathItem as Record<string, unknown>, operation as Record<string, unknown>),
      })
    }
  }
  if (routes.length === 0) {
    throw errors.badRequest('invalid_openapi', 'No operations in the document produced a mock route')
  }
  return { name: doc.info?.title ?? 'Imported mock', routes }
}
