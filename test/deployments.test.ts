import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { deployments } from '../src/db/schema/deployments.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { deployDrivers, type DeployContext, type DeployDriver } from '../src/modules/deployments/drivers.js'
import { closeDeploymentRunner, processDeployment } from '../src/modules/deployments/runner.js'
import { resolveEnvVars, resolveGroupSecrets } from '../src/modules/deployments/service.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 10 acceptance tests. Postgres + Redis required; event-store assertions
 * self-skip when elasticsearch is down. Deploy strategies + health monitoring
 * run against a fake driver swapped into the (deliberately mutable) driver
 * registry — the real k8s/ssh drivers need cluster/sshd fixtures.
 */

const run = Date.now()
const SECRET_ENV_VALUE = `env-secret-value-${run}`
const GROUP_SECRET_VALUE = `group-secret-value-${run}`

let app: FastifyInstance
let esUp = false

// ---- actors -----------------------------------------------------------------------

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

// ---- fake driver + health fixture ---------------------------------------------------

interface FakeCall {
  kind: 'deploy' | 'weight' | 'promote'
  version: string
  weightPct?: number
  env: Record<string, string>
}
const fakeCalls: FakeCall[] = []
let fakeDeployError: string | null = null
const realSshDriver = deployDrivers.ssh

const fakeDriver: DeployDriver = {
  async test() {
    return { ok: true, message: 'fake ok' }
  },
  async deploy(ctx: DeployContext) {
    fakeCalls.push({ kind: 'deploy', version: ctx.deployment.version, env: { ...ctx.env } })
    ctx.log('system', `fake deploy ${ctx.deployment.version}`)
    ctx.log('stdout', `token=${ctx.env.SECRET_TOKEN ?? ''}`)
    if (fakeDeployError) throw new Error(fakeDeployError)
  },
  async setTrafficWeight(ctx, weightPct) {
    fakeCalls.push({ kind: 'weight', version: ctx.deployment.version, weightPct, env: {} })
  },
  async promote(ctx) {
    fakeCalls.push({ kind: 'promote', version: ctx.deployment.version, env: {} })
  },
}

// health endpoint the monitor probes — flip `healthOk` per test
let healthServer: Server
let healthPort = 0
let healthOk = true

const deployJob = (deploymentId: string) => ({
  data: { meta: { workspaceId: owner.workspaceId, enqueuedAt: new Date().toISOString() }, deploymentId },
})

const getDeployment = async (id: string) => {
  const [row] = await db.select().from(deployments).where(eq(deployments.id, id)).limit(1)
  return row
}

// ---- fixtures ------------------------------------------------------------------------

let targetId: string
let serviceId: string

