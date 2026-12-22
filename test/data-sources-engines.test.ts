import { userInfo } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { assertSelect, firebirdTypeName } from '../src/modules/data-sources/engines.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import {
  connectorSpec,
  isSqlConsoleType,
  READONLY_SQL_ENGINES,
  SQL_SOURCE_TYPES,
  sqlDialectOf,
} from '../src/modules/data-sources/registry.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * The connectors added beside postgresql and mysql.
 *
 * Two kinds, and the tests keep them apart because the platform does: a
 * wire-compatible engine (MariaDB, CockroachDB, TimescaleDB) is an existing
 * driver under another name and inherits every SQL feature, while SQL Server,
 * Oracle and Firebird are read-only engines that can be queried and
 * introspected but that nothing compiles SQL for.
 *
 * Requires the local postgres + redis the rest of the suite uses. The Firebird
 * block also needs a server and is skipped without one:
 *
 *   docker run -d --rm -p 13050:3050 -e FIREBIRD_ROOT_PASSWORD=masterkey \
 *     -e FIREBIRD_DATABASE=acc.fdb firebirdsql/firebird:5
 *   FIREBIRD_TEST_PORT=13050 npx vitest run test/data-sources-engines.test.ts
 */

const dbUrl = new URL(config.DATABASE_URL)
const PG_TARGET = {
  host: dbUrl.hostname || 'localhost',
  port: dbUrl.port || '5432',
  database: dbUrl.pathname.replace(/^\//, '') || 'ibrahim',
  username: dbUrl.username || userInfo().username,
  sslMode: 'disable',
}
const PG_SECRET = dbUrl.password || 'unused-local-trust-auth'

/** nothing listens here, so a connection attempt fails fast instead of hanging */
const DEAD_PORT = '1'

let app: FastifyInstance
const run = Date.now()
let headers: Record<string, string>

const as = (opts: InjectOptions): InjectOptions => ({ ...opts, headers: { ...headers, ...(opts.headers ?? {}) } })

async function createSource(type: string, cfg: Record<string, unknown>, secrets: Record<string, string>): Promise<string> {
  const res = await app.inject(
    as({
      method: 'POST',
      url: '/api/v1/data-sources',
      payload: { slug: `${type.replace(/_/g, '-')}-${run}`, name: `${type} test`, type, config: cfg, secrets },
    }),
  )
  expect(res.statusCode, `${type}: ${res.body}`).toBe(201)
  return res.json().id
}

const execute = (id: string, query: string) =>
  app.inject(as({ method: 'POST', url: `/api/v1/query/sql/${id}/execute`, payload: { query } }))

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-engines@example.com`, password: 'correct-horse-battery', name: 'engines' },
  })
  expect(reg.statusCode).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  headers = { cookie, 'x-workspace-id': me.json().workspaces[0].id }
})

afterAll(async () => {
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('the registry', () => {
  it('maps a wire-compatible engine onto the dialect of the driver it reuses', () => {
    expect(sqlDialectOf('mariadb')).toBe('mysql')
    expect(sqlDialectOf('cockroachdb')).toBe('postgresql')
    expect(sqlDialectOf('timescaledb')).toBe('postgresql')
  })

  it('keeps the read-only engines out of the dialect map and inside the console set', () => {
    for (const type of Object.keys(READONLY_SQL_ENGINES)) {
      expect(sqlDialectOf(type), type).toBeNull()
      expect(SQL_SOURCE_TYPES, type).not.toContain(type)
      expect(isSqlConsoleType(type), type).toBe(true)
    }
    expect(READONLY_SQL_ENGINES.sql_account).toBe('firebird')
    expect(isSqlConsoleType('mongodb')).toBe(false)
  })

  it('fills each engine in with its own default port', () => {
    const port = (type: string, cfg: Record<string, unknown>) =>
      (connectorSpec(type)!.config.parse(cfg) as Record<string, string>).port
    const base = { host: 'h', database: 'd', username: 'u' }
    expect(port('cockroachdb', base)).toBe('26257')
    expect(port('mariadb', base)).toBe('3306')
    expect(port('mssql', base)).toBe('1433')
    expect(port('oracle', { host: 'h', serviceName: 'ORCLPDB1', username: 'u' })).toBe('1521')
    expect(port('sql_account', { host: 'h', database: 'C:\\eStream\\SQLAccounting\\DB\\ACC-0001.FDB' })).toBe('3050')
  })

  it('defaults a SQL Account source to the SYSDBA user and rejects an unknown field', () => {
    const spec = connectorSpec('sql_account')!
    expect((spec.config.parse({ host: 'h', database: 'acc' }) as Record<string, string>).username).toBe('SYSDBA')
    expect(() => spec.config.parse({ host: 'h', database: 'acc', sslMode: 'require' })).toThrow()
  })
})

describe('assertSelect', () => {
  it('lets a query through, whatever is in front of its first keyword', () => {
    for (const sql of [
      'SELECT 1',
      '  select * from t',
      'WITH x AS (SELECT 1 AS n) SELECT n FROM x',
      '-- monthly sales\nSELECT 1',
      '/* a\n comment */ (SELECT 1)',
    ]) {
      expect(() => assertSelect(sql), sql).not.toThrow()
    }
  })

  it('refuses anything that is not a read', () => {
    for (const sql of [
      'DELETE FROM ar_iv',
      'UPDATE t SET a = 1',
      'DROP TABLE t',
      'EXEC xp_cmdshell',
      'selectx',
      '-- SELECT\nTRUNCATE TABLE t',
      '',
    ]) {
      expect(() => assertSelect(sql), sql).toThrow(/SELECT or WITH/)
    }
  })
})

describe('firebirdTypeName', () => {
  it('reads an exact numeric off the sub-type of the integer that stores it', () => {
    expect(firebirdTypeName(8)).toBe('integer')
    expect(firebirdTypeName(16, 1)).toBe('numeric')
    expect(firebirdTypeName(16, 2)).toBe('decimal')
    expect(firebirdTypeName(261, 1)).toBe('blob sub_type text')
    expect(firebirdTypeName(999)).toBe('type 999')
  })
})

describe('a wire-compatible engine over HTTP', () => {
  let id: string

  it('is created, tested and queried through the postgres driver', async () => {
    id = await createSource('timescaledb', PG_TARGET, { password: PG_SECRET })
    const test = await app.inject(as({ method: 'POST', url: `/api/v1/data-sources/${id}/test` }))
    expect(test.json().ok, test.body).toBe(true)

    const res = await execute(id, 'SELECT 41 + 1 AS answer')
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().rows).toEqual([[42]])
  })

  it('answers schema introspection like any SQL source', async () => {
    const res = await app.inject(as({ method: 'GET', url: `/api/v1/data-sources/${id}/sql/schemas` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(Array.isArray(res.json().items)).toBe(true)
  })
})

describe('a read-only engine over HTTP', () => {
  let id: string

  it('is created with its secret masked', async () => {
    id = await createSource(
      'mssql',
      { host: '127.0.0.1', port: DEAD_PORT, database: 'erp', username: 'reader', trustServerCertificate: 'true' },
      { password: 'not-a-real-password' },
    )
    const got = await app.inject(as({ method: 'GET', url: `/api/v1/data-sources/${id}` }))
    expect(got.statusCode).toBe(200)
    expect(got.body).not.toContain('not-a-real-password')
    expect(got.json().config.encrypt).toBe('true')
  })

  it('reports an unreachable server as a failed test, not as a thrown error', async () => {
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/data-sources/${id}/test` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().ok).toBe(false)
  })

  it('refuses a statement that is not a query before it reaches the server', async () => {
    const res = await execute(id, 'DELETE FROM invoices')
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('read_only')
  })

  it('has no mutate path at all', async () => {
    const res = await app.inject(
      as({
        method: 'POST',
        url: `/api/v1/query/sql/${id}/mutate`,
        payload: { statements: [{ type: 'delete', schema: 'dbo', table: 'invoices', where: { id: 1 } }] },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('wrong_source_type')
  })

  it('accepts a saved script pointed at it', async () => {
    const res = await app.inject(
      as({
        method: 'POST',
        url: '/api/v1/sql-scripts',
        payload: { name: `top customers ${run}`, sql: 'SELECT TOP 10 * FROM customers', sourceId: id },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
  })
})

const fbPort = process.env.FIREBIRD_TEST_PORT

describe.skipIf(!fbPort)('SQL Account on a live Firebird server', () => {
  let id: string

  it('connects and reports the engine version', async () => {
    id = await createSource(
      'sql_account',
      { host: '127.0.0.1', port: fbPort!, database: process.env.FIREBIRD_TEST_DATABASE ?? '/var/lib/firebird/data/acc.fdb' },
      { password: process.env.FIREBIRD_TEST_PASSWORD ?? 'masterkey' },
    )
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/data-sources/${id}/test` }))
    expect(res.json().ok, res.body).toBe(true)
    expect(res.json().message).toMatch(/^Firebird \d/)
  })

  it('runs a query, bounded by maxRows, with a truncated flag', async () => {
    const res = await app.inject(
      as({
        method: 'POST',
        url: `/api/v1/query/sql/${id}/execute`,
        payload: { query: 'SELECT RDB$RELATION_NAME FROM RDB$RELATIONS', maxRows: 3 },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.rows).toHaveLength(3)
    expect(body.truncated).toBe(true)
    expect(body.columns[0].name).toBe('RDB$RELATION_NAME')
  })

  it('lists tables under the one schema Firebird has', async () => {
    const res = await app.inject(as({ method: 'GET', url: `/api/v1/data-sources/${id}/sql/schemas` }))
    expect(res.statusCode, res.body).toBe(200)
    for (const schema of res.json().items) expect(schema.name).toBe('main')
  })
})
