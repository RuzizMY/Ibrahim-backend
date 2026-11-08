import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, FastifyRequest, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { appPreviews, applications } from '../src/db/schema/applications.js'
import { gitConnections, pipelineRuns, projects } from '../src/db/schema/pipelines.js'
import { closeQueues, getQueue } from '../src/queue/index.js'
import { closePreviews, previewHost, previewName, requestPreview } from '../src/modules/applications/previews.js'
import { prCommentBody, previewText } from '../src/modules/ci-insights/pr-comments.js'
import { parsePrClosed } from '../src/modules/pipelines/webhooks.js'

/**
 * docs/CI_GAPS.md B6 — PR preview environments. Postgres + Redis required; no
 * cluster: the claims are about what is ASKED of a target, and what is refused
 * before anything is asked.
 *   - a fork never gets a preview; neither does a PR past the open limit
 *   - a target that cannot remove a preview again is refused at settings time
 *   - a closed PR queues the removal of exactly its own previews
 *   - names stay DNS labels; the comment says what the preview is doing
 */

describe('pure pieces', () => {
  it('names a preview as a DNS label that fits in 63', () => {
    expect(previewName('web', 42)).toBe('web-pr-42')
    expect(previewName('My_App', 7)).toBe('my-app-pr-7')
    const long = previewName('a'.repeat(80), 12345)
    expect(long.length).toBeLessThanOrEqual(63)
    expect(long.endsWith('-pr-12345')).toBe(true)
    expect(previewHost('preview.example.com', 42)).toBe('pr-42.preview.example.com')
  })

  const req = (headers: Record<string, string>) => ({ headers }) as unknown as FastifyRequest
  it('reads a closed or merged PR from each provider, and nothing else', () => {
    expect(parsePrClosed('github', req({ 'x-github-event': 'pull_request' }), { action: 'closed', pull_request: { number: 4, merged: true } })).toEqual({ number: 4, reason: 'merged' })
    expect(parsePrClosed('github', req({ 'x-github-event': 'pull_request' }), { action: 'closed', pull_request: { number: 4, merged: false } })).toEqual({ number: 4, reason: 'closed' })
    expect(parsePrClosed('github', req({ 'x-github-event': 'pull_request' }), { action: 'opened', pull_request: { number: 4 } })).toBeNull()
    expect(parsePrClosed('gitlab', req({ 'x-gitlab-event': 'Merge Request Hook' }), { object_attributes: { action: 'merge', iid: 9, id: 99999 } })).toEqual({ number: 9, reason: 'merged' })
    expect(parsePrClosed('bitbucket', req({ 'x-event-key': 'pullrequest:rejected' }), { pullrequest: { id: 3 } })).toEqual({ number: 3, reason: 'closed' })
    expect(parsePrClosed('bitbucket', req({ 'x-event-key': 'pullrequest:updated' }), { pullrequest: { id: 3 } })).toBeNull()
  })

  it('says on the PR what the preview is doing', () => {
    const p = { status: 'live', url: 'https://pr-4.preview.example.com', runNumber: 12, error: null, removedReason: null }
    expect(previewText(p)).toBe('🚀 **Preview:** https://pr-4.preview.example.com (build #12)')
    expect(previewText({ ...p, url: null })).toContain('no preview domain is set')
    expect(previewText({ ...p, status: 'removed', removedReason: 'merged' })).toContain('pull request merged')
    expect(previewText({ ...p, status: 'refused', error: 'fork' })).toContain('not created — fork')
    const body = prCommentBody({ runNumber: 12, status: 'ready', shortSha: 'abc', lines: [], buildUrl: 'https://x', preview: p })
    expect(body).toContain('**Preview:** https://pr-4')
  })
})

const stamp = Date.now()
let app: FastifyInstance
let cookie: string
let workspaceId: string
let appId: string
let projectId: string
let sshTargetId: string
let kubeTargetId: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie, 'x-workspace-id': workspaceId, ...(opts.headers ?? {}) },
})

async function prRun(number: number, pr: number, fork: boolean | undefined) {
  const [row] = await db
    .insert(pipelineRuns)
    .values({
      projectId,
      workspaceId,
      number,
      trigger: 'pr',
      status: 'ready',
      commit: { sha: `${pr}`.padEnd(40, 'a'), shortSha: 'aaaaaaa', branch: `feature-${pr}`, message: 'm', author: 'a', authorAvatar: null, pr: { number: pr, url: null }, ...(fork === undefined ? {} : { fork }) },
      jobs: [],
    })
    .returning()
  return row!
}

