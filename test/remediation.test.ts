import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq, gte } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { infraCommands } from '../src/db/schema/infra.js'
import { remediationPolicies } from '../src/db/schema/remediation.js'
import { closeRemediationEngine, executePolicy } from '../src/modules/remediation/engine.js'
import { windowOpenAt } from '../src/modules/remediation/service.js'
import { loadNode } from '../src/modules/infra/service.js'
import { closeQueues, getQueue } from '../src/queue/index.js'

/**
 * PLAN_2 P4 acceptance. Postgres + Redis required. The agent is simulated the
 * same way the P0 suite does it — raw injects against the agent-token endpoints —
 * with a small poll loop that answers commands while a policy is mid-execution.
 *
 * Criteria under test:
 *   - "restart → verify → escalate to reboot → notify" runs end to end
 *   - a flapping service triggers at most N executions per window
 *   - the kill-switch halts execution, and blocks rule-actor commands outright
 *   - a dry run produces a full execution log with zero commands issued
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

interface AgentCommand {
  id: string
  action: string
  params: Record<string, unknown>
}

/**
 * Fake agent: drains the queue and answers whatever `respond` returns. Runs for
 * the duration of one `executePolicy` call — the engine polls the command row, so
 * the two only have to agree on the DB, not on timing.
 */
function startAgent(respond: (cmd: AgentCommand) => Record<string, unknown> | null) {
  let stopped = false
  const seen = new Set<string>()
  const loop = (async () => {
    while (!stopped) {
      const res = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
      for (const cmd of (res.json().commands ?? []) as AgentCommand[]) {
        if (seen.has(cmd.id)) continue
        seen.add(cmd.id)
        const result = respond(cmd)
        if (!result) continue
        await app.inject(
          asAgent({ method: 'POST', url: `/api/v1/infra/agent/commands/${cmd.id}/result`, payload: result }),
        )
      }
      await new Promise((r) => setTimeout(r, 40))
    }
  })()
  return async () => {
    stopped = true
    await loop
  }
}

async function createPolicy(payload: Record<string, unknown>): Promise<string> {
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/remediation/policies', payload }))
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

/** Engine input: the raw rows, so a test drives execution without the queue. */
async function rows(policyId: string) {
  const [policy] = await db.select().from(remediationPolicies).where(eq(remediationPolicies.id, policyId)).limit(1)
  return { policy: policy!, node: await loadNode(owner.workspaceId, nodeId) }
}

async function setKillSwitch(on: boolean): Promise<void> {
  const res = await app.inject(
    asOwner({ method: 'PUT', url: '/api/v1/remediation/settings', payload: { killSwitch: on, reason: 'test' } }),
  )
  expect(res.statusCode, res.body).toBe(200)
}

const restartStep = {
  type: 'command',
  action: 'restart-service',
  params: { service: 'nginx' },
  waitForSeconds: 10,
  onFailure: 'escalate',
}
/**
 * Anchored on purpose: `systemctl is-active` prints "inactive" for a dead unit,
 * and a naive `stdoutContains: "active"` matches that too. The trap is real, so
 * the tests use the form the UI should default to.
 */
const verifyStep = (pattern: string) => ({
  type: 'verify',
  action: 'service-status',
  params: { service: 'nginx' },
  expect: { stdoutMatches: pattern },
  retries: 0,
  intervalSeconds: 1,
  waitForSeconds: 10,
  onFailure: 'escalate',
})

beforeAll(async () => {
  app = await buildApp()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `rem${run}@example.com`, password: 'correct-horse-battery', name: 'remowner' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, userId: me.json().user.id, workspaceId: me.json().workspaces[0].id }

  const node = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `rem-node-${run}`, roleTags: ['web'] } }))
  expect(node.statusCode, node.body).toBe(201)
  nodeId = node.json().id
  const enrolled = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: node.json().joinToken, agentVersion: '1.1.0' },
  })
  expect(enrolled.statusCode, enrolled.body).toBe(201)
  agentToken = enrolled.json().agentToken
  await app.inject(asAgent({ method: 'POST', url: '/api/v1/infra/agent/ingest', payload: { status: 'online', metrics: { cpu: 1 } } }))

  // dual control off for `reboot` on this host: the policy engine has no second
  // approver to name, so an escalation to reboot would otherwise fail closed
  const policy = await app.inject(
    asOwner({
      method: 'PUT',
      url: `/api/v1/infra/nodes/${nodeId}/policy`,
      payload: {
        allowedActions: ['restart-service', 'service-status', 'reboot', 'docker-prune'],
        allowedServices: ['nginx'],
        requiresApproval: [],
      },
    }),
  )
  expect(policy.statusCode, policy.body).toBe(200)
}, 60_000)

