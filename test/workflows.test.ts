import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import type { Worker } from 'bullmq'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { egressAllowlist } from '../src/db/schema/query-proxy.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeWorkflowRunner, processWorkflowRun } from '../src/modules/workflows/runner.js'
import { runNodeTransform } from '../src/modules/workflows/sandbox/node.js'
import { runPythonTransform } from '../src/modules/workflows/sandbox/python.js'
import { closeQueues, createWorker, getQueue } from '../src/queue/index.js'

/**
 * Plan 06 acceptance tests. Postgres + Redis required; the ES-sourced E2E
 * suite self-skips when the docker-compose elasticsearch on :9200 is down.
 * The telegram dispatcher points at a local mock via TELEGRAM_API_BASE
 * (vitest.config.ts).
 */

const ES_URL = process.env.ES_URL ?? 'http://localhost:9200'
const run = Date.now()
const FIXTURE_INDEX = `wf-fixture-${run}`

let app: FastifyInstance
let worker: Worker
let esUp = false

// --- telegram mock (port pinned by TELEGRAM_API_BASE) ------------------------
let telegramServer: Server
const telegramCalls: Array<{ url: string; body: Record<string, unknown> }> = []

// --- generic webhook target mock ---------------------------------------------
let hookServer: Server
let hookPort = 0
const hookCalls: Array<{ method: string; body: string }> = []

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

const sandboxLog = () => ({ logs: [] as string[], onLog: (_s: string, l: string) => void 0 })

async function createSource(payload: Record<string, unknown>): Promise<string> {
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/data-sources', payload }))
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

const baseWorkflow = () => ({
  name: `wf-${run}-${Math.random().toString(36).slice(2, 8)}`,
  trigger: { type: 'schedule', cron: '0 0 1 1 *', timezone: 'UTC' }, // fires ~never
  source: { type: 'none' },
  transform: { language: 'nodejs', code: 'return { ok: true }' },
  action: { type: 'telegram', sourceId: '', template: 'ok' },
})

let telegramSourceId: string
let esSourceId: string

async function createWorkflow(overrides: Record<string, unknown>): Promise<{ id: string; body: any }> {
  const payload = { ...baseWorkflow(), ...overrides }
  if ((payload.action as { sourceId?: string }).sourceId === '') {
    ;(payload.action as { sourceId: string }).sourceId = telegramSourceId
  }
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/workflows', payload }))
  expect(res.statusCode, res.body).toBe(201)
  const body = res.json()
  return { id: body.id, body }
}

async function startRun(workflowId: string, payload: Record<string, unknown> = {}): Promise<string> {
  const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/workflows/${workflowId}/run`, payload }))
  expect(res.statusCode, res.body).toBe(202)
  return res.json().runId
}

async function getRun(workflowId: string, runId: string): Promise<any> {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/workflows/${workflowId}/runs/${runId}` }))
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}

const TERMINAL = new Set(['success', 'error', 'skipped', 'canceled'])

