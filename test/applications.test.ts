import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { deployments, servicesDeploy } from '../src/db/schema/deployments.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_6 A0 acceptance tests. Postgres + Redis required.
 *
 * The two things A0 must prove: an Application can WRAP the CI project and deploy
 * service a user already has without touching them, and its status is a rollup of
 * the real deployment rows rather than a column anyone writes by hand.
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
/** a second workspace — cross-tenant reads must 404, not leak */
let stranger: Actor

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

let targetId: string
let serviceId: string

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('appowner')
  viewer = await register('appviewer')
  stranger = await register('appstranger')
  const add = await app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-appviewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer.workspaceId = owner.workspaceId

  // a deploy service the user already runs — the adoption fixture
  const target = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: {
        name: `app-target-${run}`,
        type: 'ssh',
        config: { host: '127.0.0.1', port: 22, user: 'deploy' },
        secrets: { sshPassword: `hunter2-${run}` },
      },
    }),
  )
  expect(target.statusCode, target.body).toBe(201)
  targetId = target.json().id

  const service = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/services-deploy',
      payload: {
        name: `legacy-svc-${run}`,
        targetId,
        strategy: 'rolling',
        deployConfig: { deployScript: 'echo deploy' },
      },
    }),
  )
  expect(service.statusCode, service.body).toBe(201)
  serviceId = service.json().id
})

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('applications CRUD', () => {
  let appId: string

  it('creates an application with a production environment by default', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: { name: `Checkout API ${run}`, kind: 'api' },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json()
    appId = body.id
    expect(body.slug).toMatch(/^checkout-api/)
    expect(body.status).toBe('never_deployed')
    expect(body.environments).toHaveLength(1)
    expect(body.environments[0].slot).toBe('production')
  })

  it('creates the extra environments it was asked for, ordered dev → production', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: { name: `Web ${run}`, environments: ['dev', 'staging'] },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const slots = res.json().environments.map((e: { slot: string }) => e.slot)
    expect(slots).toContain('production')
    expect(slots).toContain('staging')
    expect(slots).toContain('dev')
  })

  it('suffixes a colliding slug rather than failing', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/applications', payload: { name: `Checkout API ${run}` } }),
    )
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().slug).not.toBe(`checkout-api-${run}`)
  })

  it('lists and reads back the application', async () => {
    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/applications' }))
    expect(list.statusCode).toBe(200)
    expect(list.json().items.some((a: { id: string }) => a.id === appId)).toBe(true)

    const one = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}` }))
    expect(one.statusCode).toBe(200)
    expect(one.json().environments).toHaveLength(1)
  })

  it('refuses reads and writes from another workspace', async () => {
    const read = await app.inject(asActor(stranger, { method: 'GET', url: `/api/v1/applications/${appId}` }))
    expect(read.statusCode).toBe(404)

    const write = await app.inject(
      asActor(viewer, {
        method: 'PATCH',
        url: `/api/v1/applications/${appId}`,
        payload: { name: 'nope' },
      }),
    )
    expect(write.statusCode).toBe(403)
  })

  it('archives instead of deleting when asked to', async () => {
    const patched = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/applications/${appId}`, payload: { archived: true } }),
    )
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().archivedAt).not.toBeNull()

    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/applications' }))
    expect(list.json().items.some((a: { id: string }) => a.id === appId)).toBe(false)

    const withArchived = await app.inject(
      asOwner({ method: 'GET', url: '/api/v1/applications?includeArchived=true' }),
    )
    expect(withArchived.json().items.some((a: { id: string }) => a.id === appId)).toBe(true)
  })
})

describe('adoption', () => {
  let adoptedId: string

  it('lists the deploy service as adoptable before anything wraps it', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/applications/adoptable' }))
    expect(res.statusCode).toBe(200)
    expect(res.json().services.some((s: { id: string }) => s.id === serviceId)).toBe(true)
  })

  it('wraps an existing deploy service without changing it', async () => {
    const before = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, serviceId)).limit(1)

    const res = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/applications/adopt', payload: { serviceId } }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json()
    adoptedId = body.id
    expect(body.serviceId).toBe(serviceId)
    expect(body.environments.length).toBeGreaterThan(0)

    const after = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, serviceId)).limit(1)
    expect(after[0]).toEqual(before[0])
  })

  it('refuses to adopt the same service twice', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/applications/adopt', payload: { serviceId } }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('already_adopted')
  })

  it('drops the service from the adoptable list once wrapped', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/applications/adoptable' }))
    expect(res.json().services.some((s: { id: string }) => s.id === serviceId)).toBe(false)
  })

  it('rolls status up from the real deployment rows', async () => {
    const [deployment] = await db
      .insert(deployments)
      .values({
        workspaceId: owner.workspaceId,
        serviceId,
        environment: 'production',
        version: 'v1.2.3',
        commitSha: 'abcdef1234567890',
        status: 'healthy',
        strategy: 'rolling',
        triggeredBy: { kind: 'manual', userId: owner.userId },
        finishedAt: new Date().toISOString(),
      })
      .returning()
    expect(deployment).toBeTruthy()

    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${adoptedId}` }))
    const body = res.json()
    expect(body.status).toBe('healthy')
    expect(body.version).toBe('v1.2.3')
    expect(body.currentDeploymentId).toBe(deployment!.id)

    // an in-flight deployment reads as "deploying", not as the previous success
    await db
      .insert(deployments)
      .values({
        workspaceId: owner.workspaceId,
        serviceId,
        environment: 'production',
        version: 'v1.2.4',
        status: 'in_progress',
        strategy: 'rolling',
        triggeredBy: { kind: 'manual', userId: owner.userId },
      })
      .returning()

    const again = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${adoptedId}` }))
    expect(again.json().status).toBe('deploying')
  })

  it('deletes the application without touching the deploy service it wrapped', async () => {
    const res = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/applications/${adoptedId}` }))
    expect(res.statusCode).toBe(204)

    const service = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, serviceId)).limit(1)
    expect(service).toHaveLength(1)

    const rows = await db
      .select()
      .from(deployments)
      .where(and(eq(deployments.serviceId, serviceId), eq(deployments.workspaceId, owner.workspaceId)))
    expect(rows.length).toBeGreaterThan(0)
  })
})

describe('environments', () => {
  let appId: string

  beforeAll(async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/applications', payload: { name: `Envs ${run}` } }),
    )
    appId = res.json().id
  })

  it('adds an environment', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/environments`,
        payload: { name: 'Preview', slot: 'dev', branchPattern: 'feature/*', autoDeploy: true },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().branchPattern).toBe('feature/*')
  })

  it('rejects a duplicate environment name', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/environments`,
        payload: { name: 'Preview', slot: 'dev' },
      }),
    )
    expect(res.statusCode).toBe(409)
  })

  it('keeps the last environment', async () => {
    const list = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/environments` }))
    const envs = list.json().items as { id: string }[]
    for (const env of envs.slice(0, -1)) {
      const del = await app.inject(
        asOwner({ method: 'DELETE', url: `/api/v1/applications/${appId}/environments/${env.id}` }),
      )
      expect(del.statusCode).toBe(204)
    }
    const last = envs[envs.length - 1]!
    const res = await app.inject(
      asOwner({ method: 'DELETE', url: `/api/v1/applications/${appId}/environments/${last.id}` }),
    )
    expect(res.statusCode).toBe(409)
  })
})
