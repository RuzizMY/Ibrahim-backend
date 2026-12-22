import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Saved views for the telemetry explorers (`/logs` → Advanced).
 *
 * The promises worth asserting: a view comes back EXACTLY as saved (every filter
 * operator, the columns, the window), views are listed per explorer, a name is
 * unique per explorer so Save is an overwrite, a window the query guard could
 * never read is refused at save, and one workspace cannot see another's.
 *
 * Postgres + Redis required.
 */

const run = Date.now()
let app: FastifyInstance

interface Actor {
  cookie: string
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
  return { cookie, workspaceId: me.json().workspaces[0].id }
}

const view = {
  signal: 'logs',
  name: 'checkout errors',
  query: 'timeout',
  filters: [
    { column: 'service.name', op: 'eq', value: 'checkout' },
    { column: 'severity', op: 'in', value: 'ERROR,FATAL' },
    { column: 'http.status_code', op: 'gte', value: '500' },
  ],
  columns: ['service.name', 'body'],
  range: { from: 'now-24h', to: null },
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('views-owner')
  outsider = await register('views-outsider')
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeAllPools()
  await closeDb()
})

describe('telemetry saved views', () => {
  let id: string

  it('saves a view and returns it exactly as saved', async () => {
    const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/telemetry/saved-views', payload: view }))
    expect(res.statusCode).toBe(201)
    const body = res.json()
    id = body.id
    expect(body.filters).toEqual(view.filters)
    expect(body.columns).toEqual(view.columns)
    expect(body.range).toEqual(view.range)
    expect(body.query).toBe('timeout')
  })

  it('lists views per explorer', async () => {
    const logs = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/telemetry/saved-views?signal=logs' }))
    expect(logs.json().items.map((v: { id: string }) => v.id)).toContain(id)
    const traces = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/telemetry/saved-views?signal=traces' }))
    expect(traces.json().items).toHaveLength(0)
  })

  it('refuses a duplicate name in the same explorer, allows it in another', async () => {
    const dup = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/telemetry/saved-views', payload: view }))
    expect(dup.statusCode).toBe(409)
    expect(dup.json().error.code).toBe('view_name_taken')
    const other = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/telemetry/saved-views', payload: { ...view, signal: 'events' } }),
    )
    expect(other.statusCode).toBe(201)
  })

  it('refuses a window the query guard could never read', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/telemetry/saved-views',
        payload: { ...view, name: 'bad window', range: { from: 'yesterday-ish', to: null } },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('updates in place (overwrite)', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/telemetry/saved-views/${id}`,
        payload: { query: 'timeout OR refused', range: { from: 'now-7d', to: null } },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().query).toBe('timeout OR refused')
    expect(res.json().filters).toEqual(view.filters)
  })

  it('is invisible to another workspace', async () => {
    const list = await app.inject(asActor(outsider, { method: 'GET', url: '/api/v1/telemetry/saved-views?signal=logs' }))
    expect(list.json().items).toHaveLength(0)
    const del = await app.inject(asActor(outsider, { method: 'DELETE', url: `/api/v1/telemetry/saved-views/${id}` }))
    expect(del.statusCode).toBe(404)
  })

  it('deletes', async () => {
    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/telemetry/saved-views/${id}` }))
    expect(del.statusCode).toBe(204)
  })
})
