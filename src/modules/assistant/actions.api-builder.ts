import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { dataSources, deployedEndpoints, mockServers } from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { deployEndpoint } from '../api-builder/deploy.js'
import { appendMockRoutes, assertNoRouteConflict, createMockServer } from '../api-builder/mock-servers.js'
import { deployEndpointSchema, endpointSourceSchema, mockRouteSchema, type MockRoute } from '../api-builder/schemas.js'
import {
  endpointUrl,
  loadMockServer,
  mockBaseUrl,
  normalizePath,
  validateSource,
  workspaceSlug,
} from '../api-builder/service.js'
import { sqlDialectOf } from '../data-sources/registry.js'
import { loadSource } from '../data-sources/service.js'
import { assertReadOnlySql, DATASET_SQL_MAX_LENGTH } from '../datasets/sql-guard.js'
import type { AssistantActionTool } from './actions.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * The API builder from a conversation (or an MCP client): mock servers and
 * SQL-backed endpoints. The rules of actions.ts hold — a draft runs because what
 * it makes cannot act, a write becomes an approval request — and each tool calls
 * the api-builder module's own create path, so its checks fire again.
 *
 * - `draftMockServer` (`draft`) runs in the turn. A mock answers with stored
 *   bytes: it reads no data, calls nothing and changes nothing else. What the
 *   model may put in one is narrower than what the editor allows — JSON or plain
 *   text only, no response headers — because those are the bodies a browser will
 *   not render or execute on the serving host. HTML, XML and files stay a
 *   person's choice in the editor.
 * - `addMockRoutes` (`write`) changes a server that already exists, which someone
 *   may be testing against. There is no marker for "the assistant made this one",
 *   so every server is treated as a person's.
 * - `deploySqlEndpoint` (`write`) is `createDataset`'s shape again: the model's
 *   SELECT passes `assertReadOnlySql` before a human is asked, is NOT run, and
 *   goes live only on approval. It can only be deployed without auth — a secret
 *   is not something a model is handed — so the approval card says PUBLIC.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const needsApproval = (name: string) => async (): Promise<never> => {
  // unreachable: the executor turns a `write`/`dangerous` call into an action request
  throw new Error(`${name} requires approval`)
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const upper = (v: unknown): unknown => (typeof v === 'string' ? v.toUpperCase() : v)

// ---- mock servers ------------------------------------------------------------------

const MOCK_BODY_MAX = 100_000

const mockRouteInput = z.object({
  name: z.string().max(200).optional(),
  method: z.preprocess(upper, z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])).default('GET'),
  path: z.string().min(1).max(500),
  status: z.coerce.number().int().min(100).max(599).default(200),
  bodyType: z.enum(['json', 'text']).default('json'),
  // a model asked for a JSON body usually sends the object itself, not a string of it
  body: z
    .union([z.string(), z.record(z.unknown()), z.array(z.unknown())])
    .default('')
    .transform((v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2)))
    .pipe(z.string().max(MOCK_BODY_MAX)),
  delayMs: z.coerce.number().int().min(0).max(10_000).default(0),
})
type MockRouteInput = z.infer<typeof mockRouteInput>

const mockRouteFields = {
  type: 'object',
  properties: {
    method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'defaults to GET' },
    path: { type: 'string', description: 'route path under the server, e.g. "/users" or "/users/:id"' },
    status: { type: 'integer', minimum: 100, maximum: 599, description: 'response status, default 200' },
    bodyType: { type: 'string', enum: ['json', 'text'], description: 'defaults to json' },
    body: {
      description:
        'the canned response: a JSON object/array, or a string. May echo the request with {{path.id}}, {{query.q}} or {{body.user.id}}',
    },
    delayMs: { type: 'integer', minimum: 0, maximum: 10000, description: 'artificial latency, default 0' },
    name: { type: 'string', description: 'optional label for the route' },
  },
  required: ['path'],
  additionalProperties: false,
}

/** The model's compact route, expanded and validated by the module's own schema. */
const toMockRoutes = (routes: MockRouteInput[]): MockRoute[] =>
  routes.map((r) =>
    mockRouteSchema.parse({
      id: randomUUID(),
      name: r.name ?? '',
      method: r.method,
      path: r.path.startsWith('/') ? r.path : `/${r.path}`,
      status: r.status,
      delayMs: r.delayMs,
      bodyType: r.bodyType,
      body: r.body,
    }),
  )

