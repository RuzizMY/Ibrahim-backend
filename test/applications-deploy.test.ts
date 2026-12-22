import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { servicesDeploy } from '../src/db/schema/deployments.js'
import { pipelineRuns, projects } from '../src/db/schema/pipelines.js'
import { buildSimplePipeline, generateDockerfile } from '../src/modules/applications/provision.js'
import { phaseOf } from '../src/modules/applications/timeline.js'
import { expandStepTemplates } from '../src/modules/pipelines/runner.js'
import { closeQueues } from '../src/queue/index.js'
import { closeTimeline } from '../src/modules/applications/timeline.js'

/**
 * PLAN_6 A2 acceptance tests — Magic Deploy, the generated pipeline, the managed
 * registry naming and the timeline.
 *
 * The build itself is NOT executed here: that is `pipelines.test.ts`'s job and it
 * needs docker. What A2 must prove is that pressing Deploy writes the right rows
 * and hands off to the shipped engines — and that the image name is namespaced
 * per workspace, which is the bug that made two tenants collide on one tag.
 */

const run = Date.now()

let app: FastifyInstance
let gitServer: Server
let gitBase = ''
let connectionId = ''
let targetId = ''

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let stranger: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})
const asOwner = (opts: InjectOptions): InjectOptions => asActor(owner, opts)

const SHA = 'b'.repeat(40)

const REPO_FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'shop',
    scripts: { build: 'next build', start: 'next start', test: 'vitest run' },
    dependencies: { next: '15.0.0' },
  }),
  'pnpm-lock.yaml': 'lockfileVersion: 9\n',
}

async function startGitMock(): Promise<void> {
  gitServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
    const commit = {
      sha: SHA,
      commit: { message: 'feat: ship it', author: { name: 'Dev', date: new Date().toISOString() } },
      author: { login: 'dev', avatar_url: null },
    }
    if (url.pathname === '/user') return send(200, { login: 'acme-bot' })
    if (url.pathname === '/user/repos') {
      return send(200, [{ id: 1, full_name: 'acme/shop', default_branch: 'main', private: true, html_url: '' }])
    }
    if (url.pathname === '/repos/acme/shop/commits') return send(200, [commit])
    if (url.pathname === `/repos/acme/shop/commits/${SHA}`) return send(200, commit)
    if (url.pathname === '/repos/acme/shop/branches') return send(200, [{ name: 'main', commit: { sha: SHA } }])
    if (url.pathname === '/repos/acme/shop/hooks' && req.method === 'POST') return send(201, { id: 99 })
    const contents = /^\/repos\/acme\/shop\/contents\/(.+)$/.exec(url.pathname)
    if (contents) {
      const file = REPO_FILES[decodeURIComponent(contents[1]!)]
      return file === undefined ? send(404, { message: 'Not Found' }) : send(200, file)
    }
    send(404, { message: `no mock for ${req.method} ${url.pathname}` })
  })
  await new Promise<void>((resolve) => gitServer.listen(0, '127.0.0.1', resolve))
  gitBase = `http://127.0.0.1:${(gitServer.address() as { port: number }).port}`
}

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

beforeAll(async () => {
  await startGitMock()
  app = await buildApp()
  await app.ready()
  owner = await register('deployowner')
  stranger = await register('deploystranger')

  const conn = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/git-connections',
      payload: { provider: 'github', authType: 'pat', token: `ghp_${run}`, baseUrl: gitBase },
    }),
  )
  expect(conn.statusCode, conn.body).toBe(201)
  connectionId = conn.json().id

  const target = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/deploy-targets',
      payload: {
        name: `a2-target-${run}`,
        type: 'ssh',
        config: { host: '127.0.0.1', port: 22, user: 'deploy' },
        secrets: { sshPassword: `hunter2-${run}` },
      },
    }),
  )
  expect(target.statusCode, target.body).toBe(201)
  targetId = target.json().id
})

afterAll(async () => {
  gitServer?.close()
  await app?.close()
  closeTimeline()
  await closeQueues()
  await closeDb()
})

// ---- pure generators ----------------------------------------------------------------