afterAll(async () => {
  await setKillSwitch(false).catch(() => {})
  await app?.close()
  closeRemediationEngine()
  await closeQueues()
  await closeDb()
})

// ---- end-to-end -----------------------------------------------------------------------

describe('policy execution', () => {
  it('runs restart → verify → succeeded when the service comes back', async () => {
    const id = await createPolicy({
      name: `heal-nginx-ok-${run}`,
      dryRun: false,
      cooldownSeconds: 0,
      maxPerWindow: 10,
      trigger: { kind: 'manual' },
      target: { kind: 'node', nodeIds: [nodeId] },
      steps: [restartStep, verifyStep('^active$')],
    })
    const stop = startAgent((cmd) => ({
      status: 'ok',
      exitCode: 0,
      stdout: cmd.action === 'service-status' ? 'active' : 'restarted',
      durationMs: 5,
    }))
    const { policy, node } = await rows(id)
    const execution = await executePolicy({ policy, node, trigger: { kind: 'manual' } })
    await stop()

    expect(execution.status).toBe('succeeded')
    expect(execution.commandIds as string[]).toHaveLength(2)
    const steps = execution.steps as Array<{ type: string; status: string; branch: string }>
    expect(steps.map((s) => `${s.type}:${s.status}`)).toEqual(['command:succeeded', 'verify:succeeded'])
    expect(steps.every((s) => s.branch === 'main')).toBe(true)
  }, 60_000)

  it('escalates to reboot + notify when the verify fails', async () => {
    const id = await createPolicy({
      name: `heal-nginx-escalate-${run}`,
      dryRun: false,
      cooldownSeconds: 0,
      maxPerWindow: 10,
      trigger: { kind: 'manual' },
      target: { kind: 'node', nodeIds: [nodeId] },
      steps: [restartStep, verifyStep('^active$')],
      escalation: [
        { type: 'command', action: 'reboot', params: { delaySeconds: 0 }, waitForSeconds: 10, onFailure: 'stop' },
        // an unknown source: a notify failure must not abort the escalation
        {
          type: 'notify',
          sourceId: '00000000-0000-4000-8000-000000000000',
          template: '{{policy.name}} rebooted {{node.name}}',
          onFailure: 'continue',
        },
      ],
    })
    const stop = startAgent((cmd) => ({
      status: 'ok',
      exitCode: 0,
      stdout: cmd.action === 'service-status' ? 'inactive' : 'ok',
      durationMs: 5,
    }))
    const { policy, node } = await rows(id)
    const execution = await executePolicy({ policy, node, trigger: { kind: 'manual' } })
    await stop()

    expect(execution.status).toBe('escalated')
    const steps = execution.steps as Array<{ type: string; status: string; branch: string }>
    expect(steps.map((s) => `${s.branch}/${s.type}:${s.status}`)).toEqual([
      'main/command:succeeded',
      'main/verify:failed',
      'escalation/command:succeeded',
      'escalation/notify:failed',
    ])
    // reboot really was issued, and it is attributed to the policy, not a user
    const [reboot] = await db
      .select()
      .from(infraCommands)
      .where(and(eq(infraCommands.nodeId, nodeId), eq(infraCommands.action, 'reboot')))
    expect(reboot?.actorType).toBe('rule')
    expect(reboot?.actorId).toBe(policy.id)
  }, 60_000)
})

// ---- guards ------------------------------------------------------------------------------

