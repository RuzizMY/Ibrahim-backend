import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { parseSpec } from '../src/modules/api-catalog/parsers/index.js'
import { canonicalPath, pathVariants } from '../src/modules/api-catalog/metrics.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_4 P1 — API catalog. Parser cases run without any infrastructure; the
 * route cases need Postgres + Redis. A loopback HTTP server stands in for a
 * remote spec host (allowlisted past the SSRF guard, §22.4).
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `cat${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

// ---- fixtures ----------------------------------------------------------------------

const PETSTORE = {
  openapi: '3.0.3',
  info: { title: 'Petstore', version: '1.0.0', description: 'Pets, mostly' },
  servers: [{ url: 'https://api.petstore.test/v1' }],
  tags: [{ name: 'pets', description: 'Pet operations' }],
  paths: {
    '/pets': {
      parameters: [{ name: 'x-tenant', in: 'header', required: true, schema: { type: 'string' } }],
      get: {
        operationId: 'listPets',
        summary: 'List pets',
        tags: ['pets'],
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } } },
            },
          },
        },
      },
      post: {
        operationId: 'createPet',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
        },
        responses: { '201': { description: 'created' } },
      },
    },
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        deprecated: true,
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
          },
        },
      },
    },
  },
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    schemas: {
      Pet: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          address: { $ref: '#/components/schemas/Address' },
        },
      },
      Address: { type: 'object', properties: { street: { type: 'string' }, country: { type: 'string' } } },
    },
  },
}

const SWAGGER2 = {
  swagger: '2.0',
  info: { title: 'Legacy', version: '0.9.0' },
  host: 'legacy.test',
  basePath: '/api',
  schemes: ['https'],
  consumes: ['application/json'],
  produces: ['application/json'],
  paths: {
    '/users': {
      post: {
        operationId: 'createUser',
        parameters: [
          { name: 'body', in: 'body', required: true, schema: { $ref: '#/definitions/User' } },
          { name: 'dry', in: 'query', type: 'boolean' },
        ],
        responses: { '200': { description: 'ok', schema: { $ref: '#/definitions/User' } } },
      },
    },
  },
  definitions: { User: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } } },
}

const YAML_SPEC = `openapi: 3.0.0
info:
  title: Yamly
  version: 2.1.0
paths:
  /ping:
    get:
      responses:
        '200':
          description: pong
