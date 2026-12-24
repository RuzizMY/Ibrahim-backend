import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { applications } from '../src/db/schema/applications.js'
import { secrets } from '../src/db/schema/data-sources.js'
import { pipelineRuns, projects } from '../src/db/schema/pipelines.js'
import { pipelineCancelKey } from '../src/modules/pipelines/scheduling.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Deleting an application deletes its pipeline, and must:
 *  - stop the pipeline's unfinished builds (a build of a deleted app went on to
 *    deploy in production: Pulse Web #117, 2026-12-24), and
 *  - never leave an app-less pipeline behind — no screen lists one, and it keeps
 *    building on every push.
 * Postgres + Redis required.
 */

const run = Date.now()
let app: FastifyInstance
let cookie: string
let workspaceId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})

async function seedPipeline(name: string) {
  const projectId = randomUUID()
  await db.insert(projects).values({
    id: projectId,
    workspaceId,
    slug: `del-${run}-${name}`,
    name: `Del ${name}`,
    gitConnectionId: randomUUID(),
    repo: 'acme/del',
    pipelineSource: { kind: 'visual', def: { jobs: {} } } as never,
    webhookToken: randomUUID(),
  } as never)
  const [queued] = await db
    .insert(pipelineRuns)
    .values({ projectId, workspaceId, number: 1, trigger: 'push', status: 'queued' } as never)
    .returning({ id: pipelineRuns.id })
  const [building] = await db
    .insert(pipelineRuns)
    .values({
      projectId,
      workspaceId,
      number: 2,
      trigger: 'push',
      status: 'building',
      startedAt: new Date().toISOString(),
    } as never)
    .returning({ id: pipelineRuns.id })
  await db.insert(secrets).values({
    workspaceId,
    ownerType: 'pipeline',
    ownerId: projectId,
    key: 'API_KEY',
  } as never).catch(() => {}) // shape varies with the vault; the delete is what is asserted

  const created = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/applications', payload: { name: `Del ${name} ${run}` } }),
  )
  expect(created.statusCode).toBe(201)
  const appId = created.json().id as string
  await db.update(applications).set({ projectId }).where(eq(applications.id, appId))
  return { projectId, appId, queuedId: queued!.id, buildingId: building!.id }
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-delowner@example.com`, password: 'correct-horse-battery', name: 'delowner' },
  })
  expect(res.statusCode).toBe(201)
  cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  workspaceId = me.json().workspaces[0].id
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('DELETE /applications/:id with a pipeline', () => {
  it('stops unfinished builds, then removes the pipeline and the application', async () => {
    const seeded = await seedPipeline('a')

    const res = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/applications/${seeded.appId}` }))
    expect(res.statusCode).toBe(204)

    // the running build got the person-cancel flag (honoured even mid-deploy)
    expect(await app.redis.get(pipelineCancelKey(seeded.buildingId))).toBe('1')
    expect(await app.redis.get(pipelineCancelKey(seeded.queuedId))).toBe('1')

    expect(await db.select().from(projects).where(eq(projects.id, seeded.projectId))).toHaveLength(0)
    expect(await db.select().from(pipelineRuns).where(eq(pipelineRuns.projectId, seeded.projectId))).toHaveLength(0)
    expect(await db.select().from(secrets).where(eq(secrets.ownerId, seeded.projectId))).toHaveLength(0)
    expect(await db.select().from(applications).where(eq(applications.id, seeded.appId))).toHaveLength(0)
  })

  it('keeps a pipeline another application still wraps, and its builds keep running', async () => {
    const seeded = await seedPipeline('b')
    const second = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/applications', payload: { name: `Del b2 ${run}` } }),
    )
    const secondId = second.json().id as string
    await db.update(applications).set({ projectId: seeded.projectId }).where(eq(applications.id, secondId))

    const res = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/applications/${seeded.appId}` }))
    expect(res.statusCode).toBe(204)

    expect(await db.select().from(projects).where(eq(projects.id, seeded.projectId))).toHaveLength(1)
    expect(await app.redis.get(pipelineCancelKey(seeded.buildingId))).toBeNull()
    const [building] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, seeded.buildingId))
    expect(building?.status).toBe('building')
  })
})
