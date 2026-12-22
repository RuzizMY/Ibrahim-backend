import { z } from 'zod'

/** §15 API builder — collection item tree + deployed endpoint config shapes. */

export const httpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
export type HttpMethod = z.infer<typeof httpMethodSchema>

// ---- collection items (§15.1) ------------------------------------------------

export const keyValueSchema = z.object({
  name: z.string().min(1).max(200),
  value: z.string().max(8_000),
  enabled: z.boolean().default(true),
})
export type KeyValue = z.infer<typeof keyValueSchema>

/**
 * Per-request auth (§15.1). Every string field supports `{{var}}` templating,
 * resolved at send time. Discriminated on `type`.
 */
export const itemAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('bearer'), token: z.string().max(8_000).default('') }),
  z.object({
    type: z.literal('basic'),
    username: z.string().max(400).default(''),
    password: z.string().max(400).default(''),
  }),
  z.object({
    type: z.literal('apiKey'),
    key: z.string().max(400).default(''),
    value: z.string().max(8_000).default(''),
    in: z.enum(['header', 'query']).default('header'),
  }),
  z.object({
    type: z.literal('oauth2'),
    accessToken: z.string().max(8_000).optional(),
    tokenUrl: z.string().url().max(2_000).optional(),
    clientId: z.string().max(2_000).optional(),
    clientSecret: z.string().max(2_000).optional(),
    scope: z.string().max(2_000).optional(),
  }),
])
export type ItemAuth = z.infer<typeof itemAuthSchema>

/** Backwards-compat alias (postman importer, older callers). */
const requestAuthSchema = itemAuthSchema

/**
 * Post-response extraction (§15.1): read `path` (dot/bracket) out of a JSON
 * response body and write it into `varName` in the named scope.
 */
export const extractRuleSchema = z.object({
  varName: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'varName must be an identifier'),
  scope: z.enum(['global', 'collection', 'environment']),
  path: z.string().min(1).max(400),
})
export type ExtractRule = z.infer<typeof extractRuleSchema>

const httpRequestSchema = z.object({
  type: z.literal('http'),
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  method: httpMethodSchema,
  url: z.string().max(4_000).default(''),
  headers: z.array(keyValueSchema).max(100).default([]),
  query: z.array(keyValueSchema).max(100).default([]),
  body: z.string().max(1_000_000).optional(),
  /**
   * How the editor was composing that body. Optional, because every item stored
   * before this existed has only the string — those keep loading as raw text,
   * exactly as they do today.
   */
  bodyMode: z.enum(['none', 'json', 'form-data', 'x-www-form-urlencoded', 'raw']).optional(),
  /** form-data / urlencoded: the rows behind the serialized body, disabled ones included. */
  bodyForm: z.array(keyValueSchema).max(200).optional(),
  auth: itemAuthSchema.default({ type: 'none' }),
  postResponse: z.array(extractRuleSchema).max(50).optional(),
})

const sqlRequestSchema = z.object({
  type: z.literal('sql'),
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  datasourceId: z.string().uuid(),
  query: z.string().max(100_000).default(''),
  params: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
})

export type CollectionItem =
  | z.infer<typeof httpRequestSchema>
  | z.infer<typeof sqlRequestSchema>
  | {
      type: 'folder'
      id: string
      name: string
      children: CollectionItem[]
    }

export const collectionItemSchema: z.ZodType<CollectionItem> = z.lazy(() =>
  z.discriminatedUnion('type', [
    httpRequestSchema,
    sqlRequestSchema,
    z.object({
      type: z.literal('folder'),
      id: z.string().min(1).max(100),
      name: z.string().min(1).max(200),
      children: z.array(collectionItemSchema).max(500),
    }),
  ]),
) as z.ZodType<CollectionItem>

export type ApiRequestItem = Extract<CollectionItem, { type: 'http' | 'sql' }>

export const itemsSchema = z.array(collectionItemSchema).max(500)

/** Collection-scoped variable (§15.1). `secret: true` values are vaulted + masked. */
export const collectionVariableSchema = z.object({
  key: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'key must be an identifier'),
  value: z.string().max(8_000).default(''),
  secret: z.boolean().default(false),
  enabled: z.boolean().default(true),
})
export type CollectionVariable = z.infer<typeof collectionVariableSchema>

