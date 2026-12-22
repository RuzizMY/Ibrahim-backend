import { createServer, type Server } from 'node:http'
import { userInfo } from 'node:os'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import type { Job } from 'bullmq'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db, sql as platformSql } from '../src/db/index.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { machineHistory } from '../src/db/schema/state-machines.js'
import { workflowRuns } from '../src/db/schema/workflows.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeMachineActions, processMachineAction } from '../src/modules/state-machines/actions.js'
import { evaluateCondition } from '../src/modules/state-machines/engine.js'
import { closeQueues, getQueue } from '../src/queue/index.js'
import type { QueuePayloads } from '../src/queue/types.js'

/**
 * Plan 13 acceptance tests. Postgres + Redis required (as plans 00–03); the
 * platform postgres doubles as the sql-action target. Queued actions are
 * processed by calling the executor directly with the enqueued payload —
 * deterministic, and it exercises exactly what the worker runs.
 */

const run = Date.now()

let app: FastifyInstance

// --- webhook target mock -------------------------------------------------------
let hookServer: Server
let hookPort = 0
const hookCalls: Array<{ method: string; url: string; body: string }> = []
let failOnceRemaining = 0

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

const dbUrl = new URL(config.DATABASE_URL)
const PG_CONFIG = {
  host: dbUrl.hostname || 'localhost',
  port: dbUrl.port || '5432',
  database: dbUrl.pathname.replace(/^\//, '') || 'ibrahim',
  username: dbUrl.username || userInfo().username,
  sslMode: 'disable',
}
const PG_PASSWORD = dbUrl.password || 'unused-local-trust-auth'

let pgSourceId: string
const SQL_TABLE = `sm_actions_${run}`

// --- fixtures --------------------------------------------------------------------

const hookUrl = (path: string) => `http://127.0.0.1:${hookPort}${path}`

/** created → paid → shipped → delivered(final); paid requires amount > 100. */
const orderDefinition = () => ({
  states: [
    { id: 'created', label: 'Created', kind: 'initial', entryActions: [{ type: 'webhook', method: 'POST', url: hookUrl('/entry'), body: '{"key":"{{businessKey}}"}' }] },
    { id: 'paid', label: 'Paid', kind: 'normal' },
    { id: 'shipped', label: 'Shipped', kind: 'normal' },
    { id: 'delivered', label: 'Delivered', kind: 'final' },
  ],
  transitions: [
    {
      id: 't-pay',
      from: 'created',
      to: 'paid',
      event: 'payment.confirmed',
      conditionLogic: 'AND',
      conditions: [{ field: 'amount', operator: '>', value: 100 }],
      actions: [{ type: 'webhook', method: 'POST', url: hookUrl('/paid'), body: '{"amount":{{payload.amount}}}' }],
    },
    { id: 't-ship', from: 'paid', to: 'shipped', event: 'order.shipped' },
    { id: 't-deliver', from: 'shipped', to: 'delivered', event: 'order.delivered' },
  ],
})

async function createMachine(overrides: Record<string, unknown> = {}): Promise<any> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/state-machines',
      payload: { name: `sm-${run}-${Math.random().toString(36).slice(2, 8)}`, definition: orderDefinition(), ...overrides },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function createInstance(machineId: string, businessKey: string, context: Record<string, unknown> = {}): Promise<any> {
  const res = await app.inject(
    asOwner({ method: 'POST', url: `/api/v1/state-machines/${machineId}/instances`, payload: { businessKey, context } }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function postEvent(instanceId: string, event: string, payload: Record<string, unknown> = {}) {
  return app.inject(asOwner({ method: 'POST', url: `/api/v1/instances/${instanceId}/events`, payload: { event, payload } }))
}

async function getInstance(instanceId: string): Promise<any> {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/instances/${instanceId}` }))
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}

const actionJob = (historyId: string, actionIndex: number): Job<QueuePayloads['machine-actions']> =>
  ({
    data: { meta: { workspaceId: owner.workspaceId, enqueuedAt: new Date().toISOString() }, historyId, actionIndex },
  }) as Job<QueuePayloads['machine-actions']>

/** Run every not-yet-delivered queued action of an instance's history, like the worker would. */
async function processPendingActions(instanceId: string): Promise<void> {
  const inst = await getInstance(instanceId)
  for (const entry of inst.history) {
    for (const a of entry.actionsRun) {
      if (!a.result?.delivered) await processMachineAction(actionJob(entry.id, a.index))
    }
  }
}

beforeAll(async () => {
  hookServer = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      if (req.url === '/fail-once' && failOnceRemaining > 0) {
        failOnceRemaining--
        res.writeHead(500).end('boom')
        return
      }
      hookCalls.push({ method: req.method ?? '', url: req.url ?? '', body: raw })
      res.end('ok')
    })
  })
  await new Promise<void>((r) => hookServer.listen(0, '127.0.0.1', r))
  hookPort = (hookServer.address() as { port: number }).port

  app = await buildApp()
  await app.ready()

  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-smowner@example.com`, password: 'correct-horse-battery', name: 'smowner' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, userId: me.json().user.id, workspaceId: me.json().workspaces[0].id }

  // webhook actions target the 127.0.0.1 mock — opt the host back in (§22.4)
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1' })

  // platform postgres doubles as the sql-action target (as in plan 03 tests)
  const src = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/data-sources',
      payload: {
        slug: `sm-pg-${run}`,
        name: 'sm pg',
        type: 'postgresql',
        config: PG_CONFIG,
        secrets: { password: PG_PASSWORD },
      },
    }),
  )
  expect(src.statusCode, src.body).toBe(201)
  pgSourceId = src.json().id
  await platformSql.unsafe(`CREATE TABLE IF NOT EXISTS ${SQL_TABLE} (business_key text NOT NULL, amount numeric NOT NULL)`)
}, 30_000)