`

// ---- parser (no infrastructure) ---------------------------------------------------

describe('spec parsers', () => {
  it('normalizes an OpenAPI 3 document', () => {
    const { spec, rawFormat } = parseSpec(JSON.stringify(PETSTORE))
    expect(rawFormat).toBe('json')
    expect(spec.format).toBe('openapi')
    expect(spec.specVersion).toBe('3.0.3')
    expect(spec.title).toBe('Petstore')
    expect(spec.version).toBe('1.0.0')
    expect(spec.servers).toEqual(['https://api.petstore.test/v1'])
    expect(spec.endpoints).toHaveLength(3)

    const list = spec.endpoints.find((e) => e.method === 'GET' && e.path === '/pets')!
    expect(list.operationId).toBe('listPets')
    expect(list.tags).toEqual(['pets'])
    // path-level parameter is inherited by the operation
    expect(list.parameters.map((p) => p.name).sort()).toEqual(['limit', 'x-tenant'])
    expect(list.responses[0]?.contentType).toBe('application/json')

    const create = spec.endpoints.find((e) => e.method === 'POST')!
    expect(create.requestBody[0]?.contentType).toBe('application/json')
    expect(create.requestBody[0]?.required).toBe(true)

    const byId = spec.endpoints.find((e) => e.path === '/pets/{petId}')!
    expect(byId.deprecated).toBe(true)
    expect(byId.parameters[0]).toMatchObject({ name: 'petId', in: 'path', required: true })

    // `$ref`s survive in the stored definition, but examples are resolved through them
    const pet = spec.schemas.find((s) => s.name === 'Pet')!
    expect(pet.ref).toBe('#/components/schemas/Pet')
    expect((pet.definition as { properties: { address: { $ref: string } } }).properties.address.$ref).toBe(
      '#/components/schemas/Address',
    )
    expect(pet.example).toEqual({ id: 0, name: 'string', address: { street: 'string', country: 'string' } })
    expect(Object.keys(spec.securitySchemes)).toEqual(['bearer'])
  })

  it('normalizes a Swagger 2 document', () => {
    const { spec } = parseSpec(JSON.stringify(SWAGGER2))
    expect(spec.specVersion).toBe('2.0')
    expect(spec.servers).toEqual(['https://legacy.test/api'])
    const op = spec.endpoints[0]!
    // the `in: body` parameter becomes a request body, the query parameter stays a parameter
    expect(op.parameters.map((p) => p.name)).toEqual(['dry'])
    expect(op.requestBody[0]?.contentType).toBe('application/json')
    expect(op.responses[0]?.contentType).toBe('application/json')
    expect(spec.schemas.map((s) => s.ref)).toEqual(['#/definitions/User'])
  })

  it('accepts YAML', () => {
    const { spec, rawFormat } = parseSpec(YAML_SPEC)
    expect(rawFormat).toBe('yaml')
    expect(spec.title).toBe('Yamly')
    expect(spec.version).toBe('2.1.0')
    expect(spec.endpoints).toHaveLength(1)
  })

  it('names the format it cannot index yet instead of failing generically', () => {
    expect(() => parseSpec(JSON.stringify({ asyncapi: '2.6.0', channels: {} }))).toThrow(/not indexed yet/)
  })

  it('rejects a document that is not a specification', () => {
    expect(() => parseSpec('just some prose')).toThrow(/identify the specification format/)
  })
})

describe('overlay path matching', () => {
  it('collapses every path-parameter syntax to one canonical form', () => {
    const forms = ['/users/{id}/orders/{orderId}', '/users/:id/orders/:orderId', '/users/<id>/orders/<orderId>']
    const canonical = forms.map(canonicalPath)
    expect(new Set(canonical).size).toBe(1)
    expect(canonical[0]).toBe('/users/{}/orders/{}')
  })

  it('treats a trailing slash as the same route but keeps the root path', () => {
    expect(canonicalPath('/pets/')).toBe('/pets')
    expect(canonicalPath('/')).toBe('/')
    expect(canonicalPath('pets')).toBe('/pets')
  })

  it('emits the label variants a runtime may actually report', () => {
    const variants = pathVariants('/pets/{petId}')
    expect(variants).toContain('/pets/{petId}')
    expect(variants).toContain('/pets/:petId')
    expect(variants).toContain('/pets/<petId>')
  })
})

// ---- routes -----------------------------------------------------------------------

let owner: Actor
let other: Actor
let specServer: Server
let specPort: number
let esUp = false

async function startSpecServer(): Promise<void> {
  specServer = createServer((req, res) => {
    if (req.url === '/petstore.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(PETSTORE))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => specServer.listen(0, '127.0.0.1', resolve))
  specPort = (specServer.address() as { port: number }).port
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  other = await register('other')
  await startSpecServer()
  // loopback spec host — allowlist it past the SSRF guard (§22.4)
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1' })
  esUp = await esClient.ping().then(
    () => true,
    () => false,
  )
}, 60_000)

afterAll(async () => {
  await new Promise<void>((resolve) => specServer.close(() => resolve()))
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

const importUpload = (content: unknown, extra: Record<string, unknown> = {}) =>
  app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/catalog/apis/import',
      payload: {
        source: {
          kind: 'upload',
          filename: 'spec.json',
          content: typeof content === 'string' ? content : JSON.stringify(content),
        },
        ...extra,
      },
    }),
  )

describe('api catalog ingest', () => {
  let apiId: string
  let versionId: string

  it('creates the API and normalizes the specification on first import', async () => {
    const res = await importUpload({ ...PETSTORE, info: { ...PETSTORE.info, title: `Petstore ${run}` } })
    expect(res.statusCode).toBe(201)
    const body = res.json()
    apiId = body.api.id
    versionId = body.version.id

    expect(body.apiCreated).toBe(true)
    expect(body.unchanged).toBe(false)
    expect(body.api.kind).toBe('rest')
    expect(body.version.version).toBe('1.0.0')
    expect(body.version.format).toBe('openapi')
    expect(body.version.sourceKind).toBe('upload')
    expect(body.version.isCurrent).toBe(true)
    expect(body.counts).toEqual({ endpoints: 3, schemas: 2, events: 0 })
    // the raw blob is never inlined into list/detail payloads
    expect(body.version.raw).toBeUndefined()
    expect(body.version.sizeBytes).toBeGreaterThan(0)
  })

  it('serves the normalized endpoints and schemas', async () => {
    const eps = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/endpoints` }))
    expect(eps.statusCode).toBe(200)
    const items = eps.json().items as { method: string; path: string; parameters: unknown[] }[]
    expect(items).toHaveLength(3)
    expect(eps.json().specVersionId).toBe(versionId)
    const list = items.find((e) => e.method === 'GET' && e.path === '/pets')!
    expect(list.parameters).toHaveLength(2)

    const schemas = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/schemas` }))
    const names = (schemas.json().items as { name: string }[]).map((s) => s.name).sort()
    expect(names).toEqual(['Address', 'Pet'])

    const one = (schemas.json().items as { id: string }[])[0]!
    const detail = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/schemas/${one.id}` }))
    expect(detail.statusCode).toBe(200)
    expect(detail.json().ref).toMatch(/^#\/components\/schemas\//)
  })

  it('returns the untouched source document', async () => {
    const raw = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/versions/${versionId}/raw` }))
    expect(raw.statusCode).toBe(200)
    expect(raw.headers['content-type']).toContain('application/json')
    expect(JSON.parse(raw.body).openapi).toBe('3.0.3')
  })

  it('reports an identical re-import as unchanged and does not fork the revision', async () => {
    const again = await importUpload({ ...PETSTORE, info: { ...PETSTORE.info, title: `Petstore ${run}` } }, { apiId })
    expect(again.statusCode).toBe(200)
    expect(again.json().unchanged).toBe(true)
    expect(again.json().version.id).toBe(versionId)

    const versions = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/versions` }))
    expect(versions.json().items).toHaveLength(1)
  })

  it('forks a new revision when the bytes change under the same info.version', async () => {
    const trimmed = {
      ...PETSTORE,
      info: { ...PETSTORE.info, title: `Petstore ${run}` },
      paths: { '/pets': PETSTORE.paths['/pets'] },
    }
    const res = await importUpload(trimmed, { apiId })
    const forkedId = res.json().version.id
    expect(res.json().unchanged).toBe(false)
    expect(forkedId).not.toBe(versionId)
    // same declared version, different revision
    expect(res.json().version.version).toBe('1.0.0')
    expect(res.json().counts.endpoints).toBe(2)

    const versions = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/versions` }))
    const items = versions.json().items as { id: string; version: string }[]
    expect(items).toHaveLength(2)
    expect(items.every((v) => v.version === '1.0.0')).toBe(true)

    // the fork is current; the original revision still holds its own children
    const current = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/endpoints` }))
    expect(current.json().specVersionId).toBe(forkedId)
    expect(current.json().items).toHaveLength(2)
    const original = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/endpoints?version=${versionId}` }),
    )
    expect(original.json().items).toHaveLength(3)
  })

  it('keeps a new info.version as a separate revision and promotes back to an older one', async () => {
    const v2 = {
      ...PETSTORE,
      info: { ...PETSTORE.info, title: `Petstore ${run}`, version: '2.0.0' },
    }
    const res = await importUpload(v2, { apiId })
    const v2Id = res.json().version.id
    expect(v2Id).not.toBe(versionId)
    expect(res.json().version.isCurrent).toBe(true)

    const versions = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/versions` }))
    expect(versions.json().items).toHaveLength(3)

    const promote = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/catalog/versions/${versionId}/promote` }),
    )
    expect(promote.statusCode).toBe(200)
    const api = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}` }))
    expect(api.json().currentVersionId).toBe(versionId)
    expect(api.json().currentVersion.version).toBe('1.0.0')
    const back = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/endpoints` }))
    expect(back.json().items).toHaveLength(3)
  })

  it('imports from a URL and can re-sync it', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/catalog/apis/import',
        payload: {
          name: `Remote ${run}`,
          source: { kind: 'url', url: `http://127.0.0.1:${specPort}/petstore.json` },
        },
      }),
    )
    expect(res.statusCode).toBe(201)
    const remoteId = res.json().api.id
    expect(res.json().version.sourceKind).toBe('url')
    expect(res.json().version.source.url).toContain('/petstore.json')

    const resync = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/catalog/apis/${remoteId}/resync`, payload: {} }),
    )
    expect(resync.statusCode).toBe(200)
    expect(resync.json().unchanged).toBe(true)
  })

  it('refuses to re-sync an uploaded revision', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/catalog/apis/${apiId}/resync`, payload: {} }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('not_resyncable')
  })

  it('blocks a spec URL that resolves to a private address in another workspace', async () => {
    const res = await app.inject(
      asActor(other, {
        method: 'POST',
        url: '/api/v1/catalog/apis/import',
        payload: {
          name: 'Blocked',
          source: { kind: 'url', url: `http://127.0.0.1:${specPort}/petstore.json` },
        },
      }),
    )
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('ssrf_blocked')
  })

  it('scopes the catalog to the workspace', async () => {
    const res = await app.inject(asActor(other, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}` }))
    expect(res.statusCode).toBe(404)
    const list = await app.inject(asActor(other, { method: 'GET', url: '/api/v1/catalog/apis' }))
    expect((list.json().items as { id: string }[]).some((a) => a.id === apiId)).toBe(false)
  })

  it('rejects an oversize or unparseable upload', async () => {
    const res = await importUpload('not: [a, spec')
    expect(res.statusCode).toBe(400)
  })

  it('links an API to a monitored service for the metrics overlay', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/catalog/apis/${apiId}`,
        payload: { tags: ['public'], description: 'linked' },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().tags).toEqual(['public'])
    expect(res.json().description).toBe('linked')
  })

  it('deletes the API and everything hanging off it', async () => {
    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/catalog/apis/${apiId}` }))
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}` }))
    expect(gone.statusCode).toBe(404)
    const version = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/versions/${versionId}` }))
    expect(version.statusCode).toBe(404)
  })
})

// ---- P3: observability overlay ----------------------------------------------------

describe('observability overlay', () => {
  let apiId: string
  let serviceId: string
  let endpointIds: Record<string, string> = {}

  beforeAll(async () => {
    const imported = await importUpload({ ...PETSTORE, info: { ...PETSTORE.info, title: `Overlay ${run}` } })
    apiId = imported.json().api.id
    const eps = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/endpoints` }))
    endpointIds = Object.fromEntries(
      (eps.json().items as { id: string; method: string; path: string }[]).map((e) => [`${e.method} ${e.path}`, e.id]),
    )
  })

  it('reports no overlay source when the API is not linked to anything', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/metrics` }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.serviceId).toBeNull()
    expect(body.coverage).toMatchObject({ deployed: 0, service: 0, none: 3, total: 3 })
    // an unmeasured endpoint reports nulls, never a fabricated zero
    expect(body.endpoints[0].metrics).toMatchObject({ source: 'none', requests: null, latencyMs: null })
    expect(body.window.range).toBe('24h')
  })

  it('links the API to a monitored service', async () => {
    const svc = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/services',
        payload: {
          name: `overlay-svc-${run}`,
          env: 'production',
          enabled: false,
          scrape: { type: 'http', url: 'https://api.petstore.test/health', intervalSeconds: 3600 },
          slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
        },
      }),
    )
    expect(svc.statusCode).toBe(201)
    serviceId = svc.json().id

    const patch = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/catalog/apis/${apiId}`,
        payload: { observeServiceId: serviceId, metricsBinding: { pathLabels: ['path', 'route'] } },
      }),
    )
    expect(patch.statusCode).toBe(200)
    expect(patch.json().observeServiceId).toBe(serviceId)
    expect(patch.json().metricsBinding.pathLabels).toEqual(['path', 'route'])
  })

  it('overlays scraped route metrics onto the documented operations', async ({ skip }) => {
    if (!esUp) skip()
    const ts = new Date().toISOString()
    // `/pets` reported in Express form, `/pets/{petId}` in OpenAPI form — both must match.
    // `/internal/debug` is traffic nothing documents.
    const points = [
      { path: '/pets', metric: 'requests', value: 40 },
      { path: '/pets', metric: 'errors', value: 2 },
      { path: '/pets', metric: 'latency', value: 120 },
      { path: '/pets/{petId}', metric: 'requests', value: 10 },
      { path: '/pets/{petId}', metric: 'latency', value: 300 },
      { path: '/internal/debug', metric: 'requests', value: 5 },
    ]
    await esClient.bulk({
      index: 'ibrahim-metrics',
      refresh: 'wait_for',
      operations: points.flatMap((p) => [
        { create: {} },
        {
          '@timestamp': ts,
          workspaceId: owner.workspaceId,
          serviceId,
          metric: p.metric,
          value: p.value,
          labels: { path: p.path },
        },
      ]),
    })

    const res = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/catalog/apis/${apiId}/metrics?range=1h` }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.serviceId).toBe(serviceId)
    expect(body.serviceName).toBe(`overlay-svc-${run}`)
    expect(body.coverage.service).toBe(3)

    const rows = body.endpoints as { method: string; path: string; metrics: Record<string, unknown> }[]
    const listPets = rows.find((r) => r.method === 'GET' && r.path === '/pets')!
    expect(listPets.metrics.source).toBe('service')
    expect(listPets.metrics.requestRate).toBe(40)
    expect(listPets.metrics.errorRate).toBe(5) // 2/40
    expect((listPets.metrics.latencyMs as { p95: number }).p95).toBe(120)
    // scraped rates are not request counts — the field stays null rather than lying
    expect(listPets.metrics.requests).toBeNull()

    // GET and POST on the same path share the one label slice
    const createPet = rows.find((r) => r.method === 'POST' && r.path === '/pets')!
    expect(createPet.metrics.requestRate).toBe(40)

    // the OpenAPI-form label matched the documented path
    const getPet = rows.find((r) => r.path === '/pets/{petId}')!
    expect((getPet.metrics.latencyMs as { p95: number }).p95).toBe(300)

    // traffic with no documentation is surfaced, not silently dropped
    expect((body.undocumented as { path: string }[]).map((u) => u.path)).toContain('/internal/debug')
  })

  it('serves a trend series and summary for one operation', async ({ skip }) => {
    if (!esUp) skip()
    const id = endpointIds['GET /pets']!
    const res = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/catalog/endpoints/${id}/metrics?range=1h` }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.endpointId).toBe(id)
    expect(body.metrics.source).toBe('service')
    expect(body.metrics.requestRate).toBe(40)
    expect(body.series.length).toBeGreaterThan(0)
    // exactly one bucket carries the sample; the rest are gaps, not zeroes
    const measured = (body.series as { value: number | null }[]).filter((p) => p.value !== null)
    expect(measured).toHaveLength(1)
    expect(measured[0]!.value).toBe(40)
    expect((body.series as { value: number | null }[]).some((p) => p.value === null)).toBe(true)
  })

  it('scopes overlay reads to the workspace', async () => {
    const id = endpointIds['GET /pets']!
    const res = await app.inject(asActor(other, { method: 'GET', url: `/api/v1/catalog/endpoints/${id}/metrics` }))
    expect(res.statusCode).toBe(404)
  })
})
