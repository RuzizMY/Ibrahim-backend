import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeSupportSweepRedis } from '../src/modules/support/scheduling.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_10 — the case list's search / filter / sort surface.
 *
 * The list now speaks the frontend's shared `<FilterBar />` condition shape, so
 * the interesting cases are the ones where a caller could reach past the
 * allow-list, and the ones where the answer must stay workspace-scoped.
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  workspaceId: string
}
let owner: Actor
let other: Actor

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `cq${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id }
}

async function createCase(payload: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/support/cases', payload }))
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const list = async (query: string) => {
  const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/support/cases?${query}` }))
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}

let cardCase: Record<string, any>
let loginCase: Record<string, any>

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('owner')
  other = await register('other')

  cardCase = await createCase({
    title: 'Card payment declined',
    description: 'the checkout button spins forever',
    priority: 'P1',
    severity: 'critical',
    type: 'bug',
  })
  loginCase = await createCase({
    title: 'Cannot sign in',
    description: 'password reset email never arrives',
    priority: 'P4',
    severity: 'low',
    type: 'question',
  })
})

afterAll(async () => {
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

describe('free text', () => {
  it('searches the description, not only the title', async () => {
    const found = await list('q=password%20reset')
    expect(found.items.map((c: any) => c.id)).toEqual([loginCase.id])
  })

  it('finds a case by the SUP-number someone quoted', async () => {
    const byKey = await list(`q=${encodeURIComponent(cardCase.key)}`)
    expect(byKey.items.map((c: any) => c.id)).toContain(cardCase.id)
    // bare digits work too — people paste the number without the prefix
    const byNumber = await list(`q=${cardCase.number}`)
    expect(byNumber.items.map((c: any) => c.id)).toContain(cardCase.id)
  })
})

describe('column filters', () => {
  const filters = (v: unknown) => `filters=${encodeURIComponent(JSON.stringify(v))}`

  it('applies eq, in and ilike against the allow-listed columns', async () => {
    const eqRes = await list(filters([{ column: 'severity', op: 'eq', value: 'critical' }]))
    expect(eqRes.items.map((c: any) => c.id)).toEqual([cardCase.id])

    const inRes = await list(filters([{ column: 'priority', op: 'in', value: 'P1, P4' }]))
    expect(inRes.items.map((c: any) => c.id).sort()).toEqual([cardCase.id, loginCase.id].sort())

    const likeRes = await list(filters([{ column: 'title', op: 'ilike', value: '%sign in%' }]))
    expect(likeRes.items.map((c: any) => c.id)).toEqual([loginCase.id])
  })

  it('supports is NULL / NOT NULL on a nullable column', async () => {
    const unassigned = await list(filters([{ column: 'assigneeId', op: 'is', value: 'NULL' }]))
    expect(unassigned.items.length).toBeGreaterThanOrEqual(2)
    const assigned = await list(filters([{ column: 'assigneeId', op: 'is', value: 'NOT NULL' }]))
    expect(assigned.items).toEqual([])
  })

  it('refuses a column that is not on the allow-list', async () => {
    const res = await app.inject(
      asOwner({
        method: 'GET',
        url: `/api/v1/support/cases?${filters([{ column: 'workspaceId', op: 'eq', value: other.workspaceId }])}`,
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unknown_filter_column')
  })

  it('refuses a value the column cannot hold rather than letting Postgres fail', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/support/cases?${filters([{ column: 'number', op: 'gt', value: 'abc' }])}` }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_filter_value')
  })

  it('refuses ilike on a non-text column', async () => {
    const res = await app.inject(
      asOwner({
        method: 'GET',
        url: `/api/v1/support/cases?${filters([{ column: 'createdAt', op: 'ilike', value: '%2026%' }])}`,
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_filter_op')
  })

  it('refuses filters that are not a JSON array', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/support/cases?filters=notjson' }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_filters')
  })
})

describe('sort', () => {
  it('orders by an allow-listed column in both directions', async () => {
    const asc = await list('sort=priority&order=asc')
    const desc = await list('sort=priority&order=desc')
    expect(asc.items[0].priority).toBe('P1')
    expect(desc.items[0].priority).toBe('P4')
  })

  it('drops the cursor once a custom sort is in play, and offers an offset instead', async () => {
    const sorted = await list('sort=priority&order=asc&limit=1')
    expect(sorted.nextCursor).toBeNull()
    expect(sorted.nextOffset).toBe(1)
    const second = await list('sort=priority&order=asc&limit=1&offset=1')
    expect(second.items[0].id).not.toBe(sorted.items[0].id)
  })

  it('keeps the shipped cursor working in the default order', async () => {
    const page = await list('limit=1')
    expect(page.nextCursor).toBeTruthy()
  })

  it('refuses a sort key that is not sortable', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/support/cases?sort=description' }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('unknown_sort_column')
  })
})

describe('reporterUserId', () => {
  it('matches the end user id the browser SDK reported, and stays workspace-scoped', async () => {
    const tokenRes = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/api-tokens',
        payload: { name: `ingest-${run}`, scopes: ['ingest:support'] },
      }),
    )
    expect(tokenRes.statusCode, tokenRes.body).toBe(201)
    const token = tokenRes.json().token

    const reported = await app.inject({
      method: 'POST',
      url: '/api/v1/support/diagnostics/browser',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        description: 'the dashboard is blank',
        user: { id: `enduser-${run}`, email: `enduser${run}@example.com`, name: 'End User' },
        page: { url: 'https://shop.example.com/dashboard' },
        browser: { userAgent: 'test' },
        console: [],
        errors: [],
        network: [],
        metadata: { build: 'abc123' },
      },
    })
    expect(reported.statusCode, reported.body).toBe(201)
    const reportedCaseId = reported.json().caseId

    const mine = await list(`reporterUserId=enduser-${run}`)
    expect(mine.items.map((c: any) => c.id)).toEqual([reportedCaseId])

    // a different workspace asking the same question sees nothing
    const foreign = await app.inject({
      method: 'GET',
      url: `/api/v1/support/cases?reporterUserId=enduser-${run}`,
      headers: { cookie: other.cookie, 'x-workspace-id': other.workspaceId },
    })
    expect(foreign.statusCode).toBe(200)
    expect(foreign.json().items).toEqual([])
  })
})
