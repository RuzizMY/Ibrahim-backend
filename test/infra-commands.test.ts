import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { infraCommands } from '../src/db/schema/infra.js'
import { expireStaleCommands } from '../src/modules/infra/command-service.js'
import { canonicalJson, payloadOf, verifyCommand } from '../src/modules/infra/protocol.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_2 P0 acceptance. Postgres + Redis required; no ES or agent binary involved —
 * the agent side is simulated with raw injects against the agent-token endpoints,
 * exactly as the Go agent (`agent-go`) talks to the plane.
 *
 * Criteria under test:
 *   - issue → poll → result round-trip
 *   - an allowlist-violating command is rejected before it reaches Redis
 *   - both issue and result appear in the audit log
 *   - a replayed command id is a no-op
 *   - envelopes verify against the published public key
 */

const run = Date.now()

let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let admin2: { cookie: string; userId: string; workspaceId: string }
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

async function register(who: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `c${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

/** Heartbeat so the node reads `online` — commands are refused to an offline node. */
async function heartbeat(): Promise<void> {
  const res = await app.inject(
    asAgent({ method: 'POST', url: '/api/v1/infra/agent/ingest', payload: { status: 'online', metrics: { cpu: 1 } } }),
  )
  expect(res.statusCode, res.body).toBe(200)
}

async function auditActions(resourceId: string): Promise<string[]> {
  const rows = await db
    .select({ action: auditLogs.action })
    .from(auditLogs)
    .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.resourceId, resourceId)))
  return rows.map((r) => r.action)
}

beforeAll(async () => {
  app = await buildApp()
  owner = await register('cmdowner')
  admin2 = await register('cmdapprover')
  const invite = await app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `c${run}-cmdapprover@example.com`, role: 'admin' },
    }),
  )
  expect(invite.statusCode, invite.body).toBe(201)
  admin2.workspaceId = owner.workspaceId

  const node = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `cmd-node-${run}` } }))
  expect(node.statusCode, node.body).toBe(201)
  nodeId = node.json().id
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: node.json().joinToken, agentVersion: '1.1.0' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  agentToken = reg.json().agentToken
  await heartbeat()
})

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

// ---- policy defaults ------------------------------------------------------------------

describe('per-node command policy', () => {
  it('defaults to read-only actions with dual control on the RCE set', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/policy` }))
    expect(res.statusCode, res.body).toBe(200)
    const policy = res.json()
    expect(policy.explicit).toBe(false)
    expect(policy.allowedActions).toContain('service-status')
    expect(policy.allowedActions).not.toContain('restart-service')
    expect(policy.allowedActions).not.toContain('run-script')
    expect(policy.requiresApproval).toEqual(expect.arrayContaining(['run-script', 'run-powershell', 'reboot']))
  })

  it('rejects an allowlist-violating command before it reaches Redis', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'restart-service', params: { service: 'nginx' } },
      }),
    )
    expect(res.statusCode, res.body).toBe(403)

    // nothing persisted...
    const rows = await db
      .select()
      .from(infraCommands)
      .where(and(eq(infraCommands.nodeId, nodeId), eq(infraCommands.action, 'restart-service')))
    expect(rows).toHaveLength(0)
    // ...and nothing queued for the agent
    const drained = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
    expect(drained.json().commands).toHaveLength(0)
  })

  it('rejects a service outside allowedServices even once the action is allowed', async () => {
    const put = await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/infra/nodes/${nodeId}/policy`,
        payload: { allowedActions: ['restart-service'], allowedServices: ['nginx'] },
      }),
    )
    expect(put.statusCode, put.body).toBe(200)

    const denied = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'restart-service', params: { service: 'postgresql' } },
      }),
    )
    expect(denied.statusCode, denied.body).toBe(403)

    const allowed = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'restart-service', params: { service: 'nginx' } },
      }),
    )
    expect(allowed.statusCode, allowed.body).toBe(201)
    // drain so it does not leak into the round-trip test below
    await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
  })

  it('requires a second, different admin for dual-control actions', async () => {
    await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/infra/nodes/${nodeId}/policy`,
        payload: { allowedActions: ['restart-service', 'run-script'], allowedServices: ['nginx'] },
      }),
    )
    const payload = { action: 'run-script', params: { script: 'echo hi' } }

    const noApprover = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/commands`, payload }),
    )
    expect(noApprover.statusCode, noApprover.body).toBe(409)
    expect(noApprover.json().error.code).toBe('approval_required')

    const selfApproved = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { ...payload, approvedBy: owner.userId },
      }),
    )
    expect(selfApproved.statusCode, selfApproved.body).toBe(409)
    expect(selfApproved.json().error.code).toBe('approval_self')

    const ok = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { ...payload, approvedBy: admin2.userId },
      }),
    )
    expect(ok.statusCode, ok.body).toBe(201)
    expect(ok.json().approvedBy).toBe(admin2.userId)
    await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
  })
})

// ---- round trip -----------------------------------------------------------------------

describe('command round-trip', () => {
  it('issues, signs, dispatches, and settles a command', async () => {
    const issued = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'service-status', params: { service: 'nginx' } },
      }),
    )
    expect(issued.statusCode, issued.body).toBe(201)
    const commandId = issued.json().id
    expect(issued.json().status).toBe('pending')

    // agent drains and verifies the envelope against the published public key
    const pubkey = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/pubkey' }))
    expect(pubkey.statusCode, pubkey.body).toBe(200)
    expect(pubkey.json().algorithm).toBe('ed25519')

    const drained = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
    const commands = drained.json().commands as Array<Record<string, unknown>>
    expect(commands).toHaveLength(1)
    const envelope = commands[0] as never
    expect(verifyCommand(payloadOf(envelope), (envelope as { signature: string }).signature, pubkey.json().publicKey)).toBe(true)

    // tampering with any signed field invalidates the signature
    const tampered = { ...(envelope as object), params: { service: 'postgresql' } } as never
    expect(verifyCommand(payloadOf(tampered), (envelope as { signature: string }).signature, pubkey.json().publicKey)).toBe(false)

    const afterDrain = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/commands/${commandId}` }))
    expect(afterDrain.json().status).toBe('dispatched')
    expect(afterDrain.json().dispatchedAt).toBeTruthy()

    const result = await app.inject(
      asAgent({
        method: 'POST',
        url: `/api/v1/infra/agent/commands/${commandId}/result`,
        payload: { status: 'ok', exitCode: 0, stdout: 'active', durationMs: 12, agentVersion: '1.1.0' },
      }),
    )
    expect(result.statusCode, result.body).toBe(200)
    expect(result.json().duplicate).toBe(false)

    const settled = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/commands/${commandId}` }))
    expect(settled.json().status).toBe('ok')
    expect(settled.json().result.stdout).toBe('active')
    expect(settled.json().settledAt).toBeTruthy()

    // acceptance: both issue and result are audited
    const actions = await auditActions(nodeId)
    expect(actions).toContain('node.command_issue')
    expect(actions).toContain('node.command_result')
  })

  it('treats a replayed result as a no-op', async () => {
    const issued = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'service-status', params: { service: 'nginx' } },
      }),
    )
    const commandId = issued.json().id
    await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))

    const first = await app.inject(
      asAgent({
        method: 'POST',
        url: `/api/v1/infra/agent/commands/${commandId}/result`,
        payload: { status: 'ok', exitCode: 0, stdout: 'active' },
      }),
    )
    expect(first.json().duplicate).toBe(false)

    // a retry after a network drop must not re-settle the command with a different outcome
    const replay = await app.inject(
      asAgent({
        method: 'POST',
        url: `/api/v1/infra/agent/commands/${commandId}/result`,
        payload: { status: 'failed', exitCode: 1, stdout: 'inactive' },
      }),
    )
    expect(replay.statusCode, replay.body).toBe(200)
    expect(replay.json().duplicate).toBe(true)

    const settled = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/commands/${commandId}` }))
    expect(settled.json().status).toBe('ok')
    expect(settled.json().result.stdout).toBe('active')
  })

  it("refuses another node's command id", async () => {
    const issued = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'service-status', params: { service: 'nginx' } },
      }),
    )
    const other = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `other-${run}` } }))
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/register',
      payload: { joinToken: other.json().joinToken, agentVersion: '1.1.0' },
    })
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/infra/agent/commands/${issued.json().id}/result`,
      headers: { authorization: `Bearer ${reg.json().agentToken}` },
      payload: { status: 'ok', exitCode: 0 },
    })
    expect(res.statusCode).toBe(404)
  })
})

// ---- expiry ----------------------------------------------------------------------------

describe('expiry sweep', () => {
  it('settles an unanswered command as timeout, never leaving it dispatched', async () => {
    const issued = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'service-status', params: { service: 'nginx' } },
      }),
    )
    const commandId = issued.json().id
    await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))

    // backdate past expiry + grace rather than sleeping through the real window
    await db
      .update(infraCommands)
      .set({ expiresAt: new Date(Date.now() - 10 * 60_000).toISOString() })
      .where(eq(infraCommands.id, commandId))

    expect(await expireStaleCommands()).toBeGreaterThan(0)
    const settled = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/commands/${commandId}` }))
    expect(settled.json().status).toBe('timeout')
    expect(settled.json().settledAt).toBeTruthy()
  })
})

// ---- protocol ----------------------------------------------------------------------------

describe('canonical json', () => {
  it('is key-order independent so plane and agent digest identically', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      canonicalJson({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }),
    )
  })

  it('drops undefined but keeps null — null is signed data, undefined is absence', () => {
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}')
  })
})
