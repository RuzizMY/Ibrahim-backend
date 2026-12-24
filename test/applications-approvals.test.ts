import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { and, eq } from 'drizzle-orm'
import { appDeployApprovals, appEnvironments, applications } from '../src/db/schema/applications.js'
import { pipelineRuns } from '../src/db/schema/pipelines.js'
import { checkApproval, settleApproval } from '../src/modules/applications/approvals.js'
import { newId } from '../src/lib/ids.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_6 A7 acceptance (§11). Postgres + Redis required.
 *
 * The claim under test is the phase's "done when": switching an application from
 * Simple to Safe makes the next production deploy block for approval, and
 * approving it releases exactly the commit that was approved.
 */

const run = Date.now()

let app: FastifyInstance
let cookie: string
let workspaceId: string
let appId: string
let productionId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})

beforeAll(async () => {
  app = await buildApp()
  await app.ready()

  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-approver@example.com`, password: 'correct-horse-battery', name: 'approver' },
  })
  expect(registered.statusCode).toBe(201)
  cookie = registered.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  workspaceId = me.json().workspaces[0].id

  const target = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: {
        name: `approval-target-${run}`,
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
        name: `approval-svc-${run}`,
        targetId: target.json().id,
        strategy: 'rolling',
        deployConfig: { deployScript: 'echo deploy' },
      },
    }),
  )
  expect(service.statusCode, service.body).toBe(201)

  const created = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/applications',
      payload: { name: `Approval App ${run}`, serviceId: service.json().id },
    }),
  )
  expect(created.statusCode, created.body).toBe(201)
  appId = created.json().id
  productionId = created.json().environments[0].id
})

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('templates (§11)', () => {
  it('previews a switch without changing anything', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/pipeline/template`,
        payload: { template: 'safe', environmentId: productionId },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().applied).toBe(false)
    expect(res.json().environment.requiresApproval).toBe(true)
    expect(res.json().notes.length).toBeGreaterThan(0)

    // preview means preview: the environment is untouched until apply
    const envs = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/environments` }))
    expect(envs.json().items[0].requiresApproval).toBe(false)
  })

  it('applying Safe turns the approval gate on for the environment', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/pipeline/template`,
        payload: { template: 'safe', environmentId: productionId, apply: true },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().applied).toBe(true)

    const envs = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/environments` }))
    expect(envs.json().items[0].requiresApproval).toBe(true)
  })
})

describe('the approval gate', () => {
  let approvalId: string

  it('turns the Deploy button into a request instead of a deploy', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/deploy`,
        payload: { environmentId: productionId, sha: 'abc123def456', confirmEnvironment: 'production' },
      }),
    )
    expect(res.statusCode, res.body).toBe(202)
    const body = res.json()
    expect(body.phase).toBe('awaiting_approval')
    expect(body.deploymentId).toBeNull()
    expect(body.approval.status).toBe('pending')
    approvalId = body.approval.id
  })

  it('does not stack a second request for the same commit', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/deploy`,
        payload: { environmentId: productionId, sha: 'abc123def456', confirmEnvironment: 'production' },
      }),
    )
    expect(res.statusCode).toBe(202)
    expect(res.json().approval.id).toBe(approvalId)

    const list = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/approvals` }))
    expect(list.json().items.filter((a: { status: string }) => a.status === 'pending')).toHaveLength(1)
  })

  it('records the commit the approval is for', async () => {
    const list = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/approvals` }))
    const pending = list.json().items.find((a: { id: string }) => a.id === approvalId)
    expect(pending.commitSha).toBe('abc123def456')
    expect(pending.environmentId).toBe(productionId)
  })

  it('releases on approval and marks the request decided', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/approvals/${approvalId}/approve`,
        payload: { reason: 'release 1.2.0' },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(['approved', 'consumed']).toContain(res.json().approval.status)
    expect(res.json().approval.decidedBy).toBeTruthy()
  })

  it('refuses to decide the same request twice', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/approvals/${approvalId}/reject`,
        payload: {},
      }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('already_decided')
  })

  it('rejects a request without deploying anything', async () => {
    const requested = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/deploy`,
        payload: { environmentId: productionId, sha: 'feed0000cafe', confirmEnvironment: 'production' },
      }),
    )
    expect(requested.statusCode).toBe(202)
    const id = requested.json().approval.id

    const rejected = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/approvals/${id}/reject`,
        payload: { reason: 'not this one' },
      }),
    )
    expect(rejected.statusCode, rejected.body).toBe(200)
    expect(rejected.json().status).toBe('rejected')
    expect(rejected.json().reason).toBe('not this one')

    const deployments = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/deployments` }))
    expect(deployments.json().items.every((d: { commitSha: string }) => d.commitSha !== 'feed0000cafe')).toBe(true)
  })

  it('a redeploy after a settings change asks for approval too', async () => {
    const res = await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/applications/${appId}/environments/${productionId}/vars`,
        payload: { vars: [{ key: 'GATED_FLAG', value: 'on' }], redeploy: true, confirmEnvironment: 'production' },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().deploy.phase).toBe('awaiting_approval')
    expect(res.json().deploy.deploymentId).toBeNull()
    expect(res.json().deploy.approval.status).toBe('pending')
  })

  it('deploys without a request once the gate is off again', async () => {
    const off = await app.inject(
      asOwner({
        method: 'PATCH',
        url: `/api/v1/applications/${appId}/environments/${productionId}`,
        payload: { requiresApproval: false },
      }),
    )
    expect(off.statusCode).toBe(200)

    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/applications/${appId}/deploy`,
        payload: { environmentId: productionId, sha: '0000feed1234', confirmEnvironment: 'production' },
      }),
    )
    expect(res.statusCode).toBe(202)
    expect(res.json().phase).not.toBe('awaiting_approval')
  })
})

