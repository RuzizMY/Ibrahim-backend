import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { deployTargets } from '../src/db/schema/deployments.js'
import { infraNodes } from '../src/db/schema/infra.js'
import { mintJoinToken } from '../src/modules/infra/service.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/BARE_HOST.md B0 — the enrollment half of server onboarding, ported from the public
 * edition: the join token is consumed in one conditional UPDATE that also checks its
 * expiry, the node records the address it enrolled from, and a node carrying an
 * onboarding intent (what `cloud-servers` writes when it creates a server) is granted
 * the deploy actions and becomes a deploy target the moment it enrolls.
 *
 * The public `/install` server installer and its readiness screen are NOT ported, so
 * their tests are not here. Postgres + Redis required.
 */

const run = Date.now()
let app: FastifyInstance
let cookie: string
let userId: string
let workspaceId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})

const enroll = (joinToken: string) =>
  app.inject({ method: 'POST', url: '/api/v1/infra/agent/register', payload: { joinToken, agentVersion: '2.9.0-go' } })

/** what `cloud-servers` → executeCreate inserts: a short-lived token and an onboarding intent */
async function createdServerNode(name: string, expiresInMs: number) {
  const join = mintJoinToken()
  const [node] = await db
    .insert(infraNodes)
    .values({
      workspaceId,
      name,
      joinTokenHash: join.hash,
      joinTokenExpiresAt: new Date(Date.now() + expiresInMs).toISOString(),
      onboarding: { startedBy: userId, startedAt: new Date().toISOString(), makeDefaultTarget: true },
      createdBy: userId,
    })
    .returning({ id: infraNodes.id })
  return { id: node!.id, token: join.token }
}

beforeAll(async () => {
  app = await buildApp()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `b0-${run}@example.com`, password: 'correct-horse-battery', name: 'b0' },
  })
  expect(res.statusCode, res.body).toBe(201)
  cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  userId = me.user.id
  workspaceId = me.workspaces[0].id
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('server onboarding at enrollment (docs/BARE_HOST.md B0)', () => {
  it('an expired token is refused like a wrong one', async () => {
    const node = await createdServerNode(`expired-${run}`, -60_000)
    const res = await enroll(node.token)
    expect(res.statusCode).toBe(401)
    const [row] = await db.select().from(infraNodes).where(eq(infraNodes.id, node.id)).limit(1)
    expect(row?.agentTokenHash).toBeNull()
  })

  it('a live token enrolls once, records the address, grants the deploy actions and makes a default target', async () => {
    const node = await createdServerNode(`created-${run}`, 60 * 60_000)
    const first = await enroll(node.token)
    expect(first.statusCode, first.body).toBe(201)
    // single use: the same token a second time is the same refusal as a wrong one
    expect((await enroll(node.token)).statusCode).toBe(401)

    const [row] = await db.select().from(infraNodes).where(eq(infraNodes.id, node.id)).limit(1)
    expect(row?.joinTokenHash).toBeNull()
    expect(row?.joinTokenExpiresAt).toBeNull()
    expect(row?.publicAddress).toBeTruthy()
    const onboarding = row?.onboarding as { targetId: string; madeDefault: boolean; completedAt: string }
    expect(onboarding.completedAt).toBeTruthy()
    expect(onboarding.madeDefault).toBe(true)

    const policy = (await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${node.id}/policy` }))).json()
    for (const action of ['run-script', 'docker-restart', 'service-status', 'restart-service', 'caddy-site']) {
      expect(policy.allowedActions).toContain(action)
    }
    // allowed to run is not approved to run
    expect(policy.requiresApproval).toContain('run-script')

    const [target] = await db.select().from(deployTargets).where(eq(deployTargets.id, onboarding.targetId)).limit(1)
    expect(target).toMatchObject({ type: 'agent', isDefault: true, workspaceId })
    expect(target?.config).toMatchObject({ nodeId: node.id })
  })

  it('rotating a join token clears any expiry and leaves an ordinary node without onboarding', async () => {
    const created = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `plain-${run}` } }))
    expect(created.statusCode, created.body).toBe(201)
    const id = created.json().id as string
    await db.update(infraNodes).set({ joinTokenExpiresAt: new Date(Date.now() - 1000).toISOString() }).where(eq(infraNodes.id, id))
    const rotated = await app.inject(asOwner({ method: 'POST', url: `/api/v1/infra/nodes/${id}/rotate-join-token` }))
    expect(rotated.statusCode, rotated.body).toBe(200)
    const [row] = await db.select().from(infraNodes).where(eq(infraNodes.id, id)).limit(1)
    expect(row?.joinTokenExpiresAt).toBeNull()
    expect(row?.onboarding).toBeNull()
    expect((await enroll(rotated.json().joinToken)).statusCode).toBe(201)
  })
})
