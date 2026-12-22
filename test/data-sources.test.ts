import { userInfo } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { secrets as secretsTable } from '../src/db/schema/data-sources.js'
import { rotateVaultKeys, vault } from '../src/lib/vault.js'
import { registerDependentCheck } from '../src/modules/data-sources/dependents.js'
import { processHealthCheck } from '../src/modules/data-sources/health.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 02 acceptance tests — requires local postgres + redis (same as plans
 * 00/01). The platform postgres doubles as the connector target; failure paths
 * use an unreachable port instead of stopping a container.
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

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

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

let owner: Actor
let editor: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('dsowner')
  editor = await register('dseditor')
  const add = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-dseditor@example.com`, role: 'editor' },
    }),
  )
  expect(add.statusCode).toBe(201)
})

afterAll(async () => {
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('vault (§3.3, §22.1)', () => {
  it('put/get round-trips; raw row holds only ciphertext', async () => {
    const ownerId = '00000000-0000-7000-8000-00000000aaaa'
    const plaintext = `hunter2-${run}`
    await vault.put(owner.workspaceId, 'data_source', ownerId, 'password', plaintext)
    expect(await vault.get('data_source', ownerId, 'password')).toBe(plaintext)

    const [row] = await db
      .select()
      .from(secretsTable)
      .where(and(eq(secretsTable.ownerId, ownerId), eq(secretsTable.key, 'password')))
    expect(row).toBeDefined()
    expect(row!.keyVersion).toBe(config.VAULT_KEY_VERSION)
    expect(Buffer.from(row!.ciphertext).includes(Buffer.from(plaintext))).toBe(false)

    await vault.removeAll('data_source', ownerId)
    expect(await vault.get('data_source', ownerId, 'password')).toBeNull()
  })

  it('key rotation re-wraps the data key; plaintext survives, version bumps (§22.1)', async () => {
    const ownerId = '00000000-0000-7000-8000-00000000bbbb'
    const original = { key: config.VAULT_MASTER_KEY, prev: config.VAULT_MASTER_KEY_PREVIOUS, ver: config.VAULT_KEY_VERSION }
    await vault.put(owner.workspaceId, 'data_source', ownerId, 'token', 'rotate-me')
    try {
      // simulate a key rollover: old active becomes previous, version bumps
      config.VAULT_MASTER_KEY_PREVIOUS = original.key ?? 'dev-vault-master-key-change-me'
      config.VAULT_MASTER_KEY = `rotated-master-${run}`
      config.VAULT_KEY_VERSION = original.ver + 1

      const rotated = await rotateVaultKeys({ ownerType: 'data_source', ownerId })
      expect(rotated).toBe(1)
      expect(await vault.get('data_source', ownerId, 'token')).toBe('rotate-me')
      const [row] = await db.select().from(secretsTable).where(eq(secretsTable.ownerId, ownerId))
      expect(row!.keyVersion).toBe(original.ver + 1)
    } finally {
      await vault.removeAll('data_source', ownerId) // wrapped under the temp key — must not outlive it
      config.VAULT_MASTER_KEY = original.key
      config.VAULT_MASTER_KEY_PREVIOUS = original.prev
      config.VAULT_KEY_VERSION = original.ver
    }
  })
})

describe('connector CRUD (§5.1–5.2)', () => {
  let pgId: string
  let esId: string

  it('creates each of the 6 core types with secrets; GET masks all secret fields', async () => {
    const fixtures: Array<{ type: string; config: Record<string, unknown>; secrets: Record<string, string> }> = [
      { type: 'postgresql', config: PG_TARGET, secrets: { password: PG_SECRET } },
      {
        type: 'elasticsearch',
        config: { url: 'http://localhost:9200', username: 'elastic', indexPrefix: 'logs-', sslVerify: 'false' },
        secrets: { password: 'es-pass', apiKey: 'es-key' },
      },
      {
        type: 'mysql',
        config: { host: 'localhost', port: '3306', database: 'app', username: 'root', ssl: 'false' },
        secrets: { password: 'my-pass' },
      },
      {
        type: 'mongodb',
        config: { database: 'app', authSource: 'admin', username: '', ssl: 'false' },
        secrets: { uri: 'mongodb://localhost:27017/app', password: 'mo-pass' },
      },
      {
        type: 'bearer',
        config: { name: 'api', baseUrl: 'https://api.example.com', headerName: 'Authorization', prefix: 'Bearer' },
        secrets: { token: 'brr-token' },
      },
      {
        type: 'telegram',
        config: { chatId: '-100123', parseMode: 'HTML', webhookUrl: '' },
        secrets: { botToken: '123:abc' },
      },
    ]
    for (const [i, f] of fixtures.entries()) {
      const res = await app.inject(
        asActor(owner, {
          method: 'POST',
          url: '/api/v1/data-sources',
          payload: { slug: `${f.type}-${run}-${i}`, name: `${f.type} test`, ...f },
        }),
      )
      expect(res.statusCode, `${f.type}: ${res.body}`).toBe(201)
      const body = res.json()
      if (f.type === 'postgresql') pgId = body.id
      if (f.type === 'elasticsearch') esId = body.id
      // every declared secret masked, no plaintext anywhere in the response
      for (const key of Object.keys(f.secrets)) {
        expect(body.secrets[key].set).toBe(true)
        expect(body.secrets[key].secretId).toBeDefined()
      }
      for (const value of Object.values(f.secrets)) expect(res.body.includes(value)).toBe(false)
      expect(body.status).toBe('unknown')
    }
  })

  it('derives category from type (§5.1)', async () => {
    const list = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/data-sources' }))
    const items = list.json().items
    expect(items.find((s: any) => s.type === 'postgresql').category).toBe('data')
    expect(items.find((s: any) => s.type === 'telegram').category).toBe('notification')
  })

  it('creates an Apache Fineract API connector for open-source integrations', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `fineract-${run}`,
          name: 'Fineract core',
          type: 'apache_fineract',
          config: {
            baseUrl: 'https://localhost:8443',
            tenantId: 'default',
            apiBasePath: '/fineract-provider/api/v1',
            authMode: 'basic',
          },
          secrets: { username: 'mifos-user', password: 'fineract-pass' },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json()
    expect(body.category).toBe('integration')
    expect(body.secrets.username.set).toBe(true)
    expect(body.secrets.password.set).toBe(true)
    expect(res.body.includes('fineract-pass')).toBe(false)
  })

  it('filters ?type= and masks secrets in list', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/data-sources?type=postgresql' }))
    const items = res.json().items
    expect(items.length).toBeGreaterThan(0)
    expect(items.every((s: any) => s.type === 'postgresql')).toBe(true)
    expect(res.body.includes(PG_SECRET)).toBe(false)
  })

  it('duplicate slug in the same workspace → 409 slug_taken', async () => {
    const payload = {
      slug: `postgresql-${run}-0`,
      name: 'dupe',
      type: 'postgresql',
      config: PG_TARGET,
      secrets: {},
    }
    const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/data-sources', payload }))
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('slug_taken')
  })

  it('rejects unknown type, bad config, unknown secret keys', async () => {
    const badType = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: { slug: `bad-${run}`, name: 'bad', type: 'oracle', config: {}, secrets: {} },
      }),
    )
    expect(badType.statusCode).toBe(400)

    const badConfig = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: { slug: `bad2-${run}`, name: 'bad', type: 'postgresql', config: { port: '5432' }, secrets: {} },
      }),
    )
    expect(badConfig.statusCode).toBe(400)
    expect(badConfig.json().error.code).toBe('invalid_config')

    const badSecret = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: { slug: `bad3-${run}`, name: 'bad', type: 'postgresql', config: PG_TARGET, secrets: { tocken: 'x' } },
      }),
    )
    expect(badSecret.statusCode).toBe(400)
    expect(badSecret.json().error.code).toBe('unknown_secret_keys')
  })

  it('viewer cannot create (role guard)', async () => {
    const viewer = await register('dsviewer')
    const add = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: `t${run}-dsviewer@example.com`, role: 'viewer' },
      }),
    )
    expect(add.statusCode).toBe(201)
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/data-sources',
      headers: { cookie: viewer.cookie, 'x-workspace-id': owner.workspaceId },
      payload: { slug: `nope-${run}`, name: 'nope', type: 'postgresql', config: PG_TARGET, secrets: {} },
    })
    expect(res.statusCode).toBe(403)
  })

  it('PATCH secrets: absent = keep, null = clear, string = replace (§5.2)', async () => {
    // replace password, leave apiKey untouched
    const replace = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/data-sources/${esId}`,
        payload: { secrets: { password: 'new-es-pass' } },
      }),
    )
    expect(replace.statusCode).toBe(200)
    let body = replace.json()
    expect(body.secrets.password.set).toBe(true)
    expect(body.secrets.apiKey.set).toBe(true) // absent → kept
    expect(await vault.get('data_source', esId, 'password')).toBe('new-es-pass')

    // null clears
    const clear = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/data-sources/${esId}`,
        payload: { secrets: { apiKey: null } },
      }),
    )
    body = clear.json()
    expect(body.secrets.apiKey.set).toBe(false)
    expect(await vault.get('data_source', esId, 'apiKey')).toBeNull()
    expect(body.status).toBe('unknown') // credential change resets status
  })

  it('PATCH config merges + revalidates; type immutable', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/data-sources/${pgId}`,
        payload: { config: { sslMode: 'disable' } },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.config.host).toBe(PG_TARGET.host) // merged, not replaced
    expect(body.config.sslMode).toBe('disable')

    const typeChange = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/data-sources/${pgId}`, payload: { type: 'mysql' } }),
    )
    expect(typeChange.statusCode).toBe(400)
    expect(typeChange.json().error.code).toBe('type_immutable')
  })

  it('cross-workspace access → 404 (§22.9)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/data-sources/${pgId}`,
      headers: { cookie: editor.cookie, 'x-workspace-id': editor.workspaceId },
    })
    expect(res.statusCode).toBe(404)
  })

  describe('test connection + health (§5.2)', () => {
    it('POST /:id/test against real postgres → ok:true with latency', async () => {
      const res = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/data-sources/${pgId}/test` }))
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(body.ok, body.message).toBe(true)
      expect(body.latencyMs).toBeTypeOf('number')

      const status = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/data-sources/${pgId}/status` }))
      expect(status.json().status).toBe('connected')
    })

    it('pre-save test with unreachable target → ok:false, HTTP 200, driver message', async () => {
      const res = await app.inject(
        asActor(owner, {
          method: 'POST',
          url: '/api/v1/data-sources/test',
          payload: {
            type: 'postgresql',
            config: { ...PG_TARGET, port: '59999' },
            secrets: { password: 'whatever' },
          },
        }),
      )
      expect(res.statusCode).toBe(200)
      const body = res.json()
      expect(body.ok).toBe(false)
      expect(body.message.length).toBeGreaterThan(0)
    })

    it('health job flips status error ↔ connected without ever throwing (NFR 7.3)', async () => {
      // break the connection (unreachable port) → processor sets error
      const brk = await app.inject(
        asActor(owner, {
          method: 'PATCH',
          url: `/api/v1/data-sources/${pgId}`,
          payload: { config: { port: '59999' } },
        }),
      )
      expect(brk.statusCode).toBe(200)
      const meta = { workspaceId: owner.workspaceId, enqueuedAt: new Date().toISOString() }
      await expect(processHealthCheck({ data: { meta, dataSourceId: pgId } })).resolves.toBeUndefined()
      let status = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/data-sources/${pgId}/status` }))
      expect(status.json().status).toBe('error')

      // restore → processor sets connected
      await app.inject(
        asActor(owner, {
          method: 'PATCH',
          url: `/api/v1/data-sources/${pgId}`,
          payload: { config: { port: PG_TARGET.port } },
        }),
      )
      await processHealthCheck({ data: { meta, dataSourceId: pgId } })
      status = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/data-sources/${pgId}/status` }))
      expect(status.json().status).toBe('connected')

      // deleted source: processor is a no-op, still never throws
      await expect(
        processHealthCheck({ data: { meta, dataSourceId: '00000000-0000-7000-8000-00000000dead' } }),
      ).resolves.toBeUndefined()
    })
  })

  describe('introspection (§5.3)', () => {
    it('sql/schemas lists the platform schema + tables', async () => {
      const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/data-sources/${pgId}/sql/schemas` }))
      expect(res.statusCode).toBe(200)
      const pub = res.json().items.find((s: any) => s.name === 'public')
      expect(pub).toBeDefined()
      expect(pub.tables).toContain('data_sources')
      expect(pub.tables).toContain('oauth_accounts')
    })

    it('sql/tables returns columns with PK/FK/unique + references', async () => {
      const res = await app.inject(
        asActor(owner, { method: 'GET', url: `/api/v1/data-sources/${pgId}/sql/tables/public/oauth_accounts` }),
      )
      expect(res.statusCode).toBe(200)
      const cols = res.json().columns
      const provider = cols.find((c: any) => c.name === 'provider')
      expect(provider.isPrimaryKey).toBe(true)
      expect(provider.nullable).toBe(false)
      const userId = cols.find((c: any) => c.name === 'user_id')
      expect(userId.isForeignKey).toBe(true)
      expect(userId.references).toEqual({ table: 'users', column: 'id' })
    })

    it('wrong source type → 400', async () => {
      const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/data-sources/${pgId}/es/indices` }))
      expect(res.statusCode).toBe(400)
      expect(res.json().error.code).toBe('wrong_source_type')
    })
  })

  describe('secret reveal (§3.3, §22.2)', () => {
    it('admin+ reveal returns plaintext and writes an audit row; editor → 403', async () => {
      const source = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/data-sources/${esId}` }))
      const secretId = source.json().secrets.password.secretId
      expect(secretId).toBeDefined()

      const editorTry = await app.inject({
        method: 'POST',
        url: `/api/v1/secrets/${secretId}/reveal`,
        headers: { cookie: editor.cookie, 'x-workspace-id': owner.workspaceId },
      })
      expect(editorTry.statusCode).toBe(403)

      const res = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/secrets/${secretId}/reveal` }))
      expect(res.statusCode).toBe(200)
      expect(res.json().value).toBe('new-es-pass')

      const rows = await db
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'secret.reveal')))
      expect(rows.length).toBeGreaterThan(0)
    })
  })

  describe('delete (§5.2)', () => {
    it('409 + dependents list when referenced; 204 + vault cleanup when free', async () => {
      registerDependentCheck(async (_ws, sourceId) =>
        sourceId === esId ? [{ type: 'saved_search', id: 'ss-1', name: 'errors last 24h' }] : [],
      )

      const blocked = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/data-sources/${esId}` }))
      expect(blocked.statusCode).toBe(409)
      expect(blocked.json().error.details.dependents).toEqual([
        { type: 'saved_search', id: 'ss-1', name: 'errors last 24h' },
      ])

      const freed = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/data-sources/${pgId}` }))
      expect(freed.statusCode).toBe(204)
      const gone = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/data-sources/${pgId}` }))
      expect(gone.statusCode).toBe(404)
      expect(await vault.listKeys('data_source', pgId)).toEqual([])
    })
  })

  describe('audit (§4.5)', () => {
    it('connector create/update/delete all audited', async () => {
      const rows = await db
        .select({ action: auditLogs.action })
        .from(auditLogs)
        .where(eq(auditLogs.workspaceId, owner.workspaceId))
      const actions = new Set(rows.map((r) => r.action))
      for (const expected of ['connector.create', 'connector.update', 'connector.delete']) {
        expect(actions.has(expected), `missing audit action ${expected}`).toBe(true)
      }
    })
  })
})
