import { createServer, type Server } from 'node:http'
import { userInfo } from 'node:os'
import type { Worker } from 'bullmq'
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { alertNotifications, alertRules } from '../src/db/schema/alerts.js'
import { workspaceLimits } from '../src/db/schema/workspace-limits.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { supportCaseLinks, supportCases } from '../src/db/schema/support.js'
import { closeAlertEvaluator, evaluateAlertRule } from '../src/modules/alerts/evaluator.js'
import { processAlertNotification } from '../src/modules/alerts/notify.js'
import { conditionSchema } from '../src/modules/alerts/schemas.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues, createWorker } from '../src/queue/index.js'

/**
 * DATADOG_IMPLT_2 O4 — transitions, the warning stage, composite monitors, incidents,
 * and delivery through Slack and PagerDuty.
 *
 * The plan's "done when": a rule going ok → warning → firing → ok has four transition rows,
 * sends warn / fire / resolve to Slack, and opens exactly one incident case across three
 * consecutive firings. Postgres (migration 0065) + Redis; no Elasticsearch.
 */

const run = Date.now()
const uuid = '00000000-0000-4000-8000-000000000001'

// ---- pure --------------------------------------------------------------------------------

describe('condition schema', () => {
  const base = {
    query: { kind: 'metric', serviceId: uuid, metric: 'errors' },
    operator: '>',
    threshold: 10,
    evaluateEvery: '1m',
  }

  it('takes a warning reached before the threshold', () => {
    expect(conditionSchema.safeParse({ ...base, warning: { threshold: 5 } }).success).toBe(true)
    expect(conditionSchema.safeParse({ ...base, operator: '<', threshold: 1, warning: { threshold: 5 } }).success).toBe(true)
  })

  it('refuses a warning that could never be seen before the alert', () => {
    expect(conditionSchema.safeParse({ ...base, warning: { threshold: 15 } }).success).toBe(false)
    expect(conditionSchema.safeParse({ ...base, operator: '<', threshold: 1, warning: { threshold: 0 } }).success).toBe(false)
  })

  it('refuses a warning where there is no scale or no direction', () => {
    expect(conditionSchema.safeParse({ ...base, operator: '==', warning: { threshold: 5 } }).success).toBe(false)
    const k8s = { ...base, query: { kind: 'k8s', check: 'crashloop' }, threshold: 0, warning: { threshold: -1 } }
    expect(conditionSchema.safeParse(k8s).success).toBe(false)
    const http = { ...base, sourceId: uuid, query: { kind: 'http', extract: { jsonPath: '$.v' } }, warning: { threshold: 5 } }
    expect(conditionSchema.safeParse(http).success).toBe(false)
  })

  it('pins a composite to "members firing": all for and, one for or', () => {
    const ids = [uuid, '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003']
    const composite = (op: string, operator: string, threshold: number) => ({
      query: { kind: 'composite', ruleIds: ids, op },
      operator,
      threshold,
      evaluateEvery: '1m',
    })
    expect(conditionSchema.safeParse(composite('and', '>=', 3)).success).toBe(true)
    expect(conditionSchema.safeParse(composite('or', '>=', 1)).success).toBe(true)
    expect(conditionSchema.safeParse(composite('and', '>=', 1)).success).toBe(false)
    expect(conditionSchema.safeParse(composite('or', '>', 0)).success).toBe(false)
    const dup = { ...composite('or', '>=', 1), query: { kind: 'composite', ruleIds: [uuid, uuid], op: 'or' } }
    expect(conditionSchema.safeParse(dup).success).toBe(false)
    expect(conditionSchema.safeParse({ ...composite('or', '>=', 1), warning: { threshold: 0 } }).success).toBe(false)
  })
})

// ---- live --------------------------------------------------------------------------------

let app: FastifyInstance
let notifyWorker: Worker

const values: Record<string, number> = { a: 0, b: 0, main: 0 }
let metricServer: Server
let metricPort = 0

const slackMessages: string[] = []
let slackServer: Server
const pagerEvents: Array<{ event_action: string; dedup_key: string; routing_key: string }> = []
let pagerServer: Server

let owner: { cookie: string; workspaceId: string }
let metricSourceId: string
let slackSourceId: string
let pagerSourceId: string
let pgSourceId: string

