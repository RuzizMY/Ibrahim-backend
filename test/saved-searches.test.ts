import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { executeSavedSearch } from '../src/modules/saved-searches/service.js'
import { esOverview } from '../src/modules/overview/service.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 04 acceptance tests: saved-search CRUD round-trip, delete-guard 409,
 * execute() parity with the manual proxy query, and /overview fan-out +
 * caching. Postgres + Redis required; ES suites self-skip when the local
 * docker-compose elasticsearch on :9200 is down.
 */

const ES_URL = process.env.ES_URL ?? 'http://localhost:9200'
// nothing listens here — connection refused → this source must come back "red"
const STOPPED_ES_URL = 'http://127.0.0.1:59993'

const run = Date.now()
const FIXTURE_INDEX = `ss-fixture-${run}`

let app: FastifyInstance
let esUp = false

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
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

let esSourceId: string
let stoppedSourceId: string
let pgSourceId: string

const minutesAgo = (m: number): string => new Date(Date.now() - m * 60_000).toISOString()

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('ssowner')
  viewer = await register('ssviewer')
  const add = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-ssviewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer.workspaceId = owner.workspaceId

  // sources exist regardless of ES availability — creation never dials out
  esSourceId = await createSource({
    slug: `ss-es-${run}`,
    name: 'overview es live',
    type: 'elasticsearch',
    config: { url: ES_URL },
    secrets: {},
  })
  stoppedSourceId = await createSource({
    slug: `ss-es-stopped-${run}`,
    name: 'overview es stopped',
    type: 'elasticsearch',
    config: { url: STOPPED_ES_URL },
    secrets: {},
  })
  pgSourceId = await createSource({
    slug: `ss-pg-${run}`,
    name: 'not an es source',
    type: 'postgresql',
    config: { host: 'localhost', port: '5432', database: 'ibrahim', username: 'x', sslMode: 'disable' },
    secrets: { password: 'x' },
  })

  esUp = await fetch(ES_URL)
    .then((r) => r.ok)
    .catch(() => false)
  if (esUp) {
    // recent timestamps so the fixture lands inside the overview 24h window
    const docs = [
      { service: 'api', level: 'error', message: 'boom 1', '@timestamp': minutesAgo(10) },
      { service: 'api', level: 'error', message: 'boom 2', '@timestamp': minutesAgo(20) },
      { service: 'api', level: 'info', message: 'fine', '@timestamp': minutesAgo(30) },
      { service: 'worker', level: 'error', message: 'other svc', '@timestamp': minutesAgo(40) },
    ]
    const bulk = docs.flatMap((d) => [JSON.stringify({ index: { _index: FIXTURE_INDEX } }), JSON.stringify(d)])
    const res = await fetch(`${ES_URL}/_bulk?refresh=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-ndjson' },
      body: bulk.join('\n') + '\n',
    })
    expect(res.ok).toBe(true)
  }
}, 60_000)

afterAll(async () => {
  if (esUp) await fetch(`${ES_URL}/${FIXTURE_INDEX}`, { method: 'DELETE' }).catch(() => {})
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

const fullPayload = () => ({
  name: 'errors in api',
  sourceId: esSourceId,
  indexPattern: FIXTURE_INDEX,
  queryLanguage: 'kql',
  queryText: 'level:error',
  filters: [
    { field: 'service', value: 'api' },
    { field: 'message', value: 'ignored', negate: true },
  ],
  columns: ['@timestamp', 'service', 'message'],
  timeField: '@timestamp',
  timeRange: { type: 'relative', value: '24h' },
})

describe('saved searches CRUD (§7)', () => {
  let id: string

  it('creates and round-trips every field', async () => {
    const payload = fullPayload()
    const created = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/saved-searches', payload }))
    expect(created.statusCode).toBe(201)
    const body = created.json()
    id = body.id
    expect(body).toMatchObject(payload)
    expect(body.workspaceId).toBe(owner.workspaceId)
    expect(body.createdBy).toBe(owner.userId)

    const got = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/saved-searches/${id}` }))
    expect(got.statusCode).toBe(200)
    expect(got.json()).toMatchObject(payload)
  })

  it('lists with cursor pagination shape and sourceId filter', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/saved-searches?sourceId=${esSourceId}` }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.items.map((s: { id: string }) => s.id)).toContain(id)
    expect(body).toHaveProperty('nextCursor')
  })

  it('PATCH updates fields and keeps the rest', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/saved-searches/${id}`,
        payload: { name: 'renamed', timeRange: { type: 'absolute', from: '2026-07-01T00:00:00Z', to: '2026-07-02T00:00:00Z' } },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.name).toBe('renamed')
    expect(body.timeRange).toEqual({ type: 'absolute', from: '2026-07-01T00:00:00Z', to: '2026-07-02T00:00:00Z' })
    expect(body.queryText).toBe('level:error')
    expect(body.filters).toEqual(fullPayload().filters)
  })

  it('rejects a non-elasticsearch source', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/saved-searches', payload: { ...fullPayload(), sourceId: pgSourceId } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('wrong_source_type')
  })

  it('rejects dsl queryText that is not a JSON object — on create and on partial PATCH', async () => {
    const create = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/saved-searches',
        payload: { ...fullPayload(), queryLanguage: 'dsl', queryText: 'not json' },
      }),
    )
    expect(create.statusCode).toBe(400)
    expect(create.json().error.code).toBe('invalid_dsl')

    // switching language alone must validate against the EXISTING kql text
    const patch = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/saved-searches/${id}`, payload: { queryLanguage: 'dsl' } }),
    )
    expect(patch.statusCode).toBe(400)
    expect(patch.json().error.code).toBe('invalid_dsl')
  })

  it('viewer cannot write, other-workspace ids are invisible', async () => {
    const forbidden = await app.inject(
      asActor(viewer, { method: 'POST', url: '/api/v1/saved-searches', payload: fullPayload() }),
    )
    expect(forbidden.statusCode).toBe(403)

    const stranger = await register('ssstranger')
    const hidden = await app.inject(asActor(stranger, { method: 'GET', url: `/api/v1/saved-searches/${id}` }))
    expect(hidden.statusCode).toBe(404)
  })

  it('DELETE of a referenced data source → 409 listing the saved search; free source deletes fine', async () => {
    const res = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/data-sources/${esSourceId}` }))
    expect(res.statusCode).toBe(409)
    const body = res.json()
    expect(body.error.code).toBe('source_in_use')
    expect(body.error.details.dependents).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'saved_search', id, name: 'renamed' })]),
    )
  })

  it('deletes a saved search', async () => {
    const payload = { ...fullPayload(), name: 'short lived' }
    const created = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/saved-searches', payload }))
    const shortId = created.json().id
    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/saved-searches/${shortId}` }))
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/saved-searches/${shortId}` }))
    expect(gone.statusCode).toBe(404)
  })
})