afterAll(async () => {
  // drop enqueued action jobs so later suites aren't fed stale payloads
  await getQueue('machine-actions').obliterate({ force: true }).catch(() => {})
  await platformSql.unsafe(`DROP TABLE IF EXISTS ${SQL_TABLE}`)
  await app.close()
  closeMachineActions()
  await closeQueues()
  await closeAllPools()
  await closeDb()
  await new Promise<void>((r) => hookServer.close(() => r()))
})

// ---- definitions & validation (task 1) ------------------------------------------

describe('definition CRUD + validation', () => {
  it('creates a machine, lists it, serializes the ingress URL', async () => {
    const machine = await createMachine()
    expect(machine.status).toBe('active')
    expect(machine.webhookUrl).toContain('/api/v1/hooks/state-machines/smt_')
    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/state-machines' }))
    expect(list.json().items.some((m: any) => m.id === machine.id)).toBe(true)
  })

  it('validate: ok for the order fixture', async () => {
    const machine = await createMachine()
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/state-machines/${machine.id}/validate` }))
    expect(res.json()).toEqual({ ok: true, errors: [] })
  })

  it('validate catches: no initial, unreachable state, transition to missing state, final outgoing', async () => {
    const machine = await createMachine({
      definition: {
        states: [
          { id: 'a', kind: 'normal' },
          { id: 'island', kind: 'normal' },
          { id: 'done', kind: 'final' },
        ],
        transitions: [
          { id: 't1', from: 'a', to: 'ghost', event: 'go' },
          { id: 't2', from: 'done', to: 'a', event: 'undo' },
        ],
      },
    })
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/state-machines/${machine.id}/validate` }))
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.errors).toContain('no initial state')
    expect(body.errors).toContain('transition "t1" references missing state: ghost')
    expect(body.errors).toContain('final state "done" has outgoing transitions')
  })

  it('validate catches unreachable states and missing action refs', async () => {
    const machine = await createMachine({
      definition: {
        states: [
          { id: 'start', kind: 'initial' },
          { id: 'island', kind: 'normal' },
        ],
        transitions: [
          {
            id: 't1',
            from: 'start',
            to: 'start',
            event: 'loop',
            actions: [{ type: 'workflow', workflowId: '00000000-0000-7000-8000-000000000000' }],
          },
        ],
      },
    })
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/state-machines/${machine.id}/validate` }))
    const body = res.json()
    expect(body.ok).toBe(false)
    expect(body.errors).toContain('unreachable state: island')
    expect(body.errors.some((e: string) => e.includes('missing workflow'))).toBe(true)
  })

  it('paused machines reject events with 409', async () => {
    const machine = await createMachine()
    const instance = await createInstance(machine.id, 'ord-paused')
    const patch = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/state-machines/${machine.id}`, payload: { status: 'paused' } }),
    )
    expect(patch.statusCode).toBe(200)
    const res = await postEvent(instance.id, 'payment.confirmed', { amount: 500 })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('machine_paused')
  })
})

// ---- instances & event delivery (task 2) ------------------------------------------

