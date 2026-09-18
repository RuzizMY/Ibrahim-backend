import { createServer, type Server } from 'node:http'
import { userInfo } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db, sql as platformSql } from '../src/db/index.js'
import { appInstalls } from '../src/db/schema/apps.js'
import { apiCollections, deployedEndpoints } from '../src/db/schema/api-builder.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { APP_CATALOG, type TableDef } from '../src/modules/apps/catalog.js'
import { generateDDL, topoSort } from '../src/modules/apps/ddl.js'
import { runFineractStreamTick } from '../src/modules/apps/fineract-runner.js'
import { processAppInstall } from '../src/modules/apps/installer.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 14 acceptance tests. Postgres + Redis required. The platform postgres
 * doubles as the install *target* (registered as a data source). Install jobs
 * run by invoking `processAppInstall` directly (mirrors the plan-10 pattern).
 */

const run = Date.now()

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

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor // owner ≥ admin — can hit Admin+ routes
let viewer: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})
const asOwner = (opts: InjectOptions): InjectOptions => asActor(owner, opts)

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
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/data-sources', payload }))
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

const schemaTables = async (schema: string): Promise<string[]> => {
  const rows = await platformSql<Array<{ table: string }>>`
    SELECT table_name AS table FROM information_schema.tables WHERE table_schema = ${schema}`
  return rows.map((r) => r.table).sort()
}
const schemaCount = async (schema: string): Promise<number> => {
  const rows = await platformSql<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name = ${schema}`
  return rows[0]!.n
}

const runInstallJob = (installId: string) =>
  processAppInstall({ data: { meta: { workspaceId: owner.workspaceId, enqueuedAt: new Date().toISOString() }, installId } })

const getInstall = async (id: string) => {
  const [row] = await db.select().from(appInstalls).where(eq(appInstalls.id, id)).limit(1)
  return row
}

async function startMockFineract(): Promise<{
  server: Server
  baseUrl: string
  requests: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: unknown }>
}> {
  const requests: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: unknown }> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: raw ? JSON.parse(raw) : null,
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ resourceId: 123 }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock fineract server did not bind a TCP port')
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, requests }
}

let pgSourceId: string
let badSourceId: string
let fineractSourceId: string
const FINERACT_SCHEMA = `app_fineract_${run}`
const FAIL_SCHEMA = `app_fail_${run}`
const REMOVE_SCHEMA = `app_rm_${run}`
const UP_SCHEMA = `app_up_${run}`
const API_SCHEMA = `app_api_${run}`

// snapshot the mutable Fineract catalog so upgrade tests can restore it
const fineractOriginal: TableDef[] = JSON.parse(JSON.stringify(APP_CATALOG['apache-fineract']!.tables))
const fineractOriginalVersion = APP_CATALOG['apache-fineract']!.version

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('appsowner')
  viewer = await register('appsviewer')
  const add = await app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-appsviewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer.workspaceId = owner.workspaceId

  pgSourceId = await createSource({
    slug: `apps-pg-${run}`,
    name: 'apps pg',
    type: 'postgresql',
    config: PG_CONFIG,
    secrets: { password: PG_PASSWORD },
  })
  badSourceId = await createSource({
    slug: `apps-bad-${run}`,
    name: 'apps bad pg',
    type: 'postgresql',
    config: { ...PG_CONFIG, username: 'ibrahim_no_such_user' },
    secrets: { password: 'definitely-wrong' },
  })
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1', createdBy: owner.userId })
}, 60_000)

afterAll(async () => {
  for (const s of [FINERACT_SCHEMA, FAIL_SCHEMA, REMOVE_SCHEMA, UP_SCHEMA, API_SCHEMA]) {
    await platformSql.unsafe(`DROP SCHEMA IF EXISTS "${s}" CASCADE`).catch(() => {})
  }
  APP_CATALOG['apache-fineract']!.tables = fineractOriginal
  APP_CATALOG['apache-fineract']!.version = fineractOriginalVersion
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

// ---- catalog + DDL generation ---------------------------------------------------------

describe('catalog + ddl', () => {
  it('lists installable apps with table defs and open-source metadata', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/apps/catalog' }))
    expect(res.statusCode).toBe(200)
    const ids = res.json().apps.map((a: { id: string }) => a.id).sort()
    expect(ids).toEqual(['apache-fineract'])
    const fineract = res.json().apps.find((a: { id: string }) => a.id === 'apache-fineract')
    expect(fineract.sourceKind).toBe('open_source')
    expect(fineract.license).toBe('Apache-2.0')
    expect(fineract.api.connectorType).toBe('apache_fineract')
    expect(fineract.streaming.fromDataSources).toBe(true)
    expect(fineract.installOptions.length).toBeGreaterThan(0)
  })

  it('topo-sorts the Fineract staging catalog deterministically', () => {
    const ordered = topoSort(APP_CATALOG['apache-fineract']!.tables).map((t) => t.name)
    expect(ordered).toEqual(['stream_events', 'api_mappings', 'sync_runs'])
  })

  it('postgres ddl preview is schema-qualified for Fineract staging', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/apps/catalog/apache-fineract/ddl?dialect=postgresql&schema=${FINERACT_SCHEMA}` }),
    )
    expect(res.statusCode).toBe(200)
    const { sql } = res.json()
    expect(sql).toContain(`CREATE SCHEMA IF NOT EXISTS "${FINERACT_SCHEMA}"`)
    expect(sql).toContain(`"${FINERACT_SCHEMA}"."stream_events"`)
    expect(sql).toContain(`"${FINERACT_SCHEMA}"."api_mappings"`)
    expect(sql).toContain('gen_random_uuid()')
  })

  it('mysql dialect generates valid backtick-quoted SQL', () => {
    const { sql } = generateDDL(APP_CATALOG['apache-fineract']!.tables, 'mysql', 'apache_fineract')
    expect(sql).toContain('`apache_fineract`.`stream_events`')
    expect(sql).toContain('char(36)') // uuid → char(36)
    expect(sql).toContain('datetime') // timestamp → datetime
    expect(sql).not.toContain('"apache_fineract"') // never double-quotes idents
  })

  it('rejects an unknown app', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/apps/catalog/nope/ddl' }))
    expect(res.statusCode).toBe(404)
  })

  it('rejects removed legacy app-store ids', async () => {
    for (const appId of ['core-banking', 'crm', 'inventory', 'hr-payroll', 'ecommerce', 'helpdesk']) {
      const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/apps/catalog/${appId}/ddl` }))
      expect(res.statusCode, appId).toBe(404)
    }
  })
})

// ---- install --------------------------------------------------------------------------

describe('install', () => {
  it('installs Apache Fineract staging: schema + all tables created, verify pass, status installed', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'apache-fineract', dataSourceId: pgSourceId, schemaName: FINERACT_SCHEMA },
      }),
    )
    expect(res.statusCode, res.body).toBe(202)
    const installId = res.json().installId
    expect(res.json().status).toBe('installing')

    await runInstallJob(installId)

    const row = await getInstall(installId)
    expect(row!.status).toBe('installed')
    expect(row!.installedAt).toBeTruthy()
    expect(await schemaTables(FINERACT_SCHEMA)).toEqual(['api_mappings', 'stream_events', 'sync_runs'])
  })

  it('rejects a second install into the same schema', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'apache-fineract', dataSourceId: pgSourceId, schemaName: FINERACT_SCHEMA },
      }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('install_conflict')
  })

  it('rejects a non-identifier schema name', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'apache-fineract', dataSourceId: pgSourceId, schemaName: 'bad-schema; drop' },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('failure mid-way → status failed, pg leaves no partial schema', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'apache-fineract', dataSourceId: badSourceId, schemaName: FAIL_SCHEMA },
      }),
    )
    expect(res.statusCode).toBe(202)
    const installId = res.json().installId
    await runInstallJob(installId)

    const row = await getInstall(installId)
    expect(row!.status).toBe('failed')
    expect(row!.error).toBeTruthy()
    expect(await schemaCount(FAIL_SCHEMA)).toBe(0) // rolled back — no partial schema
  })

  it('viewer cannot install (needs editor+)', async () => {
    const res = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'apache-fineract', dataSourceId: pgSourceId, schemaName: `x_${run}` },
      }),
    )
    expect(res.statusCode).toBe(403)
  })

  it('cannot install removed legacy app-store ids', async () => {
    for (const appId of ['core-banking', 'crm', 'inventory', 'hr-payroll', 'ecommerce', 'helpdesk']) {
      const res = await app.inject(
        asOwner({
          method: 'POST',
          url: '/api/v1/apps/install',
          payload: { appId, dataSourceId: pgSourceId, schemaName: `legacy_${run}` },
        }),
      )
      expect(res.statusCode, appId).toBe(404)
    }
  })
})

// ---- generated app API (schema + endpoints + business logic) -------------------------

describe('installed app exposes a working API', () => {
  // hit the seeded runtime endpoints at /x/<schema>/... (auth: none, workspace via header)
  const callX = (method: string, path: string, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/x/${API_SCHEMA}/${path}`,
      headers: {
        'x-workspace-id': owner.workspaceId,
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload !== undefined ? { payload } : {}),
    })

  let installId: string

  it('installing Apache Fineract seeds its event-streaming API endpoints', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'apache-fineract', dataSourceId: pgSourceId, schemaName: API_SCHEMA },
      }),
    )
    expect(res.statusCode, res.body).toBe(202)
    installId = res.json().installId
    await runInstallJob(installId)
    expect((await getInstall(installId))!.status).toBe('installed')

    const seeded = await db
      .select()
      .from(deployedEndpoints)
      .where(eq(deployedEndpoints.appInstallId, installId))
    expect(seeded.length).toBe(APP_CATALOG['apache-fineract']!.endpoints.length)
    expect(seeded.every((e) => e.status === 'deployed')).toBe(true)

    // a mirror API Builder collection is created with one request per endpoint
    const [collection] = await db
      .select()
      .from(apiCollections)
      .where(eq(apiCollections.appInstallId, installId))
    expect(collection).toBeTruthy()
    expect(collection!.name).toBe(`Apache Fineract (${API_SCHEMA})`)
    const items = collection!.items as Array<{ type: string; method: string; url: string }>
    expect(items.length).toBe(seeded.length)
    expect(items.every((i) => i.type === 'http')).toBe(true)
    expect(items.some((i) => i.method === 'POST' && i.url.includes(`/x/${API_SCHEMA}/stream_events`))).toBe(true)
  })

  it('drives the data-source event → Fineract delivery flow through the generated API', async () => {
    const queued = await callX('POST', 'stream_events', {
      source_type: 'postgresql',
      source_ref: pgSourceId,
      event_type: 'client.created',
      aggregate_type: 'client',
      aggregate_id: `client-${run}`,
      idempotency_key: `client-created-${run}`,
      payload: { firstname: 'Ada', lastname: 'Lovelace', externalId: `client-${run}` },
      target_endpoint: '/clients',
    })
    expect(queued.statusCode, queued.body).toBe(200)
    const event = queued.json().data[0]
    expect(event.status).toBe('queued')
    expect(event.target_endpoint).toBe('/clients')

    const list = await callX('GET', 'stream_events')
    expect(list.statusCode).toBe(200)
    expect(list.json().data.some((e: { id: string }) => e.id === event.id)).toBe(true)

    const delivered = await callX('POST', `stream_events/${event.id}/mark-delivered`)
    expect(delivered.statusCode, delivered.body).toBe(200)
    expect(delivered.json().data[0].status).toBe('delivered')
  })

  it('worker transforms queued events, calls Fineract and marks them delivered', async () => {
    const mock = await startMockFineract()
    try {
      fineractSourceId = await createSource({
        slug: `fineract-core-${run}`,
        name: 'mock Fineract',
        type: 'apache_fineract',
        config: {
          baseUrl: mock.baseUrl,
          tenantId: 'default',
          apiBasePath: '/fineract-provider/api/v1',
          authMode: 'basic',
        },
        secrets: { username: 'mifos', password: 'password' },
      })

      const mapping = await callX('POST', 'api_mappings', {
        event_type: `client.worker.created.${run}`,
        fineract_resource: 'clients',
        fineract_method: 'POST',
        fineract_path: '/clients',
        transform: JSON.stringify({
          connectorId: fineractSourceId,
          body: {
            firstname: '$.payload.firstName',
            lastname: '$.payload.lastName',
            externalId: '$.event.aggregate_id',
          },
        }),
      })
      expect(mapping.statusCode, mapping.body).toBe(200)

      const queued = await callX('POST', 'stream_events', {
        source_type: 'postgresql',
        source_ref: pgSourceId,
        event_type: `client.worker.created.${run}`,
        aggregate_type: 'client',
        aggregate_id: `worker-client-${run}`,
        idempotency_key: `worker-client-${run}`,
        payload: { firstName: 'Grace', lastName: 'Hopper' },
        target_endpoint: '/clients',
      })
      expect(queued.statusCode, queued.body).toBe(200)
      const event = queued.json().data[0]

      const result = await runFineractStreamTick(installId, 5)
      expect(result).toEqual({ installs: 1, delivered: 1 })

      expect(mock.requests.length).toBe(1)
      expect(mock.requests[0]!.method).toBe('POST')
      expect(mock.requests[0]!.url).toBe('/fineract-provider/api/v1/clients')
      expect(mock.requests[0]!.headers['fineract-platform-tenantid']).toBe('default')
      expect(mock.requests[0]!.headers.authorization).toBe(`Basic ${Buffer.from('mifos:password').toString('base64')}`)
      expect(mock.requests[0]!.body).toEqual({
        firstname: 'Grace',
        lastname: 'Hopper',
        externalId: `worker-client-${run}`,
      })

      const fetched = await callX('GET', `stream_events/${event.id}`)
      expect(fetched.statusCode).toBe(200)
      expect(fetched.json().data[0].status).toBe('delivered')
      expect(fetched.json().data[0].error).toBeNull()
    } finally {
      await new Promise<void>((resolve) => mock.server.close(() => resolve()))
    }
  })

  it('enforces required body params on generated write endpoints', async () => {
    const res = await callX('POST', 'stream_events', { source_type: 'postgresql' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('missing_param')
  })

  it('uninstall tears down the seeded endpoints', async () => {
    const res = await app.inject(
      asOwner({ method: 'DELETE', url: `/api/v1/apps/installs/${installId}`, payload: { dropSchema: true } }),
    )
    expect(res.statusCode, res.body).toBe(200)
    const remaining = await db
      .select()
      .from(deployedEndpoints)
      .where(eq(deployedEndpoints.appInstallId, installId))
    expect(remaining.length).toBe(0)
    const cols = await db.select().from(apiCollections).where(eq(apiCollections.appInstallId, installId))
    expect(cols.length).toBe(0) // mirror collection removed too
    // the API is gone
    expect((await callX('GET', 'stream_events')).statusCode).toBe(404)
  })
})

