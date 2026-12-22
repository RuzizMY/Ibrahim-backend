import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'

/**
 * Latest changes → `servedHere`: whether THIS environment has ever run a commit
 * healthy, at any age. Postgres + Redis required; the git provider is stubbed.
 *
 * The claims: a healthy deploy of the commit counts however old it is, a failed
 * deploy does not, another environment's deploy does not, and another
 * application's deploy of the same sha does not. `deployed` (the build finished)
 * is left meaning what it meant.
 */

const SHAS = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40), 'd'.repeat(40), 'e'.repeat(40)]

vi.mock('../src/modules/pipelines/service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/modules/pipelines/service.js')>()
  return {
    ...real,
    loadProject: async () => ({ id: '00000000-0000-0000-0000-000000000000', repo: 'acme/shop', defaultBranch: 'main' }),
    driverForProject: async () => ({
      listCommits: async () =>
        SHAS.map((sha, i) => ({ sha, shortSha: sha.slice(0, 7), message: `commit ${i}`, author: 'dev', url: '' })),
    }),
  }
})

const { buildApp } = await import('../src/app.js')
const { closeDb, db } = await import('../src/db/index.js')
const { applications, appEnvironments } = await import('../src/db/schema/applications.js')
const { deployments } = await import('../src/db/schema/deployments.js')
const { releases } = await import('../src/db/schema/pipelines.js')
const { closeQueues } = await import('../src/queue/index.js')
const { latestChanges } = await import('../src/modules/applications/pipeline.js')
const { newId } = await import('../src/lib/ids.js')

const run = Date.now()
let app: FastifyInstance
let cookie: string
let workspaceId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})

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
  await db.update(applications).set({ projectId: newId() }).where(eq(applications.id, created.json().id))
  return { appId: created.json().id, serviceId: service.json().id }
}

async function deploy(
  serviceId: string,
  sha: string,
  over: Partial<typeof deployments.$inferInsert> = {},
): Promise<void> {
  await db.insert(deployments).values({
    workspaceId,
    serviceId,
    environment: 'production',
    version: `v-${newId().slice(-6)}`,
    commitSha: sha,
    status: 'healthy',
    strategy: 'rolling',
    triggeredBy: { kind: 'manual', userId: newId() },
    ...over,
  })
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-served@example.com`, password: 'correct-horse-battery', name: 'served' },
  })
  expect(registered.statusCode).toBe(201)
  cookie = registered.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  workspaceId = me.json().workspaces[0].id
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('latestChanges → servedHere', () => {
  it('marks only commits this environment of this application ran healthy, at any age', async () => {
    const mine = await makeApp('Served')
    const other = await makeApp('Elsewhere')

    const longAgo = new Date(Date.now() - 1000 * 60 * 60 * 24 * 365).toISOString()
    await deploy(mine.serviceId, SHAS[1]!, { createdAt: longAgo }) // served, a year ago
    await deploy(mine.serviceId, SHAS[2]!, { status: 'failed' }) // tried, never served
    await deploy(mine.serviceId, SHAS[3]!, { environment: 'staging' }) // another environment
    await deploy(other.serviceId, SHAS[4]!) // another application, same sha
    // a hundred newer failures: no page limit may hide the year-old one
    for (let i = 0; i < 100; i++) await deploy(mine.serviceId, SHAS[0]!, { status: 'failed' })

    const [row] = await db.select().from(applications).where(eq(applications.id, mine.appId))
    const envs = await db.select().from(appEnvironments).where(eq(appEnvironments.appId, mine.appId))
    const production = envs.find((e) => e.slot === 'production')!
    const result = await latestChanges(row!, production, 10)

    const served = Object.fromEntries(result.items.map((c) => [c.sha, c.servedHere]))
    expect(served).toEqual({
      [SHAS[0]!]: false,
      [SHAS[1]!]: true,
      [SHAS[2]!]: false,
      [SHAS[3]!]: false,
      [SHAS[4]!]: false,
    })
    // no build ran for any of them: `deployed` keeps meaning "the build finished"
    expect(result.items.every((c) => c.deployed === false)).toBe(true)
  })

  it('names the RELEASE each environment serves on the application (liveEnvironments.releaseId)', async () => {
    const mine = await makeApp('Release')
    const [row] = await db.select().from(applications).where(eq(applications.id, mine.appId))
    const [rel] = await db
      .insert(releases)
      .values({ workspaceId, projectId: row!.projectId!, runId: newId(), number: 7, version: 'r7', commitSha: SHAS[0]!, repo: 'acme/shop' })
      .returning({ id: releases.id })
    const older = new Date(Date.now() - 3_600_000).toISOString()
    await deploy(mine.serviceId, SHAS[1]!, { createdAt: older }) // a manual version, replaced
    await deploy(mine.serviceId, SHAS[0]!, { releaseId: rel!.id }) // production now runs release #7
    await deploy(mine.serviceId, SHAS[2]!, { environment: 'staging' }) // staging: a manual version

    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${mine.appId}` }))
    expect(res.statusCode, res.body).toBe(200)
    const live = Object.fromEntries(
      (res.json().liveEnvironments as Array<{ environment: string; releaseId: string | null }>).map((e) => [e.environment, e.releaseId]),
    )
    expect(live).toEqual({ production: rel!.id, staging: null })
  })
})