describe('pipeline view (§10)', () => {
  it('offers the four templates and marks the current one', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/pipeline` }))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.templates.map((t: { id: string }) => t.id)).toEqual(['simple', 'automatic', 'safe', 'enterprise'])
    expect(body.templates.find((t: { current: boolean }) => t.current).id).toBe('safe')
    // no repository bound → nothing to edit, and the view says so instead of 500ing
    expect(body.sourceType).toBe('none')
  })
})

describe('an approval for a deploy that only queued a build', () => {
  async function rows() {
    const [appRow] = await db.select().from(applications).where(eq(applications.id, appId)).limit(1)
    const [env] = await db.select().from(appEnvironments).where(eq(appEnvironments.id, productionId)).limit(1)
    return { appRow: appRow!, env: { ...env!, requiresApproval: true } }
  }

  async function approvedRow(commitSha: string) {
    const [row] = await db
      .insert(appDeployApprovals)
      .values({ workspaceId, appId, environmentId: productionId, commitSha, branch: 'main', status: 'approved' })
      .returning()
    return row!
  }

  it('is handed to the run and spent by its deploy step, not asked for twice', async () => {
    const { appRow, env } = await rows()
    const approval = await approvedRow('')
    const runId = newId()
    await db.insert(pipelineRuns).values({
      id: runId,
      projectId: newId(),
      workspaceId,
      number: 1,
      trigger: 'manual',
      commit: { sha: 'b0b0b0b0c0ffee' },
    })

    await settleApproval(approval, { runId, deploymentId: null })
    const [after] = await db.select().from(appDeployApprovals).where(eq(appDeployApprovals.id, approval.id))
    expect(after!.status).toBe('approved')
    expect(after!.runId).toBe(runId)
    // a blank "next commit" approval is pinned to the commit the run builds
    expect(after!.commitSha).toBe('b0b0b0b0c0ffee')

    // the run's deploy step consults the gate with that commit: allowed, no new request
    const verdict = await checkApproval({ app: appRow, environment: env, runId, sha: 'b0b0b0b0c0ffee' })
    expect(verdict.allow).toBe(true)
    expect(verdict.approval?.id).toBe(approval.id)

    // and it cannot release a different commit
    const other = await checkApproval({ app: appRow, environment: env, sha: 'dddddddddddd' })
    expect(other.allow).toBe(false)
    await db
      .delete(appDeployApprovals)
      .where(and(eq(appDeployApprovals.environmentId, productionId), eq(appDeployApprovals.commitSha, 'dddddddddddd')))
  })

  it('is spent at once when the deploy made a deployment', async () => {
    const approval = await approvedRow('1111aaaa2222')
    await settleApproval(approval, { runId: null, deploymentId: null })
    const [after] = await db.select().from(appDeployApprovals).where(eq(appDeployApprovals.id, approval.id))
    expect(after!.status).toBe('consumed')
  })
})
