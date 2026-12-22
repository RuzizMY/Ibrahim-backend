import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import type { Worker } from 'bullmq'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { alertNotifications, alertRules, alerts } from '../src/db/schema/alerts.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeAlertEvaluator, evaluateAlertRule, processAlertEval } from '../src/modules/alerts/evaluator.js'
import { processAlertNotification } from '../src/modules/alerts/notify.js'
import { extractJsonPath } from '../src/modules/alerts/service.js'
import { parseDuration } from '../src/modules/alerts/schemas.js'
import { escalationJobId } from '../src/modules/alerts/scheduling.js'
import { closeQueues, createWorker, getQueue } from '../src/queue/index.js'

/**
 * Plan 07 acceptance tests. Postgres + Redis required (docker-compose).
 * Conditions and channels ride on local HTTP mocks via bearer sources, so the
 * whole state machine runs deterministically with scaled-down durations
 * (forDuration "2s" standing in for the spec's 2m). The evaluator is driven by
 * direct evaluateAlertRule() calls — the same function the worker's queue
 * processor invokes — which also proves it needs no Fastify app (NFR 7.3).
 */

const run = Date.now()

let app: FastifyInstance
let notifyWorker: Worker

// --- metric endpoint the alert condition polls --------------------------------
let metricServer: Server
let metricPort = 0
let metricValue = 0

// --- channel targets (webhook-style bearer connectors) -------------------------
let okChannelServer: Server
let okChannelPort = 0
const okChannelCalls: Array<Record<string, unknown>> = []

let escChannelServer: Server
let escChannelPort = 0
const escChannelCalls: Array<Record<string, unknown>> = []

let failChannelServer: Server
let failChannelPort = 0
let failChannelHits = 0

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function createSource(payload: Record<string, unknown>): Promise<string> {
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/data-sources', payload }))
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

let metricSourceId: string
let okChannelSourceId: string
let escChannelSourceId: string
let failChannelSourceId: string

const baseRule = () => ({
  name: `alert-${run}-${Math.random().toString(36).slice(2, 8)}`,
  severity: 'warning',
  condition: {
    sourceId: metricSourceId,
    query: { kind: 'http', path: '/metric', extract: { jsonPath: '$.value' } },
    operator: '>',
    threshold: 5,
    forDuration: '0s',
    evaluateEvery: '1s',
  },
  channels: [{ sourceId: okChannelSourceId }],
})

async function createRule(overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/alert-rules', payload: { ...baseRule(), ...overrides } }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function openAlertFor(ruleId: string): Promise<any> {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alerts?ruleId=${ruleId}` }))
  expect(res.statusCode, res.body).toBe(200)
  return res.json().items[0] ?? null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = await fn()
    if (result) return result
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await sleep(150)
  }
}

const jsonServer = (handler: (url: string, body: string, res: import('node:http').ServerResponse) => void): Server =>
  createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => handler(req.url ?? '', raw, res))
  })

