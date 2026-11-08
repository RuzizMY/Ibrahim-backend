import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { ciJobPolicies, ciProjectSettings, ciSettings } from '../src/db/schema/ci-insights.js'
import { supportCaseEvents, supportCases } from '../src/db/schema/support.js'
import { gitConnections, pipelineRuns, projects } from '../src/db/schema/pipelines.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/CI.md — `/ci/*` over real run rows. Worth asserting end to end: a job
 * that failed and then passed on the same commit comes back flaky with the
 * reason; executions page and filter; a job that deploys cannot be approved for
 * automatic retry; cost stays null until an admin sets a rate; and one
 * workspace cannot read another's runs.
 *
 * Postgres + Redis required; migration 0093 applied.
 */

const stamp = Date.now()
let app: FastifyInstance

interface Actor {
  cookie: string
  workspaceId: string
}
let owner: Actor
let outsider: Actor
let projectId: string

const as = (a: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: a.cookie, 'x-workspace-id': a.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${stamp}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  return { cookie, workspaceId: me.json().workspaces[0].id }
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

function runRow(n: number, sha: string, unit: 'success' | 'error', at: number) {
  return {
    projectId,
    workspaceId: owner.workspaceId,
    number: n,
    trigger: 'push' as const,
    commit: { sha, shortSha: sha.slice(0, 7), branch: 'main' },
    status: unit === 'success' ? ('ready' as const) : ('error' as const),
    createdAt: minutesAgo(at + 1),
    startedAt: minutesAgo(at),
    finishedAt: minutesAgo(at - 3),
    durationMs: 180_000,
    jobs: [
      {
        id: 'unit',
        name: 'Unit tests',
        status: unit,
        startedAt: minutesAgo(at),
        finishedAt: minutesAgo(at - 2),
        runner: { host: 'build-01', label: 'node-20', image: 'node:20-bookworm', worker: 'w1' },
        steps: [{ name: 'test', status: unit, tests: { total: 10, passed: unit === 'success' ? 10 : 9, failed: unit === 'success' ? 0 : 1, skipped: 0, durationMs: 1000 } }],
      },
    ],
  }
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('ci-owner')
  outsider = await register('ci-outsider')
  const [conn] = await db
    .insert(gitConnections)
    .values({ workspaceId: owner.workspaceId, provider: 'github', authType: 'pat', accountLogin: 'acme', baseUrl: 'http://127.0.0.1:1' })
    .returning()
  const [project] = await db
    .insert(projects)
    .values({
      workspaceId: owner.workspaceId,
      slug: `ci-${stamp}`,
      name: 'web',
      gitConnectionId: conn!.id,
      repo: 'acme/web',
      webhookToken: `tok-${stamp}`,
      pipelineSource: {
        type: 'visual',
        definition: {
          jobs: [
            { id: 'unit', runsOn: 'node-20', steps: [{ name: 'test', run: 'npm test' }] },
            { id: 'ship', runsOn: 'node-20', needs: ['unit'], steps: [{ uses: 'deploy', with: { environment: 'production' } }] },
          ],
        },
      },
    })
    .returning()
  projectId = project!.id
  await db.insert(pipelineRuns).values([
    runRow(1, 'aaaaaaaaaaaa', 'error', 100),
    runRow(2, 'aaaaaaaaaaaa', 'success', 90),
    runRow(3, 'bbbbbbbbbbbb', 'error', 80),
    runRow(4, 'bbbbbbbbbbbb', 'success', 70),
    runRow(5, 'cccccccccccc', 'success', 60),
  ])
})

afterAll(async () => {
  await db.delete(pipelineRuns).where(eq(pipelineRuns.workspaceId, owner.workspaceId))
  await db.delete(ciJobPolicies).where(eq(ciJobPolicies.workspaceId, owner.workspaceId))
  await db.delete(ciSettings).where(eq(ciSettings.workspaceId, owner.workspaceId))
  await db.delete(ciProjectSettings).where(eq(ciProjectSettings.workspaceId, owner.workspaceId))
  await db.delete(supportCaseEvents).where(eq(supportCaseEvents.workspaceId, owner.workspaceId))
  await db.delete(supportCases).where(eq(supportCases.workspaceId, owner.workspaceId))
  await db.delete(projects).where(eq(projects.workspaceId, owner.workspaceId))
  await db.delete(gitConnections).where(eq(gitConnections.workspaceId, owner.workspaceId))
  await app.close()
  await closeQueues()
  await closeAllPools()
  await closeDb()
})

