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
import { APP_CATALOG, type TableDef } from '../src/modules/apps/catalog.js'
import { generateDDL, topoSort } from '../src/modules/apps/ddl.js'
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

let pgSourceId: string
let badSourceId: string
const CRM_SCHEMA = `app_crm_${run}`
const FAIL_SCHEMA = `app_fail_${run}`
const REMOVE_SCHEMA = `app_rm_${run}`
const UP_SCHEMA = `app_up_${run}`
const CB_SCHEMA = `app_cb_${run}`

// snapshot the mutable crm catalog so upgrade tests can restore it
const crmOriginal: TableDef[] = JSON.parse(JSON.stringify(APP_CATALOG.crm!.tables))
const crmOriginalVersion = APP_CATALOG.crm!.version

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
}, 60_000)

afterAll(async () => {
  for (const s of [CRM_SCHEMA, FAIL_SCHEMA, REMOVE_SCHEMA, UP_SCHEMA, CB_SCHEMA]) {
    await platformSql.unsafe(`DROP SCHEMA IF EXISTS "${s}" CASCADE`).catch(() => {})
  }
  APP_CATALOG.crm!.tables = crmOriginal
  APP_CATALOG.crm!.version = crmOriginalVersion
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

// ---- catalog + DDL generation ---------------------------------------------------------

describe('catalog + ddl', () => {
  it('lists all six apps with table defs', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/apps/catalog' }))
    expect(res.statusCode).toBe(200)
    const ids = res.json().apps.map((a: { id: string }) => a.id).sort()
    expect(ids).toEqual(['core-banking', 'crm', 'ecommerce', 'helpdesk', 'hr-payroll', 'inventory'])
  })

  it('topo-sorts FK deps: parents before children', () => {
    const ordered = topoSort(APP_CATALOG.crm!.tables).map((t) => t.name)
    expect(ordered.indexOf('companies')).toBeLessThan(ordered.indexOf('contacts'))
    expect(ordered.indexOf('contacts')).toBeLessThan(ordered.indexOf('deals'))
  })

  it('postgres ddl preview is FK-ordered and schema-qualified', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/apps/catalog/crm/ddl?dialect=postgresql&schema=${CRM_SCHEMA}` }),
    )
    expect(res.statusCode).toBe(200)
    const { sql } = res.json()
    expect(sql).toContain(`CREATE SCHEMA IF NOT EXISTS "${CRM_SCHEMA}"`)
    expect(sql.indexOf(`"${CRM_SCHEMA}"."companies"`)).toBeLessThan(sql.indexOf(`"${CRM_SCHEMA}"."contacts"`))
    expect(sql).toContain('gen_random_uuid()')
  })

  it('mysql dialect generates valid backtick-quoted SQL', () => {
    const { sql } = generateDDL(APP_CATALOG.crm!.tables, 'mysql', 'crm')
    expect(sql).toContain('`crm`.`companies`')
    expect(sql).toContain('char(36)') // uuid → char(36)
    expect(sql).toContain('datetime') // timestamp → datetime
    expect(sql).not.toContain('"crm"') // never double-quotes idents
  })

  it('rejects an unknown app', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/apps/catalog/nope/ddl' }))
    expect(res.statusCode).toBe(404)
  })
})

// ---- install --------------------------------------------------------------------------

describe('install', () => {
  it('installs crm: schema + all tables created, verify pass, status installed', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'crm', dataSourceId: pgSourceId, schemaName: CRM_SCHEMA },
      }),
    )
    expect(res.statusCode, res.body).toBe(202)
    const installId = res.json().installId
    expect(res.json().status).toBe('installing')

    await runInstallJob(installId)

    const row = await getInstall(installId)
    expect(row!.status).toBe('installed')
    expect(row!.installedAt).toBeTruthy()
    expect(await schemaTables(CRM_SCHEMA)).toEqual(['activities', 'companies', 'contacts', 'deals'])
  })

  it('rejects a second install into the same schema', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'crm', dataSourceId: pgSourceId, schemaName: CRM_SCHEMA },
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
        payload: { appId: 'crm', dataSourceId: pgSourceId, schemaName: 'bad-schema; drop' },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('failure mid-way → status failed, pg leaves no partial schema', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'inventory', dataSourceId: badSourceId, schemaName: FAIL_SCHEMA },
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
        payload: { appId: 'crm', dataSourceId: pgSourceId, schemaName: `x_${run}` },
      }),
    )
    expect(res.statusCode).toBe(403)
  })
})

// ---- generated app API (schema + endpoints + business logic) -------------------------

describe('installed app exposes a working API', () => {
  // hit the seeded runtime endpoints at /x/<schema>/... (auth: none, workspace via header)
  const callX = (method: string, path: string, payload?: unknown) =>
    app.inject({
      method: method as 'GET',
      url: `/x/${CB_SCHEMA}/${path}`,
      headers: { 'x-workspace-id': owner.workspaceId, 'content-type': 'application/json' },
      ...(payload !== undefined ? { payload } : {}),
    })

  let installId: string

  it('installing core-banking seeds its CRUD + logic endpoints', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/apps/install',
        payload: { appId: 'core-banking', dataSourceId: pgSourceId, schemaName: CB_SCHEMA },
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
    expect(seeded.length).toBe(APP_CATALOG['core-banking']!.endpoints.length)
    expect(seeded.every((e) => e.status === 'deployed')).toBe(true)

    // a mirror API Builder collection is created with one request per endpoint
    const [collection] = await db
      .select()
      .from(apiCollections)
      .where(eq(apiCollections.appInstallId, installId))
    expect(collection).toBeTruthy()
    expect(collection!.name).toBe(`Core Banking (${CB_SCHEMA})`)
    const items = collection!.items as Array<{ type: string; method: string; url: string }>
    expect(items.length).toBe(seeded.length)
    expect(items.every((i) => i.type === 'http')).toBe(true)
    expect(items.some((i) => i.method === 'POST' && i.url.includes(`/x/${CB_SCHEMA}/transactions`))).toBe(true)
  })

  it('drives the full customer → account → ledger flow through the generated API', async () => {
    // create a customer (write endpoint, body params, RETURNING row)
    const created = await callX('POST', 'customers', { full_name: 'Ada Lovelace', email: `ada-${run}@bank.test` })
    expect(created.statusCode, created.body).toBe(200)
    const customer = created.json().data[0]
    expect(customer.full_name).toBe('Ada Lovelace')
    expect(customer.kyc_status).toBe('pending') // schema default applied

    // list customers (read endpoint) sees it
    const list = await callX('GET', 'customers')
    expect(list.statusCode).toBe(200)
    expect(list.json().data.some((c: { id: string }) => c.id === customer.id)).toBe(true)

    // open an account — balance defaults to 0
    const opened = await callX('POST', 'accounts', { customer_id: customer.id, account_number: `ACC-${run}` })
    expect(opened.statusCode, opened.body).toBe(200)
    const account = opened.json().data[0]
    expect(Number(account.balance)).toBe(0)

    // post a credit — ledger balance moves atomically with the transaction insert
    const credit = await callX('POST', 'transactions', {
      account_id: account.id,
      amount: 100,
      direction: 'credit',
      description: 'opening deposit',
    })
    expect(credit.statusCode, credit.body).toBe(200)
    expect(credit.json().data[0].direction).toBe('credit')

    // post a debit
    const debit = await callX('POST', 'transactions', { account_id: account.id, amount: 30, direction: 'debit' })
    expect(debit.statusCode, debit.body).toBe(200)

    // balance reflects both postings: 0 + 100 - 30 = 70
    const fetched = await callX('GET', `accounts/${account.id}`)
    expect(fetched.statusCode).toBe(200)
    expect(Number(fetched.json().data[0].balance)).toBe(70)

    // per-account transaction history
    const txns = await callX('GET', `accounts/${account.id}/transactions`)
    expect(txns.statusCode).toBe(200)
    expect(txns.json().data.length).toBe(2)
  })

  it('enforces required body params on generated write endpoints', async () => {
    const res = await callX('POST', 'customers', { full_name: 'No Email' })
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
    expect((await callX('GET', 'customers')).statusCode).toBe(404)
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
    const installId = await installInto('helpdesk', REMOVE_SCHEMA)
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
    const installId = await installInto('inventory', schema)
    const res = await app.inject(
      asOwner({ method: 'DELETE', url: `/api/v1/apps/installs/${installId}`, payload: { dropSchema: false } }),
    )
    expect(res.statusCode).toBe(200)
    expect((await getInstall(installId))!.status).toBe('removed')
    expect(await schemaCount(schema)).toBe(1)
    await platformSql.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
  })

  it('viewer cannot uninstall (needs admin+)', async () => {
    const installId = await installInto('ecommerce', `app_adm_${run}`)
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
        payload: { appId: 'crm', dataSourceId: pgSourceId, schemaName: UP_SCHEMA },
      }),
    )
    expect(install.statusCode, install.body).toBe(202)
    const installId = install.json().installId
    await runInstallJob(installId)
    expect((await getInstall(installId))!.status).toBe('installed')

    // v2: add a nullable column to companies
    APP_CATALOG.crm!.version = crmOriginalVersion + 1
    const companies = APP_CATALOG.crm!.tables.find((t) => t.name === 'companies')!
    companies.columns.push({ name: 'website', type: 'varchar', length: 255, nullable: true })

    const up = await app.inject(asOwner({ method: 'POST', url: `/api/v1/apps/installs/${installId}/upgrade` }))
    expect(up.statusCode, up.body).toBe(200)
    expect(up.json().upgraded).toBe(true)
    const cols = await platformSql<Array<{ c: string }>>`
      SELECT column_name AS c FROM information_schema.columns
      WHERE table_schema = ${UP_SCHEMA} AND table_name = 'companies' AND column_name = 'website'`
    expect(cols.length).toBe(1)
    expect((await getInstall(installId))!.appVersion).toBe(crmOriginalVersion + 1)

    // v3: remove a column → destructive → rejected
    APP_CATALOG.crm!.version = crmOriginalVersion + 2
    companies.columns = companies.columns.filter((c) => c.name !== 'domain')
    const bad = await app.inject(asOwner({ method: 'POST', url: `/api/v1/apps/installs/${installId}/upgrade` }))
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('destructive_upgrade')
    expect(bad.json().error.details.changes.join(' ')).toContain('domain')
  })
})

// ---- DDL door invariant (§22.5) -------------------------------------------------------

describe('installer is the only DDL door', () => {
  it('/query/sql mutate rejects non-DML statement types', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/query/sql/${pgSourceId}/mutate`,
        payload: { statements: [{ type: 'create', schema: CRM_SCHEMA, table: 'companies' }] },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('/query/sql execute cannot run DDL', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/query/sql/${pgSourceId}/execute`,
        payload: { query: `CREATE TABLE "${CRM_SCHEMA}".hax (id int)` },
      }),
    )
    expect(res.statusCode).not.toBe(200)
  })
})
