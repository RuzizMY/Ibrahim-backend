import { createHmac, generateKeyPairSync } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import * as tarStream from 'tar-stream'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { gitConnections, pipelineRuns } from '../src/db/schema/pipelines.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { closeArtifactStore } from '../src/modules/pipelines/artifacts.js'
import { removeGithubApp, resetGithubAppCaches, saveGithubApp } from '../src/modules/pipelines/github-app.js'
import { bufferPageview, drainPageviews, newPageview } from '../src/modules/pipelines/beacon-buffer.js'
import { closePipelineRunner, docker, makeMasker, processPipelineRun, triggerMismatch } from '../src/modules/pipelines/runner.js'
import { normalizePipelineDef, matchesPattern, parsePipelineYaml } from '../src/modules/pipelines/schemas.js'
import { ensurePipelineRunPartitions } from '../src/modules/pipelines/service.js'
import { closeQueues, createWorker, getQueue } from '../src/queue/index.js'

/**
 * Plan 09 acceptance tests. Postgres + Redis required. Docker-executed suites
 * self-skip when the local docker daemon is unreachable; artifact assertions
 * self-skip when the docker-compose minio on :9000 is down. The git provider
 * is a local mock pinned by GITHUB_API_BASE (vitest.config.ts).
 */

const run = Date.now()
const SHA = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0'
const SECRET_VALUE = `abc123-super-secret-${run}`

let app: FastifyInstance
let dockerUp = false
let esUp = false
let minioUp = false

// ---- github mock ---------------------------------------------------------------

let gitServer: Server
const hookInstalls: Array<{ repo: string; url: string; secret: string }> = []

const PIPELINE_YAML = `
triggers:
  push: { branches: [main] }
  manual: true
jobs:
  - id: build
    runsOn: alpine
    steps:
      - uses: checkout
      - run: cat hello.txt
      - run: echo "token=$TOKEN"
      - run: echo built > /workspace/out.txt
      - uses: upload-artifact
        with: { name: out, path: /workspace/out.txt }
  - id: test
    runsOn: alpine
    needs: [build]
    steps:
      - run: echo testing
  - id: lint
    runsOn: alpine
    needs: [test]
    steps:
      - run: echo linting
  - id: docker
    runsOn: alpine
    needs: [test]
    steps:
      - run: echo dockering
`

function repoTarGz(files: Record<string, string>): Promise<Buffer> {
  const pack = tarStream.pack()
  for (const [name, content] of Object.entries(files)) pack.entry({ name: `acme-web-${SHA.slice(0, 7)}/${name}` }, content)
  pack.finalize()
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    pack.on('data', (c: Buffer) => chunks.push(c))
    pack.on('end', () => resolve(gzipSync(Buffer.concat(chunks))))
    pack.on('error', reject)
  })
}

// GitHub App: the installation the mock says the returning user can see
const APP_INSTALLATION = 100_000 + (run % 900_000_000)

const gitCommit = {
  sha: SHA,
  commit: { message: 'feat: fixture commit', author: { name: 'Dev One', date: new Date().toISOString() } },
  author: { login: 'dev1', avatar_url: 'https://example.test/a.png' },
}