// ---- uninstall ------------------------------------------------------------------------

describe('uninstall', () => {
  async function installInto(appId: string, schema: string): Promise<string> {
    const res = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/apps/install', payload: { appId, dataSourceId: pgSourceId, schemaName: schema } }),
    )
    expect(res.statusCode, res.body).toBe(202)
    const installId = res.json().installId
    await runInstallJob(installId)
    expect((await getInstall(installId))!.status).toBe('installed')
    return installId
  }

  it('dropSchema true → schema gone + audit row', async () => {
    const installId = await installInto('apache-fineract', REMOVE_SCHEMA)
    expect(await schemaCount(REMOVE_SCHEMA)).toBe(1)

    const res = await app.inject(
      asOwner({ method: 'DELETE', url: `/api/v1/apps/installs/${installId}`, payload: { dropSchema: true } }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect((await getInstall(installId))!.status).toBe('removed')
    expect(await schemaCount(REMOVE_SCHEMA)).toBe(0)

    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.resourceId, installId), eq(auditLogs.action, 'app_install.remove')))
      .limit(1)
    expect(audit).toBeTruthy()
  })

  it('dropSchema false → row removed, schema intact', async () => {
    const schema = `app_keep_${run}`
    const installId = await installInto('apache-fineract', schema)
    const res = await app.inject(
      asOwner({ method: 'DELETE', url: `/api/v1/apps/installs/${installId}`, payload: { dropSchema: false } }),
    )
    expect(res.statusCode).toBe(200)
    expect((await getInstall(installId))!.status).toBe('removed')
    expect(await schemaCount(schema)).toBe(1)
    await platformSql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  })

  it('viewer cannot uninstall (needs admin+)', async () => {
    const installId = await installInto('apache-fineract', `app_adm_${run}`)
    const res = await app.inject(
      asActor(viewer, { method: 'DELETE', url: `/api/v1/apps/installs/${installId}`, payload: { dropSchema: false } }),
    )
    expect(res.statusCode).toBe(403)
    await platformSql.unsafe(`DROP SCHEMA IF EXISTS "app_adm_${run}" CASCADE`)
  })
})