export const createCollectionSchema = z.object({
  name: z.string().min(1).max(200),
  items: itemsSchema.default([]),
  variables: z.array(collectionVariableSchema).max(200).optional(),
})

export const patchCollectionSchema = z.object({
  name: z.string().min(1).max(200).optional(),
})

export const putItemsSchema = z.object({ items: itemsSchema })

export const putVariablesSchema = z.object({
  variables: z.array(collectionVariableSchema).max(200),
})

export const shareCollectionSchema = z.object({
  email: z.string().email().optional(),
  access: z.enum(['view', 'edit']).default('view'),
  link: z.boolean().default(false),
})

export const importCollectionSchema = z.object({
  format: z.literal('postman'),
  data: z.record(z.unknown()),
})

/**
 * Fully-resolved request the caller applies over the stored item for one send
 * (§15.1) — variable substitution already done client-side, so the server does
 * not re-resolve `{{vars}}` when overrides are present.
 */
export const sendOverridesSchema = z.object({
  /**
   * The method the editor is showing. Optional and defaulting to the stored one,
   * so every existing caller is unchanged — without it a method changed but not
   * saved was silently ignored and the send used the row's method instead.
   */
  method: httpMethodSchema.optional(),
  url: z.string().max(4_000).optional(),
  headers: z.array(keyValueSchema).max(100).optional(),
  query: z.array(keyValueSchema).max(100).optional(),
  body: z.string().max(1_000_000).optional(),
  auth: itemAuthSchema.optional(),
})
export type SendOverrides = z.infer<typeof sendOverridesSchema>

/** Request-tool send: sql params + http overrides/variables supplied at send time. */
export const sendRequestSchema = z.object({
  params: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
  timeoutMs: z.coerce.number().int().min(1).max(30_000).optional(),
  variables: z.record(z.string()).optional(),
  environmentId: z.string().max(200).optional(),
  overrides: sendOverridesSchema.optional(),
})

/**
 * A send with nothing stored behind it (§15.1): the whole request travels in the
 * body. The catalog's "Try it" has no collection item to name — documenting an
 * operation is not the same act as saving a request — and without this the only
 * way to exercise a documented endpoint from the server side was to persist a
 * request first, so a read-only look at a spec wrote to a collection.
 *
 * Identical field-for-field to a stored http item's executable half, so the same
 * `sendHttp` runs it and the SSRF guard, auth application and timeout are the
 * shipped ones rather than a second path.
 */
export const adhocSendSchema = z.object({
  method: httpMethodSchema,
  url: z.string().max(4_000),
  headers: z.array(keyValueSchema).max(100).default([]),
  query: z.array(keyValueSchema).max(100).default([]),
  body: z.string().max(1_000_000).optional(),
  /**
   * How the editor was composing that body. Optional, because every item stored
   * before this existed has only the string — those keep loading as raw text,
   * exactly as they do today.
   */
  bodyMode: z.enum(['none', 'json', 'form-data', 'x-www-form-urlencoded', 'raw']).optional(),
  /** form-data / urlencoded: the rows behind the serialized body, disabled ones included. */
  bodyForm: z.array(keyValueSchema).max(200).optional(),
  auth: itemAuthSchema.default({ type: 'none' }),
  /** Substituted server-side into every field, exactly as a stored send does. */
  variables: z.record(z.string()).optional(),
  timeoutMs: z.coerce.number().int().min(1).max(30_000).optional(),
})
export type AdhocSend = z.infer<typeof adhocSendSchema>

// ---- environments & variables (§15.4) ---------------------------------------

export const envVariableSchema = z.object({
  key: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'key must be an identifier'),
  value: z.string().max(8_000).default(''),
  secret: z.boolean().default(false),
  enabled: z.boolean().default(true),
})
export type EnvVariable = z.infer<typeof envVariableSchema>

export const createEnvironmentSchema = z.object({
  name: z.string().min(1).max(200),
  values: z.array(envVariableSchema).max(200).default([]),
})

export const patchEnvironmentSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  values: z.array(envVariableSchema).max(200).optional(),
})

// ---- mock servers (§15.5) ----------------------------------------------------

