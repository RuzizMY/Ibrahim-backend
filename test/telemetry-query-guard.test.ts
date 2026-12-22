import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { infraNodes } from '../src/db/schema/infra.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { closeAgentEvents, detectReboot, diffContainers, NODE_EVENT } from '../src/modules/infra/agent-events.js'
import { sweepStaleNodes } from '../src/modules/infra/service.js'
import {
  acquireQuerySlot,
  checkTimeRange,
  durationMs,
  releaseQuerySlot,
  resolveAnchor,
} from '../src/modules/telemetry/query-guard.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * DATADOG_IMPLT_2 O7 — query guard, events explorer, agent-derived events.
 *
 * The pure block always runs. The live block needs Postgres + Redis + Elasticsearch (the
 * events are real documents in `ibrahim-events`, written by the same fire-and-forget path
 * the plane uses, so the test waits for them rather than asserting on a mock).
 *
 * The plan's "done when" in miniature: a logs search with no time range is refused with
 * `time_range_required`, and a host whose uptime resets reads back as `node.host_reboot`
 * beside the agent's disconnect and reconnect.
 */

// ---- pure --------------------------------------------------------------------------------

const NOW = Date.parse('2026-09-14T12:00:00.000Z')

describe('time anchors and ranges', () => {
  it('resolves date math, instants and epochs', () => {
    expect(resolveAnchor('now', NOW)).toBe(NOW)
    expect(resolveAnchor('now-15m', NOW)).toBe(NOW - 900_000)
    expect(resolveAnchor('now-1d/d', NOW)).toBe(NOW - 86_400_000)
    expect(resolveAnchor('2026-09-14T11:00:00.000Z', NOW)).toBe(NOW - 3_600_000)
    expect(resolveAnchor(String(NOW - 5), NOW)).toBe(NOW - 5)
    expect(() => resolveAnchor('yesterday-ish', NOW)).toThrow(/is not a time/)
    expect(durationMs('7d')).toBe(7 * 86_400_000)
  })

  it('refuses a missing range instead of widening it, and one past the ceiling', () => {
    expect(() => checkTimeRange('logs', {}, 'required', NOW)).toThrow(expect.objectContaining({ code: 'time_range_required' }))
    expect(checkTimeRange('traces', {}, 'optional', NOW)).toBeNull()
    expect(checkTimeRange('logs', { from: 'now-7d' }, 'required', NOW)).toEqual({ fromMs: NOW - 7 * 86_400_000, toMs: NOW })
    expect(() => checkTimeRange('logs', { from: 'now-8d' }, 'required', NOW)).toThrow(expect.objectContaining({ code: 'time_range_too_wide' }))
    // the ceiling is the WIDTH, not how far back the window sits
    expect(checkTimeRange('logs', { from: 'now-30d', to: 'now-25d' }, 'required', NOW)).not.toBeNull()
    expect(checkTimeRange('events', { from: 'now-30d' }, 'required', NOW)).not.toBeNull()
    expect(() => checkTimeRange('logs', { from: 'now-1h', to: 'now-2h' }, 'required', NOW)).toThrow(
      expect.objectContaining({ code: 'invalid_time_range' }),
    )
  })
})

describe('heartbeat diffs', () => {
  const seen = new Date(NOW - 15_000).toISOString()

  it('a boot time that moved is a reboot; jitter and missing uptime are not', () => {
    const prev = { lastSeenAt: seen, host: { uptimeSeconds: 100_000 }, containers: null }
    expect(detectReboot(prev, { uptimeSeconds: 100_015 }, NOW)).toBeNull()
    expect(detectReboot(prev, { uptimeSeconds: 100_015 - 60 }, NOW)).toBeNull()
    const reboot = detectReboot(prev, { uptimeSeconds: 30 }, NOW)
    expect(reboot?.bootedAt).toBe(new Date(NOW - 30_000).toISOString())
    expect(detectReboot({ ...prev, host: null }, { uptimeSeconds: 30 }, NOW)).toBeNull()
    expect(detectReboot(prev, {}, NOW)).toBeNull()
  })

  it('diffs the running set by id, and says nothing about an empty or first report', () => {
    const c = (id: string, status: string) => ({ id, name: id, image: 'img', status, cpuPct: 0, memMb: 0, restarts: 0 })
    const diff = diffContainers([c('a', 'running'), c('b', 'running')], [c('a', 'running'), c('b', 'exited'), c('c', 'running Up 2s')])
    expect(diff?.started.map((x) => x.id)).toEqual(['c'])
    expect(diff?.stopped.map((x) => x.id)).toEqual(['b'])
    expect(diffContainers([c('a', 'running')], [])).toBeNull()
    expect(diffContainers([], [c('a', 'running')])).toBeNull()
  })
})