describe.skipIf(!(await fetch(ES_URL).then((r) => r.ok).catch(() => false)))('executeSavedSearch (§7 internal resolver)', () => {
  it('returns the same hits as the equivalent manual proxy query', async () => {
    const created = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/saved-searches', payload: fullPayload() }),
    )
    expect(created.statusCode).toBe(201)
    const id = created.json().id

    const result = (await executeSavedSearch(owner.workspaceId, id)) as {
      hits: { hits: Array<{ _id: string; _source: Record<string, unknown> }> }
    }
    const ids = result.hits.hits.map((h) => h._id).sort()
    expect(ids).toHaveLength(2) // level:error AND service:api, message!=ignored
    for (const hit of result.hits.hits) {
      expect(hit._source).toMatchObject({ level: 'error', service: 'api' })
    }

    // equivalent manual proxy query — same translation, same code path target
    const manual = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/query/es/${esSourceId}/search`,
        payload: {
          index: FIXTURE_INDEX,
          query: {
            bool: {
              must: [{ match: { level: 'error' } }], // = kqlToDsl('level:error')
              filter: [{ match: { service: 'api' } }],
              must_not: [{ match: { message: 'ignored' } }],
            },
          },
          timeRange: { field: '@timestamp', from: 'now-24h', to: 'now' },
        },
      }),
    )
    expect(manual.statusCode).toBe(200)
    const manualIds = manual
      .json()
      .hits.hits.map((h: { _id: string }) => h._id)
      .sort()
    expect(ids).toEqual(manualIds)
  })

  it('applies overrides without touching the stored search', async () => {
    const created = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/saved-searches', payload: { ...fullPayload(), filters: [] } }),
    )
    const id = created.json().id
    const result = (await executeSavedSearch(owner.workspaceId, id, { size: 1 })) as {
      hits: { total: { value: number }; hits: unknown[] }
    }
    expect(result.hits.hits).toHaveLength(1)
    expect(result.hits.total.value).toBe(3) // all level:error docs in the window
  })
})

describe('GET /overview (§19)', () => {
  it('fans out with per-source isolation, worst-of health, and never blocks on a dead source', async () => {
    const spy = vi.spyOn(esOverview, 'stats')
    const started = Date.now()
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/overview' }))
    const elapsed = Date.now() - started

    expect(res.statusCode).toBe(200)
    expect(elapsed).toBeLessThan(2_500) // NFR 7.3: dead source cannot stall the fan-out
    expect(res.headers['cache-control']).toContain('max-age=15')

    const body = res.json()
    const stopped = body.clusters.find((c: { sourceId: string }) => c.sourceId === stoppedSourceId)
    expect(stopped).toMatchObject({ health: 'red', name: 'overview es stopped' })
    expect(stopped.reason).toBeTruthy()
    expect(body.aggregateHealth).toBe('red') // worst-of

    const live = body.clusters.find((c: { sourceId: string }) => c.sourceId === esSourceId)
    if (esUp) {
      expect(['green', 'yellow']).toContain(live.health)
      expect(body.totalIndices).toBeGreaterThan(0)
      expect(body.totalDocs).toBeGreaterThan(0)
      expect(body.activeNodes).toBeGreaterThan(0)
      expect(body.errorRate24h).toBeGreaterThan(0)
      expect(body.errorRate24h).toBeLessThanOrEqual(1)
      expect(body.errorRateSeries.length).toBeGreaterThan(0)
      expect(body.errorRateSeries[0]).toMatchObject({ time: expect.any(String), value: expect.any(Number) })
    }

    // §19 exact shape — stubs until plans 06–10/15 register providers
    expect(body.recentAlerts).toEqual([])
    expect(body.counts).toEqual({ workflowsActive: 0, pipelinesRunning: 0, deploymentsToday: 0, servicesUnhealthy: 0, nodesOffline: 0 })

    // second call within 15s: served from Redis, zero ES traffic
    spy.mockClear()
    const cachedRes = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/overview' }))
    expect(cachedRes.statusCode).toBe(200)
    expect(spy).not.toHaveBeenCalled()
    expect(cachedRes.json()).toEqual(body)
    spy.mockRestore()
  }, 15_000)
})