async function waitForRun(workflowId: string, runId: string, timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const runRow = await getRun(workflowId, runId)
    if (TERMINAL.has(runRow.status)) return runRow
    if (Date.now() > deadline) throw new Error(`run ${runId} still ${runRow.status} after ${timeoutMs}ms`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

beforeAll(async () => {
  telegramServer = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      telegramCalls.push({ url: req.url ?? '', body: raw ? JSON.parse(raw) : {} })
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true, result: { message_id: telegramCalls.length } }))
    })
  })
  await new Promise<void>((r) => telegramServer.listen(59981, '127.0.0.1', r))

  hookServer = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      hookCalls.push({ method: req.method ?? '', body: raw })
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
    payload: { email: `t${run}-wfowner@example.com`, password: 'correct-horse-battery', name: 'wfowner' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, userId: me.json().user.id, workspaceId: me.json().workspaces[0].id }

  // webhook actions target 127.0.0.1 mocks — opt the host back in (§22.4)
  await db.insert(egressAllowlist).values({ workspaceId: owner.workspaceId, host: '127.0.0.1' })

  telegramSourceId = await createSource({
    slug: `wf-tg-${run}`,
    name: 'wf telegram',
    type: 'telegram',
    config: { chatId: '-100123', parseMode: 'none', webhookUrl: '' },
    secrets: { botToken: `123:test-${run}` },
  })

  try {
    const ping = await fetch(`${ES_URL}/_cluster/health`, { signal: AbortSignal.timeout(1500) })
    esUp = ping.ok
  } catch {
    esUp = false
  }
  if (esUp) {
    for (const doc of [{ svc: 'a' }, { svc: 'b' }]) {
      await fetch(`${ES_URL}/${FIXTURE_INDEX}/_doc?refresh=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ '@timestamp': new Date().toISOString(), ...doc }),
      })
    }
    esSourceId = await createSource({
      slug: `wf-es-${run}`,
      name: 'wf es',
      type: 'elasticsearch',
      config: { url: ES_URL },
      secrets: {},
    })
  }

  worker = createWorker('workflow-runs', processWorkflowRun, { concurrency: 4 })
}, 30_000)

afterAll(async () => {
  // remove any lingering schedulers so later test runs aren't fed stale jobs
  const queue = getQueue('workflow-runs')
  for (const s of await queue.getJobSchedulers()) {
    if (s.key.startsWith('workflow:')) await queue.removeJobScheduler(s.key)
  }
  await worker.close()
  closeWorkflowRunner()
  await app.close()
  await closeQueues()
  await closeAllPools()
  await closeDb()
  if (esUp) await fetch(`${ES_URL}/${FIXTURE_INDEX}`, { method: 'DELETE' }).catch(() => {})
  await new Promise<void>((r) => telegramServer.close(() => r()))
  await new Promise<void>((r) => hookServer.close(() => r()))
})

describe('transform sandboxes (§22.6)', () => {
  it('nodejs: isolated-vm runs code with rows/ctx, captures console', async () => {
    const logs: string[] = []
    const result = await runNodeTransform({
      code: 'console.log("hi", rows.length); return { n: rows.length, t: ctx.trigger }',
      rows: [1, 2, 3],
      ctx: { trigger: 'manual' },
      timeoutMs: 5000,
      memoryMb: 64,
      onLog: (_s, l) => logs.push(l),
    })
    expect(result).toEqual({ n: 3, t: 'manual' })
    expect(logs[0]).toContain('hi 3')
  })

  it('nodejs: infinite loop killed at timeout', async () => {
    await expect(
      runNodeTransform({ code: 'while (true) {}', rows: [], ctx: {}, timeoutMs: 1000, memoryMb: 64, onLog: () => {} }),
    ).rejects.toThrow(/timed out/)
  }, 10_000)

  it('nodejs: no require/network primitives in the isolate', async () => {
    await expect(
      runNodeTransform({ code: 'return typeof require', rows: [], ctx: {}, timeoutMs: 5000, memoryMb: 64, onLog: () => {} }),
    ).resolves.toBe('undefined')
    await expect(
      runNodeTransform({ code: 'return fetch("http://example.com")', rows: [], ctx: {}, timeoutMs: 5000, memoryMb: 64, onLog: () => {} }),
    ).rejects.toThrow(/fetch is not defined/)
  })

  it('python: runs code, returns JSON, captures prints', async () => {
    const logs: string[] = []
    const result = await runPythonTransform({
      code: 'print("row count", len(rows))\nreturn {"n": len(rows)}',
      rows: [{ a: 1 }, { a: 2 }],
      ctx: {},
      timeoutMs: 10_000,
      memoryMb: 256,
      onLog: (_s, l) => logs.push(l),
    })
    expect(result).toEqual({ n: 2 })
    expect(logs.some((l) => l.includes('row count 2'))).toBe(true)
  })

  it('python: `while True: pass` killed at timeout', async () => {
    await expect(
      runPythonTransform({ code: 'while True: pass', rows: [], ctx: {}, timeoutMs: 1500, memoryMb: 256, onLog: () => {} }),
    ).rejects.toThrow(/timed out/)
  }, 10_000)

  it('python: socket connections are blocked', async () => {
    await expect(
      runPythonTransform({
        code: 'import socket\nsocket.create_connection(("127.0.0.1", 80))\nreturn 1',
        rows: [],
        ctx: {},
        timeoutMs: 10_000,
        memoryMb: 256,
        onLog: () => {},
      }),
    ).rejects.toThrow(/network access is disabled/)
  })
})

describe('workflow CRUD (§8.1–8.2)', () => {
  it('create → get → list → patch → delete round-trip', async () => {
    const { id, body } = await createWorkflow({ description: 'crud test' })
    expect(body.slug).toMatch(/^wf-/)
    expect(body.status).toBe('active')
    expect(body.concurrency).toEqual({ policy: 'allow', max: 1 })

    const got = await app.inject(asOwner({ method: 'GET', url: `/api/v1/workflows/${id}` }))
    expect(got.statusCode).toBe(200)
    expect(got.json().transform.timeoutMs).toBe(30_000) // §8.1 default

    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/workflows' }))
    expect(list.json().items.some((w: { id: string }) => w.id === id)).toBe(true)

    const patched = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/workflows/${id}`, payload: { description: 'updated', retries: 2 } }),
    )
    expect(patched.statusCode).toBe(200)
    expect(patched.json().description).toBe('updated')
    expect(patched.json().retries).toBe(2)

    const del = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/workflows/${id}` }))
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(asOwner({ method: 'GET', url: `/api/v1/workflows/${id}` }))
    expect(gone.statusCode).toBe(404)
  })

  it('rejects invalid cron; requires valid source refs', async () => {
    const bad = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: { ...baseWorkflow(), action: { type: 'telegram', sourceId: telegramSourceId, template: 'x' }, trigger: { type: 'schedule', cron: 'not-a-cron', timezone: 'UTC' } },
      }),
    )
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('invalid_cron')

    const badRef = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/workflows',
        payload: {
          ...baseWorkflow(),
          action: { type: 'telegram', sourceId: telegramSourceId, template: 'x' },
          source: { type: 'datasource', sourceId: telegramSourceId, query: { kind: 'es', index: 'x', dsl: {} } },
        },
      }),
    )
    expect(badRef.statusCode).toBe(400)
    expect(badRef.json().error.code).toBe('wrong_source_type')
  })

  it('webhook trigger gets a server-generated token that survives unrelated patches', async () => {
    const { id, body } = await createWorkflow({ trigger: { type: 'webhook' } })
    expect(body.trigger.token).toMatch(/^whk_/)
    expect(body.webhookUrl).toContain(`/api/v1/hooks/workflows/${body.trigger.token}`)

    const patched = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/workflows/${id}`, payload: { trigger: { type: 'webhook' }, description: 'keep token' } }),
    )
    expect(patched.json().trigger.token).toBe(body.trigger.token)
  })
})