beforeAll(async () => {
  metricServer = jsonServer((_url, _body, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ value: metricValue, nested: { list: [{ v: metricValue }] } }))
  })
  okChannelServer = jsonServer((_url, body, res) => {
    okChannelCalls.push(body ? JSON.parse(body) : {})
    res.end('{}')
  })
  escChannelServer = jsonServer((_url, body, res) => {
    escChannelCalls.push(body ? JSON.parse(body) : {})
    res.end('{}')
  })
  failChannelServer = jsonServer((_url, _body, res) => {
    failChannelHits += 1
    res.statusCode = 500
    res.end('boom')
  })
  for (const [server, assign] of [
    [metricServer, (p: number) => (metricPort = p)],
    [okChannelServer, (p: number) => (okChannelPort = p)],
    [escChannelServer, (p: number) => (escChannelPort = p)],
    [failChannelServer, (p: number) => (failChannelPort = p)],
  ] as Array<[Server, (p: number) => void]>) {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    assign((server.address() as { port: number }).port)
  }

  app = await buildApp()
  await app.ready()

  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-alertowner@example.com`, password: 'correct-horse-battery', name: 'alertowner' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, userId: me.json().user.id, workspaceId: me.json().workspaces[0].id }

  // condition + channel mocks live on 127.0.0.1 — opt the host back in (§22.4)
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1' })

  metricSourceId = await createSource({
    slug: `alert-metric-${run}`,
    name: 'metric api',
    type: 'bearer',
    config: { baseUrl: `http://127.0.0.1:${metricPort}` },
    secrets: { token: 'tok' },
  })
  okChannelSourceId = await createSource({
    slug: `alert-chan-ok-${run}`,
    name: 'ok channel',
    type: 'bearer',
    config: { baseUrl: `http://127.0.0.1:${okChannelPort}` },
    secrets: { token: 'tok' },
  })
  escChannelSourceId = await createSource({
    slug: `alert-chan-esc-${run}`,
    name: 'escalation channel',
    type: 'bearer',
    config: { baseUrl: `http://127.0.0.1:${escChannelPort}` },
    secrets: { token: 'tok' },
  })
  failChannelSourceId = await createSource({
    slug: `alert-chan-fail-${run}`,
    name: 'down channel',
    type: 'bearer',
    config: { baseUrl: `http://127.0.0.1:${failChannelPort}` },
    secrets: { token: 'tok' },
  })

  // notification delivery worker — same processor the alert worker role runs
  notifyWorker = createWorker('notifications', processAlertNotification, { concurrency: 5 })
}, 30_000)

afterAll(async () => {
  await notifyWorker?.close()
  await app?.close()
  closeAlertEvaluator()
  await closeQueues()
  await closeAllPools()
  await closeDb()
  for (const server of [metricServer, okChannelServer, escChannelServer, failChannelServer]) {
    await new Promise<void>((r) => server?.close(() => r()))
  }
})

describe('helpers', () => {
  it('parseDuration handles s/m/h and rejects garbage', () => {
    expect(parseDuration('30s')).toBe(30_000)
    expect(parseDuration('5m')).toBe(300_000)
    expect(parseDuration('1h')).toBe(3_600_000)
    expect(() => parseDuration('5 minutes')).toThrow()
  })

  it('extractJsonPath walks objects, arrays and $ prefixes', () => {
    const body = { a: { b: [{ c: 7 }] } }
    expect(extractJsonPath(body, '$.a.b.0.c')).toBe(7)
    expect(extractJsonPath(body, 'a.b[0].c')).toBe(7)
    expect(extractJsonPath(body, '$.missing.x')).toBeUndefined()
  })
})

describe('alert rules CRUD (§9.1–9.2)', () => {
  it('creates, lists with filters, patches and deletes a rule', async () => {
    const rule = await createRule({ severity: 'critical', labels: { team: 'core' } })
    expect(rule.severity).toBe('critical')
    expect(rule.state.status).toBe('ok')

    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/alert-rules?severity=critical' }))
    expect(list.json().items.some((r: any) => r.id === rule.id)).toBe(true)

    const patched = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/alert-rules/${rule.id}`, payload: { enabled: false, autoResolve: false } }),
    )
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().enabled).toBe(false)
    expect(patched.json().autoResolve).toBe(false)

    const disabled = await app.inject(asOwner({ method: 'GET', url: '/api/v1/alert-rules?enabled=false' }))
    expect(disabled.json().items.some((r: any) => r.id === rule.id)).toBe(true)

    const del = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/alert-rules/${rule.id}` }))
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alert-rules/${rule.id}` }))
    expect(gone.statusCode).toBe(404)
  })

  it('rejects a condition whose source type does not match the query kind', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules',
        payload: {
          ...baseRule(),
          condition: { ...baseRule().condition, query: { kind: 'es', index: 'x', dsl: {}, extract: 'count' } },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('wrong_source_type')
  })

  it('POST /alert-rules/:id/test evaluates immediately without state change or notifications', async () => {
    const rule = await createRule()
    metricValue = 10
    const hot = await app.inject(asOwner({ method: 'POST', url: `/api/v1/alert-rules/${rule.id}/test` }))
    expect(hot.statusCode, hot.body).toBe(200)
    expect(hot.json()).toEqual({ value: 10, wouldFire: true })

    metricValue = 3
    const cold = await app.inject(asOwner({ method: 'POST', url: `/api/v1/alert-rules/${rule.id}/test` }))
    expect(cold.json()).toEqual({ value: 3, wouldFire: false })

    // no state change, no instance, no notification
    const fresh = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alert-rules/${rule.id}` }))
    expect(fresh.json().state.status).toBe('ok')
    expect(await openAlertFor(rule.id)).toBeNull()
  })
})

