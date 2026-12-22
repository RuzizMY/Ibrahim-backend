import type { FastifyInstance, InjectOptions } from 'fastify'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { k8sCapacityDaily, k8sClusters } from '../src/db/schema/k8s.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/KUBE.md data enhancements — the routes that need no live cluster:
 * ownership rules, the cost rate, and the capacity forecast over stored days.
 * What can go wrong: a duplicate scope stored twice, an owner who is not a
 * member, a rule visible to another workspace, a viewer setting the rate.
 */

let app: FastifyInstance
let call: (opts: InjectOptions, as?: 'owner' | 'other') => Promise<{ status: number; body: any }>
let clusterId: string

async function register(tag: string) {
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${Date.now()}-${tag}@example.com`, password: 'correct-horse-battery', name: tag },
  })
  expect(reg.statusCode).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id as string, userId: me.json().user.id as string }
}

describe('k8s insights routes', () => {
  let owner: Awaited<ReturnType<typeof register>>
  let other: Awaited<ReturnType<typeof register>>

  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    owner = await register('k8s-owner')
    other = await register('k8s-other')
    call = async (opts, as = 'owner') => {
      const actor = as === 'owner' ? owner : other
      const res = await app.inject({
        ...opts,
        headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, 'idempotency-key': randomUUID(), ...(opts.headers ?? {}) },
      })
      return { status: res.statusCode, body: res.body ? res.json() : null }
    }
    const [row] = await db
      .insert(k8sClusters)
      .values({ workspaceId: owner.workspaceId, name: `insights-${Date.now()}`, provider: 'onprem' })
      .returning()
    clusterId = row!.id
  })

  afterAll(async () => {
    await app?.close()
    await closeQueues()
    await closeDb()
  })

  it('creates, refuses a duplicate scope, edits and deletes an ownership rule', async () => {
    const body = {
      clusterId,
      namespace: 'shop',
      kind: 'deployments',
      name: 'orders',
      team: 'payments',
      ownerUserId: owner.userId,
      escalation: [
        { afterMinutes: 0, channel: 'slack', contact: '#payments-oncall' },
        { afterMinutes: 30, channel: 'phone', contact: '+15550100' },
      ],
    }
    const created = await call({ method: 'POST', url: '/api/v1/k8s/owners', payload: body })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    expect(created.body.escalation).toHaveLength(2)

    const dup = await call({ method: 'POST', url: '/api/v1/k8s/owners', payload: body })
    expect(dup.status).toBe(409)
    expect(dup.body.error.code ?? dup.body.code).toBe('owner_rule_exists')

    const patched = await call({ method: 'PATCH', url: `/api/v1/k8s/owners/${created.body.id}`, payload: { contact: 'pay@example.com' } })
    expect(patched.status).toBe(200)
    expect(patched.body.contact).toBe('pay@example.com')

    const list = await call({ method: 'GET', url: `/api/v1/k8s/owners?clusterId=${clusterId}` })
    expect(list.body.items.map((r: { id: string }) => r.id)).toContain(created.body.id)

    // another workspace sees nothing and can touch nothing
    const foreign = await call({ method: 'GET', url: '/api/v1/k8s/owners' }, 'other')
    expect(foreign.body.items).toEqual([])
    expect((await call({ method: 'DELETE', url: `/api/v1/k8s/owners/${created.body.id}` }, 'other')).status).toBe(404)

    expect((await call({ method: 'DELETE', url: `/api/v1/k8s/owners/${created.body.id}` })).status).toBe(204)
  })

  it('refuses an owner who is not a member and a cluster from another workspace', async () => {
    const notMember = await call({ method: 'POST', url: '/api/v1/k8s/owners', payload: { namespace: 'shop', ownerUserId: other.userId } })
    expect(notMember.status).toBe(400)
    const foreignCluster = await call({ method: 'POST', url: '/api/v1/k8s/owners', payload: { clusterId, namespace: 'shop', team: 'x' } }, 'other')
    expect(foreignCluster.status).toBe(404)
  })

  it('sets and clears a cost rate', async () => {
    const put = await call({
      method: 'PUT',
      url: `/api/v1/k8s/clusters/${clusterId}/cost-rate`,
      payload: { costPerCoreHour: 0.03, costPerGibHour: 0.004, currency: 'EUR' },
    })
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    expect((await call({ method: 'GET', url: `/api/v1/k8s/clusters/${clusterId}/cost-rate` })).body.rate).toMatchObject({ currency: 'EUR' })
    expect((await call({ method: 'PUT', url: `/api/v1/k8s/clusters/${clusterId}/cost-rate`, payload: { costPerCoreHour: -1, costPerGibHour: 0 } })).status).toBe(400)
    expect((await call({ method: 'DELETE', url: `/api/v1/k8s/clusters/${clusterId}/cost-rate` })).status).toBe(204)
    expect((await call({ method: 'GET', url: `/api/v1/k8s/clusters/${clusterId}/cost-rate` })).body.rate).toBeNull()
  })

  it('forecasts from stored daily capacity', async () => {
    const today = Date.now()
    await db.insert(k8sCapacityDaily).values(
      Array.from({ length: 10 }, (_, i) => ({
        workspaceId: owner.workspaceId,
        clusterId,
        day: new Date(today - (9 - i) * 86_400_000).toISOString().slice(0, 10),
        pool: 'apps',
        nodes: 3,
        cpuAllocatable: 12,
        memoryAllocatable: 48 * 1024 ** 3,
        cpuRequestedPeak: 6 + 0.3 * i,
        memoryRequestedPeak: 10 * 1024 ** 3,
      })),
    )
    const res = await call({ method: 'GET', url: `/api/v1/k8s/clusters/${clusterId}/capacity/forecast?days=30` })
    expect(res.status).toBe(200)
    const pool = res.body.pools[0]
    expect(pool).toMatchObject({ pool: 'apps', days: 10, limiting: 'cpu' })
    // 8.7 of 12 at +0.3/day → 11 days to full
    expect(pool.cpu.daysToFull).toBe(11)
    expect((await call({ method: 'GET', url: `/api/v1/k8s/clusters/${clusterId}/capacity/forecast` }, 'other')).status).toBe(404)
  })
})