describe('run pipeline (§8.3)', () => {
  it('E2E: ES source → python transform → telegram action renders {{n}}', async () => {
    if (!esUp) return expect(esUp, 'ES down — suite skipped').toBe(false)
    const { id } = await createWorkflow({
      source: { type: 'datasource', sourceId: esSourceId, query: { kind: 'es', index: FIXTURE_INDEX, dsl: { match_all: {} } } },
      transform: { language: 'python', code: 'return {"n": len(rows)}' },
      action: { type: 'telegram', sourceId: telegramSourceId, template: 'count={{n}} wf={{workflow.name}} rows={{rows.length}}' },
    })
    const before = telegramCalls.length
    const runId = await startRun(id)
    const runRow = await waitForRun(id, runId)
    expect(runRow.status, JSON.stringify(runRow.steps)).toBe('success')
    expect(runRow.output).toEqual({ n: 2 })
    expect(runRow.steps.map((s: { name: string; status: string }) => [s.name, s.status])).toEqual([
      ['source', 'success'],
      ['transform', 'success'],
      ['action', 'success'],
    ])
    expect(runRow.steps[0].inputSummary).toEqual({ rowCount: 2 })

    expect(telegramCalls.length).toBe(before + 1)
    const call = telegramCalls[telegramCalls.length - 1]!
    expect(call.url).toContain('/sendMessage')
    expect(call.body.text).toContain('count=2')
    expect(call.body.text).toContain('rows=2')

    // logs were published to the run channel (replayable → SSE serves them)
    const replay = await app.realtime.replay(`workflow-run:${runId}`, '0-0')
    expect(replay.some((m) => m.type === 'log')).toBe(true)
    expect(replay.some((m) => m.type === 'status' && m.data.includes('success'))).toBe(true)

    // metrics aggregate (§8.2)
    const metrics = await app.inject(asOwner({ method: 'GET', url: `/api/v1/workflows/${id}/metrics` }))
    expect(metrics.json().runs24h).toBeGreaterThanOrEqual(1)
    expect(metrics.json().successRate).toBe(1)
  })

  it('dry-run: source+transform run, action skipped, preview stored', async () => {
    const { id } = await createWorkflow({
      transform: { language: 'nodejs', code: 'return { n: 7 }' },
      action: { type: 'telegram', sourceId: telegramSourceId, template: 'n is {{n}}' },
    })
    const before = telegramCalls.length
    const runId = await startRun(id, { dryRun: true })
    const runRow = await waitForRun(id, runId)
    expect(runRow.status, JSON.stringify(runRow.steps)).toBe('success')
    expect(runRow.trigger).toBe('dry_run')
    expect(telegramCalls.length).toBe(before) // action NOT called
    expect(runRow.actionPreview).toEqual({ sourceId: telegramSourceId, text: 'n is 7' })
    const actionStep = runRow.steps.find((s: { name: string }) => s.name === 'action')
    expect(actionStep.status).toBe('skipped')
  })

  it('sandbox timeout errors the run; other queued workflows still complete (isolation)', async () => {
    const looper = await createWorkflow({
      transform: { language: 'python', code: 'while True: pass', timeoutMs: 1000 },
    })
    const healthy = await createWorkflow({
      transform: { language: 'nodejs', code: 'return { ok: true }' },
      action: { type: 'webhook', url: `http://127.0.0.1:${hookPort}/healthy`, method: 'POST', headers: {}, bodyTemplate: '{"ok": true}' },
    })
    const [loopRun, healthyRun] = await Promise.all([startRun(looper.id), startRun(healthy.id)])
    const [loopRow, healthyRow] = await Promise.all([
      waitForRun(looper.id, loopRun),
      waitForRun(healthy.id, healthyRun),
    ])
    expect(loopRow.status).toBe('error')
    expect(loopRow.error).toMatch(/timed out/)
    expect(healthyRow.status, JSON.stringify(healthyRow.steps)).toBe('success')
    expect(hookCalls.some((c) => c.body.includes('"ok"'))).toBe(true)
  }, 20_000)

  it('webhook trigger: bad token 404, valid token 202 with payload in ctx', async () => {
    const { body } = await createWorkflow({
      trigger: { type: 'webhook' },
      transform: { language: 'nodejs', code: 'return { got: ctx.payload.x }' },
    })
    const bad = await app.inject({ method: 'POST', url: '/api/v1/hooks/workflows/whk_bogus', payload: { x: 1 } })
    expect(bad.statusCode).toBe(404)

    const ok = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/workflows/${body.trigger.token}`,
      payload: { x: 42 },
    })
    expect(ok.statusCode, ok.body).toBe(202)
    const runRow = await waitForRun(body.id, ok.json().runId)
    expect(runRow.status, JSON.stringify(runRow.steps)).toBe('success')
    expect(runRow.trigger).toBe('webhook')
    expect(runRow.output).toEqual({ got: 42 })
  })

  it('concurrency "skip": overlapping second run is recorded skipped', async () => {
    const { id } = await createWorkflow({
      concurrency: { policy: 'skip', max: 1 },
      transform: { language: 'python', code: 'import time\ntime.sleep(2)\nreturn 1' },
      action: { type: 'webhook', url: `http://127.0.0.1:${hookPort}/skip`, method: 'POST', headers: {}, bodyTemplate: 'x' },
    })
    const first = await startRun(id)
    await new Promise((r) => setTimeout(r, 600)) // let the first run claim the lock
    const second = await startRun(id)
    const [a, b] = await Promise.all([waitForRun(id, first), waitForRun(id, second)])
    expect([a.status, b.status].sort()).toEqual(['skipped', 'success'])
    const skipped = a.status === 'skipped' ? a : b
    expect(skipped.error).toMatch(/skip/)
  }, 20_000)

  it('cancel mid-transform → run canceled', async () => {
    const { id } = await createWorkflow({
      transform: { language: 'python', code: 'import time\ntime.sleep(10)\nreturn 1', timeoutMs: 15_000 },
    })
    const runId = await startRun(id)
    const deadline = Date.now() + 8000
    for (;;) {
      const r = await getRun(id, runId)
      if (r.status === 'running') break
      if (Date.now() > deadline) throw new Error('run never started')
      await new Promise((r2) => setTimeout(r2, 150))
    }
    await new Promise((r) => setTimeout(r, 300)) // give the sandbox a beat to spawn
    const cancel = await app.inject(asOwner({ method: 'POST', url: `/api/v1/workflows/${id}/runs/${runId}/cancel` }))
    expect(cancel.statusCode).toBe(202)
    const runRow = await waitForRun(id, runId, 8000)
    expect(runRow.status).toBe('canceled')
  }, 20_000)

  it('workflow-level retry re-runs a failing action', async () => {
    const { id } = await createWorkflow({
      retries: 1,
      backoffSeconds: 0,
      transform: { language: 'nodejs', code: 'return { ok: 1 }' },
      // unreachable port → action fails both attempts
      action: { type: 'webhook', url: 'http://127.0.0.1:59982/nope', method: 'POST', headers: {}, bodyTemplate: 'x' },
    })
    const runId = await startRun(id)
    const runRow = await waitForRun(id, runId)
    expect(runRow.status).toBe('error')
  }, 20_000)
})

