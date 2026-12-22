import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { infraCommands } from '../src/db/schema/infra.js'
import { sheddingState } from '../src/db/schema/shedding.js'
import { closeSheddingController, evaluateNodeById } from '../src/modules/shedding/controller.js'
import { buildPlan } from '../src/modules/shedding/service.js'
import type { PriorityRow } from '../src/modules/shedding/service.js'
import { closeRemediationEngine } from '../src/modules/remediation/engine.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_2 P5 acceptance. Postgres + Redis + Elasticsearch required — pressure is
 * driven by pushing real metric points through the agent ingest endpoint, so the
 * controller reads them the same way it does in production rather than through a
 * test-only injection seam.
 *
 * Criteria under test:
 *   - sustained pressure sheds low → medium in tier order, and restores in reverse
 *   - a service with a higher-tier dependant is never shed, whatever its own tier
 *   - hysteresis: nothing happens in the band between the two thresholds
 *   - the kill-switch and the dwell timer both stop the controller, and the first
 *     is recorded as a `skipped` event while the second stays quiet
 */

const run = Date.now()

let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let nodeId: string
let agentToken: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})
const asAgent = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { authorization: `Bearer ${agentToken}`, ...(opts.headers ?? {}) },
})

/** Push one memory reading and wait for it to be searchable (the ingest path refreshes). */
async function pushMemory(value: number): Promise<void> {
  const res = await app.inject(
    asAgent({ method: 'POST', url: '/api/v1/infra/agent/ingest', payload: { status: 'online', metrics: { memory: value } } }),
  )
  expect(res.statusCode, res.body).toBe(200)
}

/**
 * Fake agent: answers every queued command `ok`. The controller waits on the
 * command row, so the two only have to agree on the DB, not on timing.
 */
function startAgent() {
  let stopped = false
  const seen = new Set<string>()
  const loop = (async () => {
    while (!stopped) {
      const res = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
      for (const cmd of (res.json().commands ?? []) as Array<{ id: string; action: string }>) {
        if (seen.has(cmd.id)) continue
        seen.add(cmd.id)
        await app.inject(
          asAgent({
            method: 'POST',
            url: `/api/v1/infra/agent/commands/${cmd.id}/result`,
            payload: { status: 'ok', exitCode: 0, stdout: cmd.action, durationMs: 3 },
          }),
        )
      }
      await new Promise((r) => setTimeout(r, 30))
    }
  })()
  return async () => {
    stopped = true
    await loop
  }
}

async function putSettings(patch: Record<string, unknown>) {
  const res = await app.inject(
    asOwner({ method: 'PUT', url: `/api/v1/shedding/nodes/${nodeId}/settings`, payload: patch }),
  )
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}

async function addService(service: string, tier: string, dependsOn: string[] = []) {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/shedding/services',
      payload: { nodeId, service, tier, kind: 'systemd', dependsOn },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const evaluate = () => evaluateNodeById(owner.workspaceId, nodeId, { force: true })

/** Reset the controller's memory between cases — each one owns its own timeline. */
async function resetState() {
  await db
    .update(sheddingState)
    .set({ shed: [], pressureSince: null, recoveredSince: null, lastActionAt: null, lastValue: null })
    .where(eq(sheddingState.nodeId, nodeId))
}

const eventsFor = async () => {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/shedding/events?nodeId=${nodeId}&limit=50` }))
  expect(res.statusCode, res.body).toBe(200)
  return res.json().items as Array<{ action: string; service: string | null; reason: string; dryRun: boolean }>
}

const stackOf = async () => {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/shedding/nodes/${nodeId}/state` }))
  return (res.json().shed as Array<{ service: string }>).map((e) => e.service)
}

beforeAll(async () => {
  app = await buildApp()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `shed${run}@example.com`, password: 'correct-horse-battery', name: 'shedowner' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, userId: me.json().user.id, workspaceId: me.json().workspaces[0].id }

  const node = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `shed-node-${run}`, roleTags: ['web'] } }),
  )
  expect(node.statusCode, node.body).toBe(201)
  nodeId = node.json().id
  const enrolled = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: node.json().joinToken, agentVersion: '2.1.0' },
  })
  expect(enrolled.statusCode, enrolled.body).toBe(201)
  agentToken = enrolled.json().agentToken

  const policy = await app.inject(
    asOwner({
      method: 'PUT',
      url: `/api/v1/infra/nodes/${nodeId}/policy`,
      payload: {
        allowedActions: ['stop-service', 'start-service', 'service-status'],
        allowedServices: ['*'],
        requiresApproval: [],
      },
    }),
  )
  expect(policy.statusCode, policy.body).toBe(200)

  // batch → api → reporting, plus a cache the critical api depends on
  await addService('reporting', 'low')
  await addService('batch', 'low')
  await addService('cache', 'low')
  await addService('search', 'medium')
  await addService('api', 'critical', ['cache'])
}, 60_000)