// the warning stage needs a condition kind with a scale (http has none), so the done-when rule
// reads a number this test controls out of the local Postgres, through an ordinary sql source
const dbUrl = new URL(config.DATABASE_URL)
const PG_CONFIG = {
  host: dbUrl.hostname || 'localhost',
  port: dbUrl.port || '5432',
  database: dbUrl.pathname.replace(/^\//, '') || 'ibrahim',
  username: dbUrl.username || userInfo().username,
  sslMode: 'disable',
}
const PG_PASSWORD = dbUrl.password || 'unused-local-trust-auth'

async function setLevel(n: number): Promise<void> {
  await db
    .insert(workspaceLimits)
    .values({ workspaceId: owner.workspaceId, telemetryRecordsPerSecond: n })
    .onConflictDoUpdate({ target: workspaceLimits.workspaceId, set: { telemetryRecordsPerSecond: n } })
}

const sqlCondition = (extra: Record<string, unknown> = {}) => ({
  sourceId: pgSourceId,
  query: {
    kind: 'sql',
    text: `select telemetry_records_per_second from ibrahim.workspace_limits where workspace_id = '${owner.workspaceId}'`,
  },
  operator: '>',
  threshold: 10,
  forDuration: '0s',
  evaluateEvery: '1m',
  ...extra,
})

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = await fn()
    if (result) return result
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await sleep(100)
  }
}

const serve = (handler: (url: string, body: string, res: import('node:http').ServerResponse) => void) =>
  createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => handler(req.url ?? '', raw, res))
  })

async function listen(server: Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return (server.address() as { port: number }).port
}

async function createSource(payload: Record<string, unknown>): Promise<string> {
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/data-sources', payload }))
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

async function createRule(payload: Record<string, unknown>) {
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/alert-rules', payload }))
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const httpCondition = (path: string, extra: Record<string, unknown> = {}) => ({
  sourceId: metricSourceId,
  query: { kind: 'http', path, extract: { jsonPath: '$.value' } },
  operator: '>',
  threshold: 10,
  forDuration: '0s',
  evaluateEvery: '1m',
  ...extra,
})

const evalState = async (id: string) =>
  (await db.select().from(alertRules).where(eq(alertRules.id, id)))[0]!.evalState as Record<string, unknown>

let savedSlackBase = ''
let savedPagerUrl = ''

beforeAll(async () => {
  metricServer = serve((url, _body, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ value: values[url.replace(/^\//, '')] ?? 0 }))
  })
  slackServer = serve((_url, body, res) => {
    slackMessages.push(String(JSON.parse(body).text ?? ''))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ ok: true, ts: String(Date.now()) }))
  })
  pagerServer = serve((_url, body, res) => {
    pagerEvents.push(JSON.parse(body))
    res.statusCode = 202
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ status: 'success' }))
  })
  metricPort = await listen(metricServer)
  const slackPort = await listen(slackServer)
  const pagerPort = await listen(pagerServer)
  savedSlackBase = config.SLACK_API_BASE
  savedPagerUrl = config.PAGERDUTY_EVENTS_URL
  config.SLACK_API_BASE = `http://127.0.0.1:${slackPort}`
  config.PAGERDUTY_EVENTS_URL = `http://127.0.0.1:${pagerPort}/v2/enqueue`

  app = await buildApp()
  await app.ready()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-o4@example.com`, password: 'correct-horse-battery', name: 'o4' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1' })

  metricSourceId = await createSource({
    slug: `o4-metric-${run}`,
    name: 'o4 metric',
    type: 'bearer',
    config: { baseUrl: `http://127.0.0.1:${metricPort}` },
    secrets: { token: 'tok' },
  })
  slackSourceId = await createSource({
    slug: `o4-slack-${run}`,
    name: 'o4 slack',
    type: 'slack',
    config: { channel: 'C0ALERTS' },
    secrets: { botToken: 'xoxb-test' },
  })
  pagerSourceId = await createSource({
    slug: `o4-pd-${run}`,
    name: 'o4 pagerduty',
    type: 'pagerduty',
    config: {},
    secrets: { routingKey: 'R0UTING' },
  })
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: 'localhost' }).catch(() => {})
  pgSourceId = await createSource({
    slug: `o4-pg-${run}`,
    name: 'o4 postgres',
    type: 'postgresql',
    config: PG_CONFIG,
    secrets: { password: PG_PASSWORD },
  })
  notifyWorker = createWorker('notifications', processAlertNotification, { concurrency: 4 })
}, 30_000)

afterAll(async () => {
  config.SLACK_API_BASE = savedSlackBase
  config.PAGERDUTY_EVENTS_URL = savedPagerUrl
  await notifyWorker?.close()
  await app?.close()
  closeAlertEvaluator()
  await closeQueues()
  await closeAllPools()
  await closeDb()
  for (const server of [metricServer, slackServer, pagerServer]) await new Promise<void>((r) => server?.close(() => r()))
})