describe('the Simple template', () => {
  it('installs, tests, builds, writes a Dockerfile, packages and deploys', () => {
    const def = buildSimplePipeline({
      imageRef: 'registry.test:5000/ws-1/shop:{version}',
      config: { installCommand: 'pnpm install', buildCommand: 'pnpm run build', startCommand: 'pnpm run start', port: 3000 },
      detected: { language: 'node', testCommand: 'pnpm test', nodeVersion: '20.11.0' },
      environment: 'production',
      branches: ['main'],
      rootDir: '',
    })
    const steps = def.jobs[0]!.steps
    expect(steps.map((s) => s.uses ?? s.name)).toEqual([
      'checkout',
      'Install dependencies',
      'Run tests',
      'Build',
      'Prepare container image',
      'docker-build',
      'docker-push',
      'deploy',
    ])
    expect(def.jobs[0]!.runsOn).toBe('node-20')
    expect(steps.find((s) => s.uses === 'docker-push')!.with!.tags).toBe('registry.test:5000/ws-1/shop:{version}')
  })

  it('lets a committed Dockerfile own the build instead of duplicating it', () => {
    const def = buildSimplePipeline({
      imageRef: 'registry.test:5000/ws-1/api:{version}',
      config: { port: 8000 },
      detected: { language: 'python', dockerfilePath: 'Dockerfile' },
      environment: 'production',
      branches: ['main'],
      rootDir: '',
    })
    const steps = def.jobs[0]!.steps
    expect(steps.map((s) => s.uses)).toEqual(['checkout', 'docker-build', 'docker-push', 'deploy'])
    expect(steps.find((s) => s.uses === 'docker-build')!.with!.dockerfile).toBe('Dockerfile')
  })

  it('omits steps that would run nothing', () => {
    const def = buildSimplePipeline({
      imageRef: 'r/ws/x:{version}',
      config: {},
      detected: { language: 'node' },
      environment: 'production',
      branches: ['main'],
      rootDir: '',
    })
    const names = def.jobs[0]!.steps.map((s) => s.name)
    expect(names).not.toContain('Install dependencies')
    expect(names).not.toContain('Run tests')
  })

  it('generates a runnable Dockerfile per language', () => {
    expect(generateDockerfile('node', { startCommand: 'node server.js', port: 4000 }, '22')).toContain('FROM node:22-slim')
    expect(generateDockerfile('python', { startCommand: 'uvicorn main:app' }, null)).toContain('pip install')
    expect(generateDockerfile('static', {}, null)).toContain('nginx')
    // the context is the whole checkout, so a subfolder app steps into its folder
    expect(generateDockerfile('node', { startCommand: 'pnpm run start' }, '20', 'apps/web')).toContain(
      'COPY . .\nWORKDIR /app/apps/web',
    )
  })

  it('names a committed Dockerfile relative to the context it is built from', () => {
    const base = {
      imageRef: 'registry/app:{version}',
      environment: 'production',
      branches: ['main'],
      rootDir: 'backend',
    }
    const build = (config: object, detected: object) =>
      buildSimplePipeline({ ...base, config, detected } as never).jobs[0]!.steps.find((s) => s.uses === 'docker-build')!
        .with

    const own = build({}, { dockerfilePath: 'backend/Dockerfile.prod', dockerContext: 'backend' })
    expect(own).toMatchObject({ context: 'backend', dockerfile: 'Dockerfile.prod' })

    const root = build({}, { dockerfilePath: 'backend/Dockerfile', dockerContext: '' })
    expect(root).toMatchObject({ dockerfile: 'backend/Dockerfile' })
    expect(root).not.toHaveProperty('context')

    // an empty path in the reviewed config opts out of the detected file
    const off = build({ dockerfilePath: '' }, { dockerfilePath: 'backend/Dockerfile', language: 'python' })
    expect(off).not.toHaveProperty('dockerfile')
  })
})

