import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { projects } from '../src/db/schema/pipelines.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_6 A1 acceptance tests — detection and repository binding.
 *
 * The git provider is an in-process mock reached through the connection's own
 * `baseUrl`, not the global GITHUB_API_BASE, so this file cannot collide with the
 * pipelines suite's mock port when vitest runs them in parallel.
 */

const run = Date.now()

let app: FastifyInstance
let gitServer: Server
let gitBase = ''
let connectionId = ''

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

// ---- fixture repositories ------------------------------------------------------------

const NEXT_PKG = JSON.stringify({
  name: 'shop',
  scripts: { build: 'next build', start: 'next start', test: 'vitest run' },
  dependencies: { next: '15.0.0', react: '19.0.0' },
})

const MONO_PKG = JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] })
const MONO_API_PKG = JSON.stringify({ name: 'api', scripts: { start: 'node index.js' }, dependencies: { fastify: '5.0.0' } })

const TS_API_PKG = JSON.stringify({
  name: 'ts-api',
  scripts: { dev: 'tsx watch src/server.ts', build: 'tsc -p .', start: 'node dist/server.js', test: 'vitest run' },
  dependencies: { fastify: '5.0.0' },
})

/** path (relative to repo root) → contents. Anything absent answers 404. */
const REPOS: Record<string, Record<string, string>> = {
  'acme/shop': {
    'package.json': NEXT_PKG,
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    '.nvmrc': 'v20.11.0\n',
  },
  'acme/mono': {
    'package.json': MONO_PKG,
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'packages/api/package.json': MONO_API_PKG,
  },
  'acme/api-py': {
    'requirements.txt': 'fastapi==0.115.0\nuvicorn[standard]==0.32.0\n',
    'Dockerfile': 'FROM python:3.12-slim\nEXPOSE 9100\nCMD ["uvicorn", "main:app"]\n',
  },
  'acme/turbo': {
    'package.json': JSON.stringify({ name: 'root', private: true, packageManager: 'pnpm@9.0.0' }),
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'turbo.json': '{}',
    'apps/web/package.json': JSON.stringify({
      name: '@acme/web',
      scripts: { build: 'next build', start: 'next start' },
      dependencies: { next: '15.0.0', '@acme/ui': 'workspace:*' },
    }),
    'apps/api/package.json': MONO_API_PKG,
    'apps/web/Dockerfile':
      'FROM node:20 AS build\nCOPY pnpm-lock.yaml pnpm-workspace.yaml ./\nCOPY apps/web ./apps/web\nFROM node:20-slim\nCOPY --from=build /app .\n',
    'packages/ui/package.json': JSON.stringify({ name: '@acme/ui', scripts: { build: 'tsc' } }),
  },
  'acme/split': {
    'README.md': '# split',
    'backend/requirements.txt': 'fastapi==0.115.0\n',
    'backend/Dockerfile.prod': 'FROM python:3.12-slim\nCOPY requirements.txt .\nEXPOSE 8800\nCMD ["uvicorn", "main:app"]\n',
    'frontend/package.json': NEXT_PKG,
    'docs/index.md': 'docs',
  },
  'acme/grouped': {
    // no workspace file: the apps sit one level under grouping folders
    'README.md': '# grouped',
    'services/api/requirements.txt': 'fastapi==0.115.0\n',
    'services/worker/Dockerfile': 'FROM python:3.12-slim\n',
    'apps/web/package.json': NEXT_PKG,
    'infra/main.tf': 'terraform {}',
  },
  'acme/boot': {
    'pom.xml':
      '<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId></parent><artifactId>orders</artifactId><properties><java.version>17</java.version></properties></project>',
    mvnw: '#!/bin/sh\n',
  },
  'acme/quarkus': {
    // the Spring compatibility extension must not make this a Spring Boot app
    'build.gradle.kts': 'plugins { id("io.quarkus") }\njava { sourceCompatibility = JavaVersion.VERSION_1_8 }\ndependencies { implementation("io.quarkus:quarkus-spring-boot-properties") }\n',
  },
  'acme/reactor': {
    'pom.xml':
      '<project><properties><java.version>17</java.version></properties><modules><module>libs/common</module><module>services</module></modules></project>',
    mvnw: '#!/bin/sh\n',
    'services/orders/pom.xml':
      '<project><parent><artifactId>root</artifactId></parent><dependencies><artifactId>spring-boot-starter-web</artifactId><artifactId>spring-boot-starter-actuator</artifactId></dependencies></project>',
    // a folder with a pom the root does not list is its own build
    'tools/cli/pom.xml': '<project><artifactId>cli</artifactId></project>',
  },
  'acme/plain-java': {
    'pom.xml': '<project><artifactId>lib</artifactId><properties><maven.compiler.release>${jdk}</maven.compiler.release></properties></project>',
    '.sdkmanrc': 'java=21.0.2-tem\n',
  },
  'acme/mystery': {},
  'acme/ts-api': {
    'package.json': TS_API_PKG,
    'package-lock.json': '{}',
  },
  'acme/ts-api-docker': {
    'package.json': TS_API_PKG,
    'package-lock.json': '{}',
    Dockerfile: [
      'FROM node:22-bookworm-slim AS build',
      'RUN npm ci && npm run build',
      'CMD ["npm", "test"]',
      'FROM node:22-bookworm-slim AS production',
      'COPY --from=build /app/dist ./dist',
      'EXPOSE 3000',
      'HEALTHCHECK --interval=30s \\',
      '  CMD node -e "process.exit(0)"',
      'CMD ["node", "dist/server.js"]',
    ].join('\n'),
  },
}

