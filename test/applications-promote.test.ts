import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { appDeployApprovals, appEnvironments, applications } from '../src/db/schema/applications.js'
import { pipelineRuns, releases } from '../src/db/schema/pipelines.js'
import { newId } from '../src/lib/ids.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * POST /applications/:id/deploy with `releaseId` — promote the image another
 * environment runs, through every guard the Deploy button has. Postgres + Redis
 * required. Only the paths that end before provisioning are exercised here:
 * refusals, the production confirmation, and the approval gate.
 */

const run = Date.now()

let app: FastifyInstance
let cookie: string
let workspaceId: string
let appId: string
const projectId = newId()

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})
const deploy = (payload: Record<string, unknown>) =>
  app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/applications/${appId}/deploy`,
      headers: { 'idempotency-key': newId() },
      payload,
    }),
  )

async function release(over: Partial<typeof releases.$inferInsert> = {}): Promise<typeof releases.$inferSelect> {
  const [runRow] = await db
    .insert(pipelineRuns)
    .values({ projectId, workspaceId, number: Math.floor(Math.random() * 1e6), trigger: 'manual', status: 'ready' })
    .returning({ id: pipelineRuns.id })
  const [row] = await db
    .insert(releases)
    .values({
      workspaceId,
      projectId,
      runId: runRow!.id,
      number: Math.floor(Math.random() * 1e6),
      version: 'abc123def456',
      commitSha: 'abc123def4567890abc123def4567890abc123de',
      repo: 'acme/shop',
      ...over,
    })
    .returning()
  return row!
}

let production: typeof appEnvironments.$inferSelect

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-promote@example.com`, password: 'correct-horse-battery', name: 'promote' },
  })
  expect(registered.statusCode).toBe(201)
  cookie = registered.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  workspaceId = me.json().workspaces[0].id

  const created = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/applications', payload: { name: `Promote ${run}` } }),
  )
  expect(created.statusCode, created.body).toBe(201)
  appId = created.json().id
  await db.update(applications).set({ projectId }).where(eq(applications.id, appId))
  const envs = await db.select().from(appEnvironments).where(eq(appEnvironments.appId, appId))
  production = envs.find((e) => e.slot === 'production')!
  expect(production).toBeTruthy()
})

afterAll(async () => {
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('promote a release through the application deploy route', () => {
  it('refuses a release combined with a commit or a branch', async () => {
    const r = await release()
    const res = await deploy({ environmentId: production.id, releaseId: r.id, sha: 'abcdef1', confirmEnvironment: production.name })
    expect(res.statusCode).toBe(400)
  })

  it('still asks a browser session to type production back', async () => {
    const r = await release()
    const res = await deploy({ environmentId: production.id, releaseId: r.id })
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('confirmation_required')
  })

  it('refuses a revoked release and one another project built', async () => {
    const revoked = await release({ status: 'revoked' })
    const a = await deploy({ environmentId: production.id, releaseId: revoked.id, confirmEnvironment: production.name })
    expect(a.statusCode).toBe(409)
    expect(a.json().error.code).toBe('release_revoked')

    const foreign = await release({ projectId: newId() })
    const b = await deploy({ environmentId: production.id, releaseId: foreign.id, confirmEnvironment: production.name })
    expect(b.statusCode).toBe(400)
    expect(b.json().error.code).toBe('release_project_mismatch')
  })

  it('turns into an approval request for the release build on a gated environment', async () => {
    await db.update(appEnvironments).set({ requiresApproval: true }).where(eq(appEnvironments.id, production.id))
    const r = await release()
    const res = await deploy({ environmentId: production.id, releaseId: r.id, confirmEnvironment: production.name })
    expect(res.statusCode, res.body).toBe(202)
    expect(res.json().phase).toBe('awaiting_approval')
    const [approval] = await db
      .select()
      .from(appDeployApprovals)
      .where(and(eq(appDeployApprovals.environmentId, production.id), eq(appDeployApprovals.status, 'pending')))
    // gated on the release's own build and commit, so approving deploys that image
    expect(approval!.runId).toBe(r.runId)
    expect(approval!.commitSha).toBe(r.commitSha)
  })
})