async function startGitMock(): Promise<void> {
  const tarball = await repoTarGz({ 'hello.txt': 'hello from fixture repo\n', '.ibrahim/pipeline.yml': PIPELINE_YAML })
  gitServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const send = (code: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...headers })
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    }
    if (url.pathname === '/login/oauth/access_token' && req.method === 'POST') return send(200, { access_token: 'ghu_installer' })
    if (url.pathname === '/user/installations') return send(200, { installations: [{ id: APP_INSTALLATION }] })
    const inst = /^\/app\/installations\/(\d+)(\/access_tokens)?$/.exec(url.pathname)
    if (inst) {
      if (inst[2]) return send(201, { token: 'ghs_installation', expires_at: new Date(Date.now() + 3600_000).toISOString() })
      return send(200, {
        id: Number(inst[1]),
        account: { login: 'acme', type: 'Organization' },
        permissions: { contents: 'read', metadata: 'read' },
        repository_selection: 'selected',
      })
    }
    if (url.pathname === '/user') return send(200, { login: 'acme-bot' }, { 'x-oauth-scopes': 'repo, admin:repo_hook' })
    if (url.pathname === '/user/repos') {
      return send(200, [{ id: 1, full_name: 'acme/web', default_branch: 'main', private: true, html_url: 'https://example.test/acme/web' }])
    }
    if (url.pathname === '/repos/acme/web/branches') {
      return send(200, [{ name: 'main', commit: { sha: SHA } }])
    }
    if (url.pathname === '/repos/acme/web/commits') return send(200, [gitCommit])
    if (url.pathname === `/repos/acme/web/commits/${SHA}`) return send(200, gitCommit)
    if (url.pathname === '/repos/acme/web/contents/package.json') {
      return send(200, JSON.stringify({ dependencies: { next: '14.0.0' } }))
    }
    if (url.pathname === '/repos/acme/web/contents/.ibrahim/pipeline.yml') return send(200, PIPELINE_YAML)
    if (url.pathname.startsWith('/repos/acme/web/contents/')) return send(404, { message: 'Not Found' })
    if (url.pathname.startsWith('/repos/acme/web/tarball/')) {
      return send(200, tarball, { 'content-type': 'application/gzip' })
    }
    if (url.pathname === '/repos/acme/web/hooks' && req.method === 'POST') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = JSON.parse(raw)
        hookInstalls.push({ repo: 'acme/web', url: body.config.url, secret: body.config.secret })
        send(201, { id: 4242 })
      })
      return
    }
    if (url.pathname.startsWith('/repos/acme/web/hooks/') && req.method === 'DELETE') return send(204, '')
    send(404, { message: `no mock for ${req.method} ${url.pathname}` })
  })
  await new Promise<void>((resolve) => gitServer.listen(59982, '127.0.0.1', resolve))
}

// ---- actors ----------------------------------------------------------------------

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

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

async function createConnection(): Promise<string> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/git-connections',
      payload: { provider: 'github', authType: 'pat', token: `ghp_test_${run}` },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json().id
}

async function createProject(connectionId: string, extra: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        name: `web-${run}-${Math.random().toString(36).slice(2, 8)}`,
        gitConnectionId: connectionId,
        repo: 'acme/web',
        defaultBranch: 'main',
        branchRules: [{ pattern: 'main', environment: 'production', autoDeploy: true }],
        ...extra,
      },
    }),
  )
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const tokenFromWebhookUrl = (url: string): string => url.split('/').pop()!

async function waitForRun(runId: string, timeoutMs = 25000): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const [row] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, runId)).limit(1)
    if (row && !['queued', 'building'].includes(row.status)) return row as Record<string, any>
    if (Date.now() - started > timeoutMs) throw new Error(`run ${runId} still ${row?.status} after ${timeoutMs}ms`)
    await new Promise((r) => setTimeout(r, 250))
  }
}

const runnerJob = (workspaceId: string, projectId: string, runId: string) => ({
  data: { meta: { workspaceId, enqueuedAt: new Date().toISOString() }, runId, projectId },
})

// ---- lifecycle -------------------------------------------------------------------

beforeAll(async () => {
  await startGitMock()
  app = await buildApp()
  await app.ready()
  owner = await register('plowner')
  await ensurePipelineRunPartitions()
  dockerUp = await docker()
    .ping()
    .then(() => true)
    .catch(() => false)
  if (dockerUp) {
    // warm the alpine image so per-test timings measure the DAG, not the pull
    const { execSync } = await import('node:child_process')
    try {
      execSync('docker pull alpine:3', { stdio: 'ignore', timeout: 60000 })
    } catch {
      /* pull failure surfaces in the job itself */
    }
  }
  esUp = await fetch(`${process.env.ES_URL ?? 'http://localhost:9200'}`).then((r) => r.ok).catch(() => false)
  if (esUp) await bootstrapEventStore()
  minioUp = await fetch('http://127.0.0.1:9000/minio/health/live').then((r) => r.ok).catch(() => false)
})