const routeSummary = (baseUrl: string, routes: MockRoute[]) =>
  routes.map((r) => ({ method: r.method, path: r.path, status: r.status, url: `${baseUrl}${r.path}` }))

const mockCitation = (output: unknown) => [
  {
    kind: 'document' as const,
    label: (output as { name: string }).name,
    href: '/api/mock',
    resourceId: (output as { id: string }).id,
  },
]

const draftMockServerInput = z.object({
  name: z.string().min(1).max(200),
  routes: z.array(mockRouteInput).min(1).max(30),
})

const draftMockServer: AssistantTool<z.infer<typeof draftMockServerInput>> = {
  name: 'draftMockServer',
  description:
    'Create a mock server: a set of routes that each answer with a canned JSON or text response, served publicly with no auth. ' +
    'Use it when the user wants a fake API to build or test against. It reads no data and runs immediately. ' +
    'Give every route a realistic example body. HTML, XML and file responses are not available here.',
  risk: 'draft',
  input: draftMockServerInput,
  parameters: objectSchema(
    {
      name: { type: 'string', description: 'server name; its URL slug is derived from it' },
      routes: { type: 'array', description: 'the routes to serve (1–30)', items: mockRouteFields },
    },
    ['name', 'routes'],
  ),
  async run(ctx, input) {
    await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
    const row = await createMockServer(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      { name: input.name, routes: toMockRoutes(input.routes) },
    )
    const baseUrl = mockBaseUrl(row.slug)
    return { id: row.id, name: row.name, baseUrl, routes: routeSummary(baseUrl, row.routes as MockRoute[]) }
  },
  cite: (_input, output) => mockCitation(output),
}

const addMockRoutesInput = z.object({
  server: z.string().min(1).max(200),
  routes: z.array(mockRouteInput).min(1).max(30),
  /** resolved by `prepare` for the approval card and for `execute` — never supplied by the model */
  serverId: z.string().uuid().optional(),
  serverName: z.string().max(200).optional(),
})
type AddMockRoutesInput = z.infer<typeof addMockRoutesInput>

async function resolveMockServer(ctx: ToolContext, ref: string) {
  if (UUID_RE.test(ref)) return loadMockServer(ctx.workspaceId, ref)
  const rows = await db
    .select()
    .from(mockServers)
    .where(and(eq(mockServers.workspaceId, ctx.workspaceId), eq(mockServers.name, ref)))
    .limit(2)
  if (rows.length === 0) throw errors.notFound('mock server', ref)
  if (rows.length > 1) {
    throw errors.badRequest('ambiguous_mock_server', `More than one mock server is named "${ref}" — pass its id (from listBuiltApis)`)
  }
  return rows[0]!
}

const addMockRoutesTool: AssistantActionTool<AddMockRoutesInput> = {
  name: 'addMockRoutes',
  description:
    'Propose adding routes to an EXISTING mock server (find it with listBuiltApis). Existing routes are kept; a route that clashes ' +
    'with one already served is refused. Requires human approval. For a new mock server use draftMockServer.',
  risk: 'write',
  input: addMockRoutesInput,
  parameters: objectSchema(
    {
      server: { type: 'string', description: 'mock server name or id (from listBuiltApis)' },
      routes: { type: 'array', description: 'the routes to add (1–30)', items: mockRouteFields },
    },
    ['server', 'routes'],
  ),
  async prepare(ctx, input) {
    const server = await resolveMockServer(ctx, input.server)
    // refused here rather than on an approver's desk
    assertNoRouteConflict([...((server.routes as MockRoute[] | null) ?? []), ...toMockRoutes(input.routes)])
    return { ...input, serverId: server.id, serverName: server.name }
  },
  propose: (input) => ({
    title: `Add ${input.routes.length} route${input.routes.length === 1 ? '' : 's'} to mock server "${input.serverName ?? input.server}"`,
    description:
      `Adds ${input.routes.map((r) => `${r.method} ${r.path} → ${r.status}`).join(', ')}. ` +
      'Routes the server already has are not changed. The new ones are served publicly, with no auth, as soon as this is approved.',
  }),
  run: needsApproval('addMockRoutes'),
  async execute(ctx, input) {
    await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
    if (!input.serverId) throw errors.badRequest('server_unresolved', 'The proposal names no resolved mock server')
    const added = toMockRoutes(input.routes)
    const row = await appendMockRoutes(ctx.workspaceId, input.serverId, added)
    const baseUrl = mockBaseUrl(row.slug)
    return {
      summary: `Added ${added.length} route${added.length === 1 ? '' : 's'} to "${row.name}"`,
      result: { id: row.id, name: row.name, baseUrl, routes: routeSummary(baseUrl, added), kind: 'mock_server' },
    }
  },
}