describe('/ci', () => {
  it('summarises the window with flaky evidence and null cost', async () => {
    const res = await app.inject(as(owner, { method: 'GET', url: '/api/v1/ci/summary' }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.kpis.executions).toBe(5)
    expect(body.kpis.failures).toBe(2)
    expect(body.kpis.flakyJobs).toBe(1)
    expect(body.kpis.estimatedCost).toBeNull()
    expect(body.series.length).toBeGreaterThan(0)
  })

  it('classifies the job flaky and says why', async () => {
    const res = await app.inject(as(owner, { method: 'GET', url: '/api/v1/ci/jobs' }))
    const [job] = res.json().items
    expect(job.jobId).toBe('unit')
    expect(job.health).toBe('flaky')
    expect(job.reasons.join(' ')).toContain('same commit twice')
    expect(job.projectName).toBe('web')
  })

  it('pages and filters executions; runners group by host', async () => {
    const flaky = await app.inject(as(owner, { method: 'GET', url: '/api/v1/ci/executions?flaky=true' }))
    expect(flaky.json().total).toBe(2)
    const runners = await app.inject(as(owner, { method: 'GET', url: '/api/v1/ci/runners' }))
    expect(runners.json().runners.map((r: { host: string }) => r.host)).toEqual(['build-01'])
  })

  it('refuses to approve auto-retry for a job that deploys', async () => {
    const bad = await app.inject(as(owner, { method: 'PUT', url: `/api/v1/ci/policies/${projectId}/ship`, payload: { autoRetry: true } }))
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('job_not_retryable')
    const ok = await app.inject(as(owner, { method: 'PUT', url: `/api/v1/ci/policies/${projectId}/unit`, payload: { autoRetry: true, maxRetries: 2 } }))
    expect(ok.statusCode).toBe(200)
    const jobs = await app.inject(as(owner, { method: 'GET', url: '/api/v1/ci/jobs' }))
    expect(jobs.json().items[0].autoRetry).toEqual({ enabled: true, maxRetries: 2 })
  })

  it('costs appear once a rate is set', async () => {
    const put = await app.inject(as(owner, { method: 'PUT', url: '/api/v1/ci/settings', payload: { costPerMinute: 0.5, currency: 'USD' } }))
    expect(put.statusCode).toBe(200)
    const res = await app.inject(as(owner, { method: 'GET', url: '/api/v1/ci/summary' }))
    expect(res.json().kpis.estimatedCost).toBeGreaterThan(0)
  })

  it('summarises a run in sentences', async () => {
    const [run] = await db.select().from(pipelineRuns).where(and(eq(pipelineRuns.projectId, projectId), eq(pipelineRuns.number, 3))).limit(1)
    const res = await app.inject(as(owner, { method: 'GET', url: `/api/v1/ci/runs/${run!.id}/summary` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().lines[0].text).toMatch(/^Build failed after 3m 0s/)
  })

  it('judges a build as one ship verdict, and names what it could not check', async () => {
    const runOf = async (n: number) =>
      (await db.select().from(pipelineRuns).where(and(eq(pipelineRuns.projectId, projectId), eq(pipelineRuns.number, n))).limit(1))[0]!
    const failed = await app.inject(as(owner, { method: 'GET', url: `/api/v1/ci/runs/${(await runOf(3)).id}/verdict` }))
    expect(failed.statusCode).toBe(200)
    expect(failed.json()).toMatchObject({ verdict: 'hold', runNumber: 3 })
    const green = await app.inject(as(owner, { method: 'GET', url: `/api/v1/ci/runs/${(await runOf(5)).id}/verdict` }))
    const body = green.json()
    expect(body.verdict).toBe('ship')
    expect(body.headline).toContain('Not checked')
    expect(body.checks.map((c: { id: string }) => c.id)).toEqual(['build', 'tests', 'scan', 'load_test', 'incidents', 'error_budget'])
    expect(body.unchecked).toContain('Load test')
    const other = await app.inject(as(outsider, { method: 'GET', url: `/api/v1/ci/runs/${(await runOf(5)).id}/verdict` }))
    expect(other.statusCode).toBe(404)
  })

  it('a window is bounded and another workspace sees nothing', async () => {
    const wide = await app.inject(
      as(owner, { method: 'GET', url: `/api/v1/ci/summary?from=${encodeURIComponent(minutesAgo(200 * 24 * 60))}` }),
    )
    expect(wide.statusCode).toBe(400)
    const other = await app.inject(as(outsider, { method: 'GET', url: '/api/v1/ci/summary' }))
    expect(other.json().kpis.executions).toBe(0)
  })

  it('PR comments are on for a pipeline nobody configured, and can be turned off', async () => {
    const before = await app.inject(as(owner, { method: 'GET', url: `/api/v1/ci/projects/${projectId}/settings` }))
    expect(before.statusCode).toBe(200)
    expect(before.json().prComments).toBe(true)
    const off = await app.inject(as(owner, { method: 'PUT', url: `/api/v1/ci/projects/${projectId}/settings`, payload: { prComments: false } }))
    expect(off.json().prComments).toBe(false)
    const list = await app.inject(as(owner, { method: 'GET', url: '/api/v1/ci/pr-comments' }))
    expect(list.json().disabledProjects).toEqual([projectId])
    const other = await app.inject(as(outsider, { method: 'GET', url: `/api/v1/ci/projects/${projectId}/settings` }))
    expect(other.statusCode).toBe(404)
  })

  it('refuses to post a PR comment for a build that was not a pull request', async () => {
    const [run] = await db.select().from(pipelineRuns).where(and(eq(pipelineRuns.projectId, projectId), eq(pipelineRuns.number, 3))).limit(1)
    const res = await app.inject(as(owner, { method: 'POST', url: `/api/v1/ci/runs/${run!.id}/pr-comment` }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('not_a_pull_request')
  })

  it('opens ONE case for a flaky job, and the jobs table points at it', async () => {
    const first = await app.inject(as(owner, { method: 'POST', url: `/api/v1/ci/jobs/${projectId}/unit/case`, payload: {} }))
    expect(first.statusCode).toBe(201)
    const body = first.json()
    expect(body.created).toBe(true)
    const [row] = await db.select().from(supportCases).where(eq(supportCases.id, body.case.id)).limit(1)
    expect(row!.title).toBe('CI: Unit tests is flaky (web)')
    expect(row!.type).toBe('bug')
    const again = await app.inject(as(owner, { method: 'POST', url: `/api/v1/ci/jobs/${projectId}/unit/case`, payload: {} }))
    expect(again.statusCode).toBe(200)
    expect(again.json().case.id).toBe(body.case.id)
    const jobs = await app.inject(as(owner, { method: 'GET', url: '/api/v1/ci/jobs' }))
    expect(jobs.json().items[0].openCase.id).toBe(body.case.id)
  })

  it('evaluates a ci alert rule over the same runs', async () => {
    const res = await app.inject(
      as(owner, {
        method: 'POST',
        url: '/api/v1/alert-rules/preview',
        payload: {
          name: 'CI failures',
          severity: 'warning',
          condition: { query: { kind: 'ci', check: 'failures', projectId, window: '24h' }, operator: '>', threshold: 0, evaluateEvery: '5m' },
        },
      }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().value).toBe(2)
  })
})

describe('docs/CI_GAPS.md B4 · B5 over real runs', () => {
  it('prices a build only with a rate, and says nothing about a runtime it cannot see', async () => {
    const [run] = await db.select().from(pipelineRuns).where(and(eq(pipelineRuns.projectId, projectId), eq(pipelineRuns.number, 5))).limit(1)
    const res = await app.inject(as(owner, { method: 'GET', url: `/api/v1/ci/runs/${run!.id}/cost` }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.build.minutes).toBe(2)
    // no application behind this project: no runtime, and no PR compare to read
    expect(body.runtime).toBeNull()
    expect(body.change).toBeNull()
    expect(body.lines[0].text).toMatch(/^Build: 2 runner min/)
    const foreign = await app.inject(as(outsider, { method: 'GET', url: `/api/v1/ci/runs/${run!.id}/cost` }))
    expect(foreign.statusCode).toBe(404)
  })

  it('suggests retrying the flaky step, refuses a stale hash, and applies once', async () => {
    const list = await app.inject(as(owner, { method: 'GET', url: `/api/v1/ci/projects/${projectId}/suggestions` }))
    expect(list.statusCode).toBe(200)
    const report = list.json()
    expect(report.applicable).toBe(true)
    const retry = report.items.find((s: { id: string }) => s.id === 'retry_flaky_step:unit:0')
    expect(retry.patch).toMatchObject({ op: 'step_retry', attempts: 2 })
    expect(retry.diff.some((l: { op: string; text: string }) => l.op === '+' && l.text.includes('attempts: 2'))).toBe(true)

    const stale = await app.inject(
      as(owner, { method: 'POST', url: `/api/v1/ci/projects/${projectId}/suggestions/apply`, payload: { suggestionId: retry.id, hash: 'nope' } }),
    )
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('pipeline_changed')

    const applied = await app.inject(
      as(owner, { method: 'POST', url: `/api/v1/ci/projects/${projectId}/suggestions/apply`, payload: { suggestionId: retry.id, hash: report.hash } }),
    )
    expect(applied.statusCode).toBe(200)
    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1)
    const def = (project!.pipelineSource as { definition: { jobs: Array<{ steps: Array<{ retry?: { attempts: number } }> }> } }).definition
    expect(def.jobs[0]!.steps[0]!.retry?.attempts).toBe(2)

    // the step now retries, so the suggestion is gone — and replaying it is refused
    const again = await app.inject(
      as(owner, { method: 'POST', url: `/api/v1/ci/projects/${projectId}/suggestions/apply`, payload: { suggestionId: retry.id, hash: applied.json().hash } }),
    )
    expect(again.statusCode).toBe(409)
    expect(again.json().error.code).toBe('suggestion_stale')
  })
})