describe('image tag templating', () => {
  it('resolves {version} to the same 12 chars the deploy handler uses', () => {
    const out = expandStepTemplates(
      { tags: 'registry.test:5000/ws-1/shop:{version}', other: ['a-{shortSha}'] },
      { sha: SHA, branch: 'main' },
    )
    expect(out!.tags).toBe(`registry.test:5000/ws-1/shop:${SHA.slice(0, 12)}`)
    expect(out!.other).toEqual([`a-${SHA.slice(0, 7)}`])
  })
})

describe('the 8-phase projection', () => {
  it('takes the latest phase until a terminal one lands', () => {
    expect(phaseOf([{ phase: 'building', status: 'running' }, { phase: 'packaging', status: 'success' }])).toBe(
      'packaging',
    )
    // a late straggler must not un-fail a failed deploy
    expect(
      phaseOf([
        { phase: 'building', status: 'running' },
        { phase: 'failed', status: 'failed' },
        { phase: 'deploying', status: 'running' },
      ]),
    ).toBe('failed')
    expect(phaseOf([])).toBe('pending')
  })
})

// ---- the deploy button ---------------------------------------------------------------

describe('Magic Deploy', () => {
  let appId = ''
  let slug = ''

  it('creates an application bound to the repo', async () => {
    const detected = (
      await app.inject(
        asOwner({
          method: 'POST',
          url: '/api/v1/applications/detect',
          payload: { connectionId, repo: 'acme/shop' },
        }),
      )
    ).json()

    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: {
          name: `Shop ${run}`,
          kind: 'web',
          detected,
          config: {
            installCommand: detected.installCommand,
            buildCommand: detected.buildCommand,
            startCommand: detected.startCommand,
            port: detected.port,
          },
          source: { connectionId, repo: 'acme/shop', defaultBranch: 'main' },
          targetId,
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    appId = res.json().id
    slug = res.json().slug
    expect(res.json().environments[0].targetId).toBe(targetId)
  })

  it('provisions and queues a build on first deploy', async () => {
    const unconfirmed = await app.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/deploy` }))
    expect(unconfirmed.statusCode).toBe(400)
    expect(unconfirmed.json().error.code).toBe('confirmation_required')
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/deploy`, payload: { confirmEnvironment: 'production' } }))
    expect(res.statusCode, res.body).toBe(202)
    const body = res.json()
    expect(body.runId).toBeTruthy()
    expect(body.phase).toBe('queued')

    const [runRow] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, body.runId))
    expect(runRow?.status).toBe('queued')
    expect((runRow?.commit as { sha: string }).sha).toBe(SHA)
  })

  it('generated a visual pipeline on the shipped project row', async () => {
    const detail = (await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}` }))).json()
    const [project] = await db.select().from(projects).where(eq(projects.id, detail.projectId))
    const source = project!.pipelineSource as {
      type: string
      definition: {
        jobs: { steps: { uses?: string; name?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }[] }[]
      }
    }
    expect(source.type).toBe('visual')
    const steps = source.definition.jobs[0]!.steps
    // this repo has no Dockerfile, so the generated one is written mid-build
    expect(steps.map((s) => s.uses ?? s.name)).toEqual([
      'checkout',
      'Install dependencies',
      'Run tests',
      'Build',
      // PLAN_11 R6 §30 — a Next.js build's hashed assets are kept per release
      'publish-static',
      'Prepare container image',
      'docker-build',
      'docker-push',
      'deploy',
    ])
    expect(steps.find((s) => s.name === 'Prepare container image')!.run).toContain('FROM node:20-slim')
    // R6 — the build is told where its assets will be served from, and the step
    // that publishes them names the directory this framework writes them to
    expect(steps.find((s) => s.name === 'Build')!.env!.ASSET_PREFIX).toContain(`/assets/${detail.projectId}`)
    expect(steps.find((s) => s.uses === 'publish-static')!.with).toMatchObject({
      path: '.next/static',
      urlPath: '_next/static',
    })
    expect(steps.find((s) => s.uses === 'docker-push')!.with!.tags).toContain(`ws-${owner.workspaceId}`)
    expect(project!.branchRules).toEqual([{ pattern: 'main', environment: 'production', autoDeploy: true }])
  })

  it('namespaces the image per workspace so two tenants cannot collide on one tag', async () => {
    const detail = (await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}` }))).json()
    const [service] = await db.select().from(servicesDeploy).where(eq(servicesDeploy.id, detail.serviceId))
    const cfg = service!.deployConfig as { image: string }
    expect(cfg.image).toBe(`registry.test:5000/ws-${owner.workspaceId}/${slug}:{version}`)
    expect(service!.projectId).toBe(detail.projectId)
    // the detected port became a probe, not a guessed HTTP path
    expect(service!.healthCheck).toEqual({ type: 'tcp', port: 3000 })
  })

  it('is idempotent — a second deploy reuses the same service', async () => {
    const before = (await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}` }))).json()
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/deploy`, payload: { confirmEnvironment: 'production' } }))
    expect(res.statusCode, res.body).toBe(202)
    const after = (await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}` }))).json()
    expect(after.serviceId).toBe(before.serviceId)
  })

  it('deploys without cache when asked, and a retry asks again rather than inheriting it', async () => {
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/deploy`, payload: { confirmEnvironment: 'production', noCache: true } }),
    )
    expect(res.statusCode, res.body).toBe(202)
    const [run] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, res.json().runId))
    expect((run!.commit as { noCache?: boolean }).noCache).toBe(true)
    expect((run!.commit as { sha: string }).sha).toBe(SHA)

    // a finished run can be built again; "without cache" is asked per build
    await db.update(pipelineRuns).set({ status: 'error' }).where(eq(pipelineRuns.id, run!.id))
    const plain = await app.inject(asOwner({ method: 'POST', url: `/api/v1/runs/${run!.id}/retry` }))
    expect(plain.statusCode, plain.body).toBe(202)
    const [again] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, plain.json().id))
    expect((again!.commit as { noCache?: boolean }).noCache).toBeUndefined()
    expect((again!.commit as { sha: string }).sha).toBe(SHA)

    await db.update(pipelineRuns).set({ status: 'error' }).where(eq(pipelineRuns.id, again!.id))
    const fresh = await app.inject(asOwner({ method: 'POST', url: `/api/v1/runs/${again!.id}/retry`, payload: { noCache: true } }))
    expect(fresh.statusCode, fresh.body).toBe(202)
    const [clean] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, fresh.json().id))
    expect((clean!.commit as { noCache?: boolean }).noCache).toBe(true)
    await db.update(pipelineRuns).set({ status: 'error' }).where(eq(pipelineRuns.id, clean!.id))

    const bad = await app.inject(asOwner({ method: 'POST', url: `/api/v1/runs/${clean!.id}/retry`, payload: { noCache: 'yes' } }))
    expect(bad.statusCode).toBe(400)
  })

  it('records the request on the timeline', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/applications/${appId}/timeline` }))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    const types = body.events.map((e: { type: string }) => e.type)
    expect(types).toContain('DeploymentRequested')
    expect(types).toContain('RepositoryPush')
    expect(body.channel).toBe(`app:${appId}`)
    // two deploys → two attempts, newest first
    expect(body.attempts.length).toBeGreaterThanOrEqual(2)
  })

  it('refuses to deploy an archived application', async () => {
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/applications/${appId}`, payload: { archived: true } }),
    )
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/applications/${appId}/deploy`, payload: { confirmEnvironment: 'production' } }))
    expect(res.statusCode).toBe(409)
    await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/applications/${appId}`, payload: { archived: false } }),
    )
  })

  it('authorizes the live channel by the app owner workspace, not by the id in the string', async () => {
    const mine = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/realtime/ticket', payload: { channels: [`app:${appId}`] } }),
    )
    expect(mine.statusCode, mine.body).toBe(201)

    const theirs = await app.inject(
      asActor(stranger, { method: 'POST', url: '/api/v1/realtime/ticket', payload: { channels: [`app:${appId}`] } }),
    )
    expect(theirs.statusCode).toBe(403)

    const bogus = await app.inject(
      asOwner({ method: 'POST', url: '/api/v1/realtime/ticket', payload: { channels: ['app:not-a-uuid'] } }),
    )
    expect(bogus.statusCode).toBe(403)
  })
})