afterAll(async () => {
  await app.close()
  closePipelineRunner()
  closeArtifactStore()
  await closeQueues()
  await closeDb()
  gitServer?.close()
})

// ---- unit: definition parsing + helpers -------------------------------------------

describe('pipeline definitions', () => {
  it('parses the GH-Actions-style YAML subset', () => {
    const def = parsePipelineYaml(PIPELINE_YAML)
    expect(def.jobs.map((j) => j.id)).toEqual(['build', 'test', 'lint', 'docker'])
    expect(def.triggers.push?.branches).toEqual(['main'])
    expect(def.jobs[1]!.needs).toEqual(['build'])
  })

  it('accepts jobs as a GH-style map with runs-on', () => {
    const def = normalizePipelineDef({
      on: { push: { branches: ['main'] } },
      jobs: { build: { 'runs-on': 'node-20', steps: [{ run: 'echo hi' }] } },
    })
    expect(def.jobs[0]).toMatchObject({ id: 'build', runsOn: 'node-20' })
  })

  it('rejects needs cycles and unknown needs', () => {
    const jobs = (needs: Record<string, string[]>) =>
      Object.entries(needs).map(([id, n]) => ({ id, needs: n, steps: [{ run: 'echo' }] }))
    expect(() => normalizePipelineDef({ jobs: jobs({ a: ['b'], b: ['a'] }) })).toThrow(/cycle/)
    expect(() => normalizePipelineDef({ jobs: jobs({ a: ['ghost'] }) })).toThrow(/unknown job/)
  })

  it('matches branch patterns and evaluates triggers', () => {
    expect(matchesPattern('main', 'main')).toBe(true)
    expect(matchesPattern('feature/*', 'feature/login')).toBe(true)
    expect(matchesPattern('feature/*', 'main')).toBe(false)
    const def = parsePipelineYaml(PIPELINE_YAML)
    expect(triggerMismatch(def, 'push', 'main')).toBeNull()
    expect(triggerMismatch(def, 'push', 'feature/x')).toMatch(/does not match/)
    expect(triggerMismatch(def, 'manual', null)).toBeNull()
    expect(triggerMismatch(def, 'pr', 'main')).toMatch(/no pullRequest trigger/)
  })

  it('masks secret values in log lines (§22.7)', () => {
    const mask = makeMasker([SECRET_VALUE, 'x'])
    expect(mask(`token=${SECRET_VALUE} tail`)).toBe('token=*** tail')
    expect(mask('nothing here')).toBe('nothing here')
  })
})

// ---- git connections + projects -----------------------------------------------------