const previewOf = async (pr: number) =>
  (await db.select().from(appPreviews).where(and(eq(appPreviews.appId, appId), eq(appPreviews.prNumber, pr))).limit(1))[0]

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${stamp}-preview@example.com`, password: 'correct-horse-battery', name: 'preview' },
  })
  expect(registered.statusCode).toBe(201)
  cookie = registered.headers['set-cookie'] as string
  workspaceId = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json().workspaces[0].id

  const ssh = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: { name: `pv-ssh-${stamp}`, type: 'ssh', config: { host: '127.0.0.1', port: 22, user: 'deploy' }, secrets: { sshPassword: 'x' } },
    }),
  )
  expect(ssh.statusCode, ssh.body).toBe(201)
  sshTargetId = ssh.json().id
  const kube = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: { name: `pv-kube-${stamp}`, type: 'kubernetes', config: { namespace: 'apps' }, secrets: { kubeconfig: 'apiVersion: v1\nkind: Config' } },
    }),
  )
  expect(kube.statusCode, kube.body).toBe(201)
  kubeTargetId = kube.json().id

  const service = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/services-deploy',
      payload: { name: `pv-svc-${stamp}`, targetId: sshTargetId, strategy: 'rolling', deployConfig: { deployScript: 'echo deploy' } },
    }),
  )
  expect(service.statusCode, service.body).toBe(201)
  const created = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/applications',
      payload: { name: `Preview App ${stamp}`, serviceId: service.json().id, environments: ['staging', 'production'] },
    }),
  )
  expect(created.statusCode, created.body).toBe(201)
  appId = created.json().id

  const [conn] = await db
    .insert(gitConnections)
    .values({ workspaceId, provider: 'github', authType: 'pat', accountLogin: 'acme', baseUrl: 'http://127.0.0.1:1' })
    .returning()
  const [project] = await db
    .insert(projects)
    .values({
      workspaceId,
      slug: `pv-${stamp}`,
      name: 'web',
      gitConnectionId: conn!.id,
      repo: 'acme/web',
      webhookToken: `pv-tok-${stamp}`,
      pipelineSource: { type: 'visual', definition: { jobs: [{ id: 'unit', runsOn: 'node-20', steps: [{ name: 'test', run: 'npm test' }] }] } },
    })
    .returning()
  projectId = project!.id
  await db.update(applications).set({ projectId }).where(eq(applications.id, appId))
})

afterAll(async () => {
  await getQueue('app-previews').drain().catch(() => {})
  await db.delete(appPreviews).where(eq(appPreviews.workspaceId, workspaceId))
  await db.delete(pipelineRuns).where(eq(pipelineRuns.workspaceId, workspaceId))
  await app.close()
  await closeQueues()
  await closeDb()
})

describe('/applications/:id/previews', () => {
  it('starts off, and says the pipeline does not build pull requests', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/previews` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ settings: { enabled: false }, pipelineRunsOnPullRequests: false, previews: [] })
  })

  it('refuses a target where a preview could not be removed again', async () => {
    const res = await app.inject(
      asOwner({ method: 'PUT', url: `/api/v1/applications/${appId}/previews/settings`, payload: { enabled: true, targetId: sshTargetId } }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('preview_target_unsupported')
  })

  it('turns on for a Kubernetes target with a wildcard base domain', async () => {
    const res = await app.inject(
      asOwner({
        method: 'PUT',
        url: `/api/v1/applications/${appId}/previews/settings`,
        payload: { enabled: true, targetId: kubeTargetId, baseDomain: 'Preview.Example.com', maxOpen: 1 },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ settings: { enabled: true, baseDomain: 'preview.example.com', ttlHours: 72 }, refusal: null })
  })

  it('never previews a fork — nor a PR whose origin is unknown', async () => {
    await requestPreview({ projectId, workspaceId, runId: (await prRun(1, 5, true)).id })
    expect((await previewOf(5))).toMatchObject({ status: 'refused' })
    expect((await previewOf(5))!.error).toMatch(/fork/)
    await requestPreview({ projectId, workspaceId, runId: (await prRun(2, 6, undefined)).id })
    expect((await previewOf(6))!.status).toBe('refused')
  })

  it('queues a same-repository PR, refuses one past the open limit', async () => {
    await requestPreview({ projectId, workspaceId, runId: (await prRun(3, 7, false)).id })
    const seven = await previewOf(7)
    expect(seven).toMatchObject({ status: 'deploying', runNumber: 3 })
    expect(seven!.expiresAt).not.toBeNull()
    await requestPreview({ projectId, workspaceId, runId: (await prRun(4, 8, false)).id })
    expect((await previewOf(8))!.error).toMatch(/limit is 1/)
  })

  it('a closed PR queues the removal of its own preview only', async () => {
    expect(await closePreviews(projectId, 7, 'merged')).toBe(1)
    expect((await previewOf(7))!.status).toBe('removing')
    expect((await previewOf(8))!.status).toBe('refused')
    expect(await closePreviews(projectId, 999, 'closed')).toBe(0)
  })

  it('removes a preview by hand', async () => {
    const eight = await previewOf(8)
    const res = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/applications/${appId}/previews/${eight!.id}` }))
    expect(res.statusCode).toBe(202)
    const list = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/previews` }))
    expect(list.json().previews.length).toBe(4)
  })
})