afterAll(async () => {
  await app?.close()
  closeSheddingController()
  closeRemediationEngine()
  await closeQueues()
  await closeDb()
})

// ---- the plan (pure) --------------------------------------------------------------------

describe('shed plan', () => {
  const row = (service: string, tier: string, dependsOn: string[] = []): PriorityRow =>
    ({ service, tier, kind: 'systemd', dependsOn } as unknown as PriorityRow)

  it('orders by tier ascending, then by name', () => {
    const plan = buildPlan('n', [row('b', 'medium'), row('a', 'low'), row('c', 'low')], [])
    expect(plan.order.map((e) => e.service)).toEqual(['a', 'c', 'b'])
    expect(plan.nextShed?.service).toBe('a')
  })

  it('never sheds a service a higher tier depends on', () => {
    const plan = buildPlan('n', [row('cache', 'low'), row('api', 'critical', ['cache'])], [])
    const cache = plan.order.find((e) => e.service === 'cache')!
    expect(cache.blockedReason).toContain('api')
    expect(plan.nextShed).toBeNull()
  })

  it('unblocks a dependency once its dependant is already shed', () => {
    const rows = [row('cache', 'low'), row('web', 'medium', ['cache'])]
    expect(buildPlan('n', rows, []).order.find((e) => e.service === 'cache')!.blockedReason).not.toBeNull()
    const shed = [{ service: 'web', kind: 'systemd', tier: 'medium', at: '', commandId: null, dryRun: false }] as never
    expect(buildPlan('n', rows, shed).order.find((e) => e.service === 'cache')!.blockedReason).toBeNull()
  })

  it('restores in reverse shed order', () => {
    const shed = [
      { service: 'reporting', kind: 'systemd', tier: 'low', at: '', commandId: null, dryRun: false },
      { service: 'search', kind: 'systemd', tier: 'medium', at: '', commandId: null, dryRun: false },
    ] as never
    expect(buildPlan('n', [row('reporting', 'low'), row('search', 'medium')], shed).nextRestore?.service).toBe('search')
  })
})

// ---- controller -------------------------------------------------------------------------

