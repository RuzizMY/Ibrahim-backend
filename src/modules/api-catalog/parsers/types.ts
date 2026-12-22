/**
 * PLAN_4 P1 — the internal unified model every spec parser emits.
 *
 * The whole point of the catalog is that documentation, validation, diffing,
 * SDK generation and the observability overlay all read THIS shape, never a
 * format-specific one. A new format (AsyncAPI, GraphQL, Protobuf, TypeSpec) is
 * added by writing a parser that produces a `UnifiedSpec` — no downstream view
 * changes.
 */

export type SpecFormat = 'openapi' | 'asyncapi' | 'graphql' | 'protobuf' | 'typespec'
export type ApiKind = 'rest' | 'graphql' | 'async' | 'grpc'
export type ParameterLocation = 'path' | 'query' | 'header' | 'cookie'

export interface UnifiedParameter {
  name: string
  in: ParameterLocation
  required: boolean
  deprecated: boolean
  description?: string
  /** JSON-schema fragment; local `$ref`s are left intact for cross-linking */
  schema?: unknown
  example?: unknown
}

export interface UnifiedBody {
  contentType: string
  required: boolean
  schema?: unknown
  example?: unknown
}

export interface UnifiedResponse {
  /** HTTP status as written in the document — numeric string, `2XX`, or `default` */
  status: string
  description?: string
  contentType?: string
  schema?: unknown
  example?: unknown
  headers?: Record<string, unknown>
}

export interface UnifiedEndpoint {
  method: string
  /** template form as written in the spec: `/users/{id}` */
  path: string
  operationId?: string
  summary?: string
  description?: string
  tags: string[]
  deprecated: boolean
  parameters: UnifiedParameter[]
  requestBody: UnifiedBody[]
  responses: UnifiedResponse[]
  /** operation-level security requirement objects (falls back to the document default) */
  security: unknown[]
  servers: string[]
}

export interface UnifiedSchema {
  name: string
  ref: string
  kind: string
  description?: string
  definition: unknown
  example?: unknown
}

export interface UnifiedEvent {
  channel: string
  operation: 'publish' | 'subscribe'
  messageName: string
  summary?: string
  description?: string
  payload: unknown
  bindings: unknown
}

export interface UnifiedSpec {
  kind: ApiKind
  format: SpecFormat
  /** dialect version inside the format: `3.0.3`, `2.0`, ... */
  specVersion: string | null
  title: string
  /** `info.version` — the catalog's version identity for this document */
  version: string
  description?: string
  servers: string[]
  tags: { name: string; description?: string }[]
  securitySchemes: Record<string, unknown>
  endpoints: UnifiedEndpoint[]
  schemas: UnifiedSchema[]
  events: UnifiedEvent[]
  /** non-fatal complaints; a document that cannot be parsed at all throws instead */
  warnings: string[]
}

export const UNVERSIONED = 'unversioned'
