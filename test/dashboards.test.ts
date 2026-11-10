import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { userInfo } from 'node:os'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { alertRules } from '../src/db/schema/alerts.js'
import { workflows } from '../src/db/schema/workflows.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { queryProxy } from '../src/modules/query-proxy/service.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 08 acceptance tests: dataset variable interpolation (SQL bound params +
 * ES term injection, injection strings stay literal), dataset run cache,
 * per-panel timeout isolation (§23), share-link lifecycle, topology graph
 * derivation + 60s cache. Postgres + Redis required; ES suites self-skip when
 * the local elasticsearch on :9200 is down.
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

const run = Date.now()
const FIXTURE_INDEX = `dash-fixture-${run}`

// two hosts, numeric metric — the recurring variable-interpolation fixture
const HOSTS_QUERY = "select * from (values ('web-1', 10), ('web-2', 20)) as t(host, n) where host = $host"

let app: FastifyInstance
let esUp = false

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
let viewer: Actor
let pgSourceId: string
let esSourceId: string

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

async function createDataset(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/datasets', payload }))
  expect(res.statusCode).toBe(201)
  return res.json()
}

const inlineViz = (customQuery: string) => ({
  name: 'inline',
  type: 'line',
  queryMode: 'custom',
  sourceId: pgSourceId,
  customQuery,
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('dashowner')
  viewer = await register('dashviewer')
  const add = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-dashviewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer.workspaceId = owner.workspaceId

  pgSourceId = await createSource({
    slug: `dash-pg-${run}`,
    name: 'dash pg',
    type: 'postgresql',
    config: PG_CONFIG,
    secrets: { password: PG_PASSWORD },
  })
  esSourceId = await createSource({
    slug: `dash-es-${run}`,
    name: 'dash es',
    type: 'elasticsearch',
    config: { url: ES_URL },
    secrets: {},
  })

  esUp = await fetch(ES_URL)
    .then((r) => r.ok)
    .catch(() => false)
  if (esUp) {
    const docs = [
      { host: 'web-1', n: 1 },
      { host: 'web-2', n: 2 },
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

describe('datasets CRUD (§10.2)', () => {
  it('creates, round-trips, patches and lists', async () => {
    const payload = {
      label: 'hosts',
      sourceId: pgSourceId,
      query: 'select 1 as one',
      fields: [{ key: 'one', label: 'One', kind: 'metric' }],
      cache: null,
    }
    const created = await createDataset(payload)
    expect(created).toMatchObject(payload)
    expect(created.workspaceId).toBe(owner.workspaceId)

    const patched = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/datasets/${created.id}`, payload: { label: 'hosts v2' } }),
    )
    expect(patched.statusCode).toBe(200)
    expect(patched.json().label).toBe('hosts v2')

    const list = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/datasets' }))
    expect(list.json().items.map((d: { id: string }) => d.id)).toContain(created.id)
  })

  it('rejects writes from viewers and unknown sources', async () => {
    const forbidden = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: '/api/v1/datasets',
        payload: { label: 'x', sourceId: pgSourceId, query: 'select 1' },
      }),
    )
    expect(forbidden.statusCode).toBe(403)

    const missing = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/datasets',
        payload: { label: 'x', sourceId: '00000000-0000-7000-8000-000000000000', query: 'select 1' },
      }),
    )
    expect(missing.statusCode).toBe(404)
  })

  it('blocks data-source deletion while a dataset references it', async () => {
    const guarded = await createSource({
      slug: `dash-pg-guard-${run}`,
      name: 'guarded pg',
      type: 'postgresql',
      config: PG_CONFIG,
      secrets: { password: PG_PASSWORD },
    })
    const ds = await createDataset({ label: 'guard', sourceId: guarded, query: 'select 1' })
    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/data-sources/${guarded}` }))
    expect(del.statusCode).toBe(409)
    expect(del.json().error.details.dependents).toContainEqual({ type: 'dataset', id: ds.id, name: 'guard' })
    await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/datasets/${ds.id}` }))
  })
})

describe('variable interpolation — SQL bound params (§10.2)', () => {
  let datasetId: string

  beforeAll(async () => {
    const ds = await createDataset({ label: 'hosts by var', sourceId: pgSourceId, query: HOSTS_QUERY })
    datasetId = ds.id as string
  })

  it('substitutes $host as a bound param, never string concat', async () => {
    const spy = vi.spyOn(queryProxy.sql, 'execute')
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/datasets/${datasetId}/run`,
        payload: { variables: { host: 'web-1' } },
      }),
    )
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.rows).toEqual([{ host: 'web-1', n: 10 }])
    expect(body.fromCache).toBe(false)
    expect(body.fields).toContainEqual({ key: 'n', label: 'n', kind: 'metric' })

    // the query log: the SQL sent to the driver holds a $1 placeholder, the
    // value travels in params — never inside the query string
    const sent = spy.mock.calls.at(-1)![2]
    expect(sent.query).toContain('host = $1')
    expect(sent.query).not.toContain('$host')
    expect(sent.params).toEqual(['web-1'])
    spy.mockRestore()
  })

  it("keeps '; DROP TABLE as a literal value", async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/datasets/${datasetId}/run`,
        payload: { variables: { host: "'; DROP TABLE datasets; --" } },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().rows).toEqual([])
    // table survived — the value never became SQL
    const list = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/datasets' }))
    expect(list.statusCode).toBe(200)
  })

  it('rejects unknown variables', async () => {
    const res = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/datasets/${datasetId}/run`, payload: { variables: {} } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unknown_variable')
  })
})