async function createService(extra: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/services-deploy',
      payload: {
        name: `svc-${run}-${Math.random().toString(36).slice(2, 8)}`,
        targetId,
        strategy: 'rolling',
        deployConfig: { deployScript: 'echo deploy' },
        ...extra,
      },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

// ---- lifecycle -------------------------------------------------------------------------

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('deployowner')
  viewer = await register('deployviewer')
  const add = await app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-deployviewer@example.com`, role: 'viewer' },
    }),
  )
  expect(add.statusCode).toBe(201)
  viewer.workspaceId = owner.workspaceId

  esUp = await fetch(`${config.ES_URL}/_cluster/health`)
    .then((r) => r.ok)
    .catch(() => false)
  if (esUp) await bootstrapEventStore()

  deployDrivers.ssh = fakeDriver

  healthServer = createServer((_req, res) => {
    res.writeHead(healthOk ? 200 : 500, { 'content-type': 'text/plain' })
    res.end(healthOk ? 'ok' : 'boom')
  })
  await new Promise<void>((resolve) => healthServer.listen(0, '127.0.0.1', resolve))
  healthPort = (healthServer.address() as { port: number }).port
})

afterAll(async () => {
  deployDrivers.ssh = realSshDriver
  healthServer?.close()
  await app?.close()
  closeDeploymentRunner()
  await closeQueues()
  await closeDb()
})

// ---- targets (§13.1–13.2) ----------------------------------------------------------------

describe('deploy targets', () => {
  it('creates an ssh target with write-only secrets', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/deploy-targets',
        payload: {
          name: 'staging box',
          type: 'ssh',
          config: { host: '127.0.0.1', port: 22, user: 'deploy' },
          secrets: { sshPassword: `hunter2-${run}` },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json()
    targetId = body.id
    expect(body.secrets).toEqual({ sshPassword: { set: true } })
    expect(res.body).not.toContain(`hunter2-${run}`)
  })

  it('rejects an ssh target without credentials or host', async () => {
    const noCreds = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/deploy-targets',
        payload: { name: 'bad', type: 'ssh', config: { host: 'h', user: 'u' } },
      }),
    )
    expect(noCreds.statusCode).toBe(400)
    const noHost = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/deploy-targets',
        payload: { name: 'bad', type: 'ssh', secrets: { sshPassword: 'x' } },
      }),
    )
    expect(noHost.statusCode).toBe(400)
  })

  it('lists, patches and GETs masked', async () => {
    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/deploy-targets' }))
    expect(list.statusCode).toBe(200)
    expect(list.json().items.some((t: any) => t.id === targetId)).toBe(true)

    const patch = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/deploy-targets/${targetId}`, payload: { name: 'staging box 2' } }),
    )
    expect(patch.statusCode).toBe(200)
    expect(patch.json().name).toBe('staging box 2')
    expect(patch.json().secrets.sshPassword).toEqual({ set: true })
  })

  it('stub drivers respond to /test without crashing', async () => {
    const create = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/deploy-targets',
        payload: { name: 'vercel stub', type: 'vercel', secrets: { token: 'tok' } },
      }),
    )
    expect(create.statusCode).toBe(201)
    const test = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/deploy-targets/${create.json().id}/test` }),
    )
    expect(test.statusCode).toBe(200)
    expect(test.json()).toMatchObject({ ok: false })
    const del = await app.inject(
      asOwner({ method: 'DELETE', url: `/api/v1/deploy-targets/${create.json().id}` }),
    )
    expect(del.statusCode).toBe(204)
  })
})

// ---- services (§13.2) -----------------------------------------------------------------------

describe('deployable services', () => {
  it('creates a service and generates a slug', async () => {
    const svc = await createService()
    serviceId = svc.id
    expect(svc.slug).toMatch(/^svc-/)
    expect(svc.strategy).toBe('rolling')
    expect(svc.target).toMatchObject({ id: targetId, type: 'ssh' })
  })

  it('rejects canary strategy without steps', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/services-deploy',
        payload: { name: 'bad canary', targetId, strategy: 'canary' },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('cannot delete a target that a service uses', async () => {
    const res = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/deploy-targets/${targetId}` }))
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('target_in_use')
  })

  it('timeline starts empty', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/services-deploy/${serviceId}/timeline` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().environments).toEqual({ dev: null, staging: null, production: null })
  })
})

// ---- env vars & secret groups (§13.4) --------------------------------------------------------

describe('env vars and secret groups', () => {
  it('PUT then GET masks secret values', async () => {
    const put = await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/services-deploy/${serviceId}/env-vars?environment=production`,
        payload: {
          vars: [
            { key: 'APP_MODE', value: 'production', isSecret: false },
            { key: 'SECRET_TOKEN', value: SECRET_ENV_VALUE, isSecret: true },
          ],
        },
      }),
    )
    expect(put.statusCode, put.body).toBe(200)

    const get = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/services-deploy/${serviceId}/env-vars?environment=production` }),
    )
    expect(get.statusCode).toBe(200)
    const items = get.json().items
    expect(items.find((v: any) => v.key === 'APP_MODE')).toMatchObject({ isSecret: false, value: 'production' })
    expect(items.find((v: any) => v.key === 'SECRET_TOKEN')).toMatchObject({ isSecret: true, set: true })
    expect(get.body).not.toContain(SECRET_ENV_VALUE)

    // vault round-trip: the runner resolves the real value
    const resolved = await resolveEnvVars(serviceId, 'production')
    expect(resolved.env.SECRET_TOKEN).toBe(SECRET_ENV_VALUE)
    expect(resolved.secretValues).toContain(SECRET_ENV_VALUE)
  })

  it('secret groups: write-only keys, scope resolution', async () => {
    const create = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/secret-groups',
        payload: { name: 'workspace shared', scope: 'workspace' },
      }),
    )
    expect(create.statusCode, create.body).toBe(201)
    const groupId = create.json().id

    const putKey = await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/secret-groups/${groupId}/keys`,
        payload: { key: 'GROUP_KEY', value: GROUP_SECRET_VALUE },
      }),
    )
    expect(putKey.statusCode).toBe(204)

    const get = await app.inject(asOwner({ method: 'GET', url: `/api/v1/secret-groups/${groupId}` }))
    expect(get.json().keys).toEqual([{ key: 'GROUP_KEY', set: true }])
    expect(get.body).not.toContain(GROUP_SECRET_VALUE)

    // injection path used by pipeline runs (§13.4) + deploys
    const resolved = await resolveGroupSecrets(owner.workspaceId, { serviceId })
    expect(resolved.GROUP_KEY).toBe(GROUP_SECRET_VALUE)

    const delKey = await app.inject(
      asOwner({ method: 'DELETE', url: `/api/v1/secret-groups/${groupId}/keys/GROUP_KEY` }),
    )
    expect(delKey.statusCode).toBe(204)
    const after = await app.inject(asOwner({ method: 'GET', url: `/api/v1/secret-groups/${groupId}` }))
    expect(after.json().keys).toEqual([])

    // put the key back — the deploy test below asserts it lands in the env
    await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/secret-groups/${groupId}/keys`,
        payload: { key: 'GROUP_KEY', value: GROUP_SECRET_VALUE },
      }),
    )
  })

  it('deleting an env var removes it', async () => {
    await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/services-deploy/${serviceId}/env-vars?environment=production`,
        payload: { vars: [{ key: 'TO_DELETE', value: 'x', isSecret: false }] },
      }),
    )
    const del = await app.inject(
      asOwner({
        method: 'DELETE',
        url: `/api/v1/services-deploy/${serviceId}/env-vars/TO_DELETE?environment=production`,
      }),
    )
    expect(del.statusCode).toBe(204)
    const get = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/services-deploy/${serviceId}/env-vars?environment=production` }),
    )
    expect(get.json().items.some((v: any) => v.key === 'TO_DELETE')).toBe(false)
  })
})

// ---- deployments: status machine, logs, rollback (§13.3) --------------------------------------

describe('deployments', () => {
  let firstDeploymentId: string

  it('deploy → in_progress → healthy; env vars + secret groups injected; logs masked', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/services-deploy/${serviceId}/deploy`,
        payload: { environment: 'production', version: '1.0.0', commitSha: 'a'.repeat(40) },
      }),
    )
    expect(res.statusCode, res.body).toBe(202)
    const deployment = res.json()
    firstDeploymentId = deployment.id
    expect(deployment.status).toBe('pending')
    expect(deployment.triggeredBy).toEqual({ kind: 'manual', userId: owner.userId })

    await processDeployment(deployJob(deployment.id))
    const row = await getDeployment(deployment.id)
    expect(row?.status).toBe('healthy')
    expect(row?.startedAt).toBeTruthy()
    expect(row?.finishedAt).toBeTruthy()

    const call = fakeCalls.find((c) => c.kind === 'deploy' && c.version === '1.0.0')
    expect(call?.env.APP_MODE).toBe('production')
    expect(call?.env.SECRET_TOKEN).toBe(SECRET_ENV_VALUE)
    expect(call?.env.GROUP_KEY).toBe(GROUP_SECRET_VALUE)

    // §22.7: streamed log lines are secret-scrubbed (replay from the SSE buffer)
    const messages = await app.realtime.replay(`deployment:${deployment.id}`, '0-0')
    const raw = messages.map((m) => m.data).join('\n')
    expect(raw).toContain('fake deploy 1.0.0')
    expect(raw).not.toContain(SECRET_ENV_VALUE)
    expect(raw).toContain('***')

    // audit of the deploy trigger (§4.5)
    const audits = await db
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'deployment.trigger')))
    expect(audits.length).toBeGreaterThan(0)
  })

  it('timeline shows the live version per environment', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/services-deploy/${serviceId}/timeline` }))
    expect(res.json().environments.production).toMatchObject({ version: '1.0.0' })
    expect(res.json().environments.staging).toBeNull()
  })

  it('driver failure → failed with error', async () => {
    fakeDeployError = 'image pull backoff'
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/services-deploy/${serviceId}/deploy`,
        payload: { environment: 'production', version: '1.0.1-bad' },
      }),
    )
    await processDeployment(deployJob(res.json().id))
    fakeDeployError = null
    const row = await getDeployment(res.json().id)
    expect(row?.status).toBe('failed')
    expect(row?.error).toContain('image pull backoff')
  })

  it('health check failing past threshold → unhealthy → auto-rollback deployment created', async () => {
    const svc = await createService({
      autoRollback: true,
      healthCheck: {
        type: 'http',
        path: '/health',
        port: healthPort,
        host: '127.0.0.1',
        intervalSeconds: 1,
        failureThreshold: 2,
      },
    })

    // seed a previous healthy deployment to roll back to
    healthOk = true
    const good = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/services-deploy/${svc.id}/deploy`,
        payload: { environment: 'production', version: 'v-good' },
      }),
    )
    await processDeployment(deployJob(good.json().id))
    expect((await getDeployment(good.json().id))?.status).toBe('healthy')

    // broken version: probes fail past failureThreshold
    healthOk = false
    const bad = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/services-deploy/${svc.id}/deploy`,
        payload: { environment: 'production', version: 'v-bad' },
      }),
    )
    await processDeployment(deployJob(bad.json().id))
    const badRow = await getDeployment(bad.json().id)
    expect(badRow?.status).toBe('unhealthy')

    // §13.3 auto-rollback: a NEW rollback deployment targeting the previous version
    const rows = await db.select().from(deployments).where(eq(deployments.serviceId, svc.id))
    const rollback = rows.find((r) => (r.triggeredBy as any).kind === 'rollback')
    expect(rollback).toBeTruthy()
    expect(rollback?.version).toBe('v-good')
    expect((rollback?.triggeredBy as any).fromDeploymentId).toBe(bad.json().id)

    // processing the rollback restores health and marks the bad one rolled_back
    healthOk = true
    await processDeployment(deployJob(rollback!.id))
    expect((await getDeployment(rollback!.id))?.status).toBe('healthy')
    expect((await getDeployment(bad.json().id))?.status).toBe('rolled_back')
  })

  it('canary steps progress and promote', async () => {
    const svc = await createService({
      strategy: 'canary',
      canary: { steps: [{ weightPct: 25, holdMinutes: 0 }, { weightPct: 50, holdMinutes: 0 }] },
    })
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/services-deploy/${svc.id}/deploy`,
        payload: { environment: 'staging', version: 'v-canary' },
      }),
    )
    const before = fakeCalls.length
    await processDeployment(deployJob(res.json().id))
    expect((await getDeployment(res.json().id))?.status).toBe('healthy')
    const calls = fakeCalls.slice(before)
    expect(calls.map((c) => c.kind)).toEqual(['deploy', 'weight', 'weight', 'promote'])
    expect(calls.filter((c) => c.kind === 'weight').map((c) => c.weightPct)).toEqual([25, 50])
  })

  it('manual rollback endpoint restores the previous version, audit-logged', async () => {
    // second healthy version on the main service so v2 → v1 is possible
    const v2 = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/services-deploy/${serviceId}/deploy`,
        payload: { environment: 'production', version: '2.0.0' },
      }),
    )
    await processDeployment(deployJob(v2.json().id))
    expect((await getDeployment(v2.json().id))?.status).toBe('healthy')

    // a production rollback from a browser session must name the environment
    const unconfirmed = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/deployments/${v2.json().id}/rollback` }),
    )
    expect(unconfirmed.statusCode).toBe(400)
    expect(unconfirmed.json().error.code).toBe('confirmation_required')

    const rollback = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/deployments/${v2.json().id}/rollback`, payload: { confirmEnvironment: 'production' } }),
    )
    expect(rollback.statusCode, rollback.body).toBe(202)
    expect(rollback.json().version).toBe('1.0.0')
    expect(rollback.json().triggeredBy).toEqual({ kind: 'rollback', fromDeploymentId: v2.json().id })

    await processDeployment(deployJob(rollback.json().id))
    expect((await getDeployment(rollback.json().id))?.status).toBe('healthy')
    expect((await getDeployment(v2.json().id))?.status).toBe('rolled_back')

    const timeline = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/services-deploy/${serviceId}/timeline` }),
    )
    expect(timeline.json().environments.production.version).toBe('1.0.0')

    const audits = await db
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'deployment.rollback')))
    expect(audits.length).toBeGreaterThan(0)
  })

  it('rollback with no previous healthy deployment → 409', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/deployments/${firstDeploymentId}/rollback`, payload: { confirmEnvironment: 'production' } }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('no_rollback_target')
  })

  it('lists deployments with filters', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/deployments?serviceId=${serviceId}&environment=production` }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().items.length).toBeGreaterThanOrEqual(3)
    const statuses = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/deployments?serviceId=${serviceId}&status=failed` }),
    )
    expect(statuses.json().items.every((d: any) => d.status === 'failed')).toBe(true)
  })

  it('viewer cannot deploy or rollback (403)', async () => {
    const deploy = await app.inject(
      asActor(viewer, {
        method: 'POST',
        url: `/api/v1/services-deploy/${serviceId}/deploy`,
        payload: { environment: 'production', version: '3.0.0' },
      }),
    )
    expect(deploy.statusCode).toBe(403)
    expect(deploy.json().error.code).toBe('insufficient_role')

    const rollback = await app.inject(
      asActor(viewer, { method: 'POST', url: `/api/v1/deployments/${firstDeploymentId}/rollback` }),
    )
    expect(rollback.statusCode).toBe(403)

    // read access is fine
    const list = await app.inject(asActor(viewer, { method: 'GET', url: '/api/v1/deployments' }))
    expect(list.statusCode).toBe(200)
  })

  it('deployment events feed annotations endpoint (event store)', async (ctx) => {
    if (!esUp) return ctx.skip()
    await esClient.indices.refresh({ index: 'ibrahim-events' }).catch(() => {})
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/events/deployments?serviceId=${serviceId}` }),
    )
    expect(res.statusCode).toBe(200)
    const kinds = res.json().items.map((e: any) => e.kind)
    expect(kinds).toContain('deployment.healthy')
    expect(res.json().items.every((e: any) => e.payload?.serviceId === serviceId)).toBe(true)
  })
})
