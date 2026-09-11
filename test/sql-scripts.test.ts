import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Saved SQL scripts — the SQL console's library.
 *
 * What is worth asserting is the shape of the promises: the list is ordered by
 * LAST EDITED (that is how somebody looks for "the query I wrote yesterday"),
 * a name is unique per workspace so Save is an overwrite rather than a
 * duplicate, an Elasticsearch source is refused, the source hint may be cleared
 * without losing the script, and one workspace cannot read another's.
 *
 * Postgres + Redis required.
 */

const run = Date.now()

let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
let outsider: Actor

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

let pgSourceId: string
let esSourceId: string

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('sqlscripts-owner')
  outsider = await register('sqlscripts-outsider')

  const pg = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/data-sources',
      payload: {
        slug: `scripts-pg-${run}`,
        name: 'reporting pg',
        type: 'postgresql',
        config: { host: 'localhost', port: '5432', database: 'ibrahim', username: 'x', sslMode: 'disable' },
        secrets: { password: 'x' },
      },
    }),
  )
  expect(pg.statusCode).toBe(201)
  pgSourceId = pg.json().id

  const es = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/data-sources',
      payload: {
        slug: `scripts-es-${run}`,
        name: 'not a sql source',
        type: 'elasticsearch',
        config: { url: 'http://localhost:9200' },
        secrets: {},
      },
    }),
  )
  expect(es.statusCode).toBe(201)
  esSourceId = es.json().id
})

afterAll(async () => {
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

const create = (actor: Actor, payload: Record<string, unknown>) =>
  app.inject(asActor(actor, { method: 'POST', url: '/api/v1/sql-scripts', payload }))

describe('sql script CRUD', () => {
  let scriptId: string

  it('creates a script against a SQL source', async () => {
    const res = await create(owner, {
      name: `daily actives ${run}`,
      description: 'DAU by day',
      sql: 'SELECT date_trunc(\'day\', created_at) d, count(*) FROM users GROUP BY 1',
      sourceId: pgSourceId,
    })
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.sourceId).toBe(pgSourceId)
    expect(body.sql).toContain('date_trunc')
    expect(body.createdBy).toBe(owner.userId)
    scriptId = body.id
  })

  it('refuses a second script with the same name in the workspace', async () => {
    const res = await create(owner, { name: `daily actives ${run}`, sql: 'SELECT 1' })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('script_name_taken')
  })

  it('allows the same name in a different workspace', async () => {
    const res = await create(outsider, { name: `daily actives ${run}`, sql: 'SELECT 1' })
    expect(res.statusCode).toBe(201)
  })

  it('refuses an Elasticsearch source', async () => {
    const res = await create(owner, { name: `es script ${run}`, sql: 'SELECT 1', sourceId: esSourceId })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('wrong_source_type')
  })

  it('saves over the script and clears the source hint without losing the text', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/sql-scripts/${scriptId}`,
        payload: { sql: 'SELECT 2', sourceId: null },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ sql: 'SELECT 2', sourceId: null })
  })

  it('lists most-recently-edited first', async () => {
    const older = await create(owner, { name: `older ${run}`, sql: 'SELECT 3' })
    expect(older.statusCode).toBe(201)
    // touching the first script must move it back to the top of the library
    await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/sql-scripts/${scriptId}`,
        payload: { sql: 'SELECT 4' },
      }),
    )
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/sql-scripts' }))
    expect(res.statusCode).toBe(200)
    const items = res.json().items as { id: string }[]
    expect(items[0]!.id).toBe(scriptId)
  })

  it('filters the list by name', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/sql-scripts?q=older` }),
    )
    expect(res.statusCode).toBe(200)
    const items = res.json().items as { name: string }[]
    expect(items).toHaveLength(1)
    expect(items[0]!.name).toBe(`older ${run}`)
  })

  it('is invisible across the workspace boundary', async () => {
    const res = await app.inject(
      asActor(outsider, { method: 'GET', url: `/api/v1/sql-scripts/${scriptId}` }),
    )
    expect(res.statusCode).toBe(404)
  })

  it('deletes', async () => {
    const del = await app.inject(
      asActor(owner, { method: 'DELETE', url: `/api/v1/sql-scripts/${scriptId}` }),
    )
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/sql-scripts/${scriptId}` }),
    )
    expect(gone.statusCode).toBe(404)
  })
})