describe('instances & event delivery', () => {
  it('order fixture walks created→paid→shipped→delivered; history complete with evaluated conditions', async () => {
    const machine = await createMachine()
    const instance = await createInstance(machine.id, 'ord-1', { customer: 'acme' })
    expect(instance.currentState).toBe('created')

    const paid = await postEvent(instance.id, 'payment.confirmed', { amount: 250 })
    expect(paid.statusCode, paid.body).toBe(200)
    expect(paid.json()).toMatchObject({ transitioned: true, from: 'created', to: 'paid' })

    expect((await postEvent(instance.id, 'order.shipped')).json().to).toBe('shipped')
    expect((await postEvent(instance.id, 'order.delivered')).json().to).toBe('delivered')

    const final = await getInstance(instance.id)
    expect(final.currentState).toBe('delivered')
    expect(final.status).toBe('completed')
    // context merged from payloads
    expect(final.context).toMatchObject({ customer: 'acme', amount: 250 })

    // history: created + 3 transitions, in order, with evaluated conditions on t-pay
    expect(final.history.map((h: any) => h.kind)).toEqual(['created', 'transitioned', 'transitioned', 'transitioned'])
    const payEntry = final.history[1]
    expect(payEntry).toMatchObject({ from: 'created', to: 'paid', event: 'payment.confirmed', transitionId: 't-pay' })
    expect(payEntry.conditionsEvaluated).toEqual([
      {
        transitionId: 't-pay',
        logic: 'AND',
        matched: true,
        results: [{ field: 'amount', operator: '>', value: 100, actual: 250, passed: true }],
      },
    ])

    // final-state instance rejects further events (§17.2)
    const rejected = await postEvent(instance.id, 'payment.confirmed', { amount: 999 })
    expect(rejected.statusCode).toBe(409)
    expect(rejected.json().error.code).toBe('instance_completed')
  })

  it('duplicate businessKey → 409', async () => {
    const machine = await createMachine()
    await createInstance(machine.id, 'ord-dup')
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/state-machines/${machine.id}/instances`, payload: { businessKey: 'ord-dup' } }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('business_key_exists')
  })

  it('condition amount > 100 with payload 50 → transition not taken, ignored history entry', async () => {
    const machine = await createMachine()
    const instance = await createInstance(machine.id, 'ord-2')
    const res = await postEvent(instance.id, 'payment.confirmed', { amount: 50 })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().transitioned).toBe(false)

    const inst = await getInstance(instance.id)
    expect(inst.currentState).toBe('created')
    const ignored = inst.history.find((h: any) => h.kind === 'ignored')
    expect(ignored.conditionsEvaluated[0].matched).toBe(false)
    expect(ignored.conditionsEvaluated[0].results[0]).toMatchObject({ field: 'amount', actual: 50, passed: false })
  })

  it('OR logic: one passing condition is enough; condition falls back to context fields', async () => {
    const machine = await createMachine({
      definition: {
        states: [
          { id: 's0', kind: 'initial' },
          { id: 's1', kind: 'normal' },
        ],
        transitions: [
          {
            id: 't-or',
            from: 's0',
            to: 's1',
            event: 'go',
            conditionLogic: 'OR',
            conditions: [
              { field: 'amount', operator: '>=', value: 100 },
              { field: 'tier', operator: '==', value: 'vip' }, // resolves from instance context
            ],
          },
        ],
      },
    })
    const instance = await createInstance(machine.id, 'or-1', { tier: 'vip' })
    const res = await postEvent(instance.id, 'go', { amount: 1 })
    expect(res.json()).toMatchObject({ transitioned: true, to: 's1' })
    const inst = await getInstance(instance.id)
    const entry = inst.history.find((h: any) => h.kind === 'transitioned')
    expect(entry.conditionsEvaluated[0].results).toEqual([
      { field: 'amount', operator: '>=', value: 100, actual: 1, passed: false },
      { field: 'tier', operator: '==', value: 'vip', actual: 'vip', passed: true },
    ])
  })

  it('20 concurrent payment.confirmed posts → exactly one transition (row-lock)', async () => {
    const machine = await createMachine()
    const instance = await createInstance(machine.id, 'ord-race')
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => postEvent(instance.id, 'payment.confirmed', { amount: 500 })),
    )
    const outcomes = responses.map((r) => r.json().transitioned)
    expect(outcomes.filter((t) => t === true)).toHaveLength(1)
    expect(outcomes.filter((t) => t === false)).toHaveLength(19)

    const inst = await getInstance(instance.id)
    expect(inst.currentState).toBe('paid')
    const transitions = await db
      .select()
      .from(machineHistory)
      .where(and(eq(machineHistory.instanceId, instance.id), eq(machineHistory.kind, 'transitioned')))
    expect(transitions).toHaveLength(1)
  }, 20_000)

  it('filters instances by state and status', async () => {
    const machine = await createMachine()
    const a = await createInstance(machine.id, 'f-1')
    await createInstance(machine.id, 'f-2')
    await postEvent(a.id, 'payment.confirmed', { amount: 500 })
    const byState = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/state-machines/${machine.id}/instances?state=paid` }),
    )
    expect(byState.json().items.map((i: any) => i.businessKey)).toEqual(['f-1'])
    const running = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/state-machines/${machine.id}/instances?status=running` }),
    )
    expect(running.json().items).toHaveLength(2)
  })
})

// ---- queued actions (task 2: at-least-once + idempotency) --------------------------

describe('action execution', () => {
  it('initial entryActions + transition actions deliver via the executor', async () => {
    const machine = await createMachine()
    const instance = await createInstance(machine.id, 'act-1')
    await postEvent(instance.id, 'payment.confirmed', { amount: 300 })
    await processPendingActions(instance.id)

    const entry = hookCalls.find((c) => c.url === '/entry' && c.body.includes('act-1'))
    expect(entry, 'initial entryAction webhook').toBeTruthy()
    const paidCall = hookCalls.find((c) => c.url === '/paid' && c.body === '{"amount":300}')
    expect(paidCall, 'transition action webhook with rendered payload').toBeTruthy()

    const inst = await getInstance(instance.id)
    const payEntry = inst.history.find((h: any) => h.transitionId === 't-pay')
    expect(payEntry.actionsRun[0].result).toMatchObject({ delivered: true, attempts: 1 })
  })

  it('failed action retries (at-least-once); idempotency key prevents double side-effect', async () => {
    const machine = await createMachine({
      definition: {
        states: [
          { id: 's0', kind: 'initial' },
          { id: 's1', kind: 'normal' },
        ],
        transitions: [
          {
            id: 't1',
            from: 's0',
            to: 's1',
            event: 'go',
            actions: [{ type: 'webhook', method: 'POST', url: hookUrl('/fail-once'), body: '{"n":1}' }],
          },
        ],
      },
    })
    const instance = await createInstance(machine.id, 'retry-1')
    await postEvent(instance.id, 'go')
    const inst = await getInstance(instance.id)
    const historyId = inst.history.find((h: any) => h.kind === 'transitioned').id

    failOnceRemaining = 1
    const before = hookCalls.filter((c) => c.url === '/fail-once').length

    // attempt 1: target 500s → executor throws (queue would retry)
    await expect(processMachineAction(actionJob(historyId, 0))).rejects.toThrow(/HTTP 500/)
    // attempt 2 (the retry): delivers and records the result
    await processMachineAction(actionJob(historyId, 0))
    expect(hookCalls.filter((c) => c.url === '/fail-once').length).toBe(before + 1)

    // redelivery after success (crash-after-commit replay): skipped, no second side effect
    const res = await processMachineAction(actionJob(historyId, 0))
    expect(res).toEqual({ skipped: 'already_delivered' })
    expect(hookCalls.filter((c) => c.url === '/fail-once').length).toBe(before + 1)

    const after = await getInstance(instance.id)
    const entry = after.history.find((h: any) => h.id === historyId)
    expect(entry.actionsRun[0].result).toMatchObject({ delivered: true, attempts: 2 })
  })

  it('sql action binds :params from payload/context', async () => {
    const machine = await createMachine({
      definition: {
        states: [
          { id: 's0', kind: 'initial' },
          { id: 's1', kind: 'normal' },
        ],
        transitions: [
          {
            id: 't1',
            from: 's0',
            to: 's1',
            event: 'go',
            actions: [
              {
                type: 'sql',
                sourceId: pgSourceId,
                query: `INSERT INTO ${SQL_TABLE} (business_key, amount) VALUES (:orderKey, :amount)`,
              },
            ],
          },
        ],
      },
    })
    const instance = await createInstance(machine.id, 'sql-1', { orderKey: 'sql-1' })
    await postEvent(instance.id, 'go', { amount: 42 })
    await processPendingActions(instance.id)

    const rows = await platformSql.unsafe(`SELECT business_key, amount::int AS amount FROM ${SQL_TABLE}`)
    expect(rows).toEqual([{ business_key: 'sql-1', amount: 42 }])
  })

  it('workflow action enqueues a plan-06 run with the event as ctx', async () => {
    // minimal workflow: never-firing schedule, no source, webhook action to the mock
    const wf = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: {
          name: `sm-wf-${run}`,
          trigger: { type: 'schedule', cron: '0 0 1 1 *', timezone: 'UTC' },
          source: { type: 'none' },
          transform: null,
          action: { type: 'webhook', url: hookUrl('/wf'), method: 'POST', bodyTemplate: 'x' },
        },
      }),
    )
    expect(wf.statusCode, wf.body).toBe(201)
    const workflowId = wf.json().id

    const machine = await createMachine({
      definition: {
        states: [
          { id: 's0', kind: 'initial' },
          { id: 's1', kind: 'normal' },
        ],
        transitions: [
          { id: 't1', from: 's0', to: 's1', event: 'go', actions: [{ type: 'workflow', workflowId }] },
        ],
      },
    })
    const instance = await createInstance(machine.id, 'wf-1')
    await postEvent(instance.id, 'go', { amount: 7 })
    await processPendingActions(instance.id)

    const runs = await db.select().from(workflowRuns).where(eq(workflowRuns.workflowId, workflowId))
    expect(runs).toHaveLength(1)
    expect(runs[0]!.status).toBe('queued')
    // drop the enqueued run so the workflow worker of other suites never picks it up
    await getQueue('workflow-runs').obliterate({ force: true }).catch(() => {})
  })
})

// ---- webhook ingress (§17.2) --------------------------------------------------------

describe('external event ingress', () => {
  it('bad token → 404', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/hooks/state-machines/smt_bogus',
      payload: { businessKey: 'x', event: 'go' },
    })
    expect(res.statusCode).toBe(404)
  })

  it('delivers events by businessKey; unknown key → 404 when auto-create off', async () => {
    const machine = await createMachine()
    const token = machine.webhookUrl.split('/').pop()
    await createInstance(machine.id, 'hook-1')

    const miss = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/state-machines/${token}`,
      payload: { businessKey: 'nope', event: 'payment.confirmed', payload: { amount: 500 } },
    })
    expect(miss.statusCode).toBe(404)

    const hit = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/state-machines/${token}`,
      payload: { businessKey: 'hook-1', event: 'payment.confirmed', payload: { amount: 500 } },
    })
    expect(hit.statusCode, hit.body).toBe(200)
    expect(hit.json()).toMatchObject({ transitioned: true, to: 'paid', currentState: 'paid' })
  })

  it('auto-create on: unknown businessKey creates the instance at the initial state', async () => {
    const machine = await createMachine({ autoCreateInstances: true })
    const token = machine.webhookUrl.split('/').pop()
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/state-machines/${token}`,
      payload: { businessKey: 'auto-1', event: 'payment.confirmed', payload: { amount: 500 } },
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ transitioned: true, from: 'created', to: 'paid' })
  })
})