// ---- live --------------------------------------------------------------------------------

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; workspaceId: string }

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})
const post = (url: string, payload: unknown) => app.inject(asOwner({ method: 'POST', url: `/api/v1${url}`, payload: payload as object }))

/** Events are written fire-and-forget; refresh and ask until they are there or time is up. */
async function waitForEvents(filters: object[], expectKinds: string[], timeoutMs = 8000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs
  let kinds: string[] = []
  for (;;) {
    await esClient.indices.refresh({ index: 'ibrahim-events' }).catch(() => {})
    const res = await post('/telemetry/events/search', { from: 'now-1h', filters, limit: 100, sorts: [{ field: '@timestamp', direction: 'asc' }] })
    expect(res.statusCode, res.body).toBe(200)
    kinds = (res.json().items as Array<{ source: { kind: string } }>).map((h) => h.source.kind)
    if (expectKinds.every((k) => kinds.filter((x) => x === k).length >= expectKinds.filter((x) => x === k).length)) return kinds
    if (Date.now() > deadline) return kinds
    await new Promise((r) => setTimeout(r, 300))
  }
}

beforeAll(async () => {
  app = await buildApp()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `qguard${run}@example.com`, password: 'correct-horse-battery', name: 'guard owner' },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  owner = { cookie, workspaceId: me.workspaces[0].id }
})

afterAll(async () => {
  await app?.close()
  closeAgentEvents()
  await closeQueues()
  await closeDb()
})

describe('query guard on the read routes', () => {
  it('refuses a logs search, histogram and facets with no time range', async () => {
    for (const url of ['/telemetry/logs/search', '/telemetry/logs/histogram', '/telemetry/logs/facets', '/telemetry/traces/search']) {
      const res = await post(url, {})
      expect(res.statusCode, url).toBe(400)
      expect(res.json().error.code, url).toBe('time_range_required')
    }
  })

  it('refuses a range wider than the signal ceiling, and answers one inside it', async () => {
    const wide = await post('/telemetry/logs/search', { from: 'now-30d' })
    expect(wide.statusCode).toBe(400)
    expect(wide.json().error).toMatchObject({ code: 'time_range_too_wide', details: { maxRange: config.TELEMETRY_QUERY_MAX_RANGE_LOGS } })

    const ok = await post('/telemetry/logs/search', { from: 'now-1h', limit: 5 })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json()).toMatchObject({ timedOut: false })
  })

  it('the arrival probe may look back 30 days, but still needs a parseable from', async () => {
    const res = await post('/telemetry/logs/arrival', { from: 'now-30d' })
    expect(res.statusCode, res.body).toBe(200)
    expect(typeof res.json().received).toBe('boolean')
    expect((await post('/telemetry/logs/arrival', {})).statusCode).toBe(400)
    expect((await post('/telemetry/traces/arrival', { from: 'last tuesday' })).json().error.code).toBe('invalid_time_range')
  })

  it('caps concurrent reads per workspace and says when to retry', async () => {
    const ws = `qguard-${run}`
    const a = await acquireQuerySlot(app.redis, ws, 2)
    const b = await acquireQuerySlot(app.redis, ws, 2)
    expect(a && b).toBeTruthy()
    expect(await acquireQuerySlot(app.redis, ws, 2)).toBeNull()
    await releaseQuerySlot(app.redis, ws, a!)
    const c = await acquireQuerySlot(app.redis, ws, 2)
    expect(c).toBeTruthy()
    await releaseQuerySlot(app.redis, ws, b!)
    await releaseQuerySlot(app.redis, ws, c!)

    // fill this workspace's real slots, then a route must refuse
    const held: string[] = []
    for (let i = 0; i < config.TELEMETRY_QUERY_CONCURRENCY; i++) held.push((await acquireQuerySlot(app.redis, owner.workspaceId))!)
    const refused = await post('/telemetry/logs/search', { from: 'now-1h' })
    expect(refused.statusCode).toBe(429)
    expect(refused.json().error.code).toBe('query_concurrency')
    expect(refused.headers['retry-after']).toBe('1')
    for (const t of held) await releaseQuerySlot(app.redis, owner.workspaceId, t)
    expect((await post('/telemetry/logs/search', { from: 'now-1h' })).statusCode).toBe(200)
  })
})