describe('warning stage, transitions, Slack, PagerDuty and incidents', () => {
  it('ok → warning → firing → ok: four transitions, warn/fire/resolve delivered, one incident over three firings', async () => {
    const rule = await createRule({
      name: `o4-checkout-${run}`,
      severity: 'critical',
      condition: sqlCondition({ warning: { threshold: 5 }, openIncident: true }),
      channels: [{ sourceId: slackSourceId }, { sourceId: pagerSourceId }],
    })

    await setLevel(2)
    await evaluateAlertRule(rule.id) // ok, nothing changes
    await setLevel(7)
    await evaluateAlertRule(rule.id) // → warning
    expect((await evalState(rule.id)).status).toBe('warning')
    await evaluateAlertRule(rule.id) // still warning: no second warn
    await setLevel(12)
    await evaluateAlertRule(rule.id) // → pending → firing
    expect((await evalState(rule.id)).status).toBe('firing')
    await setLevel(2)
    await evaluateAlertRule(rule.id) // → ok

    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alert-rules/${rule.id}/transitions` }))
    expect(res.statusCode, res.body).toBe(200)
    const path = res.json().items.reverse().map((t: { from: string; to: string }) => `${t.from}→${t.to}`)
    expect(path).toEqual(['ok→warning', 'warning→pending', 'pending→firing', 'firing→ok'])
    const warnRow = res.json().items.find((t: { to: string }) => t.to === 'warning')
    expect(warnRow).toMatchObject({ value: 7, threshold: 5, alertId: null })

    // Slack: one warning, one firing, one resolved — the plan-17 stub no longer throws
    await waitFor(() => slackMessages.filter((m) => m.includes(rule.name)).length >= 3)
    await sleep(300)
    const mine = slackMessages.filter((m) => m.includes(rule.name))
    expect(mine.filter((m) => m.includes(`${rule.name} warning`))).toHaveLength(1)
    expect(mine.filter((m) => m.includes(`${rule.name} firing`))).toHaveLength(1)
    expect(mine.filter((m) => m.includes(`${rule.name} resolved`))).toHaveLength(1)

    // the warn delivery row has no alert and still names its rule
    const warnRows = await db
      .select()
      .from(alertNotifications)
      .where(and(eq(alertNotifications.ruleId, rule.id), isNull(alertNotifications.alertId)))
    expect(warnRows.map((r) => `${r.kind}:${r.status}`)).toEqual(['warn:sent'])

    // PagerDuty: trigger then resolve on the SAME dedup key; the warning is not a page
    const firstAlertId = (await app.inject(asOwner({ method: 'GET', url: `/api/v1/alerts?ruleId=${rule.id}` }))).json().items[0].id
    await waitFor(() => pagerEvents.filter((e) => e.dedup_key === firstAlertId).length >= 2)
    expect(pagerEvents.filter((e) => e.dedup_key === firstAlertId).map((e) => e.event_action)).toEqual(['trigger', 'resolve'])
    expect(pagerEvents.every((e) => e.routing_key === 'R0UTING')).toBe(true)

    // two more firings while the incident is still open
    for (let i = 0; i < 2; i++) {
      await setLevel(12)
      await evaluateAlertRule(rule.id)
      await setLevel(2)
      await evaluateAlertRule(rule.id)
    }

    const incidents = await db
      .select()
      .from(supportCases)
      .where(and(eq(supportCases.workspaceId, owner.workspaceId), eq(supportCases.type, 'incident'), sql`${supportCases.metadata} #>> '{alert,ruleId}' = ${rule.id}`))
    expect(incidents).toHaveLength(1)
    expect(incidents[0]).toMatchObject({ channel: 'alert', priority: 'P1', severity: 'critical', status: 'new' })
    const links = await db
      .select()
      .from(supportCaseLinks)
      .where(and(eq(supportCaseLinks.caseId, incidents[0]!.id), eq(supportCaseLinks.targetType, 'alert')))
    expect(links).toHaveLength(3)
    expect((await evalState(rule.id)).incidentCaseId).toBe(incidents[0]!.id)

    const rules = await app.inject(asOwner({ method: 'GET', url: `/api/v1/alert-rules/${rule.id}` }))
    expect(rules.json().state.incidentCaseId).toBe(incidents[0]!.id)
  })

  it('opens a fresh incident once the previous one is closed', async () => {
    const rule = await createRule({
      name: `o4-fresh-${run}`,
      severity: 'warning',
      condition: httpCondition('/main', { openIncident: true }),
    })
    values.main = 12
    await evaluateAlertRule(rule.id)
    const first = (await evalState(rule.id)).incidentCaseId as string
    expect(first).toBeTruthy()
    await db.update(supportCases).set({ status: 'closed' }).where(eq(supportCases.id, first))

    values.main = 2
    await evaluateAlertRule(rule.id)
    values.main = 12
    await evaluateAlertRule(rule.id)
    const second = (await evalState(rule.id)).incidentCaseId as string
    expect(second).toBeTruthy()
    expect(second).not.toBe(first)
    values.main = 2
    await evaluateAlertRule(rule.id)
  })

  it('a person resolving the alert is a transition with no measured value', async () => {
    const rule = await createRule({ name: `o4-manual-${run}`, severity: 'info', condition: httpCondition('/main'), autoResolve: false })
    values.main = 12
    await evaluateAlertRule(rule.id)
    const alertId = (await evalState(rule.id)).activeAlertId as string
    const resolved = await app.inject(asOwner({ method: 'POST', url: `/api/v1/alerts/${alertId}/resolve`, payload: {} }))
    expect(resolved.statusCode, resolved.body).toBe(200)
    const items = (await app.inject(asOwner({ method: 'GET', url: `/api/v1/alert-rules/${rule.id}/transitions` }))).json().items
    expect(items[0]).toMatchObject({ from: 'firing', to: 'ok', value: null, alertId })
    values.main = 2
  })
})