describe('shedding controller', () => {
  it('sheds low then medium under sustained pressure and restores in reverse', async () => {
    await resetState()
    await putSettings({
      enabled: true,
      dryRun: false,
      metric: 'memory',
      shedThreshold: 90,
      restoreThreshold: 60,
      sustainSeconds: 0,
      settleSeconds: 0,
      minDwellSeconds: 0,
    })
    const stop = startAgent()

    await pushMemory(95)
    const first = await evaluate()
    const second = await evaluate()
    const third = await evaluate()

    expect([first.action, second.action, third.action]).toEqual(['shed', 'shed', 'shed'])
    // low tier first, alphabetically inside the tier; `cache` is skipped entirely
    // because the critical `api` depends on it
    expect(await stackOf()).toEqual(['batch', 'reporting', 'search'])

    // everything sheddable is gone: the controller says so once, not every tick
    const exhausted = await evaluate()
    expect(exhausted.action).toBe('skipped')
    expect(exhausted.reason).toContain('no_candidate')

    await pushMemory(20)
    const r1 = await evaluate()
    const r2 = await evaluate()
    expect([r1.action, r2.action]).toEqual(['restore', 'restore'])
    expect(await stackOf()).toEqual(['batch'])

    await stop()

    const issued = await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))
    const stops = issued.filter((c) => c.action === 'stop-service')
    const starts = issued.filter((c) => c.action === 'start-service')
    expect(stops).toHaveLength(3)
    expect(starts).toHaveLength(2)
    // automated actuation is attributed to the robot, never to a person
    expect(new Set(stops.map((c) => c.actorType))).toEqual(new Set(['schedule']))
    // reverse order: `search` went down last, so it comes back first
    expect(starts.map((c) => (c.params as { service: string }).service)).toEqual(['search', 'reporting'])
  }, 60_000)

  it('does nothing in the band between the two thresholds', async () => {
    await resetState()
    await putSettings({ enabled: true, dryRun: false, shedThreshold: 90, restoreThreshold: 60, sustainSeconds: 0, minDwellSeconds: 0 })
    await pushMemory(75)
    const outcome = await evaluate()
    expect(outcome.action).toBe('none')
    expect(outcome.reason).toBe('steady')
    expect(await stackOf()).toEqual([])
  }, 30_000)

  it('waits out sustainSeconds before the first shed', async () => {
    await resetState()
    await putSettings({ enabled: true, dryRun: false, shedThreshold: 90, sustainSeconds: 3600, minDwellSeconds: 0 })
    await pushMemory(97)
    const outcome = await evaluate()
    expect(outcome.action).toBe('none')
    expect(outcome.reason).toBe('sustain_pending')
    expect(await stackOf()).toEqual([])
  }, 30_000)

  it('holds off a second action inside the dwell window, and stays quiet about it', async () => {
    await resetState()
    await putSettings({ enabled: true, dryRun: false, shedThreshold: 90, sustainSeconds: 0, minDwellSeconds: 3600 })
    const stop = startAgent()
    await pushMemory(97)

    const first = await evaluate()
    expect(first.action).toBe('shed')
    const before = (await eventsFor()).length
    const second = await evaluate()
    await stop()

    expect(second.action).toBe('none')
    expect(second.reason).toBe('dwell')
    // a dwell hold is ordinary pacing — writing an event for it every tick would
    // bury the rows that matter
    expect((await eventsFor()).length).toBe(before)
  }, 60_000)

  it('shadow mode advances the stack and issues nothing', async () => {
    await resetState()
    const before = (await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))).length
    await putSettings({ enabled: true, dryRun: true, shedThreshold: 90, sustainSeconds: 0, minDwellSeconds: 0 })
    await pushMemory(99)

    expect((await evaluate()).action).toBe('shed')
    expect((await evaluate()).action).toBe('shed')
    expect(await stackOf()).toEqual(['batch', 'reporting'])

    const after = await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))
    expect(after.length).toBe(before)
    const shadow = (await eventsFor()).filter((e) => e.dryRun)
    expect(shadow.length).toBeGreaterThanOrEqual(2)
    expect(shadow[0]!.reason).toContain('shadow')
  }, 60_000)

  it('is halted by the kill-switch, and says which guard refused it', async () => {
    await resetState()
    await putSettings({ enabled: true, dryRun: false, shedThreshold: 90, sustainSeconds: 0, minDwellSeconds: 0 })
    await app.inject(
      asOwner({ method: 'PUT', url: '/api/v1/remediation/settings', payload: { killSwitch: true, reason: 'test' } }),
    )
    await pushMemory(99)
    const before = (await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))).length

    const outcome = await evaluate()
    expect(outcome.action).toBe('skipped')
    expect(outcome.reason).toContain('kill_switch')
    expect((await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))).length).toBe(before)
    expect(await stackOf()).toEqual([])
    expect((await eventsFor())[0]!.reason).toContain('kill_switch')

    await app.inject(
      asOwner({ method: 'PUT', url: '/api/v1/remediation/settings', payload: { killSwitch: false } }),
    )
  }, 60_000)

  it('idles rather than shedding blind when the metric is missing', async () => {
    await resetState()
    // `disk` has never been ingested on this node — the controller must idle, not
    // read the absence as 0 and conclude the host is healthy (or as a breach)
    await putSettings({ enabled: true, dryRun: false, metric: 'disk', shedThreshold: 90, sustainSeconds: 0, minDwellSeconds: 0 })
    const outcome = await evaluate()
    expect(outcome.action).toBe('none')
    expect(outcome.reason).toBe('no_metric')
    await putSettings({ metric: 'memory' })
  }, 30_000)
})

// ---- graph validation ---------------------------------------------------------------------

describe('priority graph', () => {
  it('refuses a dependency cycle', async () => {
    const a = await addService(`cyc-a-${run}`, 'low')
    await addService(`cyc-b-${run}`, 'low', [a.service])
    const res = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `/api/v1/shedding/services/${a.id}`,
        payload: { dependsOn: [`cyc-b-${run}`] },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('dependency_cycle')
  })

  it('refuses a dependency on a service with no priority row', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/shedding/services',
        payload: { nodeId, service: `dangling-${run}`, tier: 'low', dependsOn: ['nowhere'] },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('unknown_dependency')
  })

  it('refuses thresholds that would oscillate', async () => {
    const res = await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/shedding/nodes/${nodeId}/settings`,
        payload: { shedThreshold: 60, restoreThreshold: 60 },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('refuses to delete a service others still depend on', async () => {
    const list = await app.inject(asOwner({ method: 'GET', url: `/api/v1/shedding/services?nodeId=${nodeId}` }))
    const cache = (list.json().items as Array<{ id: string; service: string }>).find((s) => s.service === 'cache')!
    const res = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/shedding/services/${cache.id}` }))
    expect(res.statusCode, res.body).toBe(409)
    expect(res.json().error.code).toBe('dependency_in_use')
  })
})