describe('variable interpolation — ES term injection (§10.2)', () => {
  it('injects the value into the term filter; injection strings stay literal', async () => {
    if (!esUp) return
    const ds = await createDataset({
      label: 'es hosts',
      sourceId: esSourceId,
      query: JSON.stringify({ index: FIXTURE_INDEX, query: { term: { 'host.keyword': '$host' } }, size: 10 }),
    })
    const hit = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/datasets/${ds.id}/run`,
        payload: { variables: { host: 'web-1' } },
      }),
    )
    expect(hit.statusCode).toBe(200)
    expect(hit.json().rows).toHaveLength(1)
    expect(hit.json().rows[0].host).toBe('web-1')

    const inject = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/datasets/${ds.id}/run`,
        payload: { variables: { host: "'; DROP TABLE datasets; --" } },
      }),
    )
    expect(inject.statusCode).toBe(200)
    expect(inject.json().rows).toEqual([])
  })
})

describe('dataset cache (§10.1)', () => {
  it('second run within TTL comes from cache without a source query', async () => {
    const ds = await createDataset({
      label: 'cached',
      sourceId: pgSourceId,
      query: 'select 42 as answer',
      cache: { ttlSeconds: 60 },
    })
    const spy = vi.spyOn(queryProxy.sql, 'execute')

    const first = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/datasets/${ds.id}/run`, payload: {} }),
    )
    expect(first.statusCode).toBe(200)
    expect(first.json().fromCache).toBe(false)
    expect(spy).toHaveBeenCalledTimes(1)

    const second = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/datasets/${ds.id}/run`, payload: {} }),
    )
    expect(second.statusCode).toBe(200)
    expect(second.json().fromCache).toBe(true)
    expect(second.json().rows).toEqual([{ answer: 42 }])
    expect(spy).toHaveBeenCalledTimes(1) // no second source query

    // editing the query rotates the cache key — never serves stale rows
    const patched = await app.inject(
      asActor(owner, { method: 'PATCH', url: `/api/v1/datasets/${ds.id}`, payload: { query: 'select 43 as answer' } }),
    )
    expect(patched.statusCode).toBe(200)
    const third = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/datasets/${ds.id}/run`, payload: {} }),
    )
    expect(third.json().fromCache).toBe(false)
    expect(third.json().rows).toEqual([{ answer: 43 }])
    spy.mockRestore()
  })
})

describe('dataset preview (§10.2)', () => {
  it('caps rows and persists nothing', async () => {
    const before = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/datasets?limit=200' }))
    const countBefore = before.json().items.length

    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/datasets/preview',
        payload: { sourceId: pgSourceId, query: 'select * from generate_series(1, 500) as g(n)' },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().rows).toHaveLength(100)
    expect(res.json().fromCache).toBe(false)

    const after = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/datasets?limit=200' }))
    expect(after.json().items.length).toBe(countBefore)
  })
})

describe('visualizations (§10.1–10.2)', () => {
  let datasetId: string
  let vizId: string

  beforeAll(async () => {
    const ds = await createDataset({ label: 'viz source', sourceId: pgSourceId, query: HOSTS_QUERY })
    datasetId = ds.id as string
  })

  it('creates a dataset-mode viz matching VizConfig and serves its data', async () => {
    const payload = {
      name: 'hosts over time',
      description: 'demo',
      type: 'stacked-bar',
      queryMode: 'dataset',
      datasetId,
      xKey: 'host',
      seriesKeys: ['n'],
      compare: 'side-by-side',
      graph: null,
    }
    const created = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/visualizations', payload }))
    expect(created.statusCode).toBe(201)
    expect(created.json()).toMatchObject(payload)
    vizId = created.json().id

    const data = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/visualizations/${vizId}/data`,
        payload: { variables: { host: 'web-2' } },
      }),
    )
    expect(data.statusCode).toBe(200)
    expect(data.json().rows).toEqual([{ host: 'web-2', n: 20 }])
  })

  it('rejects custom mode without sourceId/customQuery, and patches that break the mode', async () => {
    const bad = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/visualizations',
        payload: { name: 'bad', type: 'pie', queryMode: 'custom' },
      }),
    )
    expect(bad.statusCode).toBe(400)

    const brokenPatch = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/visualizations/${vizId}`,
        payload: { queryMode: 'custom' },
      }),
    )
    expect(brokenPatch.statusCode).toBe(400)
  })

  it('graph chart type persists its mapping', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/visualizations',
        payload: {
          name: 'topo',
          type: 'graph',
          queryMode: 'dataset',
          datasetId,
          graph: { sourceKey: 'from', targetKey: 'to', valueKey: 'n' },
        },
      }),
    )
    expect(res.statusCode).toBe(201)
    expect(res.json().graph).toEqual({ sourceKey: 'from', targetKey: 'to', valueKey: 'n' })
  })

  it('blocks dataset deletion while a viz references it', async () => {
    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/datasets/${datasetId}` }))
    expect(del.statusCode).toBe(409)
    expect(del.json().error.code).toBe('dataset_in_use')
  })
})