describe('state machine (§9.3, acceptance 1)', () => {
  it('breach → pending, active only after forDuration continuous, notification sent once', async () => {
    const before = okChannelCalls.length
    const rule = await createRule({ condition: { ...baseRule().condition, forDuration: '2s' } })

    metricValue = 10
    await evaluateAlertRule(rule.id) // first breach → pending
    let state = (await db.select().from(alertRules).where(eq(alertRules.id, rule.id)))[0]!.evalState as any
    expect(state.status).toBe('pending')
    expect(await openAlertFor(rule.id)).toBeNull()

    await evaluateAlertRule(rule.id) // still inside forDuration → still pending
    state = (await db.select().from(alertRules).where(eq(alertRules.id, rule.id)))[0]!.evalState as any
    expect(state.status).toBe('pending')
    expect(await openAlertFor(rule.id)).toBeNull()

    await sleep(2_100)
    await evaluateAlertRule(rule.id) // breach held ≥ forDuration → active
    const alert = await openAlertFor(rule.id)
    expect(alert).not.toBeNull()
    expect(alert.status).toBe('active')
    expect(alert.value).toBe(10)
    expect(alert.threshold).toBe(5)

    // fire notification delivered exactly once through the channel connector
    await waitFor(async () => okChannelCalls.length > before)
    await sleep(500) // would catch an accidental duplicate
    expect(okChannelCalls.length).toBe(before + 1)
    expect(okChannelCalls[before]!.alertId).toBe(alert.id)
    expect(String(okChannelCalls[before]!.message)).toContain(rule.name)

    // continued breach: same open alert, no re-fire
    await evaluateAlertRule(rule.id)
    const listRes = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alerts?ruleId=${rule.id}` }))
    expect(listRes.json().items.length).toBe(1)

    // condition clears → auto-resolve (default on) + resolve notification
    metricValue = 3
    await evaluateAlertRule(rule.id)
    const resolved = await waitFor(async () => {
      const a = await openAlertFor(rule.id)
      return a?.status === 'resolved' ? a : null
    })
    expect(resolved.resolutionNote).toContain('auto-resolved')
    await waitFor(async () => okChannelCalls.length >= before + 2)
  })

  it('dip below threshold mid-pending resets to ok with no notification (acceptance 1)', async () => {
    const before = okChannelCalls.length
    const rule = await createRule({ condition: { ...baseRule().condition, forDuration: '2s' } })

    metricValue = 10
    await evaluateAlertRule(rule.id)
    let state = (await db.select().from(alertRules).where(eq(alertRules.id, rule.id)))[0]!.evalState as any
    expect(state.status).toBe('pending')

    metricValue = 3
    await evaluateAlertRule(rule.id) // dip mid-pending → reset
    state = (await db.select().from(alertRules).where(eq(alertRules.id, rule.id)))[0]!.evalState as any
    expect(state.status).toBe('ok')
    expect(state.pendingSince).toBeNull()

    metricValue = 10
    await evaluateAlertRule(rule.id) // new streak starts from scratch
    await sleep(300)
    await evaluateAlertRule(rule.id)
    expect(await openAlertFor(rule.id)).toBeNull() // 0.3s < 2s — not active

    expect(okChannelCalls.length).toBe(before) // zero notifications
  })

  it('query failure is not a breach: eval error recorded, state kept, evaluator keeps ticking (NFR 7.3)', async () => {
    const rule = await createRule({
      condition: { ...baseRule().condition, query: { kind: 'http', path: '/metric', extract: { jsonPath: '$.no.such' } } },
    })
    await evaluateAlertRule(rule.id) // extraction fails — must not throw
    const state = (await db.select().from(alertRules).where(eq(alertRules.id, rule.id)))[0]!.evalState as any
    expect(state.lastError).toContain('did not produce a number')
    expect(await openAlertFor(rule.id)).toBeNull()
  })
})

describe('escalation & silence (§9.3, acceptance 2–3)', () => {
  it('acknowledge before afterMinutes cancels the escalation timer', async () => {
    metricValue = 10
    const rule = await createRule({ escalation: { afterMinutes: 5, channels: [{ sourceId: escChannelSourceId }] } })
    await evaluateAlertRule(rule.id) // forDuration 0s → fires immediately
    const alert = await openAlertFor(rule.id)
    expect(alert.status).toBe('active')

    // delayed escalation job scheduled at afterMinutes
    const job = await getQueue('alert-evals').getJob(escalationJobId(alert.id))
    expect(job).toBeTruthy()
    expect(job!.opts.delay).toBe(5 * 60_000)

    const ack = await app.inject(asOwner({ method: 'POST', url: `/api/v1/alerts/${alert.id}/acknowledge` }))
    expect(ack.statusCode, ack.body).toBe(200)
    expect(ack.json().status).toBe('acknowledged')
    expect(ack.json().acknowledgedBy).toBe(owner.userId)

    // timer canceled — and even if it raced the cancel, an acked alert never escalates
    expect(await getQueue('alert-evals').getJob(escalationJobId(alert.id))).toBeFalsy()
    const before = escChannelCalls.length
    await processAlertEval({ data: { meta: { workspaceId: owner.workspaceId, enqueuedAt: '' }, ruleId: rule.id, escalateAlertId: alert.id } })
    await sleep(400)
    expect(escChannelCalls.length).toBe(before)
  })

  it('without acknowledge the escalation fires exactly once on the secondary channel', async () => {
    metricValue = 10
    const rule = await createRule({ escalation: { afterMinutes: 5, channels: [{ sourceId: escChannelSourceId }] } })
    await evaluateAlertRule(rule.id)
    const alert = await openAlertFor(rule.id)

    const before = escChannelCalls.length
    const escalateJob = { data: { meta: { workspaceId: owner.workspaceId, enqueuedAt: '' }, ruleId: rule.id, escalateAlertId: alert.id } }
    await processAlertEval(escalateJob) // the delayed job firing
    await waitFor(async () => escChannelCalls.length > before)
    expect(escChannelCalls.length).toBe(before + 1)
    expect(escChannelCalls[before]!.alertId).toBe(alert.id)

    // history shows the escalate attempt on the secondary channel
    const history = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alerts/${alert.id}/history` }))
    const kinds = history.json().notifications.map((n: any) => n.kind)
    expect(kinds).toContain('escalate')
  })

  it('silence: state transitions continue, zero notifications until `until` passes', async () => {
    metricValue = 10
    const rule = await createRule()
    await evaluateAlertRule(rule.id)
    const alert = await openAlertFor(rule.id)
    await waitFor(async () => (await db.select().from(alertNotifications).where(eq(alertNotifications.alertId, alert.id))).length > 0)

    const until = new Date(Date.now() + 60_000).toISOString()
    const silence = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/alerts/${alert.id}/silence`, payload: { until } }),
    )
    expect(silence.statusCode, silence.body).toBe(200)
    expect(silence.json().silencedUntil).toBeTruthy()

    const callsBefore = okChannelCalls.length
    metricValue = 3
    await evaluateAlertRule(rule.id) // auto-resolve — the transition still happens
    const resolved = await openAlertFor(rule.id)
    expect(resolved.status).toBe('resolved')

    await sleep(600) // resolve notification would have arrived by now
    expect(okChannelCalls.length).toBe(callsBefore) // suppressed by silence
  })
})

describe('notification retry (§9.3, acceptance 4)', () => {
  it('target down → 3 attempts logged with backoff, final failed row, evaluator keeps ticking', async () => {
    metricValue = 10
    const rule = await createRule({ channels: [{ sourceId: failChannelSourceId }] })
    await evaluateAlertRule(rule.id)
    const alert = await openAlertFor(rule.id)

    // attempts: immediate, +1s, +2s — wait for all three rows
    const rows = await waitFor(async () => {
      const r = await db.select().from(alertNotifications).where(eq(alertNotifications.alertId, alert.id))
      return r.length >= 3 ? r : null
    }, 15_000)
    expect(rows.length).toBe(3)
    expect(rows.every((r) => r.status === 'failed')).toBe(true)
    expect(rows.map((r) => r.attempt).sort()).toEqual([1, 2, 3])
    expect(failChannelHits).toBeGreaterThanOrEqual(3)

    // evaluator unaffected by the dead channel
    await evaluateAlertRule(rule.id)
    const state = (await db.select().from(alertRules).where(eq(alertRules.id, rule.id)))[0]!.evalState as any
    expect(state.lastError).toBeNull()
  })
})

describe('instance API, history and SSE (§9.2, acceptance 5–6)', () => {
  it('manual resolve with note; history shows the full timeline + notification log', async () => {
    metricValue = 10
    const rule = await createRule()
    await evaluateAlertRule(rule.id)
    const alert = await openAlertFor(rule.id)

    const ack = await app.inject(asOwner({ method: 'POST', url: `/api/v1/alerts/${alert.id}/acknowledge` }))
    expect(ack.statusCode).toBe(200)
    const resolve = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/alerts/${alert.id}/resolve`, payload: { note: 'fixed the disk' } }),
    )
    expect(resolve.statusCode, resolve.body).toBe(200)
    expect(resolve.json().resolutionNote).toBe('fixed the disk')

    const history = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alerts/${alert.id}/history` }))
    expect(history.statusCode).toBe(200)
    const types = history.json().transitions.map((t: any) => t.type)
    expect(types).toEqual(['fired', 'acknowledged', 'resolved'])
    expect(history.json().notifications.length).toBeGreaterThanOrEqual(1)

    // double resolve → conflict
    const again = await app.inject(asOwner({ method: 'POST', url: `/api/v1/alerts/${alert.id}/resolve` }))
    expect(again.statusCode).toBe(409)

    // after manual resolve a fresh breach starts a new incident cycle
    await evaluateAlertRule(rule.id)
    await sleep(50)
    await evaluateAlertRule(rule.id)
    const list = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alerts?ruleId=${rule.id}&status=active` }))
    expect(list.json().items.length).toBe(1)
  })

  it('alerts SSE channel receives fire + resolve events (acceptance 6)', async () => {
    metricValue = 10
    const rule = await createRule()
    await evaluateAlertRule(rule.id)
    const alert = await openAlertFor(rule.id)
    metricValue = 3
    await evaluateAlertRule(rule.id)

    // events land on the workspace `alerts` channel resume stream (plan 05)
    const entries = await app.redis.xrange(`rt:stream:alerts:${owner.workspaceId}`, '-', '+')
    const events = entries.map(([, fields]) => {
      const map: Record<string, string> = {}
      for (let i = 0; i + 1 < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!
      return { type: map.type, data: JSON.parse(map.data ?? 'null') }
    })
    expect(events.some((e) => e.type === 'fired' && e.data.alertId === alert.id)).toBe(true)
    expect(events.some((e) => e.type === 'resolved' && e.data.alertId === alert.id)).toBe(true)
  })

  it('GET /alerts filters by status/severity/ruleId and scopes to the workspace', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/alerts?severity=warning&status=resolved' }))
    expect(res.statusCode).toBe(200)
    for (const item of res.json().items) {
      expect(item.severity).toBe('warning')
      expect(item.status).toBe('resolved')
      expect(item.workspaceId).toBe(owner.workspaceId)
    }
  })

  it('overview registry serves the open alerts as recentAlerts (§19)', async () => {
    metricValue = 10
    const rule = await createRule({ severity: 'critical' })
    await evaluateAlertRule(rule.id)
    const alert = await openAlertFor(rule.id)

    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/overview' }))
    expect(res.statusCode, res.body).toBe(200)
    const recent = res.json().recentAlerts as any[]
    expect(recent.some((a) => a.id === alert.id && a.name === rule.name && a.severity === 'critical')).toBe(true)
  })
})