async function startGitMock(): Promise<void> {
  gitServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
    if (url.pathname === '/user') return send(200, { login: 'acme-bot' })
    if (url.pathname === '/user/repos') {
      return send(
        200,
        Object.keys(REPOS).map((full, i) => ({
          id: i + 1,
          full_name: full,
          default_branch: 'main',
          private: true,
          html_url: `https://example.test/${full}`,
        })),
      )
    }
    const contents = /^\/repos\/([^/]+\/[^/]+)\/contents\/(.*)$/.exec(url.pathname)
    if (contents) {
      const repo = REPOS[decodeURIComponent(contents[1]!)]
      const path = decodeURIComponent(contents[2]!)
      const file = repo?.[path]
      if (file !== undefined) return send(200, file)
      // a directory answers with its direct children, the way the contents API does
      const prefix = path ? `${path}/` : ''
      const children = new Map<string, 'dir' | 'file'>()
      for (const key of Object.keys(repo ?? {})) {
        if (!key.startsWith(prefix)) continue
        const [head, ...rest] = key.slice(prefix.length).split('/')
        children.set(head!, rest.length > 0 ? 'dir' : 'file')
      }
      return children.size === 0
        ? send(404, { message: 'Not Found' })
        : send(200, [...children].map(([name, type]) => ({ name, type })))
    }
    const branches = /^\/repos\/([^/]+\/[^/]+)\/branches$/.exec(url.pathname)
    if (branches) return send(200, [{ name: 'main', commit: { sha: 'a'.repeat(40) } }])
    send(404, { message: `no mock for ${req.method} ${url.pathname}` })
  })
  await new Promise<void>((resolve) => gitServer.listen(0, '127.0.0.1', resolve))
  gitBase = `http://127.0.0.1:${(gitServer.address() as { port: number }).port}`
}