describe('dashboards (§10.1–10.2)', () => {
  let dashboardId: string
  let shareToken: string

  it('creates a dashboard with panels, variables and time range', async () => {
    const payload = {
      name: 'ops overview',
      description: 'main board',
      tags: ['ops'],
      variables: [{ name: '$host', label: 'Host', source: { type: 'static', values: ['web-1', 'web-2'] } }],
      panels: [
        { id: 'hosts', title: 'Hosts', inline: inlineViz(HOSTS_QUERY), layout: { x: 0, y: 0, w: 6, h: 4 } },
        { id: 'fast', title: 'Fast', inline: inlineViz('select 1 as v'), layout: { x: 6, y: 0, w: 6, h: 4 } },
        { id: 'slow', title: 'Slow', inline: inlineViz('select pg_sleep(3)'), layout: { x: 0, y: 4, w: 6, h: 4 } },
      ],
      refreshInterval: 30,
      timeRange: { type: 'relative', value: '6h' },
    }
    const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/dashboards', payload }))
    expect(res.statusCode).toBe(201)
    const body = res.json()
    dashboardId = body.id
    expect(body).toMatchObject({ name: 'ops overview', tags: ['ops'], refreshInterval: 30 })
    expect(body.panels).toHaveLength(3)
  })

  it('rejects panels with both vizId and inline, or neither', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/dashboards',
        payload: { name: 'bad', panels: [{ id: 'p', layout: { x: 0, y: 0, w: 1, h: 1 } }] },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('serves per-panel data with dashboard variable defaults and overrides', async () => {
    // no variables sent → first static value web-1 is the default
    const defaulted = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/dashboards/${dashboardId}/panels/hosts/data`,
        payload: {},
      }),
    )
    expect(defaulted.statusCode).toBe(200)
    expect(defaulted.json().rows).toEqual([{ host: 'web-1', n: 10 }])

    const overridden = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/dashboards/${dashboardId}/panels/hosts/data`,
        payload: { variables: { host: 'web-2' } },
      }),
    )
    expect(overridden.json().rows).toEqual([{ host: 'web-2', n: 20 }])

    const missing = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/dashboards/${dashboardId}/panels/nope/data`,
        payload: {},
      }),
    )
    expect(missing.statusCode).toBe(404)
  })

  it('resolves query-sourced variables from the first column', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/dashboards',
        payload: {
          name: 'query vars',
          variables: [
            {
              name: '$host',
              label: 'Host',
              source: {
                type: 'query',
                sourceId: pgSourceId,
                query: "select distinct host from (values ('web-2'), ('web-2')) as t(host)",
              },
            },
          ],
          panels: [{ id: 'p', inline: inlineViz(HOSTS_QUERY), layout: { x: 0, y: 0, w: 6, h: 4 } }],
        },
      }),
    )
    expect(res.statusCode).toBe(201)
    const data = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/dashboards/${res.json().id}/panels/p/data`,
        payload: {},
      }),
    )
    expect(data.statusCode).toBe(200)
    expect(data.json().rows).toEqual([{ host: 'web-2', n: 20 }])
  })

  it('times out a slow panel with 504 while other panels stay unaffected (§23)', async () => {
    const started = Date.now()
    const [slow, fast] = await Promise.all([
      app.inject(
        asActor(owner, { method: 'POST', url: `/api/v1/dashboards/${dashboardId}/panels/slow/data`, payload: {} }),
      ),
      app.inject(
        asActor(owner, { method: 'POST', url: `/api/v1/dashboards/${dashboardId}/panels/fast/data`, payload: {} }),
      ),
    ])
    expect(slow.statusCode).toBe(504)
    expect(slow.json().error.code).toBe('panel_timeout')
    expect(Date.now() - started).toBeLessThan(3000) // answered at the 1.5s test timeout, not the 3s query
    expect(fast.statusCode).toBe(200)
    expect(fast.json().rows).toEqual([{ v: 1 }])
  })

  it('issues a share link that works without a session', async () => {
    const share = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/dashboards/${dashboardId}/share` }))
    expect(share.statusCode).toBe(200)
    shareToken = share.json().token
    expect(share.json().url).toContain(`/shared/dashboards/${shareToken}`)

    // no cookie, no workspace header — the token is the capability
    const pub = await app.inject({ method: 'GET', url: `/shared/dashboards/${shareToken}` })
    expect(pub.statusCode).toBe(200)
    expect(pub.json().name).toBe('ops overview')
    expect(pub.json().workspaceId).toBeUndefined()
    expect(pub.json().shareToken).toBeUndefined()

    const panel = await app.inject({
      method: 'POST',
      url: `/shared/dashboards/${shareToken}/panels/fast/data`,
      payload: {},
    })
    expect(panel.statusCode).toBe(200)
    expect(panel.json().rows).toEqual([{ v: 1 }])
  })

  it('revokes the old link when the token is regenerated', async () => {
    const again = await app.inject(asActor(owner, { method: 'POST', url: `/api/v1/dashboards/${dashboardId}/share` }))
    expect(again.statusCode).toBe(200)
    expect(again.json().token).not.toBe(shareToken)

    const old = await app.inject({ method: 'GET', url: `/shared/dashboards/${shareToken}` })
    expect(old.statusCode).toBe(404)
    const fresh = await app.inject({ method: 'GET', url: `/shared/dashboards/${again.json().token}` })
    expect(fresh.statusCode).toBe(200)
  })

  // PLAN_12 §2.1 — export was removed from the product, not deferred: the route
  // is gone, so the path 404s like any other unrouted URL.
  it('no longer routes dashboard export', async () => {
    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/dashboards/${dashboardId}/export`,
        payload: { format: 'png' },
      }),
    )
    expect(res.statusCode).toBe(404)
  })

  it('returns alert events as annotations (deployments arrive with plan 10)', async () => {
    if (!esUp) return
    await bootstrapEventStore()
    await esClient.index({
      index: 'ibrahim-events',
      op_type: 'create',
      refresh: 'wait_for',
      document: {
        '@timestamp': new Date().toISOString(),
        workspaceId: owner.workspaceId,
        kind: 'alert.fired',
        resourceType: 'alert',
        resourceId: 'fixture-alert',
        payload: { severity: 'critical' },
      },
    })
    const from = new Date(Date.now() - 3600_000).toISOString()
    const to = new Date(Date.now() + 3600_000).toISOString()
    const res = await app.inject(
      asActor(owner, {
        method: 'GET',
        url: `/api/v1/dashboards/${dashboardId}/annotations?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().items).toContainEqual(
      expect.objectContaining({ kind: 'alert.fired', resourceType: 'alert', resourceId: 'fixture-alert' }),
    )
  })

  it('blocks viz deletion while a dashboard panel references it', async () => {
    const viz = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/visualizations',
        payload: { ...inlineViz('select 1 as v'), name: 'referenced' },
      }),
    )
    expect(viz.statusCode).toBe(201)
    const vizId = viz.json().id
    const dash = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/dashboards',
        payload: { name: 'ref board', panels: [{ id: 'p', vizId, layout: { x: 0, y: 0, w: 1, h: 1 } }] },
      }),
    )
    expect(dash.statusCode).toBe(201)
    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/visualizations/${vizId}` }))
    expect(del.statusCode).toBe(409)
    expect(del.json().error.code).toBe('visualization_in_use')
  })
})