describe('guards', () => {
  it('caps a flapping service at maxPerWindow executions', async () => {
    const id = await createPolicy({
      name: `flappy-${run}`,
      dryRun: false,
      cooldownSeconds: 0,
      maxPerWindow: 2,
      windowSeconds: 3600,
      trigger: { kind: 'manual' },
      target: { kind: 'node', nodeIds: [nodeId] },
      steps: [restartStep],
    })
    const stop = startAgent(() => ({ status: 'ok', exitCode: 0, stdout: 'ok', durationMs: 5 }))
    const { policy, node } = await rows(id)
    const statuses: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const execution = await executePolicy({ policy, node, trigger: { kind: 'manual', i } })
      statuses.push(execution.status)
    }
    await stop()

    expect(statuses.slice(0, 2)).toEqual(['succeeded', 'succeeded'])
    expect(statuses.slice(2)).toEqual(['skipped', 'skipped'])
  }, 90_000)

  it('honours the cooldown between runs on the same node', async () => {
    const id = await createPolicy({
      name: `cooldown-${run}`,
      dryRun: false,
      cooldownSeconds: 600,
      maxPerWindow: 10,
      trigger: { kind: 'manual' },
      target: { kind: 'node', nodeIds: [nodeId] },
      steps: [restartStep],
    })
    const stop = startAgent(() => ({ status: 'ok', exitCode: 0, stdout: 'ok', durationMs: 5 }))
    const { policy, node } = await rows(id)
    const first = await executePolicy({ policy, node, trigger: { kind: 'manual' } })
    const second = await executePolicy({ policy, node, trigger: { kind: 'manual' } })
    await stop()

    expect(first.status).toBe('succeeded')
    expect(second.status).toBe('skipped')
    expect(second.skipReason).toMatch(/^cooldown/)
  }, 60_000)

  it('halts execution while the kill-switch is on and blocks rule-actor commands', async () => {
    const id = await createPolicy({
      name: `killswitch-${run}`,
      dryRun: false,
      cooldownSeconds: 0,
      maxPerWindow: 10,
      trigger: { kind: 'manual' },
      target: { kind: 'node', nodeIds: [nodeId] },
      steps: [restartStep],
    })
    await setKillSwitch(true)
    const { policy, node } = await rows(id)
    const before = new Date().toISOString()
    const execution = await executePolicy({ policy, node, trigger: { kind: 'manual' } })

    expect(execution.status).toBe('skipped')
    expect(execution.skipReason).toMatch(/^kill_switch/)
    // nothing was issued while halted...
    const issued = await db
      .select()
      .from(infraCommands)
      .where(and(eq(infraCommands.nodeId, nodeId), gte(infraCommands.issuedAt, before)))
    expect(issued).toHaveLength(0)

    // ...but an operator can still drive the host by hand (§2.6)
    const manual = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'service-status', params: { service: 'nginx' } },
      }),
    )
    expect(manual.statusCode, manual.body).toBe(201)

    await setKillSwitch(false)
    const settings = await app.inject(asOwner({ method: 'GET', url: '/api/v1/remediation/settings' }))
    expect(settings.json().killSwitch).toBe(false)
  }, 60_000)
})

// ---- shadow mode ---------------------------------------------------------------------------

describe('dry run', () => {
  it('writes a full execution log and issues nothing', async () => {
    const id = await createPolicy({
      name: `shadow-${run}`,
      dryRun: true,
      cooldownSeconds: 0,
      trigger: { kind: 'manual' },
      target: { kind: 'node', nodeIds: [nodeId] },
      steps: [restartStep, { type: 'wait', seconds: 300 }, verifyStep('^active$')],
    })
    const { policy, node } = await rows(id)
    const before = new Date().toISOString()
    const execution = await executePolicy({ policy, node, trigger: { kind: 'manual' } })

    expect(execution.status).toBe('succeeded')
    expect(execution.dryRun).toBe(true)
    expect(execution.commandIds as string[]).toHaveLength(0)
    const steps = execution.steps as Array<{ type: string; status: string; detail: Record<string, unknown> }>
    expect(steps).toHaveLength(3)
    expect(steps.every((s) => s.status === 'succeeded')).toBe(true)
    expect(steps[0]!.detail.wouldIssue).toEqual({ action: 'restart-service', params: { service: 'nginx' } })
    // the 300s wait did not actually elapse — a shadow run must not hold a slot
    expect(steps[1]!.detail.skipped).toBe(true)

    const issued = await db
      .select()
      .from(infraCommands)
      .where(and(eq(infraCommands.nodeId, nodeId), gte(infraCommands.issuedAt, before)))
    expect(issued).toHaveLength(0)
  }, 60_000)
})

// ---- maintenance windows ----------------------------------------------------------------------