describe('query bar is IQL (docs/CLICKHOUSE.md C2)', () => {
  it('compiles supported queries, falls back in lint mode, refuses by name in strict mode', async () => {
    const kind = `test.c2_iql_${run}`
    await esClient.index({
      index: 'ibrahim-events',
      op_type: 'create',
      refresh: 'wait_for',
      document: { '@timestamp': new Date().toISOString(), workspaceId: owner.workspaceId, kind, resourceType: 'node', resourceId: 'iql' },
    })
    // a prefix and a contains, compiled by IQL rather than parsed by ES
    const prefix = await post('/telemetry/events/search', { from: 'now-1h', q: `kind:test.c2_iql_${String(run).slice(0, 6)}*` })
    expect(prefix.statusCode, prefix.body).toBe(200)
    expect(prefix.json().total).toBeGreaterThanOrEqual(1)
    expect(prefix.json().warnings).toBeUndefined()
    const contains = await post('/telemetry/events/search', { from: 'now-1h', q: `resourceId:*IQ* AND kind:"${kind}"` })
    expect(contains.json().total).toBe(1)
    expect(contains.json().warnings).toEqual(['contains_unindexed:resourceId'])

    // lint: a refused query still answers as before, and is flagged
    const fuzzy = await post('/telemetry/logs/search', { from: 'now-1h', q: 'connection~' })
    expect(fuzzy.statusCode, fuzzy.body).toBe(200)
    expect(fuzzy.json().warnings).toEqual(['iql_fallback:fuzzy_unsupported'])

    // a broken query is a 400 that says where, in either mode
    const broken = await post('/telemetry/logs/search', { from: 'now-1h', q: 'severity:(((' })
    expect(broken.statusCode).toBe(400)
    expect(broken.json().error).toMatchObject({ code: 'invalid_query', details: { reason: 'syntax' } })

    ;(config as { TELEMETRY_IQL_STRICT: boolean }).TELEMETRY_IQL_STRICT = true
    try {
      const strict = await post('/telemetry/logs/search', { from: 'now-1h', q: 'connection~' })
      expect(strict.statusCode).toBe(400)
      expect(strict.json().error).toMatchObject({ code: 'invalid_query', details: { reason: 'fuzzy_unsupported', position: 10 } })
      const unknown = await post('/telemetry/traces/search', { from: 'now-1h', q: 'severity:error' })
      expect(unknown.json().error.details).toMatchObject({ reason: 'unknown_field' })
    } finally {
      ;(config as { TELEMETRY_IQL_STRICT: boolean }).TELEMETRY_IQL_STRICT = false
    }
  })
})