// ---- SQL endpoints (approval required) ----------------------------------------------

/** A connection named or id'd by the model, resolved to a SQL one — or refused with why. */
export async function resolveSqlSource(ctx: ToolContext, ref: string, toolName: string) {
  const [byName] = await db
    .select()
    .from(dataSources)
    .where(and(eq(dataSources.name, ref), eq(dataSources.workspaceId, ctx.workspaceId)))
    .limit(1)
  const source = byName ?? (UUID_RE.test(ref) ? await loadSource(ctx.workspaceId, ref) : null)
  if (!source) throw errors.notFound('data source', ref)
  const dialect = sqlDialectOf(source.type)
  if (!dialect) {
    throw errors.badRequest(
      'wrong_source_type',
      `"${source.name}" is a ${source.type} connection; ${toolName} takes a SQL (PostgreSQL / MySQL) connection`,
    )
  }
  return { source, dialect }
}

const endpointParamInput = z.object({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'param name must be an identifier'),
  in: z.enum(['query', 'path', 'body']).default('query'),
  type: z.enum(['string', 'number', 'boolean']).default('string'),
  required: z.boolean().default(false),
})

const deploySqlEndpointInput = z.object({
  path: z.string().min(1).max(500),
  method: z.preprocess(upper, z.enum(['GET', 'POST'])).default('GET'),
  /** the model names a connection; `prepare` resolves it */
  source: z.string().min(1).max(255),
  query: z.string().min(1).max(DATASET_SQL_MAX_LENGTH),
  params: z.array(endpointParamInput).max(20).default([]),
  rateLimitRps: z.coerce.number().int().min(1).max(100).default(10),
  // filled by `prepare`, never by the model — what the approver is shown and what
  // `execute` reloads by id rather than by a name that could since point elsewhere
  sourceId: z.string().uuid().optional(),
  sourceName: z.string().max(255).optional(),
  dialect: z.enum(['postgresql', 'mysql']).optional(),
})
type DeploySqlEndpointInput = z.infer<typeof deploySqlEndpointInput>

/** The module's own source shape and its own deploy-time validation, for a read-only query. */
const toEndpointSource = (input: DeploySqlEndpointInput, sourceId: string, query: string, path: string) => {
  const source = endpointSourceSchema.parse({
    kind: 'sql',
    datasourceId: sourceId,
    mode: 'read',
    query,
    params: input.params,
  })
  validateSource(source, path)
  return source
}

