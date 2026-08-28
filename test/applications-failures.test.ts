import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { deployments, envVars, servicesDeploy } from '../src/db/schema/deployments.js'
import { classifyFailure, closeExplain } from '../src/modules/applications/explain.js'
import { closeAppLogs } from '../src/modules/applications/logs.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_6 A3 acceptance tests — the failure UX (§14) and two-mode logs (§15).
 *
 * The acceptance criterion from the plan is literal: deleting DATABASE_URL and
 * deploying must yield the §14 screen, and the fix button must add the variable
 * back. That is what the first two tests do — classify a real failed deployment
 * row, then press the button and assert the env var exists.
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
let viewer: Actor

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

let serviceId = ''
let appId = ''
let productionEnvId = ''
let productionEnvName = ''
let deploymentId = ''

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('failowner')
  viewer = await register('failviewer')
  const add = await app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-failviewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer.workspaceId = owner.workspaceId

  const target = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: {
        name: `fail-target-${run}`,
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
      payload: {
        name: `fail-svc-${run}`,
        targetId: target.json().id,
        strategy: 'rolling',
        deployConfig: { deployScript: 'echo deploy', port: 3000 },
      },
    }),
  )
  expect(service.statusCode, service.body).toBe(201)
  serviceId = service.json().id

  const created = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/applications',
      payload: {
        name: `Shop ${run}`,
        kind: 'api',
        serviceId,
        config: { port: 3000, startCommand: 'npm start' },
      },
    }),
  )
  expect(created.statusCode, created.body).toBe(201)
  const body = created.json()
  appId = body.id
  const production = body.environments.find((e: { slot: string }) => e.slot === 'production')
  productionEnvId = production.id
  productionEnvName = production.name

  // the failure this suite explains: a real deployment row that died at boot
  const [deployment] = await db
    .insert(deployments)
    .values({
      workspaceId: owner.workspaceId,
      serviceId,
      environment: 'production',
      version: 'v1',
      status: 'failed',
      strategy: 'rolling',
      triggeredBy: { kind: 'manual', userId: owner.userId },
      error: 'Error: DATABASE_URL is not defined',
      finishedAt: new Date().toISOString(),
    })
    .returning()
  deploymentId = deployment!.id
})

afterAll(async () => {
  await app?.close()
  closeExplain()
  closeAppLogs()
  await closeQueues()
  await closeDb()
})

describe('failure classification (§14)', () => {
  it('turns a raw error into what / why / fix', async () => {
    const row = await classifyFailure({
      workspaceId: owner.workspaceId,
      appId,
      deploymentId,
      environmentId: productionEnvId,
      phase: 'deploying',
      source: 'deployment',
      error: 'Error: DATABASE_URL is not defined',
    })
    expect(row).not.toBeNull()
    expect(row!.cause).toBe('missing_env_var')
    expect(row!.what).toContain('DATABASE_URL')
    expect(row!.why.length).toBeGreaterThan(0)
    expect((row!.fix as { action: string; params: Record<string, string> }).action).toBe('add_env_var')
    expect((row!.fix as { params: Record<string, string> }).params.key).toBe('DATABASE_URL')
  })

  it('classifies one attempt once — a re-run updates, never duplicates', async () => {
    await classifyFailure({
      workspaceId: owner.workspaceId,
      appId,
      deploymentId,
      environmentId: productionEnvId,
      phase: 'deploying',
      source: 'deployment',
      error: 'Error: DATABASE_URL is not defined',
    })
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/failures` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().items).toHaveLength(1)
  })

  it('resolves a failure by deployment id, and by "latest"', async () => {
    const byDeployment = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/failures/${deploymentId}` }),
    )
    expect(byDeployment.statusCode).toBe(200)
    expect(byDeployment.json().failure.cause).toBe('missing_env_var')

    const latest = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/failures/latest` }),
    )
    expect(latest.json().failure.id).toBe(byDeployment.json().failure.id)
  })
})

describe('fix automatically (§14, §38 rule 8)', () => {
  let failureId = ''

  beforeAll(async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/failures/latest` }))
    failureId = res.json().failure.id
  })

  it('refuses a production change without the typed confirmation', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/failures/${failureId}/autofix`,
        payload: { value: 'postgres://db/app' },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('confirmation_required')
  })

  it('refuses when the value the fix needs is missing', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/failures/${failureId}/autofix`,
        payload: { confirmEnvironment: productionEnvName },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('value_required')
  })

  it('is not available to a viewer', async () => {
    const res = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/applications/${appId}/failures/${failureId}/autofix`,
        payload: { value: 'postgres://db/app', confirmEnvironment: productionEnvName },
      }),
    )
    expect(res.statusCode).toBe(403)
  })

  it('adds the missing variable back and records who fixed it', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/failures/${failureId}/autofix`,
        payload: { value: 'postgres://db/app', confirmEnvironment: productionEnvName },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.action).toBe('add_env_var')
    expect(body.applied).toBe(true)
    expect(body.redeployRequired).toBe(true)
    expect(body.failure.resolvedAt).not.toBeNull()

    const [stored] = await db
      .select()
      .from(envVars)
      .where(
        and(eq(envVars.serviceId, serviceId), eq(envVars.environment, 'production'), eq(envVars.key, 'DATABASE_URL')),
      )
    expect(stored).toBeDefined()
    // a connection string is secret material: the row holds NULL, the vault holds it
    expect(stored!.isSecret).toBe(true)
    expect(stored!.value).toBeNull()
  })

  it('leaves the explanation itself untouched after the fix', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/failures/${deploymentId}` }),
    )
    const failure = res.json().failure
    expect(failure.what).toContain('DATABASE_URL')
    expect(failure.cause).toBe('missing_env_var')
    expect(failure.resolvedBy.action).toBe('add_env_var')
  })
})

describe('two-mode logs (§15)', () => {
  it('summarizes the latest attempt in plain sentences', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/logs?mode=simple` }),
    )
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.mode).toBe('simple')
    expect(body.deploymentId).toBe(deploymentId)
    expect(body.cause).toBe('missing_env_var')
    expect(body.sentences.length).toBeGreaterThan(0)
    expect(body.sentences.length).toBeLessThanOrEqual(3)
  })

  it('returns the raw stream and its live channel in technical mode', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/logs?mode=technical` }),
    )
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.mode).toBe('technical')
    expect(Array.isArray(body.lines)).toBe(true)
    expect(body.channel).toBe(`deployment:${deploymentId}`)
    expect(body.live).toBe(false)
  })

  it('is workspace-scoped like every other application read', async () => {
    const stranger = await register('failstranger')
    const res = await app.inject(
      asActor(stranger, { method: 'GET', url: `/api/v1/applications/${appId}/logs` }),
    )
    expect(res.statusCode).toBe(404)
  })
})

describe('service wiring', () => {
  it('did not touch the deploy service the application wraps', async () => {
    const [service] = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, serviceId))
    expect((service!.deployConfig as { deployScript?: string }).deployScript).toBe('echo deploy')
  })
})
