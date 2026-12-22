import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { infraFleetTokens, infraNodes } from '../src/db/schema/infra.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Fleet enrollment acceptance. Postgres + Redis required; nothing here touches
 * Elasticsearch, so there is no self-skip branch.
 *
 * The property under test is the one the single-use join token cannot give you: N hosts
 * booted from one image, each arriving with the SAME credential, each ending up as its
 * own node row — and a host that comes back after losing its state file reclaiming the
 * row it already had instead of adding a second.
 */

const run = Date.now()

let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let viewer: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})
const asOwner = (opts: InjectOptions): InjectOptions => asActor(owner, opts)

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

/** One host booting: the payload a shipped agent already sends, nothing added for this. */
const enroll = (token: string, hostName: string) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: token, agentVersion: '2.3.0', platform: 'linux', resource: { 'host.name': hostName } },
  })

async function mintFleet(payload: Record<string, unknown>): Promise<{ id: string; token: string }> {
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/fleet-tokens', payload }))
  expect(res.statusCode).toBe(201)
  const body = res.json()
  return { id: body.id, token: body.token }
}

beforeAll(async () => {
  app = await buildApp()
  owner = await register('fleetowner')
  viewer = await register('fleetviewer')
  const add = await app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-fleetviewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer.workspaceId = owner.workspaceId
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('fleet enrollment tokens', () => {
  it('mints a node row per host from one reusable token', async () => {
    const fleet = await mintFleet({ name: `asg-${run}`, roleTags: ['web'], environment: 'production' })
    expect(fleet.token.startsWith('ibrfleet_')).toBe(true)

    const a = await enroll(fleet.token, `host-a-${run}`)
    const b = await enroll(fleet.token, `host-b-${run}`)
    expect(a.statusCode).toBe(201)
    expect(b.statusCode).toBe(201)
    expect(a.json().nodeId).not.toBe(b.json().nodeId)
    // distinct agent tokens: one leaked host must not authenticate as its siblings
    expect(a.json().agentToken).not.toBe(b.json().agentToken)

    const [nodeA] = await db.select().from(infraNodes).where(eq(infraNodes.id, a.json().nodeId)).limit(1)
    expect(nodeA?.name).toBe(`host-a-${run}`)
    expect(nodeA?.roleTags).toEqual(['web'])
    expect(nodeA?.workspaceId).toBe(owner.workspaceId)

    const [row] = await db.select().from(infraFleetTokens).where(eq(infraFleetTokens.id, fleet.id)).limit(1)
    expect(row?.uses).toBe(2)
  })

  it('reclaims a host that lost its state file instead of duplicating it', async () => {
    const fleet = await mintFleet({ name: `reclaim-${run}` })
    const first = await enroll(fleet.token, `host-c-${run}`)
    const second = await enroll(fleet.token, `host-c-${run}`)
    expect(second.statusCode).toBe(201)
    expect(second.json().nodeId).toBe(first.json().nodeId)
    // a rotated agent token, because the host proved the fleet credential again
    expect(second.json().agentToken).not.toBe(first.json().agentToken)
    // and the old one is dead — otherwise a stolen state file outlives the re-image
    const stale = await app.inject({
      method: 'GET',
      url: '/api/v1/infra/agent/telemetry-config',
      headers: { authorization: `Bearer ${first.json().agentToken}` },
    })
    expect(stale.statusCode).toBe(401)

    const rows = await db
      .select()
      .from(infraNodes)
      .where(and(eq(infraNodes.workspaceId, owner.workspaceId), eq(infraNodes.name, `host-c-${run}`)))
    expect(rows).toHaveLength(1)

    // reclaim must not spend the fleet's budget — a crash-looping agent would drain it
    const [row] = await db.select().from(infraFleetTokens).where(eq(infraFleetTokens.id, fleet.id)).limit(1)
    expect(row?.uses).toBe(1)
  })

  it('holds maxUses when a whole group boots at once', async () => {
    const fleet = await mintFleet({ name: `capped-${run}`, maxUses: 2 })
    const results = await Promise.all([1, 2, 3, 4].map((n) => enroll(fleet.token, `burst-${n}-${run}`)))
    const created = results.filter((r) => r.statusCode === 201)
    const refused = results.filter((r) => r.statusCode === 401)
    expect(created).toHaveLength(2)
    expect(refused).toHaveLength(2)

    const [row] = await db.select().from(infraFleetTokens).where(eq(infraFleetTokens.id, fleet.id)).limit(1)
    expect(row?.uses).toBe(2)
  })

  it('refuses a revoked token and reports remaining budget', async () => {
    const fleet = await mintFleet({ name: `revoked-${run}`, maxUses: 5 })
    expect((await enroll(fleet.token, `host-d-${run}`)).statusCode).toBe(201)

    const revoke = await app.inject(asOwner({ method: 'POST', url: `/api/v1/infra/fleet-tokens/${fleet.id}/revoke` }))
    expect(revoke.statusCode).toBe(200)
    expect(revoke.json().active).toBe(false)
    expect(revoke.json().remaining).toBe(4)

    expect((await enroll(fleet.token, `host-e-${run}`)).statusCode).toBe(401)
    // even a host that already enrolled through it cannot come back
    expect((await enroll(fleet.token, `host-d-${run}`)).statusCode).toBe(401)
  })

  it('refuses an expired token', async () => {
    const fleet = await mintFleet({ name: `expiring-${run}`, expiresInDays: 1 })
    await db
      .update(infraFleetTokens)
      .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
      .where(eq(infraFleetTokens.id, fleet.id))
    expect((await enroll(fleet.token, `host-f-${run}`)).statusCode).toBe(401)
  })

  it('never leaks the token after creation, and needs admin to mint', async () => {
    const fleet = await mintFleet({ name: `listed-${run}` })
    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/infra/fleet-tokens' }))
    expect(list.statusCode).toBe(200)
    const found = list.json().items.find((t: { id: string }) => t.id === fleet.id)
    expect(found).toBeTruthy()
    expect(found.token).toBeUndefined()
    expect(found.active).toBe(true)

    const denied = await app.inject(
      asActor(viewer, { method: 'POST', url: '/api/v1/infra/fleet-tokens', payload: { name: 'nope' } }),
    )
    expect(denied.statusCode).toBe(403)
  })

  it('leaves the one-time join token path exactly as it was', async () => {
    const created = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `classic-${run}` } }))
    expect(created.statusCode).toBe(201)
    const joinToken = created.json().joinToken as string
    expect(joinToken.startsWith('ibrjoin_')).toBe(true)

    const first = await enroll(joinToken, `classic-host-${run}`)
    expect(first.statusCode).toBe(201)
    // bound to the row that already existed — the host name does NOT rename it
    expect(first.json().nodeId).toBe(created.json().id)
    const [row] = await db.select().from(infraNodes).where(eq(infraNodes.id, created.json().id)).limit(1)
    expect(row?.name).toBe(`classic-${run}`)
    expect(row?.fleetTokenId).toBeNull()

    // and still single-use
    expect((await enroll(joinToken, `classic-host-${run}`)).statusCode).toBe(401)
  })
})
