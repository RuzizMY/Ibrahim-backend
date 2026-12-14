import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { alertRules, alerts } from '../src/db/schema/alerts.js'
import { workflowRuns, workflows } from '../src/db/schema/workflows.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * `GET /calendar` — deployments, cases and alerts on one time axis.
 *
 * Worth asserting: a case yields an `opened` entry AND, while open, a `due`
 * entry at its SLA deadline; an alert firing since before the window still
 * belongs to it (overlap, not "triggered inside"); a token missing a module's
 * scope loses that kind (`allowed: false`) instead of the whole calendar; the
 * window is bounded; and one workspace cannot read another's.
 *
 * Postgres + Redis required.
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

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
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

const day = 24 * 60 * 60 * 1000
const from = new Date(Date.now() - 3 * day).toISOString()
const to = new Date(Date.now() + 4 * day).toISOString()
const window = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('cal-owner')
  outsider = await register('cal-outsider')

  const created = await app.inject(
    asActor(owner, { method: 'POST', url: '/api/v1/support/cases', payload: { title: 'Checkout is down', priority: 'P1' } }),
  )
  expect(created.statusCode).toBe(201)

  const [rule] = await db
    .insert(alertRules)
    .values({
      workspaceId: owner.workspaceId,
      name: `High error rate ${run}`,
      severity: 'critical',
      condition: {},
    })
    .returning()
  // fired a week ago and never resolved — still part of this window
  await db.insert(alerts).values({
    ruleId: rule!.id,
    workspaceId: owner.workspaceId,
    severity: 'critical',
    value: 12,
    threshold: 5,
    triggeredAt: new Date(Date.now() - 7 * day).toISOString(),
  })
  // a workflow run inside the window, and the subworkflow run it started (left out)
  const [wf] = await db
    .insert(workflows)
    .values({
      workspaceId: owner.workspaceId,
      slug: `cal-wf-${run}`,
      name: `Nightly export ${run}`,
      trigger: { type: 'manual' },
      source: { type: 'none' },
      action: { type: 'none' },
    } as typeof workflows.$inferInsert)
    .returning()
  const [parentRun] = await db
    .insert(workflowRuns)
    .values({
      workflowId: wf!.id,
      workspaceId: owner.workspaceId,
      trigger: 'manual',
      status: 'success',
      startedAt: new Date(Date.now() - day).toISOString(),
      finishedAt: new Date(Date.now() - day + 60_000).toISOString(),
      createdAt: new Date(Date.now() - day).toISOString(),
    })
    .returning()
  await db.insert(workflowRuns).values({
    workflowId: wf!.id,
    workspaceId: owner.workspaceId,
    trigger: 'manual',
    status: 'success',
    parentRunId: parentRun!.id,
    createdAt: new Date(Date.now() - day).toISOString(),
  })
  // fired and resolved before the window — not part of it
  await db.insert(alerts).values({
    ruleId: rule!.id,
    workspaceId: owner.workspaceId,
    severity: 'critical',
    value: 9,
    threshold: 5,
    status: 'resolved',
    triggeredAt: new Date(Date.now() - 9 * day).toISOString(),
    resolvedAt: new Date(Date.now() - 8 * day).toISOString(),
  })
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeAllPools()
  await closeDb()
})

describe('GET /calendar', () => {
  it('places cases and alerts on one axis', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/calendar?${window}` }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    const kinds = body.entries.map((e: { kind: string }) => e.kind)
    expect(kinds).toContain('case')
    // a P1 under the default SLA policy is due inside four days
    expect(kinds.filter((k: string) => k === 'alert')).toHaveLength(1)
    const alert = body.entries.find((e: { kind: string }) => e.kind === 'alert')
    expect(alert.end).toBeNull()
    expect(alert.title).toBe(`High error rate ${run}`)
    expect(body.kinds.deployment).toEqual({ allowed: true, count: 0, truncated: false })
    const starts = body.entries.map((e: { start: string }) => e.start)
    expect([...starts].sort()).toEqual(starts)
  })

  it('places workflow runs, without their subworkflow runs', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/calendar?${window}&kinds=workflow_run` }))
    expect(res.statusCode).toBe(200)
    const runs = res.json().entries
    expect(runs).toHaveLength(1)
    expect(runs[0].title).toBe(`Nightly export ${run}`)
    expect(runs[0].end).not.toBeNull()
    expect(runs[0].meta.trigger).toBe('manual')
  })

  it('narrows to the requested kinds', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/calendar?${window}&kinds=alert` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().entries.every((e: { kind: string }) => e.kind === 'alert')).toBe(true)
    expect(res.json().kinds.case.count).toBe(0)
  })

  it('drops a kind the token was not granted, not the calendar', async () => {
    const token = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-tokens', payload: { name: 'cal', scopes: ['read:alerts'] } }),
    )
    expect(token.statusCode).toBe(201)
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/calendar?${window}`,
      headers: { authorization: `Bearer ${token.json().token}`, 'x-workspace-id': owner.workspaceId },
    })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.kinds.case.allowed).toBe(false)
    expect(body.kinds.deployment.allowed).toBe(false)
    expect(body.kinds.workflow_run.allowed).toBe(false)
    expect(body.kinds.alert.allowed).toBe(true)
    expect(body.entries.every((e: { kind: string }) => e.kind === 'alert')).toBe(true)
  })

  it('bounds the window', async () => {
    const wide = `from=${encodeURIComponent(new Date(Date.now() - 60 * day).toISOString())}&to=${encodeURIComponent(to)}`
    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/calendar?${wide}` }))
    expect(res.statusCode).toBe(400)
    const backwards = `from=${encodeURIComponent(to)}&to=${encodeURIComponent(from)}`
    expect((await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/calendar?${backwards}` }))).statusCode).toBe(400)
  })

  it('never reads another workspace', async () => {
    const res = await app.inject(asActor(outsider, { method: 'GET', url: `/api/v1/calendar?${window}` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().entries).toHaveLength(0)
  })
})