/**
 * Metric conditions (per-service alert rules): the value comes from the
 * platform's own `ibrahim-metrics` datastream, so no data source is involved.
 * Needs Elasticsearch — skipped when it is not reachable.
 */
describe('metric conditions on a monitored service', () => {
  let esUp = false
  let serviceId = ''

  const metricRule = ({ condition: conditionOverride, ...overrides }: Record<string, unknown> = {}) => ({
    name: `metric-alert-${run}-${Math.random().toString(36).slice(2, 8)}`,
    severity: 'critical',
    ...overrides,
    condition: {
      query: { kind: 'metric', serviceId, metric: 'errors', agg: 'max', window: '15m' },
      operator: '>',
      threshold: 5,
      forDuration: '0s',
      evaluateEvery: '60s',
      ...((conditionOverride as Record<string, unknown>) ?? {}),
    },
    channels: [{ sourceId: okChannelSourceId }],
  })

  async function writePoints(values: number[]): Promise<void> {
    const ts = Date.now()
    const operations = values.flatMap((value, i) => [
      { create: {} },
      {
        '@timestamp': new Date(ts - (values.length - i) * 1000).toISOString(),
        workspaceId: owner.workspaceId,
        serviceId,
        metric: 'errors',
        value,
      },
    ])
    const res = await esClient.bulk({ index: 'ibrahim-metrics', refresh: 'wait_for', operations })
    expect(res.errors, JSON.stringify(res.items?.[0] ?? {})).toBe(false)
  }

  beforeAll(async () => {
    esUp = await fetch(`${config.ES_URL}/_cluster/health`)
      .then((r) => r.ok)
      .catch(() => false)
    if (!esUp) return
    await bootstrapEventStore()
    // keyword mappings for serviceId/metric only apply after a rollover if the
    // datastream predates the index template (same guard as the infra suite)
    await fetch(`${config.ES_URL}/ibrahim-metrics/_rollover`, { method: 'POST' }).catch(() => {})

    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/services',
        payload: {
          name: `alert-svc-${run}`,
          env: 'production',
          scrape: {
            type: 'prometheus',
            url: `http://127.0.0.1:${metricPort}/metrics`,
            intervalSeconds: 60,
            mapping: { errors: { expr: 'app_errors_total', unit: 'count', agg: 'sum' } },
          },
          slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
          enabled: false,
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    serviceId = res.json().id
  }, 30_000)

  it('rejects a metric the service does not map, and a sourceless es condition', async () => {
    if (!esUp) return
    const bad = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules',
        payload: metricRule({ condition: { query: { kind: 'metric', serviceId, metric: 'nope' } } }),
      }),
    )
    expect(bad.statusCode, bad.body).toBe(400)

    const sourceless = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules',
        payload: {
          name: `sourceless-${run}`,
          severity: 'warning',
          condition: {
            query: { kind: 'es', index: 'whatever' },
            operator: '>',
            threshold: 1,
            evaluateEvery: '60s',
          },
        },
      }),
    )
    expect(sourceless.statusCode, sourceless.body).toBe(400)
  })

  it('fires on the aggregated metric and clears when it drops', async () => {
    if (!esUp) return
    const rule = await createRule(metricRule())
    await writePoints([1, 9, 2])
    await evaluateAlertRule(rule.id)

    const alert = await waitFor(() => openAlertFor(rule.id))
    expect(alert.value).toBe(9)
    expect(alert.threshold).toBe(5)

    // notification carries the service + metric variables
    const message = await waitFor(async () => {
      const hit = okChannelCalls.find((c) => c.alertId === alert.id)
      return hit ? String(hit.message) : null
    })
    expect(message).toContain(`alert-svc-${run}`)
    expect(message).toContain('errors')

    // window rolls forward: only low values remain in range, so it auto-resolves
    await db
      .update(alertRules)
      .set({ condition: { ...(rule.condition as object), query: { kind: 'metric', serviceId, metric: 'errors', agg: 'min', window: '15m' } } })
      .where(eq(alertRules.id, rule.id))
    await evaluateAlertRule(rule.id)
    await waitFor(async () => {
      const [row] = await db.select().from(alerts).where(eq(alerts.id, alert.id)).limit(1)
      return row?.status === 'resolved' ? row : null
    })
  })

  it('an empty window is an eval error, not a breach', async () => {
    if (!esUp) return
    const rule = await createRule(
      metricRule({ condition: { query: { kind: 'metric', serviceId, metric: 'errors', agg: 'avg', window: '1s' }, operator: '<', threshold: 1_000 } }),
    )
    await evaluateAlertRule(rule.id)
    const [row] = await db.select().from(alertRules).where(eq(alertRules.id, rule.id)).limit(1)
    expect((row!.evalState as { lastError?: string }).lastError).toContain('no "errors" samples')
    expect(await openAlertFor(rule.id)).toBeNull()
  })

  it('preview renders the message for an unsaved rule', async () => {
    if (!esUp) return
    await writePoints([12])
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules/preview',
        payload: {
          name: 'Error spike',
          severity: 'critical',
          condition: {
            query: { kind: 'metric', serviceId, metric: 'errors', agg: 'max', window: '15m' },
            operator: '>',
            threshold: 5,
            evaluateEvery: '60s',
          },
          template: '{{service.name}} {{metric.key}}({{metric.agg}}) = {{value}} {{operator}} {{threshold}}',
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.wouldFire).toBe(true)
    expect(body.sampled).toBe(false)
    expect(body.message).toBe(`alert-svc-${run} errors(max) = 12 > 5`)
    expect(body.scope.service.slug).toBeTruthy()
  })
})

