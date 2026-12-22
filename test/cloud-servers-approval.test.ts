import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { cloudServers } from '../src/db/schema/cloud-accounts.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/BARE_HOST.md B0 — the single-member approval rule, ported with `lib/approvals.ts`
 * and applied to CLOUD SERVERS ONLY (decided 2026-11-19). A workspace of one may decide
 * its own create/terminate request, marked `solo`; once a second member joins, the author
 * can no longer decide their own. Agent deploy-script approvals keep private's stricter
 * rule (always somebody else) and are not touched by this port.
 *
 * Exercised through `reject`, which changes nothing in any cloud. Postgres + Redis required.
 */

const run = Date.now()
let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let second: Actor

const as = (a: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: a.cookie, 'x-workspace-id': a.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `csa${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id, workspaceId: me.workspaces[0].id }
}

/** a create request as `requestCreate` stores it, without the cloud round trip */
async function pendingCreate(requestedBy: string): Promise<string> {
  const [row] = await db
    .insert(cloudServers)
    .values({
      workspaceId: owner.workspaceId,
      cloudAccountId: randomUUID(),
      provider: 'digitalocean',
      region: 'sgp1',
      instanceType: 's-1vcpu-1gb',
      name: `req-${randomUUID().slice(0, 8)}`,
      status: 'pending_create',
      approval: { action: 'create', requestedBy, requestedAt: new Date().toISOString() },
      requestedBy,
    })
    .returning({ id: cloudServers.id })
  return row!.id
}

beforeAll(async () => {
  app = await buildApp()
  owner = await register('owner')
  second = await register('second')
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('cloud server approvals in a workspace of one (docs/BARE_HOST.md B0)', () => {
  it('the only member may decide their own request, and it is marked solo', async () => {
    const id = await pendingCreate(owner.userId)
    const res = await app.inject(as(owner, { method: 'POST', url: `/api/v1/cloud-servers/${id}/reject` }))
    expect(res.statusCode, res.body).toBe(200)
    const [row] = await db.select().from(cloudServers).where(eq(cloudServers.id, id)).limit(1)
    expect(row?.status).toBe('rejected')
    expect(row?.approval).toMatchObject({ decision: 'rejected', decidedBy: owner.userId, solo: true })
  })

  it('once a second member joins, the author can no longer decide their own request', async () => {
    const add = await app.inject(
      as(owner, {
        method: 'POST',
        url: `/api/v1/workspaces/${owner.workspaceId}/members`,
        payload: { email: `csa${run}-second@example.com`, role: 'admin' },
      }),
    )
    expect(add.statusCode, add.body).toBe(201)

    const id = await pendingCreate(owner.userId)
    const self = await app.inject(as(owner, { method: 'POST', url: `/api/v1/cloud-servers/${id}/reject` }))
    expect(self.statusCode).toBe(409)
    expect(self.json().error.code).toBe('approval_self')

    // somebody else can, and that decision is not solo
    const other = await app.inject(as({ ...second, workspaceId: owner.workspaceId }, { method: 'POST', url: `/api/v1/cloud-servers/${id}/reject` }))
    expect(other.statusCode, other.body).toBe(200)
    const [row] = await db.select().from(cloudServers).where(eq(cloudServers.id, id)).limit(1)
    expect(row?.approval).toMatchObject({ decision: 'rejected', decidedBy: second.userId })
    expect((row?.approval as { solo?: boolean }).solo).toBeUndefined()
  })
})