describe('maintenance windows', () => {
  it('is open only inside [fire, fire + duration)', () => {
    // every day at 02:00 UTC, two hours long
    const window = { cron: '0 2 * * *', timezone: 'UTC', durationSeconds: 7200 }
    expect(windowOpenAt(window, new Date('2026-07-31T02:30:00Z'))).toBe(true)
    expect(windowOpenAt(window, new Date('2026-07-31T03:59:59Z'))).toBe(true)
    expect(windowOpenAt(window, new Date('2026-07-31T04:00:01Z'))).toBe(false)
    expect(windowOpenAt(window, new Date('2026-07-31T12:00:00Z'))).toBe(false)
  })

  it('treats an unparseable cron as closed, never as a fleet-wide freeze', () => {
    expect(windowOpenAt({ cron: 'not-a-cron', timezone: 'UTC', durationSeconds: 3600 }, new Date())).toBe(false)
  })

  it('skips a run while a window covering the node is open', async () => {
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/remediation/windows',
        payload: { name: `always-open-${run}`, scope: { kind: 'roleTag', tags: ['web'] }, cron: '* * * * *', durationSeconds: 3600 },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)

    const id = await createPolicy({
      name: `blackout-${run}`,
      dryRun: false,
      cooldownSeconds: 0,
      trigger: { kind: 'manual' },
      target: { kind: 'node', nodeIds: [nodeId] },
      steps: [restartStep],
    })
    const { policy, node } = await rows(id)
    const execution = await executePolicy({ policy, node, trigger: { kind: 'manual' } })
    expect(execution.status).toBe('skipped')
    expect(execution.skipReason).toMatch(/^maintenance_window/)

    const del = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/remediation/windows/${created.json().id}` }))
    expect(del.statusCode).toBe(204)
  }, 60_000)
})

// ---- API ----------------------------------------------------------------------------------------

describe('policy API', () => {
  it('defaults a new policy to shadow mode', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/remediation/policies',
        payload: {
          name: `defaults-${run}`,
          trigger: { kind: 'manual' },
          target: { kind: 'all' },
          steps: [restartStep],
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().dryRun).toBe(true)
    expect(res.json().maxNodes).toBe(1)
  })

  it('rejects step params that violate the action protocol schema', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/remediation/policies',
        payload: {
          name: `bad-params-${run}`,
          trigger: { kind: 'manual' },
          target: { kind: 'all' },
          steps: [{ type: 'command', action: 'file-read', params: { path: '../../etc/shadow' } }],
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
  })

  it('previews which nodes a target resolves to', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/remediation/policies/preview-target',
        payload: { target: { kind: 'roleTag', tags: ['web'] } },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().items.map((n: { id: string }) => n.id)).toContain(nodeId)
  })

  it('lists executions filtered by policy', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/remediation/executions?nodeId=${nodeId}` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().items.length).toBeGreaterThan(0)
    expect(res.json().items.every((e: { nodeId: string }) => e.nodeId === nodeId)).toBe(true)
  })
})

describe('schedule trigger', () => {
  const prunePolicy = (cron: string) => ({
    name: `nightly-prune-${run}-${cron.length}`,
    dryRun: false,
    trigger: { kind: 'schedule', cron, timezone: 'Asia/Kuala_Lumpur' },
    target: { kind: 'node', nodeIds: [nodeId] },
    steps: [{ type: 'command', action: 'docker-prune', params: { olderThanHours: 168 }, waitForSeconds: 10 }],
  })

  it('rejects an unparseable cron', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/remediation/policies', payload: prunePolicy('not a cron') }),
    )
    expect(res.statusCode, res.body).toBe(400)
  })

  it('registers a cron job scheduler and drops it when disabled', async () => {
    const id = await createPolicy(prunePolicy('0 3 * * *'))
    const queue = getQueue('remediation-runs')
    const scheduler = (await queue.getJobSchedulers()).find((s) => s.key === `remediation:${id}`)
    expect(scheduler?.pattern).toBe('0 3 * * *')
    expect(scheduler?.tz).toBe('Asia/Kuala_Lumpur')

    const off = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/remediation/policies/${id}`, payload: { enabled: false } }),
    )
    expect(off.statusCode, off.body).toBe(200)
    expect((await queue.getJobSchedulers()).some((s) => s.key === `remediation:${id}`)).toBe(false)
  })

  it('runs docker-prune with protocol defaults filled in', async () => {
    const id = await createPolicy(prunePolicy('30 3 * * *'))
    const issued: AgentCommand[] = []
    const stop = startAgent((cmd) => {
      issued.push(cmd)
      return { status: 'ok', exitCode: 0, stdout: 'total reclaimed: 73.7 GiB' }
    })
    const { policy, node } = await rows(id)
    const execution = await executePolicy({ policy, node, trigger: { kind: 'schedule', cron: '30 3 * * *' } })
    await stop()
    expect(execution.status).toBe('succeeded')
    // the queue may still hold a stray command from an earlier test — match on action
    const prune = issued.filter((c) => c.action === 'docker-prune')
    expect(prune).toHaveLength(1)
    expect(prune[0]!.params).toEqual({ olderThanHours: 168, buildCache: true })
  })
})
