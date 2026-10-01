import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'

/**
 * TRACKER_SYNC.md step 1 — the engine end to end: connector → create → idempotent
 * re-create → link → refresh → unlink, through the real routes, Postgres and
 * Redis, with Jira faked behind the egress guard (`guardedFetch` is the provider's
 * only way out, so replacing it replaces the network and nothing else).
 */

type Call = { method: string; path: string; body: any }
const calls: Call[] = []

interface FakeIssue {
  id: string
  key: string
  summary: string
  labels: string[]
  status: [string, string, string]
}
const issues = new Map<string, FakeIssue>()
let nextId = 20000

const toJira = (i: FakeIssue) => ({
  id: i.id,
  key: i.key,
  fields: {
    summary: i.summary,
    status: { id: i.status[0], name: i.status[1], statusCategory: { key: i.status[2] } },
    priority: { id: '2', name: 'High' },
    assignee: null,
    project: { id: '100', key: i.key.split('-')[0], name: 'Operations' },
    updated: '2026-10-01T10:00:00.000+0000',
  },
})

function fakeJira(method: string, url: URL, body: any): { status: number; body?: unknown } {
  const p = url.pathname.replace('/rest/api/3', '')
  if (p.startsWith('/issue/createmeta/')) {
    return {
      status: 200,
      body: { fields: ['summary', 'description', 'labels', 'priority'].map((fieldId) => ({ fieldId, name: fieldId, required: fieldId === 'summary' })) },
    }
  }
  if (method === 'POST' && p === '/issue') {
    const id = String(nextId++)
    const issue: FakeIssue = { id, key: `OPS-${id}`, summary: body.fields.summary, labels: body.fields.labels ?? [], status: ['1', 'To Do', 'new'] }
    issues.set(id, issue)
    return { status: 201, body: { id, key: issue.key } }
  }
  if (method === 'PUT' && p.includes('/properties/')) return { status: 204 }
  if (method === 'POST' && p === '/search/jql') {
    const label = /labels = "([^"]+)"/.exec(body.jql)?.[1]
    const hits = [...issues.values()].filter((i) => (label ? i.labels.includes(label) : true))
    return { status: 200, body: { issues: hits.map(toJira) } }
  }
  const m = /^\/issue\/([^/]+)$/.exec(p)
  if (method === 'GET' && m) {
    const ref = decodeURIComponent(m[1]!)
    const hit = issues.get(ref) ?? [...issues.values()].find((i) => i.key === ref)
    return hit ? { status: 200, body: toJira(hit) } : { status: 404, body: { errorMessages: ['Issue does not exist'] } }
  }
  return { status: 404 }
}

vi.mock('../src/lib/ssrf.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/ssrf.js')>()),
  guardedFetch: async (_ws: string, url: URL, init: { method?: string; body?: string }) => {
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ method: init.method ?? 'GET', path: url.pathname, body })
    const r = fakeJira(init.method ?? 'GET', url, body)
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status })
  },
}))

const { buildApp } = await import('../src/app.js')
const { closeDb } = await import('../src/db/index.js')
const { closeAllPools } = await import('../src/modules/data-sources/pools.js')
const { closeSupportSweepRedis } = await import('../src/modules/support/scheduling.js')
const { closeQueues } = await import('../src/queue/index.js')

let app: FastifyInstance
const run = Date.now()
let owner: { cookie: string; workspaceId: string }
let connectorId: string
let caseId: string

const as = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `trk${run}@example.com`, password: 'correct-horse-battery', name: 'owner' },
  })
  expect(reg.statusCode).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }

  const conn = await app.inject(
    as({
      method: 'POST',
      url: '/api/v1/data-sources',
      payload: {
        slug: `jira-${run}`,
        name: 'Acme Jira',
        type: 'jira',
        config: {
          deployment: 'cloud',
          siteUrl: 'https://acme.atlassian.net',
          email: 'bot@acme.io',
          defaultProjectKey: 'OPS',
          defaultIssueTypeId: '10001',
          priorityP1: '1',
        },
        secrets: { apiToken: 'tok' },
      },
    }),
  )
  expect(conn.statusCode, conn.body).toBe(201)
  connectorId = conn.json().id

  const c = await app.inject(
    as({ method: 'POST', url: '/api/v1/support/cases', payload: { title: 'Checkout 500s', type: 'incident', priority: 'P1' } }),
  )
  expect(c.statusCode, c.body).toBe(201)
  caseId = c.json().id
})

afterAll(async () => {
  await app.close()
  await closeSupportSweepRedis()
  await closeAllPools()
  await closeQueues()
  await closeDb()
})

const timelineTypes = async () =>
  (await app.inject(as({ method: 'GET', url: `/api/v1/support/cases/${caseId}/timeline` }))).json().items.map((e: { type: string }) => e.type)