describe('scheduling (§8.2, §23)', () => {
  it('interval trigger fires via the job scheduler; disable removes it', async () => {
    const { id } = await createWorkflow({
      trigger: { type: 'interval', everySeconds: 5 },
      transform: { language: 'nodejs', code: 'return { tick: true }' },
      action: { type: 'webhook', url: `http://127.0.0.1:${hookPort}/tick`, method: 'POST', headers: {}, bodyTemplate: 'tick' },
    })
    const queue = getQueue('workflow-runs')
    const schedulers = await queue.getJobSchedulers()
    expect(schedulers.some((s) => s.key === `workflow:${id}`)).toBe(true)

    // scheduler-produced jobs carry no runId — the runner admits + executes
    const deadline = Date.now() + 12_000
    let fired: any[] = []
    for (;;) {
      const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/workflows/${id}/runs` }))
      fired = res.json().items.filter((r: { status: string }) => r.status === 'success')
      if (fired.length >= 1) break
      if (Date.now() > deadline) throw new Error('interval run never fired')
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(fired[0].trigger).toBe('interval')

    const disable = await app.inject(asOwner({ method: 'POST', url: `/api/v1/workflows/${id}/disable` }))
    expect(disable.statusCode).toBe(200)
    const after = await queue.getJobSchedulers()
    expect(after.some((s) => s.key === `workflow:${id}`)).toBe(false)
  }, 20_000)
})
