import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { supportCases } from '../src/db/schema/support.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeSupportSweepRedis, sweepSlaBreaches } from '../src/modules/support/scheduling.js'
import { runSupportOp } from '../src/modules/support/workflow-actions.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_10 Phase 5 — workflow automation over support: the `support` trigger
 * fan-out (with priority filter), the case-page manual run, the timeline link
 * both read back through `GET /support/cases/:id/workflow-runs`, the support
 * action ops at the service level, and the SLA breach sweep's stamp-once
 * semantics. The worker is not running here, so enqueued runs stay `queued` —
 * what is under test is admission + linking, not DAG execution.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  workspaceId: string
}

let owner: Actor

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `sw${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id }
}

async function createCase(payload: Record<string, unknown>): Promise<{ id: string; key: string }> {
  const res = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/support/cases', payload: { title: 'case', ...payload } }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return { id: res.json().id, key: res.json().key }
}

async function timelineTypes(caseId: string): Promise<string[]> {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${caseId}/timeline` }))
  expect(res.statusCode).toBe(200)
  return res.json().items.map((e: { type: string }) => e.type)
}

async function createSupportWorkflow(trigger: Record<string, unknown>): Promise<string> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/workflows',
      payload: {
        name: `sw-${run}-${Math.random().toString(36).slice(2, 8)}`,
        trigger,
        source: { type: 'none' },
        tasks: [
          { id: 'noop', name: 'noop', needs: [], run: { kind: 'script', language: 'nodejs', code: 'return 1' }, onFailure: 'fail' },
        ],
      },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
})

afterAll(async () => {
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('support trigger fan-out', () => {
  it('case.created fires a subscribed workflow and links the run on the timeline', async () => {
    const workflowId = await createSupportWorkflow({ type: 'support', event: 'case.created', priority: 'P1' })

    // filtered out: the trigger narrows to P1
    const miss = await createCase({ title: 'p3 noise', priority: 'P3' })
    expect(await timelineTypes(miss.id)).not.toContain('workflow.started')

    // matched: the run is admitted and stamped on the timeline
    const hit = await createCase({ title: 'p1 outage', priority: 'P1' })
    expect(await timelineTypes(hit.id)).toContain('workflow.started')

    const runs = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${hit.id}/workflow-runs` }))
    expect(runs.statusCode).toBe(200)
    const items = runs.json().items
    expect(items).toHaveLength(1)
    expect(items[0].workflowId).toBe(workflowId)
    expect(items[0].event).toBe('case.created')
    expect(items[0].run).not.toBeNull()
    expect(['queued', 'running']).toContain(items[0].run.status)
    expect(items[0].run.trigger).toBe('support')
  })

  it('case.updated fires with the change list in the payload path', async () => {
    await createSupportWorkflow({ type: 'support', event: 'case.updated' })
    const c = await createCase({ title: 'to update', priority: 'P2' })
    const res = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/support/cases/${c.id}`, payload: { status: 'investigating' } }),
    )
    expect(res.statusCode).toBe(200)
    expect(await timelineTypes(c.id)).toContain('workflow.started')
  })
})

describe('manual run from the case page', () => {
  it('POST /support/cases/:id/run-workflow enqueues and records the link', async () => {
    const workflowId = await createSupportWorkflow({ type: 'support', event: 'sla.breached' })
    const c = await createCase({ title: 'manual run target' })
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/support/cases/${c.id}/run-workflow`, payload: { workflowId } }),
    )
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().runId).toBeTruthy()
    expect(await timelineTypes(c.id)).toContain('workflow.started')
  })

  it('rejects a workflow from outside the workspace shape or an unknown id', async () => {
    const c = await createCase({ title: 'bad workflow ref' })
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/support/cases/${c.id}/run-workflow`,
        payload: { workflowId: '00000000-0000-0000-0000-000000000000' },
      }),
    )
    expect(res.statusCode).toBe(404)
  })
})

describe('support action executor', () => {
  it('add_note + set_status write through with the automation actor, by SUP-n key too', async () => {
    const c = await createCase({ title: 'acted on', priority: 'P2' })

    const note = await runSupportOp(
      owner.workspaceId,
      { op: 'add_note', caseId: c.key, text: 'triage note from a workflow' },
      'wf-test',
    )
    expect(note.messageId).toBeTruthy()

    const status = await runSupportOp(
      owner.workspaceId,
      { op: 'set_status', caseId: c.id, status: 'investigating' },
      'wf-test',
    )
    expect(status.status).toBe('investigating')

    const got = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${c.id}` }))
    expect(got.json().status).toBe('investigating')
    const types = await timelineTypes(c.id)
    expect(types).toContain('message.added')
    expect(types).toContain('case.status_changed')
  })

  it('reply without a channel conversation is a clean error, not a half-written message', async () => {
    const c = await createCase({ title: 'no conversation' })
    await expect(
      runSupportOp(owner.workspaceId, { op: 'reply', caseId: c.id, text: 'hello?' }, 'wf-test'),
    ).rejects.toThrow(/no channel conversation/)
  })
})

describe('SLA breach sweep', () => {
  it('stamps each breached clock once and records sla.breached exactly once', async () => {
    const c = await createCase({ title: 'breached', priority: 'P1' })
    // force a past first-response due time; resolution stays in the future
    await db
      .update(supportCases)
      .set({ firstResponseDueAt: new Date(Date.now() - 60_000).toISOString(), resolutionDueAt: new Date(Date.now() + 3_600_000).toISOString() })
      .where(eq(supportCases.id, c.id))

    await sweepSlaBreaches()
    const first = await timelineTypes(c.id)
    expect(first.filter((t) => t === 'sla.breached')).toHaveLength(1)

    // idempotent: a second sweep does not double-fire
    await sweepSlaBreaches()
    const second = await timelineTypes(c.id)
    expect(second.filter((t) => t === 'sla.breached')).toHaveLength(1)

    const got = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases/${c.id}` }))
    expect(got.json().sla.firstResponse).toBe('breached')
  })
})