describe('tracker engine', () => {
  it('lists the connector with its default target', async () => {
    const res = await app.inject(as({ method: 'GET', url: '/api/v1/trackers/connectors' }))
    expect(res.statusCode).toBe(200)
    expect(res.json().items).toEqual([
      expect.objectContaining({ id: connectorId, provider: 'jira', label: 'Jira', defaultTarget: { projectKey: 'OPS', issueTypeId: '10001' } }),
    ])
  })

  let createdKey: string
  it('creates an issue into the default target and records it on the case', async () => {
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId } }))
    expect(res.statusCode, res.body).toBe(201)
    const { link, reused } = res.json()
    expect(reused).toBe(false)
    expect(link).toMatchObject({ provider: 'jira', connectorName: 'Acme Jira', origin: 'created', status: 'To Do', statusCategory: 'todo' })
    createdKey = link.key
    expect(link.url).toBe(`https://acme.atlassian.net/browse/${createdKey}`)

    const post = calls.find((c) => c.method === 'POST' && c.path.endsWith('/issue'))!
    expect(post.body.fields.labels).toEqual(['ibrahim', `ibrahim-case-${caseId}`])
    expect(post.body.fields.priority).toEqual({ id: '1' })
    // the body links back to the case
    expect(JSON.stringify(post.body.fields.description)).toContain(`/support/cases/${caseId}`)
    expect(await timelineTypes()).toContain('tracker.created')
  })

  it('a second create finds the first issue instead of opening another', async () => {
    const posts = () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/issue')).length
    const before = posts()
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId } }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ reused: true, link: { key: createdKey, origin: 'created' } })
    expect(posts()).toBe(before)
    const list = await app.inject(as({ method: 'GET', url: `/api/v1/support/cases/${caseId}/trackers` }))
    expect(list.json().items).toHaveLength(1)
  })

  let linkedId: string
  it('links an existing issue by key, once', async () => {
    issues.set('777', { id: '777', key: 'OPS-777', summary: 'Payments flaky', labels: [], status: ['3', 'In Progress', 'indeterminate'] })
    const first = await app.inject(
      as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers/link`, payload: { connectorId, ref: 'ops-777' } }),
    )
    expect(first.statusCode, first.body).toBe(201)
    expect(first.json().link).toMatchObject({ remoteId: '777', key: 'OPS-777', origin: 'linked', statusCategory: 'in_progress' })
    linkedId = first.json().link.id
    const again = await app.inject(
      as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers/link`, payload: { connectorId, ref: 'https://acme.atlassian.net/browse/OPS-777' } }),
    )
    expect(again.statusCode).toBe(200)
    expect(again.json()).toMatchObject({ existed: true, link: { id: linkedId } })
  })

  it('keys the link on the stable id, so a moved issue stays linked', async () => {
    const moved = issues.get('777')!
    moved.key = 'ENG-31' // moved to another project: the key changed, the id did not
    moved.status = ['5', 'Done', 'done']
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers/${linkedId}/refresh` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ id: linkedId, key: 'ENG-31', status: 'Done', statusCategory: 'done', missing: false })
  })

  it('a refresh that cannot read the issue keeps the snapshot and says why', async () => {
    issues.delete('777')
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers/${linkedId}/refresh` }))
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ key: 'ENG-31', missing: true, lastError: { message: expect.stringContaining('no issue') } })
  })

  it('unlink removes only our row', async () => {
    const res = await app.inject(as({ method: 'DELETE', url: `/api/v1/support/cases/${caseId}/trackers/${linkedId}` }))
    expect(res.statusCode).toBe(204)
    const list = await app.inject(as({ method: 'GET', url: `/api/v1/support/cases/${caseId}/trackers` }))
    expect(list.json().items.map((l: { key: string }) => l.key)).toEqual([createdKey])
    expect(await timelineTypes()).toContain('tracker.unlinked')
  })

  it('refuses a connector that is not a tracker, and a tracker link through the generic route', async () => {
    const other = await app.inject(
      as({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: { slug: `api-${run}`, name: 'Some API', type: 'bearer', config: { baseUrl: 'https://api.example.com' }, secrets: { token: 'x' } },
      }),
    )
    expect(other.statusCode, other.body).toBe(201)
    const res = await app.inject(
      as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId: other.json().id } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('not_a_tracker')

    // a tracker link carries a snapshot the SERVER read — the generic route cannot forge one
    const forged = await app.inject(
      as({
        method: 'POST',
        url: `/api/v1/support/cases/${caseId}/links`,
        payload: { targetType: 'tracker', targetId: `${connectorId}:999` },
      }),
    )
    expect(forged.statusCode).toBe(400)
  })

  it('a create with no target and no default asks for one', async () => {
    const bare = await app.inject(
      as({
        method: 'POST',
        url: '/api/v1/data-sources',
        payload: {
          slug: `jira-bare-${run}`,
          name: 'Bare Jira',
          type: 'jira',
          config: { deployment: 'cloud', siteUrl: 'https://bare.atlassian.net', email: 'a@b.io' },
          secrets: { apiToken: 't' },
        },
      }),
    )
    const res = await app.inject(
      as({ method: 'POST', url: `/api/v1/support/cases/${caseId}/trackers`, payload: { connectorId: bare.json().id } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('target_required')
  })
})
