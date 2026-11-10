import { createServer, type Server } from 'node:http'
import { userInfo } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db, sql as platformSql } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { kqlToDsl } from '../src/modules/query-proxy/kql.js'
import { consoleRequiresAdmin } from '../src/modules/query-proxy/es.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 03 acceptance tests. Postgres + Redis required (as plans 00–02); the
 * platform postgres doubles as the SQL proxy target. ES suites need the local
 * docker-compose elasticsearch on :9200 and self-skip when it is down.
 */

const ES_URL = process.env.ES_URL ?? 'http://localhost:9200'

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
let esUp = false

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor // role owner ≥ admin
let editor: Actor
let viewer: Actor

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

async function createSource(payload: Record<string, unknown>): Promise<string> {
  const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/data-sources', payload }))
  expect(res.statusCode).toBe(201)
  return res.json().id
}

const FIXTURE_INDEX = `qp-fixture-${run}`
let esSourceId: string
let pgSourceId: string

async function es(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${ES_URL}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('qpowner')
  editor = await register('qpeditor')
  viewer = await register('qpviewer')
  for (const [actor, role] of [
    [editor, 'editor'],
    [viewer, 'viewer'],
  ] as const) {
    const add = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: `t${run}-${role === 'editor' ? 'qpeditor' : 'qpviewer'}@example.com`, role },
      }),
    )
    expect(add.statusCode).toBe(201)
    actor.workspaceId = owner.workspaceId
  }

  pgSourceId = await createSource({
    slug: `qp-pg-${run}`,
    name: 'proxy pg',
    type: 'postgresql',
    config: PG_CONFIG,
    secrets: { password: PG_PASSWORD },
  })

  esUp = await es('GET', '/')
    .then((r) => r.ok)
    .catch(() => false)
  if (esUp) {
    esSourceId = await createSource({
      slug: `qp-es-${run}`,
      name: 'proxy es',
      type: 'elasticsearch',
      config: { url: ES_URL },
      secrets: {},
    })
    // fixture docs for KQL-vs-DSL equivalence + console/histogram
    const docs = [
      { service: 'api', level: 'error', message: 'boom 1', '@timestamp': '2026-07-01T10:00:00Z' },
      { service: 'api', level: 'error', message: 'boom 2', '@timestamp': '2026-07-01T10:05:00Z' },
      { service: 'api', level: 'info', message: 'fine', '@timestamp': '2026-07-01T10:10:00Z' },
      { service: 'worker', level: 'error', message: 'other svc', '@timestamp': '2026-07-01T10:15:00Z' },
    ]
    const bulk = docs.flatMap((d) => [JSON.stringify({ index: { _index: FIXTURE_INDEX } }), JSON.stringify(d)])
    await fetch(`${ES_URL}/_bulk?refresh=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-ndjson' },
      body: bulk.join('\n') + '\n',
    })
  }
}, 60_000)

afterAll(async () => {
  if (esUp) await es('DELETE', `/${FIXTURE_INDEX}`).catch(() => {})
  await platformSql`DROP TABLE IF EXISTS qp_orders`.catch(() => {})
  await platformSql`DROP TABLE IF EXISTS qp_rows`.catch(() => {})
  await platformSql`DROP TABLE IF EXISTS qp_parents`.catch(() => {})
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

// --- KQL translator (pure) ---------------------------------------------------

describe('KQL → DSL translator (§6.1)', () => {
  it('translates field:value with AND/OR/NOT, ranges, wildcards, phrases', () => {
    expect(kqlToDsl('service:api AND level:error')).toEqual({
      bool: { filter: [{ match: { service: 'api' } }, { match: { level: 'error' } }] },
    })
    expect(kqlToDsl('a:1 OR b:2')).toEqual({
      bool: { should: [{ match: { a: '1' } }, { match: { b: '2' } }], minimum_should_match: 1 },
    })
    expect(kqlToDsl('NOT level:debug')).toEqual({ bool: { must_not: [{ match: { level: 'debug' } }] } })
    expect(kqlToDsl('bytes >= 100')).toEqual({ range: { bytes: { gte: '100' } } })
    expect(kqlToDsl('host:web-*')).toEqual({ wildcard: { host: { value: 'web-*', case_insensitive: true } } })
    expect(kqlToDsl('message:"exact phrase"')).toEqual({ match_phrase: { message: 'exact phrase' } })
    expect(kqlToDsl('field:*')).toEqual({ exists: { field: 'field' } })
    expect(kqlToDsl('(a:1 OR b:2) AND c:3')).toEqual({
      bool: {
        filter: [
          { bool: { should: [{ match: { a: '1' } }, { match: { b: '2' } }], minimum_should_match: 1 } },
          { match: { c: '3' } },
        ],
      },
    })
  })

  it('rejects malformed KQL', () => {
    expect(() => kqlToDsl('(a:1')).toThrow()
    expect(() => kqlToDsl('field:')).toThrow()
  })
})

// --- console policy (pure) ----------------------------------------------------

describe('console path policy (§6.1)', () => {
  it('allowlists search/read APIs, admin-gates destructive ones', () => {
    expect(consoleRequiresAdmin('GET', '/_cat/indices')).toBe(false)
    expect(consoleRequiresAdmin('GET', '/logs-*/_search')).toBe(false)
    expect(consoleRequiresAdmin('POST', '/logs/_count')).toBe(false)
    expect(consoleRequiresAdmin('GET', '/logs/_mapping')).toBe(false)
    expect(consoleRequiresAdmin('GET', '/_cluster/health')).toBe(false)
    expect(consoleRequiresAdmin('POST', '/logs/_delete_by_query')).toBe(true)
    expect(consoleRequiresAdmin('DELETE', '/logs')).toBe(true)
    expect(consoleRequiresAdmin('GET', '/_security/user')).toBe(true)
    expect(consoleRequiresAdmin('PUT', '/_snapshot/repo')).toBe(true)
    expect(consoleRequiresAdmin('POST', '/logs/_doc')).toBe(true) // not allowlisted
  })
})

// --- ES proxy (needs live ES) --------------------------------------------------

describe.skipIf(!(await es('GET', '/').then((r) => r.ok).catch(() => false)))('ES proxy (§6.1)', () => {
  it('Discover-shape: KQL returns the same hits as hand-written DSL', async () => {
    const viaKql = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/query/es/${esSourceId}/search`,
        payload: { index: FIXTURE_INDEX, query: { kql: 'service:api AND level:error' }, sort: [{ '@timestamp': 'asc' }] },
      }),
    )
    expect(viaKql.statusCode).toBe(200)
    const viaDsl = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/query/es/${esSourceId}/search`,
        payload: {
          index: FIXTURE_INDEX,
          query: { bool: { filter: [{ match: { service: 'api' } }, { match: { level: 'error' } }] } },
          sort: [{ '@timestamp': 'asc' }],
        },
      }),
    )
    const kqlHits = viaKql.json().hits
    const dslHits = viaDsl.json().hits
    expect(kqlHits.total.value).toBe(2)
    expect(kqlHits.hits.map((h: { _id: string }) => h._id)).toEqual(dslHits.hits.map((h: { _id: string }) => h._id))
    // raw ES response shape untouched
    expect(viaKql.json()).toHaveProperty('took')
    expect(kqlHits.hits[0]).toHaveProperty('_source')
  })

  it('console: GET /_cat/indices ok as Editor', async () => {
    const res = await app.inject(
      asActor(editor, {
        method: 'POST',
        url: `/api/v1/query/es/${esSourceId}/console`,
        payload: { method: 'GET', path: '/_cat/indices?format=json' },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe(200)
  })

  it('console: _delete_by_query 403 as Editor, allowed + audited as Admin', async () => {
    const url = `/api/v1/query/es/${esSourceId}/console`
    const payload = {
      method: 'POST' as const,
      path: `/${FIXTURE_INDEX}/_delete_by_query`,
      body: { query: { match: { message: 'no-such-doc-xyz' } } },
    }
    const asEditor = await app.inject(asActor(editor, { method: 'POST', url, payload }))
    expect(asEditor.statusCode).toBe(403)

    const asAdmin = await app.inject(asActor(owner, { method: 'POST', url, payload }))
    expect(asAdmin.statusCode).toBe(200)
    expect(asAdmin.json().status).toBe(200)

    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'query.es_console_admin')))
    expect(audit).toBeDefined()
  })

  it('console returns { status, body } even on ES errors', async () => {
    const res = await app.inject(
      asActor(editor, {
        method: 'POST',
        url: `/api/v1/query/es/${esSourceId}/console`,
        payload: { method: 'GET', path: '/no-such-index-xyz/_search' },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe(404)
    expect(res.json().body).toHaveProperty('error')
  })

  it('health maps cluster + node stats', async () => {
    const res = await app.inject(
      asActor(viewer, { method: 'GET', url: `/api/v1/query/es/${esSourceId}/health` }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(['green', 'yellow', 'red']).toContain(body.status)
    expect(body.nodes.total).toBeGreaterThan(0)
    expect(body.nodeStats[0]).toMatchObject({ id: expect.any(String), name: expect.any(String) })
    expect(body.diskUsedPct).toBeGreaterThan(0)
  })

  it('histogram returns [{ time, count }]', async () => {
    const res = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/query/es/${esSourceId}/histogram`,
        payload: {
          index: FIXTURE_INDEX,
          query: { kql: 'service:api' },
          interval: '5m',
          timeRange: { field: '@timestamp', from: '2026-07-01T10:00:00Z', to: '2026-07-01T10:30:00Z' },
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    const items = res.json().items as Array<{ time: string; count: number }>
    expect(items.length).toBeGreaterThan(0)
    expect(items.reduce((acc, b) => acc + b.count, 0)).toBe(3)
  })

  it('indices lists the fixture index', async () => {
    const res = await app.inject(
      asActor(viewer, { method: 'GET', url: `/api/v1/query/es/${esSourceId}/indices` }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().items.map((i: { name: string }) => i.name)).toContain(FIXTURE_INDEX)
  })

  it('index-meta reports shards, refresh interval, field count', async () => {
    const res = await app.inject(
      asActor(viewer, {
        method: 'GET',
        url: `/api/v1/query/es/${esSourceId}/index-meta?index=${FIXTURE_INDEX}`,
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.shards).toBeGreaterThan(0)
    // ES omits refresh_interval at the 1s default → endpoint substitutes "1s".
    expect(body.refreshInterval).toBe('1s')
    // 4 non-_ mapped fields: service, level, message, @timestamp.
    expect(body.fieldCount).toBe(4)
    expect(body.lifecyclePolicy).toBeNull()
  })

  it('search-stats returns cluster-wide latency averages', async () => {
    // drive at least one search so the counters are non-zero
    await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/query/es/${esSourceId}/search`,
        payload: { index: FIXTURE_INDEX, query: { kql: 'service:api' } },
      }),
    )
    const res = await app.inject(
      asActor(viewer, { method: 'GET', url: `/api/v1/query/es/${esSourceId}/search-stats` }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.queryTotal).toBeGreaterThan(0)
    expect(body.avgQueryLatencyMs).toBe(Math.round((body.queryTimeMs / body.queryTotal) * 10) / 10)
    expect(body.avgFetchLatencyMs).toBeGreaterThanOrEqual(0)
  })
})

// --- SQL proxy ------------------------------------------------------------------

describe('SQL proxy (§6.2, §22.5)', () => {
  beforeAll(async () => {
    await platformSql`DROP TABLE IF EXISTS qp_orders`
    await platformSql`DROP TABLE IF EXISTS qp_parents`
    await platformSql`DROP TABLE IF EXISTS qp_rows`
    await platformSql`CREATE TABLE qp_rows (id serial PRIMARY KEY, name text NOT NULL)`
    await platformSql`INSERT INTO qp_rows (name) SELECT 'row-' || g FROM generate_series(1, 20000) g`
    await platformSql`CREATE TABLE qp_parents (id int PRIMARY KEY)`
    await platformSql`CREATE TABLE qp_orders (id serial PRIMARY KEY, parent_id int NOT NULL REFERENCES qp_parents(id))`
    await platformSql`INSERT INTO qp_parents (id) VALUES (1)`
  }, 60_000)

  const execute = (payload: Record<string, unknown>, actor: Actor = viewer) =>
    app.inject(asActor(actor, { method: 'POST', url: `/api/v1/query/sql/${pgSourceId}/execute`, payload }))
  const mutate = (payload: Record<string, unknown>, actor: Actor = editor) =>
    app.inject(asActor(actor, { method: 'POST', url: `/api/v1/query/sql/${pgSourceId}/mutate`, payload }))

  it('20k-row table caps at 10000 rows with truncated:true', async () => {
    const res = await execute({ query: 'SELECT * FROM qp_rows ORDER BY id', maxRows: 10000 })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.rowCount).toBe(10000)
    expect(body.rows).toHaveLength(10000)
    expect(body.truncated).toBe(true)
    expect(body.columns.map((c: { name: string }) => c.name)).toEqual(['id', 'name'])
    expect(body.columns[0].type).toBe('int4')
    expect(body.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it('defaults to 1000 rows', async () => {
    const res = await execute({ query: 'SELECT * FROM qp_rows' })
    expect(res.json().rowCount).toBe(1000)
    expect(res.json().truncated).toBe(true)
  })

  it('injection attempt via param stays literal', async () => {
    const res = await execute({
      query: 'SELECT * FROM qp_rows WHERE name = $1',
      params: ["'; DROP TABLE qp_rows; --"],
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().rowCount).toBe(0)
    const [{ count }] = await platformSql`SELECT count(*)::int AS count FROM qp_rows`
    expect(count).toBe(20000)
  })

  it('write through execute is rejected (read-only transaction)', async () => {
    const res = await execute({ query: "INSERT INTO qp_rows (name) VALUES ('sneak') RETURNING id" })
    expect(res.statusCode).toBe(400)
  })

  it('multi-statement execute is rejected', async () => {
    const res = await execute({ query: 'SELECT 1; SELECT 2' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('multi_statement')
  })

  it('DDL through mutate → 400', async () => {
    const res = await mutate({ statements: [{ type: 'drop', schema: 'public', table: 'qp_rows' }] })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('validation_error')
  })

  it('mutate requires Editor+; runs single transaction; FK violation rolls back both', async () => {
    const asViewer = await mutate({ statements: [{ type: 'delete', schema: 'public', table: 'qp_orders', where: { id: 1 } }] }, viewer)
    expect(asViewer.statusCode).toBe(403)

    const res = await mutate({
      statements: [
        { type: 'insert', schema: 'public', table: 'qp_orders', values: { parent_id: 1 } },
        { type: 'insert', schema: 'public', table: 'qp_orders', values: { parent_id: 999 } }, // FK violation
      ],
    })
    expect(res.statusCode).toBe(400)
    const [{ count }] = await platformSql`SELECT count(*)::int AS count FROM qp_orders`
    expect(count).toBe(0) // first insert rolled back too

    const ok = await mutate({
      statements: [
        { type: 'insert', schema: 'public', table: 'qp_orders', values: { parent_id: 1 } },
        { type: 'update', schema: 'public', table: 'qp_orders', values: { parent_id: 1 }, where: { parent_id: 1 } },
        { type: 'delete', schema: 'public', table: 'qp_orders', where: { parent_id: 1 } },
      ],
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().applied).toBe(3)

    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'query.sql_mutate')))
    expect(audit).toBeDefined()
  })

  it('unbounded update/delete (empty where) is rejected', async () => {
    const res = await mutate({ statements: [{ type: 'delete', schema: 'public', table: 'qp_rows', where: {} }] })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unbounded_mutation')
  })

  it('a $binary value writes exact bytes into a bytea column', async () => {
    await platformSql`DROP TABLE IF EXISTS qp_blobs`
    await platformSql`CREATE TABLE qp_blobs (id int PRIMARY KEY, payload bytea)`
    await platformSql`INSERT INTO qp_blobs (id, payload) VALUES (1, '\\x00'::bytea)`
    // A backslash is what bytea text format would have mangled.
    const text = '{"path":"C:\\\\tmp","n":1}'
    const res = await mutate({
      statements: [{
        type: 'update', schema: 'public', table: 'qp_blobs',
        values: { payload: { $binary: Buffer.from(text, 'utf8').toString('base64') } },
        where: { id: 1 },
      }],
    })
    expect(res.statusCode, res.body).toBe(200)
    const [row] = await platformSql<{ payload: Buffer }[]>`SELECT payload FROM qp_blobs WHERE id = 1`
    expect(Buffer.from(row!.payload).toString('utf8')).toBe(text)
    await platformSql`DROP TABLE qp_blobs`
  })

  it('proxy overhead vs direct driver call < 50ms (§23)', async () => {
    await execute({ query: 'SELECT 1 AS one' }) // warm pool + session caches
    const N = 5
    let direct = 0
    let proxied = 0
    for (let i = 0; i < N; i++) {
      let t = Date.now()
      await platformSql`SELECT 1 AS one`
      direct += Date.now() - t
      t = Date.now()
      const res = await execute({ query: 'SELECT 1 AS one' })
      expect(res.statusCode).toBe(200)
      proxied += Date.now() - t
    }
    const overhead = (proxied - direct) / N
    expect(overhead).toBeLessThan(50)
  })
})

// --- Mongo proxy -----------------------------------------------------------------

describe('Mongo proxy (§6.3)', () => {
  let mongoSourceId: string

  beforeAll(async () => {
    mongoSourceId = await createSource({
      slug: `qp-mongo-${run}`,
      name: 'proxy mongo',
      type: 'mongodb',
      config: { database: 'qp' },
      secrets: { uri: 'mongodb://127.0.0.1:1/qp?serverSelectionTimeoutMS=100&directConnection=true' },
    })
  })

  it('aggregate with $out → 400 (validated before any connection)', async () => {
    for (const stage of [
      [{ $match: {} }, { $out: 'evil' }],
      [{ $facet: { a: [{ $merge: { into: 'evil' } }] } }],
    ]) {
      const res = await app.inject(
        asActor(viewer, {
          method: 'POST',
          url: `/api/v1/query/mongo/${mongoSourceId}/aggregate`,
          payload: { collection: 'c', pipeline: stage },
        }),
      )
      expect(res.statusCode).toBe(400)
      expect(res.json().error.code).toBe('forbidden_stage')
    }
  })

  // Update guards run before any mongo connection, so they assert without a live server.
  const update = (actor: Actor, payload: Record<string, unknown>) =>
    app.inject(asActor(actor, { method: 'POST', url: `/api/v1/query/mongo/${mongoSourceId}/update`, payload }))

  it('update rejects a viewer (needs editor + write:query)', async () => {
    const res = await update(viewer, { collection: 'c', filter: { _id: 'x' }, set: { a: 1 } })
    expect(res.statusCode).toBe(403)
  })

  it('update with a $-prefixed set field → 400 invalid_field', async () => {
    const res = await update(editor, { collection: 'c', filter: { _id: 'x' }, set: { $inc: 1 } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_field')
  })

  it('update touching _id → 400 immutable_id', async () => {
    const res = await update(editor, { collection: 'c', filter: { _id: 'x' }, set: { _id: 'y' } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('immutable_id')
  })

  it('update with an empty filter → 400 empty_filter', async () => {
    const res = await update(editor, { collection: 'c', filter: {}, set: { a: 1 } })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('empty_filter')
  })

  it('update with neither set nor unset → 400 (schema refine)', async () => {
    const res = await update(editor, { collection: 'c', filter: { _id: 'x' } })
    expect(res.statusCode).toBe(400)
  })
})

// --- HTTP proxy + SSRF -------------------------------------------------------------

describe('HTTP proxy + SSRF guard (§6.4, §22.4)', () => {
  let server: Server
  let serverPort: number

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/redirect-private') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: req.url, auth: req.headers.authorization ?? null }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    serverPort = (server.address() as { port: number }).port
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
    await db.delete(egressAllowlist).where(eq(egressAllowlist.workspaceId, owner.workspaceId))
  })

  it('request to a link-local metadata IP is rejected ssrf_blocked', async () => {
    const sourceId = await createSource({
      slug: `qp-http-meta-${run}`,
      name: 'metadata',
      type: 'bearer',
      config: { baseUrl: 'http://169.254.169.254' },
      secrets: { token: 'tok' },
    })
    const res = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/query/http/${sourceId}/request`,
        payload: { method: 'GET', path: '/latest/meta-data/' },
      }),
    )
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('ssrf_blocked')
  })

  it('allowlisted local host works; token injected; redirect→private still rejected', async () => {
    // workspace-level allowlist override (§22.4) lets the local fixture through
    await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1', createdBy: owner.userId })
    const sourceId = await createSource({
      slug: `qp-http-local-${run}`,
      name: 'local api',
      type: 'bearer',
      config: { baseUrl: `http://127.0.0.1:${serverPort}`, headerName: 'Authorization', prefix: 'Bearer' },
      secrets: { token: 'secret-token' },
    })

    const ok = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/query/http/${sourceId}/request`,
        payload: { method: 'GET', path: '/hello', query: { a: '1' } },
      }),
    )
    expect(ok.statusCode).toBe(200)
    const body = ok.json()
    expect(body.status).toBe(200)
    expect(body.body).toEqual({ path: '/hello?a=1', auth: 'Bearer secret-token' })
    expect(body.sizeBytes).toBeGreaterThan(0)
    expect(body.elapsedMs).toBeGreaterThanOrEqual(0)

    // redirect hop re-checked: allowlist covers 127.0.0.1, not 169.254.169.254
    const redirected = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/query/http/${sourceId}/request`,
        payload: { method: 'GET', path: '/redirect-private' },
      }),
    )
    expect(redirected.statusCode).toBe(403)
    expect(redirected.json().error.code).toBe('ssrf_blocked')
  })

  it('absolute-URL path escaping the baseUrl origin is rejected', async () => {
    const sourceId = await createSource({
      slug: `qp-http-esc-${run}`,
      name: 'escape',
      type: 'bearer',
      config: { baseUrl: `http://127.0.0.1:${serverPort}` },
      secrets: { token: 'tok' },
    })
    const res = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/query/http/${sourceId}/request`,
        payload: { method: 'GET', path: 'http://example.com/steal' },
      }),
    )
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('ssrf_blocked')
  })
})

// ---- egress allow-list (§22.4) ----------------------------------------------

describe('egress allow-list', () => {
  let entryId: string

  it('an editor cannot widen what the server may fetch', async () => {
    const res = await app.inject(
      asActor(editor, { method: 'POST', url: '/api/v1/egress-allowlist', payload: { host: 'localhost' } }),
    )
    expect(res.statusCode).toBe(403)
  })

  it('an admin allows a loopback host; a viewer can read the list', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/egress-allowlist', payload: { host: 'LOCALHOST' } }),
    )
    expect(res.statusCode).toBe(201)
    // stored lowercase — the guard matches case-insensitively either way
    expect(res.json().host).toBe('localhost')
    entryId = res.json().id

    const list = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/egress-allowlist' }))
    expect(list.statusCode).toBe(200)
    expect(list.json().items.map((e: { host: string }) => e.host)).toContain('localhost')
  })

  it('allowing the same host twice is the same end state, not a conflict', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/egress-allowlist', payload: { host: 'localhost' } }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().id).toBe(entryId)
  })

  it('link-local and cloud metadata can never be allow-listed', async () => {
    for (const host of ['169.254.169.254', '169.254.0.0/16', 'metadata.google.internal', '169.0.0.0/8']) {
      const res = await app.inject(
        asActor(owner, { method: 'POST', url: '/api/v1/egress-allowlist', payload: { host } }),
      )
      expect(res.statusCode, host).toBe(400)
      expect(res.json().error.code, host).toBe('host_refused')
    }
  })

  it('a block wide enough to switch the guard off is refused', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/egress-allowlist', payload: { host: '10.0.0.0/4' } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('host_refused')
  })

  it('revoking removes it (and 404s the second time)', async () => {
    const first = await app.inject(
      asActor(owner, { method: 'DELETE', url: `/api/v1/egress-allowlist/${entryId}` }),
    )
    expect(first.statusCode).toBe(204)
    const second = await app.inject(
      asActor(owner, { method: 'DELETE', url: `/api/v1/egress-allowlist/${entryId}` }),
    )
    expect(second.statusCode).toBe(404)
  })
})
