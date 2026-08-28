import { parse as parseYaml } from 'yaml'
import { errors } from '../../../lib/errors.js'
import { parseOpenApiSpec } from './openapi.js'
import type { SpecFormat, UnifiedSpec } from './types.js'

/**
 * PLAN_4 P1 parser layer — raw bytes in, `UnifiedSpec` out.
 *
 * P1 ships the OpenAPI 3.x / Swagger 2.0 parser. The other formats are detected
 * and rejected with a specific message rather than a generic parse failure, so
 * the UI can say "AsyncAPI lands in P6" instead of "invalid document".
 */

export type RawFormat = 'json' | 'yaml' | 'text'

const PLANNED: Record<string, string> = {
  asyncapi: 'AsyncAPI',
  graphql: 'GraphQL SDL',
  protobuf: 'Protobuf',
  typespec: 'TypeSpec',
}

const unsupported = (format: string) =>
  errors.badRequest(
    'unsupported_format',
    `${PLANNED[format] ?? format} specifications are recognized but not indexed yet — OpenAPI 3 / Swagger 2 only in this phase`,
    { format },
  )

/** Decode a spec body as JSON, then YAML. Non-object documents are not specs. */
export function decodeDocument(raw: string): { doc: Record<string, unknown>; rawFormat: RawFormat } | null {
  const trimmed = raw.trimStart()
  if (trimmed.startsWith('{')) {
    try {
      const doc = JSON.parse(raw)
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) return { doc, rawFormat: 'json' }
    } catch {
      /* fall through to YAML — JSON is a YAML subset, so a near-miss may still parse */
    }
  }
  try {
    const doc = parseYaml(raw, { maxAliasCount: 1_000 })
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
      return { doc: doc as Record<string, unknown>, rawFormat: trimmed.startsWith('{') ? 'json' : 'yaml' }
    }
  } catch {
    /* not a structured document */
  }
  return null
}

/** Identify the specification format from a decoded document or, failing that, the raw text. */
export function detectFormat(raw: string, doc: Record<string, unknown> | null): SpecFormat | null {
  if (doc) {
    if (typeof doc.openapi === 'string' || typeof doc.swagger === 'string') return 'openapi'
    if (typeof doc.asyncapi === 'string') return 'asyncapi'
  }
  const head = raw.slice(0, 4_000)
  if (/^\s*syntax\s*=\s*["']proto[23]["']\s*;/m.test(head) || /^\s*message\s+\w+\s*\{/m.test(head)) return 'protobuf'
  if (/^\s*(import\s+"|using\s+\w|@service|namespace\s+\w)/m.test(head) && /\bmodel\s+\w+\s*\{/.test(raw)) {
    return 'typespec'
  }
  if (/^\s*(type|interface|input|enum|union|scalar|schema)\s+\w*\s*[{@(]/m.test(head)) return 'graphql'
  return null
}

/**
 * Full ingest parse: decode, detect, dispatch. Throws an `AppError` (400) with a
 * specific code for every failure mode the operator can act on.
 */
export function parseSpec(raw: string, hint?: SpecFormat): { spec: UnifiedSpec; rawFormat: RawFormat } {
  const decoded = decodeDocument(raw)
  const format = hint ?? detectFormat(raw, decoded?.doc ?? null)

  if (!format) {
    throw errors.badRequest(
      'unrecognized_spec',
      'Could not identify the specification format — expected an OpenAPI 3 or Swagger 2 document (JSON or YAML)',
    )
  }
  if (format !== 'openapi') throw unsupported(format)
  if (!decoded) {
    throw errors.badRequest('invalid_document', 'The specification body is not valid JSON or YAML')
  }

  return { spec: parseOpenApiSpec(decoded.doc), rawFormat: decoded.rawFormat }
}

export { parseOpenApiSpec } from './openapi.js'
export * from './types.js'
