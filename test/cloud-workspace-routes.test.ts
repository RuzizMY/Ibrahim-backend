import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/CLOUD.md — saved views and recommendation review state over HTTP.
 * What matters: a private view is invisible (404) to everyone else, a filter
 * cannot name another workspace's account, an assignee must be a member, and
 * a review is an upsert keyed by the fingerprint — the second decision
 * replaces the first instead of stacking beside it.
 *
 * Postgres (migration 0092) + Redis required. No cloud account is connected,
 * so the overview itself is the empty answer.
 */

const run = Date.now()
let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let outsider: Actor

const as = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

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

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('cloudviews-owner')
  outsider = await register('cloudviews-outsider')
})

afterAll(async () => {
  await app.close()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('saved views', () => {
  it('creates, lists, renames and refuses a duplicate name', async () => {
    const created = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/cloud/views',
        payload: { name: 'Production', tab: 'overview', filters: { tags: [{ key: 'env', value: 'prod' }], regions: ['ap-southeast-1'] } },
      }),
    )
    expect(created.statusCode).toBe(201)
    expect(created.json()).toMatchObject({ name: 'Production', shared: true, mine: true })

    const dup = await app.inject(as(owner, { method: 'POST', url: '/api/v1/cloud/views', payload: { name: 'Production' } }))
    expect(dup.statusCode).toBe(409)

    const renamed = await app.inject(
      as(owner, { method: 'PATCH', url: `/api/v1/cloud/views/${created.json().id}`, payload: { name: 'Prod — Singapore' } }),
    )
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().name).toBe('Prod — Singapore')

    const list = await app.inject(as(owner, { method: 'GET', url: '/api/v1/cloud/views' }))
    expect(list.json().items.map((v: { name: string }) => v.name)).toContain('Prod — Singapore')
  })

  it('keeps one workspace out of another, and refuses a foreign account in a filter', async () => {
    const mine = await app.inject(as(owner, { method: 'POST', url: '/api/v1/cloud/views', payload: { name: 'Private', shared: false } }))
    expect(mine.statusCode).toBe(201)
    const peek = await app.inject(as(outsider, { method: 'PATCH', url: `/api/v1/cloud/views/${mine.json().id}`, payload: { name: 'x' } }))
    expect(peek.statusCode).toBe(404)

    const foreign = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/cloud/views',
        payload: { name: 'Foreign', filters: { accountIds: ['00000000-0000-7000-8000-000000000000'] } },
      }),
    )
    expect(foreign.statusCode).toBe(400)
    expect(foreign.json().error.code).toBe('unknown_cloud_account')
  })

  it('refuses a filter key it does not know', async () => {
    const res = await app.inject(as(owner, { method: 'POST', url: '/api/v1/cloud/views', payload: { name: 'Bad', filters: { sql: 'x' } } }))
    expect(res.statusCode).toBe(400)
  })
})

describe('recommendation review state', () => {
  const fp = encodeURIComponent('signal:acc:idle_load_balancer:lb-1')

  it('upserts by fingerprint: the second decision replaces the first', async () => {
    const approve = await app.inject(
      as(owner, {
        method: 'PUT',
        url: `/api/v1/cloud/recommendations/${fp}`,
        payload: { state: 'approved', kind: 'idle_load_balancer', title: 'old-alb has nothing behind it.' },
      }),
    )
    expect(approve.statusCode).toBe(200)
    expect(approve.json()).toMatchObject({ state: 'approved', decidedBy: owner.userId })

    const assign = await app.inject(
      as(owner, {
        method: 'PUT',
        url: `/api/v1/cloud/recommendations/${fp}`,
        payload: { state: 'assigned', assigneeId: owner.userId, kind: 'idle_load_balancer', title: 'old-alb has nothing behind it.' },
      }),
    )
    expect(assign.json()).toMatchObject({ state: 'assigned', assigneeId: owner.userId, id: approve.json().id })

    const mine = await app.inject(as(owner, { method: 'GET', url: '/api/v1/cloud/recommendations?assignee=me' }))
    expect(mine.json().items).toHaveLength(1)
  })

  it('refuses an assignee from outside the workspace', async () => {
    const res = await app.inject(
      as(owner, {
        method: 'PUT',
        url: `/api/v1/cloud/recommendations/${fp}`,
        payload: { state: 'assigned', assigneeId: outsider.userId, kind: 'idle_load_balancer', title: 't' },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('assignee_not_member')
  })

  it('snoozes a dismissal and keeps it out of another workspace', async () => {
    const res = await app.inject(
      as(owner, {
        method: 'PUT',
        url: `/api/v1/cloud/recommendations/${fp}`,
        payload: { state: 'dismissed', snoozeDays: 30, note: 'kept for the Q4 migration', kind: 'idle_load_balancer', title: 't' },
      }),
    )
    expect(res.statusCode).toBe(200)
    const until = Date.parse(res.json().snoozedUntil)
    expect(until - Date.now()).toBeGreaterThan(29 * 86_400_000)
    expect(res.json().assigneeId).toBeNull()

    const theirs = await app.inject(as(outsider, { method: 'GET', url: '/api/v1/cloud/recommendations' }))
    expect(theirs.json().items).toHaveLength(0)
  })

  it('answers the overview and search with nothing connected, rather than an error', async () => {
    const o = await app.inject(as(owner, { method: 'GET', url: '/api/v1/cloud/overview?tags=env:prod' }))
    expect(o.statusCode).toBe(200)
    expect(o.json()).toMatchObject({ headline: { state: 'empty' }, filter: { tags: [{ key: 'env', value: 'prod' }] } })
    const s = await app.inject(as(owner, { method: 'GET', url: '/api/v1/cloud/resources/search?q=web' }))
    expect(s.json()).toEqual({ items: [], total: 0, unreadable: [] })
  })
})