// ---- upgrade --------------------------------------------------------------------------

describe('upgrade', () => {
  it('additive v2 (new column) applies; destructive v3 rejected', async () => {
    const install = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'apache-fineract', dataSourceId: pgSourceId, schemaName: UP_SCHEMA },
      }),
    )
    expect(install.statusCode, install.body).toBe(202)
    const installId = install.json().installId
    await runInstallJob(installId)
    expect((await getInstall(installId))!.status).toBe('installed')

    // v2: add a nullable column to api_mappings
    APP_CATALOG['apache-fineract']!.version = fineractOriginalVersion + 1
    const mappings = APP_CATALOG['apache-fineract']!.tables.find((t) => t.name === 'api_mappings')!
    mappings.columns.push({ name: 'description', type: 'varchar', length: 255, nullable: true })

    const up = await app.inject(asOwner({ method: 'POST', url: `/api/v1/apps/installs/${installId}/upgrade` }))
    expect(up.statusCode, up.body).toBe(200)
    expect(up.json().upgraded).toBe(true)
    const cols = await platformSql<Array<{ c: string }>>`
      SELECT column_name AS c FROM information_schema.columns
      WHERE table_schema = ${UP_SCHEMA} AND table_name = 'api_mappings' AND column_name = 'description'`
    expect(cols.length).toBe(1)
    expect((await getInstall(installId))!.appVersion).toBe(fineractOriginalVersion + 1)

    // v3: remove a column → destructive → rejected
    APP_CATALOG['apache-fineract']!.version = fineractOriginalVersion + 2
    mappings.columns = mappings.columns.filter((c) => c.name !== 'fineract_path')
    const bad = await app.inject(asOwner({ method: 'POST', url: `/api/v1/apps/installs/${installId}/upgrade` }))
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('destructive_upgrade')
    expect(bad.json().error.details.changes.join(' ')).toContain('fineract_path')
  })
})

// ---- DDL door invariant (§22.5) -------------------------------------------------------

describe('installer is the only DDL door', () => {
  it('/query/sql mutate rejects non-DML statement types', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/query/sql/${pgSourceId}/mutate`,
        payload: { statements: [{ type: 'create', schema: FINERACT_SCHEMA, table: 'stream_events' }] },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('/query/sql execute cannot run DDL', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/query/sql/${pgSourceId}/execute`,
        payload: { query: `CREATE TABLE "${FINERACT_SCHEMA}".hax (id int)` },
      }),
    )
    expect(res.statusCode).not.toBe(200)
  })
})