/**
 * §15.5 — what a mock route ACCEPTS. Declaring inputs does two things: the
 * response body and headers may echo them (`{{query.x}}`, `{{body.user.id}}`,
 * `{{cookie.sid}}`), and with `validate` on, a request that does not match the
 * declaration gets a 4xx instead of the canned answer. Every field defaults, so a route stored before this existed
 * parses unchanged and behaves exactly as it did.
 */
export const mockParamSchema = z.object({
  name: z.string().min(1).max(200),
  in: z.enum(['query', 'path', 'header', 'cookie']),
  /** Checked only with `validate` on; these all arrive as text, so `number` accepts `"42"`. */
  type: z.enum(['string', 'number', 'integer', 'boolean']).default('string'),
  required: z.boolean().default(false),
  example: z.string().max(2_000).default(''),
})
export type MockParam = z.infer<typeof mockParamSchema>

export const mockBodyFieldSchema = z.object({
  /** A dotted path into a JSON body (`user.address.city`), or a form field name. */
  name: z.string().min(1).max(200),
  /** `array` / `object` are JSON-only; `file` is a multipart file part. */
  type: z.enum(['string', 'number', 'integer', 'boolean', 'array', 'object', 'file']).default('string'),
  required: z.boolean().default(false),
  example: z.string().max(2_000).default(''),
})

export const mockRequestSchema = z.object({
  params: z.array(mockParamSchema).max(50).default([]),
  /** How the caller is expected to send a body. `none` = the route ignores it. */
  bodyType: z.enum(['none', 'json', 'form-data', 'x-www-form-urlencoded', 'raw', 'xml']).default('none'),
  /** json / form-data / x-www-form-urlencoded: the fields the route expects. */
  fields: z.array(mockBodyFieldSchema).max(50).default([]),
  /** json / raw / xml: an example payload, used by the editor's preview. */
  example: z.string().max(100_000).default(''),
  /**
   * Hold the request to what is declared, rather than answering anyway: 400 for a
   * missing required input or one of the wrong type.
   */
  validate: z.boolean().default(false),
  /**
   * With `validate`: also 415 a body sent as a content type other than `bodyType`.
   * Off by default — a route's named fields resolve from JSON, form-data and
   * urlencoded alike, and most mocks want to answer all three.
   */
  strictContentType: z.boolean().default(false),
})
export type MockRequest = z.infer<typeof mockRequestSchema>

export const mockRouteSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().max(200).default(''),
  method: httpMethodSchema,
  path: z.string().min(1).max(500),
  status: z.coerce.number().int().min(100).max(599),
  delayMs: z.coerce.number().int().min(0).max(30_000).default(0),
  bodyType: z.enum(['json', 'text', 'html', 'xml', 'raw', 'file']),
  body: z.string().max(5_000_000).default(''),
  fileName: z.string().max(400).optional(),
  contentType: z.string().max(200).optional(),
  headers: z.array(keyValueSchema).max(50).default([]),
  enabled: z.boolean().default(true),
  request: mockRequestSchema.default({}),
})
export type MockRoute = z.infer<typeof mockRouteSchema>

export const createMockServerSchema = z.object({
  name: z.string().min(1).max(200),
  routes: z.array(mockRouteSchema).max(500).default([]),
})

export const patchMockServerSchema = z.object({
  name: z.string().min(1).max(200),
})

export const putMockRoutesSchema = z.object({
  routes: z.array(mockRouteSchema).max(500),
})

export const importMockSchema = z.object({
  format: z.literal('openapi'),
  data: z.record(z.unknown()),
})

// ---- deployed endpoint config (§15.2) -----------------------------------------

export const endpointParamSchema = z.object({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'param name must be an identifier'),
  // `body` reads a field of the parsed request body — JSON, form-data and
  // x-www-form-urlencoded all present named fields, so one source covers all
  // three. `body_raw` binds the entire unparsed body (text/plain, XML, any
  // unrecognized content type) to a single param. path/query read the URL.
  in: z.enum(['query', 'path', 'body', 'body_raw']),
  type: z.enum(['string', 'number', 'boolean', 'json']).default('string'),
  required: z.boolean().default(false),
})
export type EndpointParam = z.infer<typeof endpointParamSchema>

/**
 * `read` runs a single SELECT (read-only txn, LIMIT-wrapped). `write` runs the
 * ordered `statements` in one read-write transaction (INSERT/UPDATE/DELETE, or
 * SELECT/WITH) — the last statement's rows are returned. Write endpoints back
 * the CRUD + business logic seeded by an installed app (plan 14 §18).
 */