// ---- operator matrix (engine unit) ---------------------------------------------------

describe('condition operators', () => {
  it('contains works for strings and arrays; exists checks presence', () => {
    expect(evaluateCondition({ field: 'f', operator: 'contains', value: 'err' }, 'server error')).toBe(true)
    expect(evaluateCondition({ field: 'f', operator: 'contains', value: 'x' }, 'server error')).toBe(false)
    expect(evaluateCondition({ field: 'f', operator: 'contains', value: 2 }, [1, 2, 3])).toBe(true)
    expect(evaluateCondition({ field: 'f', operator: 'contains', value: 9 }, [1, 2, 3])).toBe(false)
    expect(evaluateCondition({ field: 'f', operator: 'exists' }, 0)).toBe(true)
    expect(evaluateCondition({ field: 'f', operator: 'exists' }, undefined)).toBe(false)
  })

  it('numeric comparisons coerce number-ish strings; == is numeric-aware', () => {
    expect(evaluateCondition({ field: 'f', operator: '>', value: 100 }, '250')).toBe(true)
    expect(evaluateCondition({ field: 'f', operator: '<=', value: '50' }, 50)).toBe(true)
    expect(evaluateCondition({ field: 'f', operator: '==', value: '42' }, 42)).toBe(true)
    expect(evaluateCondition({ field: 'f', operator: '!=', value: 'a' }, 'b')).toBe(true)
    expect(evaluateCondition({ field: 'f', operator: '>', value: 10 }, 'not-a-number')).toBe(false)
  })
})