describe('events explorer', () => {
  it('searches, facets and histograms ibrahim-events with the structured filters', async () => {
    const kind = `test.o7_probe_${run}`
    await esClient.index({
      index: 'ibrahim-events',
      op_type: 'create',
      refresh: 'wait_for',
      document: { '@timestamp': new Date().toISOString(), workspaceId: owner.workspaceId, kind, resourceType: 'node', resourceId: 'probe' },
    })
    const byFilter = await post('/telemetry/events/search', { from: 'now-1h', filters: [{ field: 'kind', op: 'eq', value: kind }] })
    expect(byFilter.statusCode, byFilter.body).toBe(200)
    expect(byFilter.json().total).toBe(1)

    // the query bar searches the identity fields, not `body`
    const byText = await post('/telemetry/events/search', { from: 'now-1h', q: `kind:"${kind}"` })
    expect(byText.json().total).toBe(1)

    const facets = await post('/telemetry/events/facets', { from: 'now-1h' })
    expect(facets.statusCode).toBe(200)
    expect(facets.json().items.kind.map((b: { value: string }) => b.value)).toContain(kind)

    const histogram = await post('/telemetry/events/histogram', { from: 'now-1h', to: 'now', interval: '5m' })
    expect(histogram.statusCode).toBe(200)
    expect(histogram.json().items.reduce((n: number, b: { doc_count: number }) => n + b.doc_count, 0)).toBeGreaterThanOrEqual(1)

    const fields = await app.inject(asOwner({ method: 'GET', url: '/api/v1/telemetry/events/fields' }))
    expect(fields.json().items.map((f: { name: string }) => f.name)).toEqual(expect.arrayContaining(['kind', 'resourceType']))

    // a workspace never sees another's events
    const other = await post('/telemetry/events/search', { from: 'now-1h', filters: [{ field: 'workspaceId', op: 'neq', value: owner.workspaceId }] })
    expect(other.json().total).toBe(0)

    // events have a wider ceiling than logs, but still one
    expect((await post('/telemetry/events/search', { from: 'now-30d' })).statusCode).toBe(200)
    expect((await post('/telemetry/events/search', { from: 'now-120d' })).json().error.code).toBe('time_range_too_wide')
  })
})

describe('agent-derived events', () => {
  it('a reboot reads back as disconnect, reboot and reconnect — with container churn beside it', async () => {
    const created = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `o7-host-${run}` } }))
    expect(created.statusCode, created.body).toBe(201)
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/register',
      payload: { joinToken: created.json().joinToken, agentVersion: '2.5.0-go', platform: 'linux', resource: { 'host.name': `o7-host-${run}` } },
    })
    expect(reg.statusCode, reg.body).toBe(201)
    const nodeId = reg.json().nodeId as string
    const token = reg.json().agentToken as string
    const container = (id: string, status: string) => ({ id, name: id, image: 'nginx', status, cpuPct: 0, memMb: 0, restarts: 0 })
    const heartbeat = async (uptimeSeconds: number, containers: object[]) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/infra/agent/ingest',
        headers: { authorization: `Bearer ${token}` },
        payload: { agentVersion: '2.5.0-go', status: 'online', metrics: {}, containers, host: { cpuCores: 2, memTotalMb: 2048, uptimeSeconds } },
      })
      expect(res.statusCode, res.body).toBe(200)
    }

    await heartbeat(100_000, [container('web', 'running'), container('worker', 'running')])

    // the host goes quiet long enough for the sweep, then comes back with its uptime reset
    await db
      .update(infraNodes)
      .set({ lastSeenAt: new Date(Date.now() - 10 * 60_000).toISOString(), status: 'online' })
      .where(eq(infraNodes.id, nodeId))
    await sweepStaleNodes()
    await heartbeat(40, [container('web', 'running'), container('worker', 'exited'), container('cron', 'running')])

    const filters = [
      { field: 'resourceType', op: 'eq', value: 'node' },
      { field: 'resourceId', op: 'eq', value: nodeId },
    ]
    const expected = [
      NODE_EVENT.connected,
      NODE_EVENT.disconnected,
      NODE_EVENT.reboot,
      NODE_EVENT.connected,
      NODE_EVENT.containerStarted,
      NODE_EVENT.containerStopped,
    ]
    const kinds = await waitForEvents(filters, expected)
    expect(kinds.filter((k) => k === NODE_EVENT.connected)).toHaveLength(2)
    expect(kinds.filter((k) => k === NODE_EVENT.disconnected)).toHaveLength(1)
    expect(kinds).toEqual(expect.arrayContaining([NODE_EVENT.reboot, NODE_EVENT.containerStarted, NODE_EVENT.containerStopped]))
    // a heartbeat on a link that is already up writes nothing
    await heartbeat(55, [container('web', 'running'), container('worker', 'exited'), container('cron', 'running')])
    const after = await waitForEvents(filters, [], 1500)
    expect(after.filter((k) => k === NODE_EVENT.connected)).toHaveLength(2)
  })
})