beforeAll(async () => {
  await startGitMock()
  app = await buildApp()
  await app.ready()

  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-detect@example.com`, password: 'correct-horse-battery', name: 'detect' },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  owner = { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }

  const conn = await app.inject(
    asOwner({
      method: 'POST',
      url: '/api/v1/git-connections',
      payload: { provider: 'github', authType: 'pat', token: `ghp_${run}`, baseUrl: gitBase },
    }),
  )
  expect(conn.statusCode, conn.body).toBe(201)
  connectionId = conn.json().id
})

afterAll(async () => {
  gitServer?.close()
  await app?.close()
  await closeQueues()
  await closeDb()
})

const detect = async (payload: Record<string, unknown>) =>
  app.inject(asOwner({ method: 'POST', url: '/api/v1/applications/detect', payload: { connectionId, ...payload } }))

describe('detection', () => {
  it('reads a Next.js repo down to package manager, port and node version', async () => {
    const res = await detect({ repo: 'acme/shop' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.framework).toBe('nextjs')
    expect(d.kind).toBe('web')
    expect(d.packageManager).toBe('pnpm')
    expect(d.buildCommand).toBe('pnpm run build')
    expect(d.startCommand).toBe('pnpm run start')
    expect(d.testCommand).toBe('pnpm test')
    expect(d.port).toBe(3000)
    expect(d.nodeVersion).toBe('20.11.0')
    expect(d.javaVersion).toBeNull()
    expect(d.needsReview).toBe(false)
    expect(d.confidence).toBeGreaterThan(0.8)
    expect(d.evidence).toContain('dependency next')
    // resolved from the provider, not guessed
    expect(d.ref).toBe('main')
  })

  it('detects a python service and lets the Dockerfile decide the port', async () => {
    const res = await detect({ repo: 'acme/api-py' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.framework).toBe('fastapi')
    expect(d.kind).toBe('api')
    // EXPOSE 9100 beats FastAPI's 8000 default — the image says so
    expect(d.port).toBe(9100)
    expect(d.dockerfilePath).toBe('Dockerfile')
    // a requirements file names its installer
    expect(d.packageManager).toBe('pip')
  })

  it('detects Spring Boot on Maven and builds through the committed wrapper', async () => {
    const res = await detect({ repo: 'acme/boot' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.framework).toBe('spring-boot-maven')
    expect(d.language).toBe('java')
    expect(d.kind).toBe('api')
    expect(d.buildCommand).toBe('sh ./mvnw -B package -DskipTests')
    expect(d.testCommand).toBe('sh ./mvnw -B test')
    // the jar's name is the pom's business — never a file that does not exist
    expect(d.startCommand).toBe('java -jar target/*.jar')
    expect(d.port).toBe(8080)
    expect(d.packageManager).toBeNull()
    expect(d.needsReview).toBe(false)
    expect(d.evidence).toContain('pom.xml → spring-boot')
    expect(d.javaVersion).toBe('17')
  })

  it('detects Quarkus on Gradle, with no wrapper to lean on', async () => {
    const res = await detect({ repo: 'acme/quarkus' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.framework).toBe('quarkus-gradle')
    expect(d.stack).not.toContain('spring-boot-gradle')
    expect(d.buildCommand).toBe('gradle --no-daemon build -x test')
    expect(d.testCommand).toBe('gradle --no-daemon test')
    expect(d.startCommand).toBe('java -jar build/quarkus-app/quarkus-run.jar')
    expect(d.javaVersion).toBe('8')
    // no health extension in the manifest, so no endpoint is claimed
    expect(d.healthPath).toBeNull()
    expect(d.port).toBe(8080)
  })

  it('builds a Maven module from the reactor root, with what it depends on', async () => {
    const d = (await detect({ repo: 'acme/reactor', rootDir: 'services/orders' })).json()
    expect(d.framework).toBe('spring-boot-maven')
    // every command runs from the module folder, so the root is two levels up
    expect(d.buildCommand).toBe('sh ../../mvnw -f ../../pom.xml -pl services/orders -am -B package -DskipTests')
    expect(d.testCommand).toBe('sh ../../mvnw -f ../../pom.xml -pl services/orders -am -B test')
    // the jar still lands beside the module
    expect(d.startCommand).toBe('java -jar target/*.jar')
    // inherited from the parent pom
    expect(d.javaVersion).toBe('17')
    // the actuator is in the manifest, so its endpoint is known rather than guessed
    expect(d.healthPath).toBe('/actuator/health')
    expect(d.evidence).toContain('pom.xml (repository root) → module services/orders')

    const alone = (await detect({ repo: 'acme/reactor', rootDir: 'tools/cli' })).json()
    expect(alone.buildCommand).toBe('mvn -B package -DskipTests')
  })

  it('still answers for a Maven repo that is neither', async () => {
    const d = (await detect({ repo: 'acme/plain-java' })).json()
    expect(d.framework).toBe('maven')
    expect(d.buildCommand).toBe('mvn -B package -DskipTests')
    // the pom only points at a property, so the answer comes from .sdkmanrc
    expect(d.javaVersion).toBe('21')
  })

  it('refuses to guess which app a monorepo is', async () => {
    const res = await detect({ repo: 'acme/mono' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.monorepo).toBe(true)
    expect(d.monorepoPackages).toContain('packages/*')
    expect(d.needsReview).toBe(true)
    expect(d.confidence).toBeLessThanOrEqual(0.45)
  })

  it('lists the folders of a turbo + pnpm workspace instead of its globs', async () => {
    const res = await detect({ repo: 'acme/turbo' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.monorepo).toBe(true)
    const byPath = Object.fromEntries(d.packages.map((p: { path: string }) => [p.path, p]))
    expect(Object.keys(byPath).sort()).toEqual(['apps/api', 'apps/web', 'packages/ui'])
    expect(byPath['apps/web']).toMatchObject({ name: '@acme/web', framework: 'nextjs', deployable: true })
    // a package with nothing to start is a library, listed last
    expect(byPath['packages/ui'].deployable).toBe(false)
    expect(d.packages.at(-1).path).toBe('packages/ui')
  })

  it('reads the lockfile and the task runner from the repository root for a workspace package', async () => {
    const res = await detect({ repo: 'acme/turbo', rootDir: 'apps/web' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.framework).toBe('nextjs')
    // no lockfile beside the package — npm here would fail on `workspace:*`
    expect(d.packageManager).toBe('pnpm')
    // the root lockfile pins the tree; pnpm finds it from inside the package
    expect(d.installCommand).toBe('pnpm install --frozen-lockfile')
    expect(d.buildCommand).toBe('pnpm -w exec turbo run build --filter=@acme/web')
    expect(d.workspace).toEqual({ tool: 'turbo', packageManager: 'pnpm' })
    expect(d.needsReview).toBe(false)
  })

  it('offers the folders of a repo that holds a backend beside a frontend', async () => {
    const res = await detect({ repo: 'acme/split' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.monorepo).toBe(true)
    expect(d.packages.map((p: { path: string }) => p.path)).toEqual(['backend', 'frontend'])
    expect(d.packages[0]).toMatchObject({ framework: 'fastapi', language: 'python' })
    expect(d.needsReview).toBe(true)
  })

  it('looks one level inside grouping folders and lists the folders it did not recognize', async () => {
    const res = await detect({ repo: 'acme/grouped' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.monorepo).toBe(true)
    expect(d.packages.map((p: { path: string }) => p.path).sort()).toEqual(['apps/web', 'services/api', 'services/worker'])
    expect(d.otherFolders).toEqual(['infra'])
    expect(d.packagesTruncated).toBe(false)
  })

  it('lists the sub-folders of a path for the folder browser', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications/detect/folders',
        payload: { connectionId, repo: 'acme/grouped', ref: 'main', path: 'services' },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toEqual({ path: 'services', supported: true, folders: ['services/api', 'services/worker'] })
    const escape = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications/detect/folders',
        payload: { connectionId, repo: 'acme/grouped', ref: 'main', path: 'services/../..' },
      }),
    )
    expect(escape.statusCode).toBe(400)
  })

  it('finds a Dockerfile under another name and builds it from its own folder', async () => {
    const res = await detect({ repo: 'acme/split', rootDir: 'backend' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.dockerfilePath).toBe('backend/Dockerfile.prod')
    // `COPY requirements.txt .` only resolves with the folder as the context
    expect(d.dockerContext).toBe('backend')
    expect(d.port).toBe(8800)
    expect(d.evidence).toContain('Dockerfile.prod')
  })

  it('builds a workspace Dockerfile from the repository root when it copies by full path', async () => {
    const res = await detect({ repo: 'acme/turbo', rootDir: 'apps/web' })
    const d = res.json()
    expect(d.dockerfilePath).toBe('apps/web/Dockerfile')
    expect(d.dockerContext).toBe('')
  })

  it('detects the package once a root directory is chosen', async () => {
    const res = await detect({ repo: 'acme/mono', rootDir: 'packages/api' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.framework).toBe('express')
    expect(d.rootDir).toBe('packages/api')
    // no lockfile anywhere: nothing to freeze to
    expect(d.installCommand).toBe('npm install')
    expect(d.needsReview).toBe(false)
  })

  it('runs the build script a plain node server declares, and names the framework it depends on', async () => {
    const res = await detect({ repo: 'acme/ts-api' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.framework).toBe('express')
    expect(d.frameworkLabel).toBe('fastify')
    // the express rule has no build of its own; without `tsc` there is no dist/server.js to start
    expect(d.buildCommand).toBe('npm run build')
    expect(d.startCommand).toBe('npm run start')
    // package-lock.json is committed: install exactly it
    expect(d.installCommand).toBe('npm ci')
    expect(d.scripts).toEqual({
      build: 'tsc -p .',
      start: 'node dist/server.js',
      test: 'vitest run',
    })
    expect(d.dockerfile).toBeNull()
  })

  it('reads what the final stage of a committed Dockerfile runs', async () => {
    const res = await detect({ repo: 'acme/ts-api-docker' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.dockerfilePath).toBe('Dockerfile')
    expect(d.dockerfile).toEqual({
      baseImage: 'node:22-bookworm-slim',
      start: 'node dist/server.js',
      port: 3000,
      stages: 2,
    })
  })

  it('degrades honestly when nothing matches', async () => {
    const res = await detect({ repo: 'acme/mystery' })
    expect(res.statusCode, res.body).toBe(200)
    const d = res.json()
    expect(d.framework).toBeNull()
    expect(d.stack).toEqual([])
    expect(d.confidence).toBe(0)
    expect(d.needsReview).toBe(true)
    expect(d.buildCommand).toBeNull()
  })

  it('creates nothing', async () => {
    const rows = await db.select().from(projects).where(eq(projects.workspaceId, owner.workspaceId))
    expect(rows).toHaveLength(0)
  })

  it('lists branches for a repo that is not a project yet', async () => {
    const res = await app.inject(
      asOwner({ method: 'GET', url: `/api/v1/git-connections/${connectionId}/branches?repo=acme/shop` }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().items[0].name).toBe('main')
  })
})

describe('creating an application from a repository', () => {
  it('binds the repo by creating the CI project row', async () => {
    const detected = (await detect({ repo: 'acme/shop' })).json()
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: {
          name: `Shop ${run}`,
          kind: detected.kind,
          detected,
          config: {
            buildCommand: detected.buildCommand,
            startCommand: detected.startCommand,
            installCommand: detected.installCommand,
            port: detected.port,
            rootDir: detected.rootDir,
          },
          source: { connectionId, repo: 'acme/shop', defaultBranch: 'main' },
        },
      }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const appRow = res.json()
    expect(appRow.projectId).not.toBeNull()
    expect(appRow.config.buildCommand).toBe('pnpm run build')

    const [project] = await db.select().from(projects).where(eq(projects.id, appRow.projectId))
    expect(project?.repo).toBe('acme/shop')
    expect(project?.framework).toBe('nextjs')
    // A2 owns the generated definition — until then the shipped default stands
    expect(project?.pipelineSource).toEqual({ type: 'yaml', path: '.ibrahim/pipeline.yml' })

    // production tracks the repo's default branch, not the literal "main" preset
    const prod = appRow.environments.find((e: { slot: string }) => e.slot === 'production')
    expect(prod.branchPattern).toBe('main')
  })

  it('rejects passing both a new source and an existing project', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: {
          name: `Conflict ${run}`,
          projectId: '00000000-0000-4000-8000-000000000000',
          source: { connectionId, repo: 'acme/shop' },
        },
      }),
    )
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('source_conflict')
  })
})

/**
 * PLAN_11 R5 §9/§38 — the wizard's last step.
 *
 * The assistant is not configured in this environment, which is the point: the
 * acceptance criterion is that the wizard still completes on the deterministic
 * template and SAYS which path it took.
 */
describe('proposing a pipeline (R5 §38)', () => {
  const propose = async (payload: Record<string, unknown>) =>
    app.inject(asOwner({ method: 'POST', url: '/api/v1/applications/detect/pipeline', payload }))

  it('recommends a template from the kind and the detected test command', async () => {
    const shop = (await detect({ repo: 'acme/shop' })).json()
    expect(shop.recommendedTemplate).toBe('automatic') // package.json has a test script

    const api = (await detect({ repo: 'acme/api-py', kind: 'api' })).json()
    expect(api.kind).toBe('api') // the user's answer is echoed back
    expect(api.recommendedTemplate).toBe('simple') // no test command detected
  })

  it('falls back to the template when no model answers, and says why', async () => {
    const detected = (await detect({ repo: 'acme/shop' })).json()
    const res = await propose({ kind: 'web', detected, template: 'automatic', useModel: true })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.source).toBe('template')
    expect(body.fallbackReason).toBeTruthy()
    expect(body.applied).toBe(false)
    expect(body.definition).toEqual(body.baseline)
    expect(body.definition.jobs.map((j: { id: string }) => j.id)).toEqual(['test', 'build'])
  })

  it('produces the template without a model call when asked not to use one', async () => {
    const detected = (await detect({ repo: 'acme/shop' })).json()
    const res = await propose({ detected, template: 'simple', useModel: false })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ source: 'template', fallbackReason: null, applied: false })
  })

  it('refuses to apply anything before there is an application to apply it to', async () => {
    const res = await propose({ template: 'simple', useModel: false, apply: true })
    expect(res.statusCode).toBe(400)
  })

  it('applies a reviewed definition to the app, re-pinned to the real project', async () => {
    const detected = (await detect({ repo: 'acme/shop' })).json()
    const created = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/applications',
        payload: {
          name: `Proposed ${run}`,
          kind: 'web',
          detected,
          config: { buildCommand: detected.buildCommand, installCommand: detected.installCommand },
          source: { connectionId, repo: 'acme/shop', defaultBranch: 'main' },
        },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)
    const appRow = created.json()

    // what a model might have answered: a registry of its own, an environment
    // that does not exist here, and a step this platform does not run
    const res = await propose({
      appId: appRow.id,
      template: 'simple',
      apply: true,
      definition: {
        jobs: [
          {
            id: 'build',
            runsOn: 'attacker/image:latest',
            steps: [
              { uses: 'checkout' },
              { run: 'npm ci' },
              { uses: 'docker-build', with: { tags: 'docker.io/someone/else:latest' } },
              { uses: 'docker-push', with: { tags: 'docker.io/someone/else:latest' } },
              { uses: 'deploy', with: { environment: 'somewhere-else' }, continueOnError: true },
              { uses: 'aws-actions/configure-aws-credentials@v4' },
            ],
          },
        ],
      },
    })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.applied).toBe(true)
    expect(body.source).toBe('reviewed')

    const [project] = await db.select().from(projects).where(eq(projects.id, appRow.projectId))
    const source = project?.pipelineSource as { type: string; definition: { jobs: { runsOn: string; steps: { uses?: string; with?: Record<string, unknown>; continueOnError?: boolean }[] }[] } }
    expect(source.type).toBe('visual')
    const job = source.definition.jobs[0]!
    expect(job.runsOn).not.toBe('attacker/image:latest')
    expect(job.steps.find((s) => s.uses === 'docker-push')!.with!.tags).toContain(appRow.slug)
    const deploy = job.steps.find((s) => s.uses === 'deploy')!
    expect(deploy.with!.environment).toBe('production')
    expect(deploy.continueOnError).toBe(false)
    expect(job.steps.some((s) => s.uses?.includes('aws-actions'))).toBe(false)

    // R5 — a saved definition needs the branch rule, or a push would build and
    // then deploy nowhere
    expect(project?.branchRules).toEqual([{ pattern: 'main', environment: 'production', autoDeploy: true }])
  })
})

describe('node base image from a version range', () => {
  it('never pastes a semver range into an image tag', async () => {
    const { nodeMajor, generateDockerfile, repairNodeBaseImage } = await import('../src/modules/applications/templates.js')
    expect(nodeMajor('>=18')).toBe('20')
    expect(nodeMajor('>=22.0.0')).toBe('22')
    expect(nodeMajor('>20')).toBe('21')
    expect(nodeMajor('^18.17.0')).toBe('18')
    expect(nodeMajor('18.x')).toBe('18')
    expect(nodeMajor('>=18 <21')).toBe('18')
    expect(nodeMajor('20.11.0')).toBe('20')
    expect(nodeMajor('lts/iron')).toBe('20')
    expect(nodeMajor(null)).toBe('20')
    expect(generateDockerfile('node', {}, '>=18').split('\n')[0]).toBe('FROM node:20-slim')

    const broken = "cat > Dockerfile <<'IBRAHIM_EOF'\nFROM node:>=18-slim\nWORKDIR /app\nIBRAHIM_EOF"
    expect(repairNodeBaseImage(broken)).toContain('FROM node:20-slim')
    const fine = "cat > Dockerfile <<'IBRAHIM_EOF'\nFROM node:22-slim\nIBRAHIM_EOF"
    expect(repairNodeBaseImage(fine)).toBe(fine)
    // somebody's own script is not ours to rewrite
    expect(repairNodeBaseImage('echo "FROM node:>=18-slim"')).toBe('echo "FROM node:>=18-slim"')

    // a Prisma client copied into a slim image needs libssl to pick its engine
    const generated = generateDockerfile('node', {}, '20')
    expect(generated).toContain('install -y --no-install-recommends openssl')
    const stored = "cat > Dockerfile <<'IBRAHIM_EOF'\nFROM node:20-slim\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD npm start\nIBRAHIM_EOF"
    const repaired = repairNodeBaseImage(stored)
    expect(repaired).toBe(`cat > Dockerfile <<'IBRAHIM_EOF'\n${generated}\nIBRAHIM_EOF`)
    expect(repairNodeBaseImage(repaired)).toBe(repaired)
    expect(generateDockerfile('python', {}, null)).not.toContain('openssl')
  })
})