describe('composite monitors', () => {
  it('fires only when every member fires, and runs no query of its own', async () => {
    const a = await createRule({ name: `o4-a-${run}`, severity: 'warning', condition: httpCondition('/a') })
    const b = await createRule({ name: `o4-b-${run}`, severity: 'warning', condition: httpCondition('/b') })
    const both = await createRule({
      name: `o4-both-${run}`,
      severity: 'critical',
      condition: { query: { kind: 'composite', ruleIds: [a.id, b.id], op: 'and' }, operator: '>=', threshold: 2, evaluateEvery: '1m' },
    })

    values.a = 20
    values.b = 1
    await evaluateAlertRule(a.id)
    await evaluateAlertRule(b.id)
    await evaluateAlertRule(both.id)
    expect(await evalState(both.id)).toMatchObject({ status: 'ok', lastValue: 1 })

    values.b = 20
    await evaluateAlertRule(b.id)
    await evaluateAlertRule(both.id)
    expect(await evalState(both.id)).toMatchObject({ status: 'firing', lastValue: 2 })

    // a paused member is not firing, whatever its frozen state says
    await app.inject(asOwner({ method: 'PATCH', url: `/api/v1/alert-rules/${b.id}`, payload: { enabled: false } }))
    await evaluateAlertRule(both.id)
    expect(await evalState(both.id)).toMatchObject({ status: 'ok', lastValue: 1 })
    values.a = 0
    values.b = 0
  })

  it('refuses a cycle, an unknown member, and deleting a member in use', async () => {
    const a = await createRule({ name: `o4-ca-${run}`, severity: 'info', condition: httpCondition('/a') })
    const b = await createRule({ name: `o4-cb-${run}`, severity: 'info', condition: httpCondition('/b') })
    const any = (ids: string[]) => ({ query: { kind: 'composite', ruleIds: ids, op: 'or' }, operator: '>=', threshold: 1, evaluateEvery: '1m' })
    const c1 = await createRule({ name: `o4-c1-${run}`, severity: 'info', condition: any([a.id, b.id]) })
    const c2 = await createRule({ name: `o4-c2-${run}`, severity: 'info', condition: any([a.id, c1.id]) })

    const self = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/alert-rules/${c1.id}`, payload: { condition: any([a.id, c1.id]) } }),
    )
    expect(self.statusCode).toBe(400)
    expect(self.json().error.code).toBe('composite_cycle')

    const loop = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/alert-rules/${c1.id}`, payload: { condition: any([a.id, c2.id]) } }),
    )
    expect(loop.statusCode).toBe(400)
    expect(loop.json().error.code).toBe('composite_cycle')

    const unknown = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules',
        payload: { name: 'ghost', severity: 'info', condition: any([a.id, '00000000-0000-4000-8000-00000000dead']) },
      }),
    )
    expect(unknown.statusCode).toBe(400)
    expect(unknown.json().error.code).toBe('unknown_rule')

    const del = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/alert-rules/${b.id}` }))
    expect(del.statusCode).toBe(409)
    expect(del.json().error.code).toBe('rule_in_use')
    expect(del.json().error.message).toContain(c1.name)
  })
})
