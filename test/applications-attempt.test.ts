import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { applications } from '../src/db/schema/applications.js'
import { deployments } from '../src/db/schema/deployments.js'
import { pipelineRuns, releases } from '../src/db/schema/pipelines.js'
import { newId } from '../src/lib/ids.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * GET /applications/:id/attempts/:ref — one attempt by a deployment id or a
 * build's run id. Postgres + Redis required.
 *
 * The claims: it resolves at any age (the page used to search the newest 50),
 * a build that deployed is answered WITH its deployment (never "nothing was
 * deployed"), `live` is the newest healthy deployment of that environment, and
 * another application's attempt is not found.
 */

const run = Date.now()

let app: FastifyInstance
let cookie: string
let workspaceId: string
let appId: string
let otherAppId: string
let serviceId: string
let otherServiceId: string
const projectId = newId()

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})
const attempt = (application: string, ref: string) =>
  app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${application}/attempts/${ref}` }))

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

async function deployment(
  service: string,
  over: Partial<typeof deployments.$inferInsert> & { createdAt: string },
): Promise<string> {
  const [row] = await db
    .insert(deployments)
    .values({
      workspaceId,
      serviceId: service,
      environment: 'production',
      version: `v-${newId().slice(-6)}`,
      status: 'healthy',
      strategy: 'rolling',
      triggeredBy: { kind: 'manual', userId: newId() },
      ...over,
    })
    .returning({ id: deployments.id })
  return row!.id
}

async function build(project: string): Promise<string> {
  const [row] = await db
    .insert(pipelineRuns)
    .values({ projectId: project, workspaceId, number: Math.floor(Math.random() * 1e6), trigger: 'manual', status: 'ready' })
    .returning({ id: pipelineRuns.id })
  return row!.id
}

async function makeApp(name: string): Promise<{ appId: string; serviceId: string }> {
  const target = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: {
        name: `${name}-target-${run}`,
        type: 'ssh',
        config: { host: '127.0.0.1', port: 22, user: 'deploy' },
        secrets: { sshPassword: `hunter2-${run}` },
      },
    }),
  )
  expect(target.statusCode, target.body).toBe(201)
  const service = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/services-deploy',
      payload: { name: `${name}-svc-${run}`, targetId: target.json().id, strategy: 'rolling', deployConfig: { deployScript: 'echo deploy' } },
    }),
  )
  expect(service.statusCode, service.body).toBe(201)
  const created = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/applications', payload: { name: `${name} ${run}`, serviceId: service.json().id } }),
  )
  expect(created.statusCode, created.body).toBe(201)
  return { appId: created.json().id, serviceId: service.json().id }
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-attempt@example.com`, password: 'correct-horse-battery', name: 'attempt' },
  })
  expect(registered.statusCode).toBe(201)
  cookie = registered.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  workspaceId = me.json().workspaces[0].id

  ;({ appId, serviceId } = await makeApp('Attempt'))
  ;({ appId: otherAppId, serviceId: otherServiceId } = await makeApp('Other'))
  // the application wraps a CI project; the route only needs the id to match its runs
  await db.update(applications).set({ projectId }).where(eq(applications.id, appId))
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('GET /applications/:id/attempts/:ref', () => {
  it('resolves a deployment that is older than any recent list, and says which one is live', async () => {
    const old = await deployment(serviceId, { createdAt: ago(60 * 24 * 90) })
    // 60 newer ones push it far past the page the list route returns
    for (let i = 0; i < 60; i++) await deployment(serviceId, { createdAt: ago(1000 - i), status: 'failed' })
    const newest = await deployment(serviceId, { createdAt: ago(1) })

    const listed = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/deployments?limit=50` }))
    expect(listed.json().items.some((d: { id: string }) => d.id === old)).toBe(false)

    const res = await attempt(appId, old)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().deployment.id).toBe(old)
    expect(res.json().deployment.phase).toBeTypeOf('string')
    // healthy, but a newer healthy deployment has replaced it
    expect(res.json().live).toBe(false)

    const live = await attempt(appId, newest)
    expect(live.json().live).toBe(true)
  })

  it('answers a build that deployed WITH its deployment — through the release, or as the trigger', async () => {
    const viaRelease = await build(projectId)
    const [rel] = await db
      .insert(releases)
      .values({ workspaceId, projectId, runId: viaRelease, number: 1, version: 'abc123', commitSha: 'abc123', repo: 'org/app' })
      .returning({ id: releases.id })
    const d1 = await deployment(serviceId, { createdAt: ago(30), releaseId: rel!.id, environment: 'staging' })

    const a = await attempt(appId, viaRelease)
    expect(a.statusCode, a.body).toBe(200)
    expect(a.json().deployment.id).toBe(d1)
    expect(a.json().runId).toBe(viaRelease)

    const viaTrigger = await build(projectId)
    const d2 = await deployment(serviceId, {
      createdAt: ago(20),
      environment: 'staging',
      triggeredBy: { kind: 'pipeline', runId: viaTrigger },
    })
    const b = await attempt(appId, viaTrigger)
    expect(b.json().deployment.id).toBe(d2)
    expect(b.json().runId).toBe(viaTrigger)
  })

  it('answers a build that deployed nothing with the run alone', async () => {
    const lonely = await build(projectId)
    const res = await attempt(appId, lonely)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toEqual({ deployment: null, runId: lonely, live: false })
  })

  it("does not find another application's deployment or build, or a ref that is not an id", async () => {
    const theirs = await deployment(otherServiceId, { createdAt: ago(5) })
    expect((await attempt(appId, theirs)).statusCode).toBe(404)
    // and it IS found under its own application
    expect((await attempt(otherAppId, theirs)).statusCode).toBe(200)

    const foreignBuild = await build(newId())
    expect((await attempt(appId, foreignBuild)).statusCode).toBe(404)

    expect((await attempt(appId, 'not-an-id')).statusCode).toBe(404)
    expect((await attempt(appId, newId())).statusCode).toBe(404)
  })
})
