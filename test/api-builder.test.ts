import { createServer, type Server } from 'node:http'
import { userInfo } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db, sql as platformSql } from '../src/db/index.js'
import { apiCollections, deployedEndpoints } from '../src/db/schema.js'
import { auditLogs, workspaces } from '../src/db/schema/auth.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 11 acceptance tests. Postgres + Redis required; the platform postgres
 * doubles as the deployed-endpoint SQL target. ES (stats) assertions self-skip
 * when the local docker-compose elasticsearch is down. A local HTTP server
 * plays mock keycloak issuer + echo target (allowlisted for SSRF).
 */

const dbUrl = new URL(config.DATABASE_URL)
const PG_CONFIG = {
  host: dbUrl.hostname || 'localhost',
  port: dbUrl.port || '5432',
  database: dbUrl.pathname.replace(/^\//, '') || 'ibrahim',
  username: dbUrl.username || userInfo().username,
  sslMode: 'disable',
}
const PG_PASSWORD = dbUrl.password || 'unused-local-trust-auth'

let app: FastifyInstance
const run = Date.now()
const TABLE = `apib_users_${run}`
let esUp = false

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
let viewer: Actor
let workspaceSlug: string
let pgSourceId: string

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

// ---- mock issuer + echo server ---------------------------------------------------

let mockServer: Server
let mockPort: number
let keycloakKeys: Awaited<ReturnType<typeof generateKeyPair>>
const KC_REALM = 'test-realm'
const kcIssuer = () => `http://127.0.0.1:${mockPort}/realms/${KC_REALM}`

async function startMockServer(): Promise<void> {
  keycloakKeys = await generateKeyPair('RS256', { extractable: true })
  const jwk = { ...(await exportJWK(keycloakKeys.publicKey)), kid: 'kc-key-1', alg: 'RS256', use: 'sig' }
  mockServer = createServer((req, res) => {
    if (req.url?.includes('/protocol/openid-connect/certs')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ keys: [jwk] }))
      return
    }
    if (req.url?.startsWith('/echo')) {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ method: req.method, echo: body, auth: req.headers.authorization ?? null }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
  mockPort = (mockServer.address() as { port: number }).port
}

// ---- jwt helpers ------------------------------------------------------------------

const HS_SECRET = 'endpoint-test-secret'
const ISSUER = 'https://issuer.test'
const AUDIENCE = 'my-api'

function hsToken(opts: { secret?: string; audience?: string; expired?: boolean } = {}): Promise<string> {
  const jwt = new SignJWT({ sub: 'user-1' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setIssuedAt(opts.expired ? Math.floor(Date.now() / 1000) - 7200 : undefined)
  jwt.setExpirationTime(opts.expired ? Math.floor(Date.now() / 1000) - 3600 : '10m')
  return jwt.sign(new TextEncoder().encode(opts.secret ?? HS_SECRET))
}

function kcToken(opts: { roles?: string[]; sub?: string } = {}): Promise<string> {
  return new SignJWT({ sub: opts.sub ?? 'kc-user', realm_access: { roles: opts.roles ?? ['analyst'] } })
    .setProtectedHeader({ alg: 'RS256', kid: 'kc-key-1' })
    .setIssuer(kcIssuer())
    .setExpirationTime('10m')
    .sign(keycloakKeys.privateKey)
}

// ---- setup ------------------------------------------------------------------------

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('apibowner')
  viewer = await register('apibviewer')
  const add = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-apibviewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer.workspaceId = owner.workspaceId

  const [ws] = await db.select({ slug: workspaces.slug }).from(workspaces).where(eq(workspaces.id, owner.workspaceId))
  workspaceSlug = ws!.slug

  await startMockServer()
  // mock issuer/echo lives on loopback — allowlist it for the SSRF guard (§22.4)
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1' })

  await platformSql.unsafe(`CREATE TABLE ${TABLE} (name text NOT NULL, score int NOT NULL)`)
  await platformSql.unsafe(`INSERT INTO ${TABLE} VALUES ('alice', 5), ('bob', 3), ('carol', 1)`)

  const src = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/data-sources',
      payload: {
        slug: `apib-pg-${run}`,
        name: 'endpoint pg',
        type: 'postgresql',
        config: PG_CONFIG,
        secrets: { password: PG_PASSWORD },
      },
    }),
  )
  expect(src.statusCode).toBe(201)
  pgSourceId = src.json().id

  esUp = await esClient
    .ping()
    .then(() => true)
    .catch(() => false)
}, 60_000)