export const endpointSourceSchema = z
  .object({
    kind: z.literal('sql'),
    datasourceId: z.string().uuid(),
    mode: z.enum(['read', 'write']).default('read'),
    query: z.string().max(100_000).default(''),
    statements: z.array(z.string().min(1).max(100_000)).max(20).optional(),
    params: z.array(endpointParamSchema).max(50).default([]),
  })
  .superRefine((s, ctx) => {
    if (s.mode === 'read') {
      if (s.query.trim() === '') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'read source requires a query', path: ['query'] })
      }
    } else if (!s.statements || s.statements.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'write source requires statements', path: ['statements'] })
    }
  })
export type EndpointSource = z.infer<typeof endpointSourceSchema>

/**
 * jwt mode: HS256 takes a shared `secret`; RS256/ES256 take a PEM public key in
 * `secret` or a `jwksUrl`. Raw material is moved to the vault on write — the
 * stored auth jsonb only ever carries `secretRef`.
 */
export const endpointAuthInputSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }),
  z.object({
    mode: z.literal('jwt'),
    algorithm: z.enum(['HS256', 'RS256', 'ES256']),
    issuer: z.string().max(2_000).optional(),
    audience: z.string().max(2_000).optional(),
    secret: z.string().max(100_000).optional(),
    jwksUrl: z.string().url().max(2_000).optional(),
  }),
  z.object({
    mode: z.literal('keycloak'),
    url: z.string().url().max(2_000),
    realm: z.string().min(1).max(200),
    clientId: z.string().min(1).max(200),
    requiredRole: z.string().max(200).optional(),
  }),
])
export type EndpointAuthInput = z.infer<typeof endpointAuthInputSchema>

/** Stored shape: `secret` replaced by `secretRef` (vault key). */
export type EndpointAuth =
  | { mode: 'none' }
  | {
      mode: 'jwt'
      algorithm: 'HS256' | 'RS256' | 'ES256'
      issuer?: string
      audience?: string
      secretRef?: string
      jwksUrl?: string
    }
  | { mode: 'keycloak'; url: string; realm: string; clientId: string; requiredRole?: string }

export const endpointCacheSchema = z.object({
  enabled: z.boolean().default(false),
  ttlSeconds: z.coerce.number().int().min(1).max(86_400).default(60),
  strategy: z.enum(['in-memory', 'redis']).default('in-memory'),
  varyByQuery: z.boolean().default(true),
  varyByAuth: z.boolean().default(false),
})
export type EndpointCache = z.infer<typeof endpointCacheSchema>

export const endpointCorsSchema = z.object({
  origins: z.array(z.string().min(1).max(500)).max(50).default([]),
  methods: z.array(httpMethodSchema).max(10).default([]),
  headers: z.array(z.string().min(1).max(200)).max(50).default([]),
  credentials: z.boolean().default(false),
  maxAgeSeconds: z.coerce.number().int().min(0).max(86_400).default(600),
})
export type EndpointCors = z.infer<typeof endpointCorsSchema>

export const deployEndpointSchema = z.object({
  requestId: z.string().max(100).optional(),
  path: z.string().min(1).max(500),
  method: httpMethodSchema,
  source: endpointSourceSchema,
  auth: endpointAuthInputSchema.default({ mode: 'none' }),
  cache: endpointCacheSchema.default({}),
  cors: endpointCorsSchema.default({}),
  environment: z.enum(['production', 'staging']).default('production'),
  rateLimitRps: z.coerce.number().int().min(1).max(10_000).default(100),
})
export type DeployEndpointInput = z.infer<typeof deployEndpointSchema>

export const patchEndpointSchema = z.object({
  path: z.string().min(1).max(500).optional(),
  method: httpMethodSchema.optional(),
  source: endpointSourceSchema.optional(),
  auth: endpointAuthInputSchema.optional(),
  cache: endpointCacheSchema.optional(),
  cors: endpointCorsSchema.optional(),
  environment: z.enum(['production', 'staging']).optional(),
  rateLimitRps: z.coerce.number().int().min(1).max(10_000).optional(),
})
export type PatchEndpointInput = z.infer<typeof patchEndpointSchema>