describe('topology graph (§10.3)', () => {
  it('derives nodes and edges from a workflow+viz+alert fixture, cached for 60s', async () => {
    // fixture rows straight into the tables — the topology only reads refs
    const [wf] = await db
      .insert(workflows)
      .values({
        workspaceId: owner.workspaceId,
        slug: `topo-wf-${run}`,
        name: 'topo workflow',
        trigger: { type: 'manual' },
        source: { type: 'datasource', sourceId: pgSourceId, query: { kind: 'sql', sql: 'select 1' } },
        action: { type: 'index', sourceId: pgSourceId, index: 'x' },
      })
      .returning()
    const [rule] = await db
      .insert(alertRules)
      .values({
        workspaceId: owner.workspaceId,
        name: 'topo rule',
        severity: 'info',
        condition: { sourceId: pgSourceId, query: { kind: 'sql', sql: 'select 1' }, operator: 'gt', threshold: 0, forDuration: 0, evaluateEvery: 60 },
        channels: [],
        labels: {},
      })
      .returning()

    const ds = await createDataset({ label: 'topo ds', sourceId: pgSourceId, query: 'select 1 as v' })
    const viz = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/visualizations',
        payload: { name: 'topo viz', type: 'line', queryMode: 'dataset', datasetId: ds.id },
      }),
    )
    const vizId = viz.json().id
    const dash = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: '/api/v1/dashboards',
        payload: { name: 'topo dash', panels: [{ id: 'p', vizId, layout: { x: 0, y: 0, w: 1, h: 1 } }] },
      }),
    )
    const dashId = dash.json().id

    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/topology/graph' }))
    expect(res.statusCode).toBe(200)
    const graph = res.json()

    const types = new Map(graph.nodes.map((n: { id: string; type: string }) => [n.id, n.type]))
    expect(types.get(pgSourceId)).toBe('data_source')
    expect(types.get(wf!.id)).toBe('workflow')
    expect(types.get(rule!.id)).toBe('alert_rule')
    expect(types.get(ds.id)).toBe('dataset')
    expect(types.get(vizId)).toBe('visualization')
    expect(types.get(dashId)).toBe('dashboard')

    const edgeIds = graph.edges.map((e: { id: string }) => e.id)
    expect(edgeIds).toContain(`${wf!.id}->${pgSourceId}`) // workflow→source
    expect(edgeIds).toContain(`${rule!.id}->${pgSourceId}`) // alert→source
    expect(edgeIds).toContain(`${ds.id}->${pgSourceId}`) // dataset→source
    expect(edgeIds).toContain(`${vizId}->${ds.id}`) // viz→dataset
    expect(edgeIds).toContain(`${dashId}->${vizId}`) // dashboard→viz

    // second call within 60s is served from cache — a new dataset does not appear
    const extra = await createDataset({ label: 'after cache', sourceId: pgSourceId, query: 'select 2 as v' })
    const cached = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/topology/graph' }))
    expect(cached.statusCode).toBe(200)
    const cachedIds = cached.json().nodes.map((n: { id: string }) => n.id)
    expect(cachedIds).not.toContain(extra.id)
    expect(cachedIds).toHaveLength(graph.nodes.length)
  })
})