afterAll(async () => {
  await platformSql.unsafe(`DROP TABLE IF EXISTS ${TABLE}`).catch(() => {})
  await new Promise<void>((resolve) => mockServer.close(() => resolve()))
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

const deploy = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/endpoints', payload }))
  expect(res.statusCode).toBe(201)
  return res.json()
}

const xget = (url: string, headers: Record<string, string> = {}): ReturnType<FastifyInstance['inject']> =>
  app.inject({ method: 'GET', url, headers: { 'x-workspace-id': owner.workspaceId, ...headers } })

// ---- collections (§15.1) ------------------------------------------------------------

describe('api collections', () => {
  let collectionId: string
  let sqlRequestId: string

  it('CRUD + full-tree items replace', async () => {
    const created = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-collections', payload: { name: 'My APIs' } }),
    )
    expect(created.statusCode).toBe(201)
    collectionId = created.json().id

    sqlRequestId = `req-sql-${run}`
    const items = [
      {
        type: 'folder',
        id: `folder-${run}`,
        name: 'Reports',
        children: [
          {
            type: 'sql',
            id: sqlRequestId,
            name: 'Top users',
            datasourceId: pgSourceId,
            query: `SELECT name, score FROM ${TABLE} WHERE score >= :min ORDER BY score DESC`,
            params: { min: 0 },
          },
        ],
      },
      {
        type: 'http',
        id: `req-http-${run}`,
        name: 'Echo',
        method: 'POST',
        url: `http://127.0.0.1:${mockPort}/echo`,
        headers: [{ name: 'content-type', value: 'application/json', enabled: true }],
        query: [],
        body: '{"hello":"world"}',
        auth: { type: 'bearer', token: 'echo-token' },
      },
    ]
    const put = await app.inject(
      asActor(owner, { method: 'PUT', url: `/api/v1/api-collections/${collectionId}/items`, payload: { items } }),
    )
    expect(put.statusCode).toBe(200)
    expect(put.json().items).toHaveLength(2)

    const renamed = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/api-collections/${collectionId}`, payload: { name: 'Renamed' } }),
    )
    expect(renamed.json().name).toBe('Renamed')

    const list = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/api-collections' }))
    expect(list.json().items.some((c: { id: string }) => c.id === collectionId)).toBe(true)
  })

  it('rejects a malformed item tree', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'PUT',
        url: `/api/v1/api-collections/${collectionId}/items`,
        payload: { items: [{ type: 'sql', id: 'x', name: 'bad' }] }, // no datasourceId
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('imports a Postman v2.1 collection (folders + auth round-trip)', async () => {
    const fixture = {
      info: { name: 'Round Trip', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
      auth: { type: 'bearer', bearer: [{ key: 'token', value: 'collection-token' }] },
      item: [
        {
          name: 'Folder A',
          item: [
            {
              name: 'Get users',
              request: {
                method: 'GET',
                url: {
                  raw: 'https://api.example.com/users?limit=10',
                  query: [{ key: 'limit', value: '10' }],
                },
                header: [{ key: 'X-Trace', value: '1' }],
              },
            },
          ],
        },
        {
          name: 'Ping',
          request: {
            method: 'POST',
            url: 'https://api.example.com/ping',
            body: { mode: 'raw', raw: '{"a":1}' },
            auth: { type: 'bearer', bearer: [{ key: 'token', value: 'override-token' }] },
          },
        },
      ],
    }
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-collections/import', payload: { format: 'postman', data: fixture } }),
    )
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.name).toBe('Round Trip')
    expect(body.items).toHaveLength(2)

    const folder = body.items[0]
    expect(folder.type).toBe('folder')
    expect(folder.name).toBe('Folder A')
    const getUsers = folder.children[0]
    expect(getUsers.type).toBe('http')
    expect(getUsers.method).toBe('GET')
    expect(getUsers.url).toBe('https://api.example.com/users')
    expect(getUsers.query).toEqual([{ name: 'limit', value: '10', enabled: true }])
    expect(getUsers.headers).toEqual([{ name: 'X-Trace', value: '1', enabled: true }])
    // collection-level bearer inherited
    expect(getUsers.auth).toEqual({ type: 'bearer', token: 'collection-token' })

    const ping = body.items[1]
    expect(ping.method).toBe('POST')
    expect(ping.body).toBe('{"a":1}')
    // request-level auth overrides collection auth
    expect(ping.auth).toEqual({ type: 'bearer', token: 'override-token' })
  })

  it('sends a sql request via queryProxy with bound params', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/api-requests/${sqlRequestId}/send`,
        payload: { params: { min: 4 } },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.rowCount).toBe(1)
    expect(body.rows[0][0]).toBe('alice')
  })

  it('sends an http request to an explicit (allowlisted) target', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/api-requests/req-http-${run}/send`, payload: {} }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.status).toBe(200)
    const echoed = JSON.parse(body.body)
    expect(echoed.echo).toBe('{"hello":"world"}')
    expect(echoed.auth).toBe('Bearer echo-token')
  })

  it('sends an ad-hoc request with nothing stored behind it', async () => {
    // The API catalog's "Try it" has no collection item to name — reading a spec
    // must not write a request into a collection as the price of exercising it.
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/api-requests/send',
        payload: {
          method: 'POST',
          url: `http://127.0.0.1:${mockPort}/echo`,
          headers: [{ name: 'X-Try', value: '{{tag}}', enabled: true }],
          query: [{ name: 'q', value: '1', enabled: true }],
          body: '{"hello":"adhoc"}',
          auth: { type: 'bearer', token: '{{tok}}' },
          variables: { tag: 'catalog', tok: 'adhoc-token' },
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.status).toBe(200)
    const echoed = JSON.parse(body.body)
    expect(echoed.method).toBe('POST')
    expect(echoed.echo).toBe('{"hello":"adhoc"}')
    expect(echoed.auth).toBe('Bearer adhoc-token')
  })

  it('SSRF guard applies to an ad-hoc send too', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/api-requests/send',
        payload: { method: 'GET', url: 'http://169.254.169.254/latest/meta-data' },
      }),
    )
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('ssrf_blocked')
  })

  it('SSRF guard denies non-allowlisted private targets', async () => {
    const items = [
      {
        type: 'http',
        id: `req-ssrf-${run}`,
        name: 'metadata',
        method: 'GET',
        url: 'http://169.254.169.254/latest/meta-data',
        headers: [],
        query: [],
        auth: { type: 'none' },
      },
    ]
    const coll = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-collections', payload: { name: 'ssrf', items } }),
    )
    expect(coll.statusCode).toBe(201)
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/api-requests/req-ssrf-${run}/send`, payload: {} }),
    )
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('ssrf_blocked')
  })
})

// ---- deploy + runtime (§15.2) --------------------------------------------------------

describe('deployed endpoints', () => {
  let endpointId: string

  it('deploys GET /x/top-users with a :limit param (status → deployed, audited)', async () => {
    const body = await deploy({
      path: '/x/top-users',
      method: 'GET',
      source: {
        kind: 'sql',
        datasourceId: pgSourceId,
        query: `SELECT name, score FROM ${TABLE} ORDER BY score DESC LIMIT :limit`,
        params: [{ name: 'limit', in: 'query', type: 'number', required: true }],
      },
      auth: { mode: 'jwt', algorithm: 'HS256', issuer: ISSUER, audience: AUDIENCE, secret: HS_SECRET },
      cache: { enabled: true, ttlSeconds: 120, strategy: 'in-memory', varyByQuery: true, varyByAuth: false },
    })
    endpointId = body.id as string
    expect(body.status).toBe('deployed')
    expect(body.path).toBe('/x/top-users')
    expect(body.url).toContain(`${workspaceSlug}.`)
    expect(body.url).toContain('/x/top-users')
    // secret never serialized — presence flag only
    expect((body.auth as Record<string, unknown>).secret).toEqual({ set: true })

    const audit = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'endpoint.deploy')))
    expect(audit.length).toBeGreaterThan(0)
  })

  it('rejects configs whose query has undeclared/unbound or interpolated params', async () => {
    const base = { path: '/x/bad', method: 'GET' as const }
    const undeclared = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/endpoints',
        payload: {
          ...base,
          source: { kind: 'sql', datasourceId: pgSourceId, query: `SELECT * FROM ${TABLE} LIMIT :n`, params: [] },
        },
      }),
    )
    expect(undeclared.statusCode).toBe(400)
    expect(undeclared.json().error.code).toBe('undeclared_param')

    const interpolated = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/endpoints',
        payload: {
          ...base,
          // eslint-disable-next-line no-template-curly-in-string
          source: { kind: 'sql', datasourceId: pgSourceId, query: 'SELECT * FROM t LIMIT ${limit}', params: [] },
        },
      }),
    )
    expect(interpolated.statusCode).toBe(400)
    expect(interpolated.json().error.code).toBe('interpolated_query')
  })

  it('enforces path uniqueness per (workspace, method) and rejects traversal', async () => {
    const dup = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/endpoints',
        payload: {
          path: '/x/top-users',
          method: 'GET',
          source: { kind: 'sql', datasourceId: pgSourceId, query: `SELECT 1 AS one FROM ${TABLE}`, params: [] },
        },
      }),
    )
    expect(dup.statusCode).toBe(409)

    const traversal = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/endpoints',
        payload: {
          path: '/x/../secrets',
          method: 'GET',
          source: { kind: 'sql', datasourceId: pgSourceId, query: 'SELECT 1 AS one', params: [] },
        },
      }),
    )
    expect(traversal.statusCode).toBe(400)
    expect(traversal.json().error.code).toBe('invalid_path')
  })

  it('viewer cannot deploy', async () => {
    const res = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: '/api/v1/endpoints',
        payload: {
          path: '/x/viewer-nope',
          method: 'GET',
          source: { kind: 'sql', datasourceId: pgSourceId, query: 'SELECT 1 AS one', params: [] },
        },
      }),
    )
    expect(res.statusCode).toBe(403)
  })

  it('valid jwt → 200 rows; expired / bad signature / wrong audience → 401', async () => {
    const ok = await xget('/x/top-users?limit=2', { authorization: `Bearer ${await hsToken()}` })
    expect(ok.statusCode).toBe(200)
    const body = ok.json()
    expect(body.data).toEqual([
      { name: 'alice', score: 5 },
      { name: 'bob', score: 3 },
    ])

    const expired = await xget('/x/top-users?limit=2', { authorization: `Bearer ${await hsToken({ expired: true })}` })
    expect(expired.statusCode).toBe(401)

    const badSig = await xget('/x/top-users?limit=2', {
      authorization: `Bearer ${await hsToken({ secret: 'wrong-secret' })}`,
    })
    expect(badSig.statusCode).toBe(401)

    const wrongAud = await xget('/x/top-users?limit=2', {
      authorization: `Bearer ${await hsToken({ audience: 'other-api' })}`,
    })
    expect(wrongAud.statusCode).toBe(401)

    const missing = await xget('/x/top-users?limit=2')
    expect(missing.statusCode).toBe(401)
  })

  it('missing required param → 400; injection attempt is coerced/bound, never concatenated', async () => {
    const token = `Bearer ${await hsToken()}`
    const missing = await xget('/x/top-users', { authorization: token })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().error.code).toBe('missing_param')

    // number param: "5'; DROP TABLE" fails type validation → 400, never reaches SQL
    const inject = await xget(`/x/top-users?limit=${encodeURIComponent(`5'; DROP TABLE ${TABLE}`)}`, {
      authorization: token,
    })
    expect(inject.statusCode).toBe(400)

    // string param: value is a bound literal — table survives, zero rows match
    await deploy({
      path: '/x/user-by-name',
      method: 'GET',
      source: {
        kind: 'sql',
        datasourceId: pgSourceId,
        query: `SELECT name FROM ${TABLE} WHERE name = :who`,
        params: [{ name: 'who', in: 'query', type: 'string', required: true }],
      },
    })
    const literal = await xget(`/x/user-by-name?who=${encodeURIComponent(`x'; DROP TABLE ${TABLE}; --`)}`)
    expect(literal.statusCode).toBe(200)
    expect(literal.json().data).toEqual([])
    const [{ count }] = await platformSql.unsafe(`SELECT count(*)::int AS count FROM ${TABLE}`)
    expect(count).toBe(3) // table intact
  })

  it('binds path params declared with :name segments', async () => {
    await deploy({
      path: '/x/users/:uname/score',
      method: 'GET',
      source: {
        kind: 'sql',
        datasourceId: pgSourceId,
        query: `SELECT score FROM ${TABLE} WHERE name = :uname`,
        params: [{ name: 'uname', in: 'path', type: 'string', required: true }],
      },
    })
    const res = await xget('/x/users/bob/score')
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual([{ score: 3 }])
  })

  it('resolves the workspace from the host subdomain', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/x/users/carol/score',
      headers: { host: `${workspaceSlug}.ibrahim.test` },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual([{ score: 1 }])
  })

  it('cache: second identical call is a hit (no SQL runs); PATCH invalidates', async () => {
    const token = `Bearer ${await hsToken()}`
    const first = await xget('/x/top-users?limit=1', { authorization: token })
    expect(first.statusCode).toBe(200)
    expect(first.json().cacheHit).toBe(false)
    expect(first.json().data).toEqual([{ name: 'alice', score: 5 }])

    // mutate underlying data — a cache hit must return the stale row (proves no SQL ran)
    await platformSql.unsafe(`UPDATE ${TABLE} SET score = 99 WHERE name = 'bob'`)
    const second = await xget('/x/top-users?limit=1', { authorization: token })
    expect(second.statusCode).toBe(200)
    expect(second.json().cacheHit).toBe(true)
    expect(second.headers['x-cache']).toBe('hit')
    expect(second.json().data).toEqual([{ name: 'alice', score: 5 }])

    // different query string → different key
    const other = await xget('/x/top-users?limit=3', { authorization: token })
    expect(other.json().cacheHit).toBe(false)

    // PATCH rotates updatedAt → key space invalidated → fresh SQL sees the update
    const patch = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/endpoints/${endpointId}`, payload: { rateLimitRps: 90 } }),
    )
    expect(patch.statusCode).toBe(200)
    const fresh = await xget('/x/top-users?limit=1', { authorization: token })
    expect(fresh.json().cacheHit).toBe(false)
    expect(fresh.json().data).toEqual([{ name: 'bob', score: 99 }])
    await platformSql.unsafe(`UPDATE ${TABLE} SET score = 3 WHERE name = 'bob'`)
  })

  it('cache varyByAuth separates two tokens (redis strategy)', async () => {
    await deploy({
      path: '/x/whoami-rows',
      method: 'GET',
      source: { kind: 'sql', datasourceId: pgSourceId, query: `SELECT name FROM ${TABLE} ORDER BY name`, params: [] },
      auth: { mode: 'jwt', algorithm: 'HS256', secret: HS_SECRET },
      cache: { enabled: true, ttlSeconds: 60, strategy: 'redis', varyByQuery: false, varyByAuth: true },
    })
    const tokenA = `Bearer ${await hsToken()}`
    const tokenB = `Bearer ${await new SignJWT({ sub: 'user-2' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode(HS_SECRET))}`

    expect((await xget('/x/whoami-rows', { authorization: tokenA })).json().cacheHit).toBe(false)
    expect((await xget('/x/whoami-rows', { authorization: tokenA })).json().cacheHit).toBe(true)
    // different token → separate cache entry
    expect((await xget('/x/whoami-rows', { authorization: tokenB })).json().cacheHit).toBe(false)
  })

  it('keycloak mode verifies against the mock issuer and checks requiredRole', async () => {
    await deploy({
      path: '/x/kc-users',
      method: 'GET',
      source: { kind: 'sql', datasourceId: pgSourceId, query: `SELECT name FROM ${TABLE} ORDER BY name`, params: [] },
      auth: {
        mode: 'keycloak',
        url: `http://127.0.0.1:${mockPort}`,
        realm: KC_REALM,
        clientId: 'my-client',
        requiredRole: 'analyst',
      },
    })
    const ok = await xget('/x/kc-users', { authorization: `Bearer ${await kcToken()}` })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().data).toHaveLength(3)

    const wrongRole = await xget('/x/kc-users', { authorization: `Bearer ${await kcToken({ roles: ['other'] })}` })
    expect(wrongRole.statusCode).toBe(403)

    const noToken = await xget('/x/kc-users')
    expect(noToken.statusCode).toBe(401)
  })

  it('per-endpoint rate limit returns 429 past the configured rps', async () => {
    await deploy({
      path: '/x/limited',
      method: 'GET',
      source: { kind: 'sql', datasourceId: pgSourceId, query: 'SELECT 1 AS one', params: [] },
      rateLimitRps: 2,
    })
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) statuses.push((await xget('/x/limited')).statusCode)
    expect(statuses).toContain(429)
    expect(statuses.filter((s) => s === 200).length).toBeGreaterThan(0)
  })

  it('CORS preflight honors configured origins only', async () => {
    await deploy({
      path: '/x/cors-demo',
      method: 'GET',
      source: { kind: 'sql', datasourceId: pgSourceId, query: 'SELECT 1 AS one', params: [] },
      cors: {
        origins: ['https://app.example.com'],
        methods: ['GET'],
        headers: ['authorization'],
        credentials: true,
        maxAgeSeconds: 300,
      },
    })
    const allowed = await app.inject({
      method: 'OPTIONS',
      url: '/x/cors-demo',
      headers: {
        'x-workspace-id': owner.workspaceId,
        origin: 'https://app.example.com',
        'access-control-request-method': 'GET',
      },
    })
    expect(allowed.statusCode).toBe(204)
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.example.com')
    expect(allowed.headers['access-control-allow-methods']).toBe('GET')
    expect(allowed.headers['access-control-allow-headers']).toBe('authorization')
    expect(allowed.headers['access-control-max-age']).toBe('300')
    expect(allowed.headers['access-control-allow-credentials']).toBe('true')

    const denied = await app.inject({
      method: 'OPTIONS',
      url: '/x/cors-demo',
      headers: {
        'x-workspace-id': owner.workspaceId,
        origin: 'https://evil.example.com',
        'access-control-request-method': 'GET',
      },
    })
    expect(denied.statusCode).toBe(204)
    expect(denied.headers['access-control-allow-origin']).toBeUndefined()

    // actual response carries CORS headers for allowed origins only
    const actual = await xget('/x/cors-demo', { origin: 'https://app.example.com' })
    expect(actual.headers['access-control-allow-origin']).toBe('https://app.example.com')
    const actualDenied = await xget('/x/cors-demo', { origin: 'https://evil.example.com' })
    expect(actualDenied.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('stats endpoint reflects generated traffic (aggregated from the event store)', async () => {
    if (!esUp) return // self-skip when local ES is down
    await new Promise((resolve) => setTimeout(resolve, 800)) // fire-and-forget metric writes
    await esClient.indices.refresh({ index: 'ibrahim-metrics*' }).catch(() => {})
    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/endpoints/${endpointId}/stats` }))
    expect(res.statusCode).toBe(200)
    const stats = res.json()
    expect(stats.requests24h).toBeGreaterThan(0)
    expect(stats.errors).toBeGreaterThan(0) // 401s + 400s above
    expect(stats).toHaveProperty('p95Ms')
    expect(stats).toHaveProperty('cacheHitPct')
  })

  it('undeploy takes the endpoint offline (404) and is audited', async () => {
    const res = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/endpoints/${endpointId}/undeploy` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe('not-deployed')

    const gone = await xget('/x/top-users?limit=1', { authorization: `Bearer ${await hsToken()}` })
    expect(gone.statusCode).toBe(404)

    const audit = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'endpoint.undeploy')))
    expect(audit.length).toBeGreaterThan(0)

    const [row] = await db.select().from(deployedEndpoints).where(eq(deployedEndpoints.id, endpointId))
    expect(row!.status).toBe('not-deployed')
  })

  it('collections cleanup cascades nothing unexpected', async () => {
    const rows = await db.select().from(apiCollections).where(eq(apiCollections.workspaceId, owner.workspaceId))
    expect(rows.length).toBeGreaterThan(0)
  })
})