describe('git connections & projects', () => {
  let connectionId: string
  let project: Record<string, any>

  it('creates a connection (token → vault, masked in responses)', async () => {
    connectionId = await createConnection()
    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/git-connections' }))
    const item = list.json().items.find((c: { id: string }) => c.id === connectionId)
    expect(item.accountLogin).toBe('acme-bot')
    expect(item.token).toEqual({ set: true })
    expect(JSON.stringify(item)).not.toContain('ghp_test_')
  })

  it('lists repos through the provider driver', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/git-connections/${connectionId}/repos?search=web` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().items[0].fullName).toBe('acme/web')
  })

  it('creates a project: framework autodetected, webhook installed, token issued', async () => {
    project = await createProject(connectionId)
    expect(project.framework).toBe('nextjs')
    expect(project.webhookUrl).toMatch(/\/api\/v1\/hooks\/git\/github\/plt_/)
    expect(hookInstalls.some((h) => h.url === project.webhookUrl)).toBe(true)
  })

  it('proxies commits with per-commit run status', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/projects/${project.id}/commits?limit=5` }))
    expect(res.statusCode).toBe(200)
    const [commit] = res.json().items
    expect(commit.sha).toBe(SHA)
    expect(commit.run).toBeNull() // no runs yet
  })

  it('refuses to delete a connection still used by a project', async () => {
    const res = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/git-connections/${connectionId}` }))
    expect(res.statusCode).toBe(409)
  })
})

// ---- webhook ingress (§22.8) ---------------------------------------------------------

describe('git webhook ingress', () => {
  let project: Record<string, any>
  let token: string

  const pushPayload = (branch: string) =>
    JSON.stringify({
      ref: `refs/heads/${branch}`,
      head_commit: { id: SHA, message: 'push fixture', author: { name: 'Dev One' } },
      sender: { avatar_url: 'https://example.test/a.png' },
    })

  const sign = (secret: string, body: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')

  beforeAll(async () => {
    project = await createProject(await createConnection())
    token = tokenFromWebhookUrl(project.webhookUrl)
  })

  it('valid HMAC push on main with matching branch rule → run created', async () => {
    const body = pushPayload('main')
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/git/github/${token}`,
      payload: body,
      headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': sign(token, body) },
    })
    expect(res.statusCode, res.body).toBe(202)
    const json = res.json()
    expect(json.runId).toBeDefined()
    expect(json.number).toBe(1)
    const [row] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, json.runId)).limit(1)
    expect(row?.trigger).toBe('push')
    expect((row?.commit as { branch: string }).branch).toBe('main')
  })

  it('invalid HMAC → 401, no run', async () => {
    const body = pushPayload('main')
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/git/github/${token}`,
      payload: body,
      headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': sign('wrong-secret', body) },
    })
    expect(res.statusCode).toBe(401)
  })

  it('push on a branch with no matching rule → ignored', async () => {
    const body = pushPayload('feature/nope')
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/git/github/${token}`,
      payload: body,
      headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': sign(token, body) },
    })
    expect(res.statusCode).toBe(202)
    expect(res.json().ignored).toBe(true)
  })

  it('newer PR run auto-cancels the superseded one', async () => {
    const prPayload = JSON.stringify({
      action: 'opened',
      pull_request: { head: { ref: 'feature/pr', sha: SHA }, title: 'PR fixture', user: { login: 'dev1' } },
    })
    const first = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/git/github/${token}`,
      payload: prPayload,
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': sign(token, prPayload) },
    })
    expect(first.statusCode).toBe(202)
    const second = await app.inject({
      method: 'POST',
      url: `/api/v1/hooks/git/github/${token}`,
      payload: prPayload,
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': sign(token, prPayload) },
    })
    expect(second.statusCode).toBe(202)
    const [firstRow] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, first.json().runId)).limit(1)
    expect(firstRow?.status).toBe('canceled')
    expect(firstRow?.error).toMatch(/superseded/)
  })
})

// ---- GitHub App (docs/CONNECT_APPS.md §3) ----------------------------------------------

describe('github app connect + webhook', () => {
  const WEBHOOK_SECRET = `ghapp-secret-${run}`
  let connectionId: string

  const sign = (body: string, secret = WEBHOOK_SECRET) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex')

  async function startInstall(): Promise<string> {
    const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/git/github-app/install', payload: { returnTo: '/apps/new' } }))
    expect(res.statusCode, res.body).toBe(200)
    return new URL(res.json().url).searchParams.get('state')!
  }

  const setup = (q: Record<string, string>, cookie = owner.cookie) =>
    app.inject({ method: 'GET', url: `/api/v1/git/github-app/setup?${new URLSearchParams(q)}`, headers: { cookie } })

  beforeAll(async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    await saveGithubApp({
      appId: '4242',
      slug: 'ibrahim-test',
      privateKey,
      webhookSecret: WEBHOOK_SECRET,
      clientId: 'Iv1.test',
      clientSecret: 'client-secret',
      name: 'Ibrahim test',
      htmlUrl: null,
      owner: 'acme',
      createdAt: null,
    })
  })

  afterAll(async () => {
    await db.delete(gitConnections).where(eq(gitConnections.installationId, APP_INSTALLATION)).catch(() => {})
    await removeGithubApp()
    resetGithubAppCaches()
  })

  it('reports the registered App', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/git/github-app' }))
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ configured: true, source: 'vault', slug: 'ibrahim-test', canVerifyInstaller: true })
  })

  it('refuses an installation the returning user cannot see', async () => {
    const state = await startInstall()
    const res = await setup({ installation_id: String(APP_INSTALLATION + 1), setup_action: 'install', code: 'c', state })
    expect(res.statusCode).toBe(302)
    expect(res.headers.location).toMatch(/\/apps\/new\?github_app_error=github_app_not_installer/)
  })

  it('refuses a callback from a different signed-in user', async () => {
    const state = await startInstall()
    const other = await register('ghapp-other')
    const res = await setup({ installation_id: String(APP_INSTALLATION), setup_action: 'install', code: 'c', state }, other.cookie)
    expect(res.headers.location).toMatch(/github_app_error=github_app_wrong_user/)
  })

  it('connects a verified installation, once per state', async () => {
    const state = await startInstall()
    const q = { installation_id: String(APP_INSTALLATION), setup_action: 'install', code: 'c', state }
    const res = await setup(q)
    expect(res.statusCode).toBe(302)
    const loc = new URL(res.headers.location as string)
    expect(loc.pathname).toBe('/apps/new')
    expect(loc.searchParams.get('github_app')).toBe('connected')
    connectionId = loc.searchParams.get('connection')!
    const [row] = await db.select().from(gitConnections).where(eq(gitConnections.id, connectionId))
    expect(row).toMatchObject({ authType: 'app', installationId: APP_INSTALLATION, accountLogin: 'acme', workspaceId: owner.workspaceId })

    const replay = await setup(q)
    expect(replay.headers.location).toMatch(/github_app_error=github_app_state_expired/)

    const list = await app.inject(asOwner({ method: 'GET', url: '/api/v1/git-connections' }))
    const item = list.json().items.find((c: { id: string }) => c.id === connectionId)
    expect(item.token).toEqual({ set: false })
    expect(item.manageUrl).toContain(String(APP_INSTALLATION))
  })

  it('refuses the same installation in another workspace', async () => {
    const other = await register('ghapp-thief')
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/git/github-app/install',
      payload: {},
      headers: { cookie: other.cookie, 'x-workspace-id': other.workspaceId },
    })
    const state = new URL(res.json().url).searchParams.get('state')!
    const cb = await setup({ installation_id: String(APP_INSTALLATION), setup_action: 'install', code: 'c', state }, other.cookie)
    expect(cb.headers.location).toMatch(/github_app_error=github_app_installation_taken/)
  })

  it('routes an App push to the project on that repository, once per delivery', async () => {
    const project = await createProject(connectionId)
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      head_commit: { id: SHA, message: 'app push', author: { name: 'Dev One' } },
      installation: { id: APP_INSTALLATION },
      repository: { full_name: 'ACME/web' },
    })
    const headers = {
      'content-type': 'application/json',
      'x-github-event': 'push',
      'x-github-delivery': `delivery-${run}`,
      'x-hub-signature-256': sign(body),
    }
    const res = await app.inject({ method: 'POST', url: '/api/v1/hooks/github-app', payload: body, headers })
    expect(res.statusCode, res.body).toBe(202)
    const hit = res.json().results.find((r: { projectId: string }) => r.projectId === project.id)
    expect(hit.runId).toBeDefined()

    const again = await app.inject({ method: 'POST', url: '/api/v1/hooks/github-app', payload: body, headers })
    expect(again.json()).toMatchObject({ ignored: true, reason: 'duplicate delivery' })

    const forged = await app.inject({
      method: 'POST',
      url: '/api/v1/hooks/github-app',
      payload: body,
      headers: { ...headers, 'x-github-delivery': `forged-${run}`, 'x-hub-signature-256': sign(body, 'nope') },
    })
    expect(forged.statusCode).toBe(401)
  })

  it('refuses to forget an App that connections still use', async () => {
    const res = await app.inject(asOwner({ method: 'DELETE', url: '/api/v1/git/github-app' }))
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('github_app_in_use')
  })
})

// ---- runner E2E (docker) -------------------------------------------------------------

describe('pipeline runner (docker)', () => {
  let project: Record<string, any>
  let dagRun: Record<string, any>

  beforeAll(async () => {
    if (!dockerUp) return
    project = await createProject(await createConnection())
    // secret injected as env + masked in logs (§22.7)
    const secret = await app.inject(
      asOwner({ method: 'PUT', url: `/api/v1/projects/${project.id}/secrets`, payload: { key: 'TOKEN', value: SECRET_VALUE } }),
    )
    expect(secret.statusCode).toBe(204)
  })

  it('executes the YAML DAG in order, lint+docker parallel after test', async () => {
    if (!dockerUp) return expect(dockerUp, 'docker daemon down — suite skipped').toBe(false)
    const dispatch = await app.inject(asOwner({ method: 'POST', url: `/api/v1/projects/${project.id}/runs`, payload: {} }))
    expect(dispatch.statusCode, dispatch.body).toBe(202)
    const runId = dispatch.json().id

    await processPipelineRun(runnerJob(owner.workspaceId, project.id, runId))
    dagRun = await waitForRun(runId, 1000)
    expect(dagRun.status, JSON.stringify(dagRun.jobs)).toBe('ready')

    const jobs = Object.fromEntries((dagRun.jobs as Array<Record<string, any>>).map((j) => [j.id, j]))
    expect(jobs.build.status).toBe('success')
    expect(jobs.test.status).toBe('success')
    // DAG order: test starts after build finishes; lint+docker start after test finishes
    expect(new Date(jobs.test.startedAt).getTime()).toBeGreaterThanOrEqual(new Date(jobs.build.finishedAt).getTime())
    for (const id of ['lint', 'docker']) {
      expect(new Date(jobs[id]!.startedAt).getTime()).toBeGreaterThanOrEqual(new Date(jobs.test.finishedAt).getTime())
    }
  }, 60000)

  it('scrubs secrets from streamed + stored logs (§22.7)', async () => {
    if (!dockerUp || !dagRun) return expect(dockerUp).toBe(false)
    const events = await app.realtime.replay(`pipeline-run:${dagRun.id}`, '0-0')
    const logLines = events.filter((e) => e.type === 'log').map((e) => JSON.parse(e.data) as { line: string })
    expect(logLines.length).toBeGreaterThan(0)
    expect(logLines.some((l) => l.line.includes('token=***'))).toBe(true)
    expect(logLines.some((l) => l.line.includes(SECRET_VALUE))).toBe(false)
  })

  it('uploads artifacts and serves signed URLs', async () => {
    if (!dockerUp || !minioUp || !dagRun) return expect(true).toBe(true)
    expect((dagRun.artifactRefs as string[]).length).toBe(1)
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/runs/${dagRun.id}/artifacts` }))
    expect(res.statusCode).toBe(200)
    const [artifact] = res.json().items
    expect(artifact.name).toMatch(/out/)
    const download = await fetch(artifact.url)
    expect(download.status).toBe(200)
    expect(await download.text()).toContain('built')
  })

  it('retry creates a new numbered run', async () => {
    if (!dockerUp || !dagRun) return expect(dockerUp).toBe(false)
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/runs/${dagRun.id}/retry` }))
    expect(res.statusCode).toBe(202)
    expect(res.json().number).toBe(dagRun.number + 1)
    expect(res.json().status).toBe('queued')
  })

  it('public badge reflects the latest run status', async () => {
    if (!dockerUp || !dagRun) return expect(dockerUp).toBe(false)
    // retry above queued a newer run — badge should say "queued"; cancel it and
    // check the terminal state path too
    const badge = await app.inject({ method: 'GET', url: `/api/v1/projects/${project.id}/badge.svg` })
    expect(badge.statusCode).toBe(200)
    expect(badge.headers['content-type']).toContain('image/svg+xml')
    expect(badge.body).toContain('queued')
    expect(badge.headers['cache-control']).toContain('max-age=60')
  })

  it('cancel mid-build kills the container (well under the sleep)', async () => {
    if (!dockerUp) return expect(dockerUp).toBe(false)
    const slow = await createProject(await createConnection(), {
      pipelineSource: {
        type: 'visual',
        definition: { triggers: { manual: true }, jobs: [{ id: 'wait', runsOn: 'alpine', steps: [{ run: 'echo start && sleep 300' }] }] },
      },
    })
    const dispatch = await app.inject(asOwner({ method: 'POST', url: `/api/v1/projects/${slow.id}/runs`, payload: {} }))
    const runId = dispatch.json().id

    const processing = processPipelineRun(runnerJob(owner.workspaceId, slow.id, runId))
    // wait until the run is actually building, then cancel
    const buildingBy = Date.now() + 20000
    for (;;) {
      const [row] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, runId)).limit(1)
      if (row?.status === 'building') break
      if (Date.now() > buildingBy) throw new Error('run never reached building')
      await new Promise((r) => setTimeout(r, 200))
    }
    const started = Date.now()
    const cancel = await app.inject(asOwner({ method: 'POST', url: `/api/v1/runs/${runId}/cancel` }))
    expect(cancel.statusCode).toBe(202)
    await processing
    const row = await waitForRun(runId, 2000)
    expect(row.status).toBe('canceled')
    expect(Date.now() - started).toBeLessThan(30000) // nowhere near the 300s sleep
  }, 60000)

  it('per-project concurrency 1 → second run waits for the first', async () => {
    if (!dockerUp) return expect(dockerUp).toBe(false)
    await getQueue('pipeline-jobs').obliterate({ force: true }) // drop jobs earlier tests queued
    const proj = await createProject(await createConnection(), {
      concurrencyLimit: 1,
      pipelineSource: {
        type: 'visual',
        definition: { triggers: { manual: true }, jobs: [{ id: 'work', runsOn: 'alpine', steps: [{ run: 'sleep 2' }] }] },
      },
    })
    const worker = createWorker('pipeline-jobs', processPipelineRun, { concurrency: 2 })
    try {
      const [a, b] = await Promise.all([
        app.inject(asOwner({ method: 'POST', url: `/api/v1/projects/${proj.id}/runs`, payload: {} })),
        app.inject(asOwner({ method: 'POST', url: `/api/v1/projects/${proj.id}/runs`, payload: {} })),
      ])
      const rows = await Promise.all([waitForRun(a.json().id), waitForRun(b.json().id)])
      for (const row of rows) expect(row.status, row.error ?? '').toBe('ready')
      // intervals must not overlap: one run fully precedes the other
      const [first, second] = rows.sort((x, y) => new Date(x.startedAt).getTime() - new Date(y.startedAt).getTime())
      expect(new Date(second!.startedAt).getTime()).toBeGreaterThanOrEqual(new Date(first!.finishedAt).getTime())
    } finally {
      await worker.close()
    }
  }, 60000)
})

// ---- domains / firewall / analytics ---------------------------------------------------

describe('domains, firewall, analytics', () => {
  let project: Record<string, any>

  beforeAll(async () => {
    project = await createProject(await createConnection())
  })

  it('domain lifecycle: create → verify (DNS miss) → delete', async () => {
    const domain = `p${run}.ibrahim-test.invalid`
    const created = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/projects/${project.id}/domains`, payload: { domain } }),
    )
    expect(created.statusCode, created.body).toBe(201)
    const row = created.json()
    expect(row.status).toBe('pending')
    expect(row.verificationRecord).toMatchObject({ type: 'TXT', name: `_ibrahim.${domain}` })

    const dupe = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/projects/${project.id}/domains`, payload: { domain } }),
    )
    expect(dupe.statusCode).toBe(409)

    const verify = await app.inject(asOwner({ method: 'POST', url: `/api/v1/domains/${row.id}/verify` }))
    expect(verify.statusCode).toBe(200)
    expect(verify.json().verified).toBe(false) // .invalid TLD never resolves
    expect(verify.json().status).toBe('pending')
    expect(verify.json().sslStatus).toBe('pending') // issuance gated on edge-hosting decision

    const del = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/domains/${row.id}` }))
    expect(del.statusCode).toBe(204)
  })

  it('firewall rules CRUD with hits counter', async () => {
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/firewall-rules',
        payload: { name: `block-bots-${run}`, matchType: 'ua', matchValue: 'BadBot/*', action: 'block' },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)
    const rule = created.json()
    expect(rule.hits).toBe(0)
    expect(rule.active).toBe(true)

    const patched = await app.inject(
      asOwner({ method: 'PATCH', url: `/api/v1/firewall-rules/${rule.id}`, payload: { action: 'challenge', active: false } }),
    )
    expect(patched.json()).toMatchObject({ action: 'challenge', active: false })

    const del = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/firewall-rules/${rule.id}` }))
    expect(del.statusCode).toBe(204)
  })

  it('legacy analytics reads over buffered history; the beacon itself is retired into RUM', async () => {
    const token = tokenFromWebhookUrl(project.webhookUrl)
    // docs/ANALYTICS.md R5 — the beacon no longer writes analytics_events. A project that no
    // application wraps has nowhere in RUM to land, so the route says so instead of dropping.
    const retired = await app.inject({
      method: 'POST',
      url: `/api/v1/beacon/${token}`,
      payload: { path: '/' },
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/120.0' },
    })
    expect(retired.statusCode).toBe(410)
    expect(retired.json().error.code).toBe('beacon_retired')
    expect(retired.headers.deprecation).toBe('true')

    // rows written before the retirement still read back until their partitions age out
    const row = (path: string, visitorId: string, extra: { referrer?: string; country?: string } = {}) =>
      bufferPageview(
        app.redis,
        newPageview({
          workspaceId: owner.workspaceId,
          projectId: project.id,
          visitorId,
          path,
          referrer: extra.referrer ?? null,
          device: 'desktop',
          browser: 'chrome',
          country: extra.country ?? null,
        }),
      )
    await row('/', 'v1', { country: 'MY' })
    await row('/pricing', 'v1', { country: 'MY' })
    await row('/', 'v2', { referrer: 'https://google.com' })
    // P1: the beacon only buffers; the worker's drain tick is what lands the rows
    expect((await drainPageviews(app.redis)).inserted).toBeGreaterThanOrEqual(3)

    const summary = await app.inject(asOwner({ method: 'GET', url: `/api/v1/projects/${project.id}/analytics/summary?range=7d` }))
    expect(summary.json()).toMatchObject({ visitors: 2, pageviews: 3, bounce: 0.5 })

    const timeseries = await app.inject(asOwner({ method: 'GET', url: `/api/v1/projects/${project.id}/analytics/timeseries` }))
    expect(timeseries.json().items.length).toBe(1)
    expect(timeseries.json().items[0]).toMatchObject({ visitors: 2, pageviews: 3 })

    const pages = await app.inject(asOwner({ method: 'GET', url: `/api/v1/projects/${project.id}/analytics/pages` }))
    expect(pages.json().items.find((p: { key: string }) => p.key === '/')?.pageviews).toBe(2)

    const devices = await app.inject(asOwner({ method: 'GET', url: `/api/v1/projects/${project.id}/analytics/devices` }))
    expect(devices.json().items[0]).toMatchObject({ key: 'desktop', pageviews: 3 })

    const geo = await app.inject(asOwner({ method: 'GET', url: `/api/v1/projects/${project.id}/analytics/geo` }))
    expect(geo.json().items.find((g: { key: string }) => g.key === 'MY')?.pageviews).toBe(2)

    const unknownToken = await app.inject({ method: 'POST', url: '/api/v1/beacon/plt_nope', payload: { path: '/' } })
    expect(unknownToken.statusCode).toBe(404)
  })
})