const deploySqlEndpointTool: AssistantActionTool<DeploySqlEndpointInput> = {
  name: 'deploySqlEndpoint',
  description:
    'Propose an HTTP endpoint that answers with the rows of ONE read-only SQL query on a PostgreSQL or MySQL connection. ' +
    'Write one SELECT (or WITH … SELECT) — no semicolons, no writes. Take caller input ONLY as :name placeholders ' +
    '(e.g. WHERE id = :id) and declare each one in params; never build SQL from strings. A path param needs a matching ' +
    ':name segment in the path ("/users/:id"). The endpoint is PUBLIC (no auth) — a person adds auth afterwards. ' +
    'Use listDataSources to find the connection name. Requires human approval: nothing is run or published until someone approves it.',
  risk: 'write',
  input: deploySqlEndpointInput,
  parameters: objectSchema(
    {
      path: { type: 'string', description: 'endpoint path, e.g. "/top-users" or "/users/:id" (served under /x)' },
      method: { type: 'string', enum: ['GET', 'POST'], description: 'defaults to GET' },
      source: { type: 'string', description: 'SQL connection name or id (from listDataSources)' },
      query: { type: 'string', description: 'a single read-only SELECT using :name placeholders for input' },
      params: {
        type: 'array',
        description: 'one entry per :name placeholder in the query',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'the placeholder name, without the colon' },
            in: { type: 'string', enum: ['query', 'path', 'body'], description: 'where the caller sends it; default query' },
            type: { type: 'string', enum: ['string', 'number', 'boolean'], description: 'default string' },
            required: { type: 'boolean' },
          },
          required: ['name'],
          additionalProperties: false,
        },
      },
      rateLimitRps: { type: 'integer', minimum: 1, maximum: 100, description: 'requests per second allowed, default 10' },
    },
    ['path', 'source', 'query'],
  ),
  async prepare(ctx, input) {
    const { source, dialect } = await resolveSqlSource(ctx, input.source, 'deploySqlEndpoint')
    const query = assertReadOnlySql(input.query, dialect)
    const path = normalizePath(input.path)
    toEndpointSource(input, source.id, query, path)
    const [taken] = await db
      .select({ id: deployedEndpoints.id })
      .from(deployedEndpoints)
      .where(
        and(
          eq(deployedEndpoints.workspaceId, ctx.workspaceId),
          eq(deployedEndpoints.method, input.method),
          eq(deployedEndpoints.path, path),
        ),
      )
      .limit(1)
    if (taken) throw errors.conflict('path_taken', `An endpoint already exists at ${input.method} ${path} — choose another path`)
    return { ...input, path, query, sourceId: source.id, sourceName: source.name, dialect }
  },
  propose: (input) => ({
    title: `Deploy ${input.method} ${input.path} on ${input.sourceName ?? input.source}`,
    description:
      `Publishes a PUBLIC endpoint with NO authentication: anyone who has the URL can run the SQL below on ${input.sourceName ?? input.source}` +
      `${input.dialect ? ` (${input.dialect})` : ''} and read its rows, up to ${input.rateLimitRps} requests a second. ` +
      'It passed the read-only check (one SELECT, no writes, locks or denied functions) and has NOT been run. ' +
      'Add auth on the endpoint after approving if the data is not meant to be public.',
  }),
  run: needsApproval('deploySqlEndpoint'),
  async execute(ctx, input) {
    await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
    // by id, not name: a connection renamed or replaced since the proposal is not
    // silently swapped in under the SQL somebody approved
    if (!input.sourceId) throw errors.badRequest('source_unresolved', 'The proposal names no resolved connection')
    const source = await loadSource(ctx.workspaceId, input.sourceId)
    const dialect = sqlDialectOf(source.type)
    if (!dialect) throw errors.badRequest('wrong_source_type', `"${source.name}" is no longer a SQL connection`)
    const query = assertReadOnlySql(input.query, dialect)

    const row = await deployEndpoint(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      deployEndpointSchema.parse({
        path: input.path,
        method: input.method,
        source: toEndpointSource(input, source.id, query, normalizePath(input.path)),
        rateLimitRps: input.rateLimitRps,
      }),
    )
    await writeAudit({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      action: 'endpoint.deploy',
      resourceType: 'deployed_endpoint',
      resourceId: row.id,
      metadata: { path: row.path, method: row.method, via: 'assistant' },
    })
    const url = endpointUrl(await workspaceSlug(ctx.workspaceId), row.path)
    return {
      summary: `Deployed ${row.method} ${row.path} (public, no auth)`,
      result: { id: row.id, method: row.method, path: row.path, url, status: row.status, auth: 'none', kind: 'endpoint' },
    }
  },
}

// ---- registries ------------------------------------------------------------------

export const ASSISTANT_API_BUILDER_DRAFT_TOOLS: AssistantTool<never>[] = [draftMockServer] as unknown as AssistantTool<never>[]

export const ASSISTANT_API_BUILDER_ACTION_TOOLS: AssistantActionTool<never>[] = [
  addMockRoutesTool,
  deploySqlEndpointTool,
] as unknown as AssistantActionTool<never>[]
