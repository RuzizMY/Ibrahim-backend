import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { gitConnections, pipelineLibraryItems, pipelineLibraryVersions, pipelineRuns, projects } from '../src/db/schema/pipelines.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/CI_GAPS.md G8 + G7 over the real routes: a library item is created,
 * versioned, found in a pipeline that pins it, diffed, and cannot be deleted
 * while pinned; a pipeline naming a missing version is refused at save; a debug
 * session refuses a fork and a job that did not fail. Postgres + Redis
 * required; migration 0098 applied.
 */

const stamp = Date.now()
let app: FastifyInstance
let owner: { cookie: string; workspaceId: string }
let projectId: string
let itemId: string

const as = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

const lintV1 = {
  name: `lint-${stamp}`,
  kind: 'step',
  description: 'eslint one folder',
  inputs: [{ name: 'dir', type: 'string', required: true }],
  definition: { steps: [{ name: 'lint', run: 'cd ${{ inputs.dir }} && npx eslint .' }] },
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${stamp}-lib@example.com`, password: 'correct-horse-battery', name: 'lib' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }
  const [conn] = await db
    .insert(gitConnections)
    .values({ workspaceId: owner.workspaceId, provider: 'github', authType: 'pat', accountLogin: 'acme', baseUrl: 'http://127.0.0.1:1' })
    .returning()
  const [project] = await db
    .insert(projects)
    .values({
      workspaceId: owner.workspaceId,
      slug: `lib-${stamp}`,
      name: 'web',
      gitConnectionId: conn!.id,
      repo: 'acme/web',
      webhookToken: `tok-lib-${stamp}`,
      pipelineSource: { type: 'visual', definition: { jobs: [{ id: 'build', steps: [{ run: 'true' }] }] } },
    })
    .returning()
  projectId = project!.id
})

afterAll(async () => {
  await db.delete(pipelineRuns).where(eq(pipelineRuns.workspaceId, owner.workspaceId))
  await db.delete(pipelineLibraryVersions).where(eq(pipelineLibraryVersions.workspaceId, owner.workspaceId))
  await db.delete(pipelineLibraryItems).where(eq(pipelineLibraryItems.workspaceId, owner.workspaceId))
  await db.delete(projects).where(eq(projects.workspaceId, owner.workspaceId))
  await db.delete(gitConnections).where(eq(gitConnections.workspaceId, owner.workspaceId))
  await app.close()
  await closeQueues()
  await closeAllPools()
  await closeDb()
})

describe('/pipeline-library', () => {
  it('creates v1 and refuses a duplicate name', async () => {
    const res = await app.inject(as({ method: 'POST', url: '/api/v1/pipeline-library', payload: lintV1 }))
    expect(res.statusCode).toBe(201)
    itemId = res.json().id
    expect(res.json()).toMatchObject({ ref: `ws/lint-${stamp}`, versions: [{ version: 1 }] })
    const again = await app.inject(as({ method: 'POST', url: '/api/v1/pipeline-library', payload: lintV1 }))
    expect(again.statusCode).toBe(409)
  })

  it('refuses an item that nests another or uses an undeclared input', async () => {
    const nested = await app.inject(
      as({ method: 'POST', url: '/api/v1/pipeline-library', payload: { ...lintV1, name: `n-${stamp}`, definition: { steps: [{ uses: 'ws/x@1' }] } } }),
    )
    expect(nested.json().error.code).toBe('library_nested')
    const undeclared = await app.inject(
      as({ method: 'POST', url: '/api/v1/pipeline-library', payload: { ...lintV1, name: `u-${stamp}`, inputs: [] } }),
    )
    expect(undeclared.json().error.code).toBe('undeclared_input')
  })

  it('publishes v2 and diffs it against v1', async () => {
    const res = await app.inject(
      as({
        method: 'POST',
        url: `/api/v1/pipeline-library/${itemId}/versions`,
        payload: { ...lintV1, definition: { steps: [{ name: 'lint', run: 'cd ${{ inputs.dir }} && npx eslint . --max-warnings=0' }] }, changelog: 'no warnings' },
      }),
    )
    expect(res.statusCode).toBe(201)
    expect(res.json().version).toBe(2)
    const diff = await app.inject(as({ method: 'GET', url: `/api/v1/pipeline-library/${itemId}/diff?from=1&to=2` }))
    expect(diff.json().lines.filter((l: { op: string }) => l.op !== ' ')).toHaveLength(2)
  })

  it('refuses a pipeline that pins a version that does not exist, and accepts one that does', async () => {
    const save = (version: number) =>
      app.inject(
        as({
          method: 'PATCH',
          url: `/api/v1/projects/${projectId}`,
          payload: {
            pipelineSource: {
              type: 'visual',
              definition: { jobs: [{ id: 'build', steps: [{ uses: `ws/lint-${stamp}@${version}`, with: { dir: 'web' } }] }] },
            },
          },
        }),
      )
    const missing = await save(9)
    expect(missing.json().error.code).toBe('unknown_library_ref')
    expect((await save(1)).statusCode).toBe(200)
  })

  it('takes the editor\'s YAML, GitHub spellings included, and hands it back', async () => {
    const source = `inputs:
  - name: node
    type: number
    default: 20
job:
  runs-on: node-\${{ inputs.node }}
  steps:
    - run: npm test
      timeout-minutes: 5
`
    const res = await app.inject(as({ method: 'POST', url: '/api/v1/pipeline-library', payload: { name: `ci-${stamp}`, kind: 'job', source } }))
    expect(res.statusCode).toBe(201)
    expect(res.json().versions[0].definition.job).toMatchObject({ runsOn: 'node-\${{ inputs.node }}', steps: [{ run: 'npm test', timeoutSeconds: 300 }] })
    const read = await app.inject(as({ method: 'GET', url: `/api/v1/pipeline-library/${res.json().id}` }))
    expect(read.json().versions[0].source).toMatch(/runsOn: node-/)
  })

  it('says who pins which version, and will not delete while pinned', async () => {
    const usage = await app.inject(as({ method: 'GET', url: `/api/v1/pipeline-library/${itemId}/usage` }))
    expect(usage.json()).toMatchObject({ latestVersion: 2, data: [{ projectId, version: 1, behind: 1 }] })
    const del = await app.inject(as({ method: 'DELETE', url: `/api/v1/pipeline-library/${itemId}` }))
    expect(del.statusCode).toBe(409)
    expect(del.json().error.code).toBe('library_in_use')
  })
})

describe('/runs/:runId/jobs/:jobId/debug', () => {
  const seedRun = async (n: number, over: Record<string, unknown>) => {
    const [run] = await db
      .insert(pipelineRuns)
      .values({
        projectId,
        workspaceId: owner.workspaceId,
        number: n,
        trigger: 'pr',
        commit: { sha: 'abc1234', shortSha: 'abc1234', branch: 'f', fork: true },
        status: 'error',
        jobs: [{ id: 'build', name: 'build', status: 'error', steps: [{ name: 'unit', status: 'error' }] }],
        ...over,
      } as never)
      .returning()
    return run!.id
  }

  it('refuses a fork pull request', async () => {
    const runId = await seedRun(1, {})
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/runs/${runId}/jobs/build/debug` }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('debug_fork')
  })

  it('refuses a build that did not fail', async () => {
    const runId = await seedRun(2, { status: 'ready', trigger: 'push' })
    const res = await app.inject(as({ method: 'POST', url: `/api/v1/runs/${runId}/jobs/build/debug` }))
    expect(res.json().error.code).toBe('debug_run_not_failed')
  })
})