/**
 * PLAN_7 × alerts — conditions over the telemetry the platform collected itself.
 * Same evaluator, same notification path; what is new is that the scalar comes
 * out of `ibrahim-logs` / `ibrahim-traces` through the SAME query builder the
 * explorers search with, and that neither kind carries a data source.
 */
describe('log and trace conditions on collected telemetry', () => {
  let esUp = false
  const service = `tele-svc-${run}`

  async function writeLogs(rows: Array<{ severity: string; body: string; host?: string }>): Promise<void> {
    const ts = Date.now()
    const operations = rows.flatMap((r, i) => [
      { create: {} },
      {
        '@timestamp': new Date(ts - (rows.length - i) * 1000).toISOString(),
        workspaceId: owner.workspaceId,
        nodeId: null,
        severity: r.severity,
        body: r.body,
        source: 'file',
        'service.name': service,
        'host.name': r.host ?? 'host-a',
        attributes: {},
      },
    ])
    const res = await esClient.bulk({ index: 'ibrahim-logs', refresh: 'wait_for', operations })
    expect(res.errors, JSON.stringify(res.items?.[0] ?? {})).toBe(false)
  }

  async function writeSpans(rows: Array<{ status: string; durationMs: number; kind?: string }>): Promise<void> {
    const ts = Date.now()
    const operations = rows.flatMap((r, i) => [
      { create: {} },
      {
        '@timestamp': new Date(ts - (rows.length - i) * 1000).toISOString(),
        workspaceId: owner.workspaceId,
        nodeId: null,
        trace_id: `trace-${run}-${i}`,
        span_id: `span-${run}-${i}`,
        parent_span_id: null,
        name: 'POST /pay',
        kind: r.kind ?? 'server',
        startTime: new Date(ts - 1000).toISOString(),
        endTime: new Date(ts).toISOString(),
        durationMs: r.durationMs,
        status: r.status,
        'service.name': service,
        attributes: {},
      },
    ])
    const res = await esClient.bulk({ index: 'ibrahim-traces', refresh: 'wait_for', operations })
    expect(res.errors, JSON.stringify(res.items?.[0] ?? {})).toBe(false)
  }

  beforeAll(async () => {
    esUp = await fetch(`${config.ES_URL}/_cluster/health`)
      .then((r) => r.ok)
      .catch(() => false)
    if (!esUp) return
    await bootstrapEventStore()
  }, 30_000)

  it('counts the log lines a search matches, with no data source', async () => {
    if (!esUp) return
    await writeLogs([
      { severity: 'ERROR', body: 'connection refused' },
      { severity: 'ERROR', body: 'connection refused' },
      { severity: 'ERROR', body: 'connection refused', host: 'host-b' },
      { severity: 'INFO', body: 'all good' },
    ])

    const rule = await createRule({
      name: `log-alert-${run}`,
      severity: 'critical',
      condition: {
        // no sourceId: the store is ours
        query: {
          kind: 'logs',
          q: '"connection refused"',
          filters: [
            { field: 'service.name', op: 'eq', value: service },
            { field: 'severity', op: 'eq', value: 'ERROR' },
          ],
          window: '15m',
        },
        operator: '>',
        threshold: 2,
        forDuration: '0s',
        evaluateEvery: '60s',
      },
      channels: [{ sourceId: okChannelSourceId }],
    })

    await evaluateAlertRule(rule.id)
    const alert = await waitFor(() => openAlertFor(rule.id))
    expect(alert.value).toBe(3)

    // the INFO line is excluded by the filter, so a stricter threshold clears it
    await db
      .update(alertRules)
      .set({ condition: { ...(rule.condition as object), threshold: 10 } })
      .where(eq(alertRules.id, rule.id))
    await evaluateAlertRule(rule.id)
    await waitFor(async () => {
      const [row] = await db.select().from(alerts).where(eq(alerts.id, alert.id)).limit(1)
      return row?.status === 'resolved' ? row : null
    })
  })

  it('a distinct condition needs the field it counts', async () => {
    if (!esUp) return
    const bad = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules',
        payload: {
          name: `log-distinct-bad-${run}`,
          severity: 'warning',
          condition: {
            query: { kind: 'logs', agg: 'distinct', window: '15m' },
            operator: '>',
            threshold: 1,
            evaluateEvery: '60s',
          },
        },
      }),
    )
    expect(bad.statusCode, bad.body).toBe(400)

    const preview = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules/preview',
        payload: {
          name: 'Hosts logging errors',
          severity: 'warning',
          condition: {
            query: {
              kind: 'logs',
              agg: 'distinct',
              field: 'host.name',
              filters: [
                { field: 'service.name', op: 'eq', value: service },
                { field: 'severity', op: 'eq', value: 'ERROR' },
              ],
              window: '15m',
            },
            operator: '>',
            threshold: 1,
            evaluateEvery: '60s',
          },
          template: '{{value}} hosts over {{telemetry.window}}',
        },
      }),
    )
    expect(preview.statusCode, preview.body).toBe(200)
    // host-a and host-b both logged errors
    expect(preview.json().value).toBe(2)
    expect(preview.json().message).toBe('2 hosts over 15m')
  })

  it('measures spans: error rate over a window, and refuses to rate nothing', async () => {
    if (!esUp) return
    await writeSpans([
      { status: 'error', durationMs: 900 },
      { status: 'ok', durationMs: 100 },
      { status: 'ok', durationMs: 120 },
      { status: 'ok', durationMs: 140 },
    ])

    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules/preview',
        payload: {
          name: 'Checkout error rate',
          severity: 'critical',
          condition: {
            query: { kind: 'traces', check: 'error-rate', service, spanKind: 'server', window: '15m' },
            operator: '>',
            threshold: 10,
            evaluateEvery: '60s',
          },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().value).toBe(25)
    expect(res.json().wouldFire).toBe(true)

    // a rate over an empty window is unknown, not 0% — a service that stopped
    // serving entirely must not read as perfectly healthy
    const empty = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules/preview',
        payload: {
          name: 'No spans',
          severity: 'warning',
          condition: {
            query: { kind: 'traces', check: 'error-rate', service: `${service}-nope`, window: '15m' },
            operator: '>',
            threshold: 10,
            evaluateEvery: '60s',
          },
        },
      }),
    )
    expect(empty.statusCode, empty.body).toBe(200)
    expect(empty.json().error).toContain('no spans matched')
    expect(empty.json().wouldFire).toBe(false)
  })
})
