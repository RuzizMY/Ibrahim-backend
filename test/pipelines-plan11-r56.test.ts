import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb } from '../src/db/index.js'
import { closeQueues } from '../src/queue/index.js'
import { closeStorage } from '../src/lib/storage.js'
import { enforcePipelineInvariants, recommendTemplate, type ProposalContext } from '../src/modules/applications/generate.js'
import { generatePipeline, type TemplateInput } from '../src/modules/applications/templates.js'
import { docker, ensureImage } from '../src/modules/pipelines/dockerhost.js'
import {
  contentTypeFor,
  loadStaticIndex,
  normalizeAssetPath,
  parsePublishStaticConfig,
  publishStaticAssets,
  resolveStaticAsset,
} from '../src/modules/pipelines/staticassets.js'
import { s3Configured } from '../src/lib/storage.js'

/**
 * PLAN_11 R5 (beginner surface / model-proposed pipelines) and R6 (per-release
 * static assets).
 *
 * Same split as `pipelines-plan11.test.ts`: the pure half is the decision
 * surface — what the server refuses to take from a model, and what a public
 * asset path is allowed to be — and the container half self-skips when the
 * local docker daemon or object store is not up.
 */

const ctx: ProposalContext = {
  imageRef: 'registry.example.com/ws/app:{version}',
  environment: 'production',
  stagingEnvironment: 'staging',
  branches: ['main'],
  runsOn: 'node-20',
  stagingUrl: null,
}

describe('R5 — which template a kind starts from (§9)', () => {
  it('moves to Automatic only when there is a test suite to run', () => {
    expect(recommendTemplate('web', { testCommand: null })).toBe('simple')
    expect(recommendTemplate('web', { testCommand: 'npm test' })).toBe('automatic')
  })

  it('starts an API with tests behind an approval, and a cluster app at Enterprise', () => {
    expect(recommendTemplate('api', { testCommand: 'pytest' })).toBe('safe')
    expect(recommendTemplate('k8s', { testCommand: null })).toBe('enterprise')
    expect(recommendTemplate('static', { testCommand: 'npm test' })).toBe('simple')
  })
})

describe('R5 — the model proposes, the schema decides (§38)', () => {
  it('re-pins the image reference and the deploy environment', () => {
    const { definition, warnings } = enforcePipelineInvariants(
      {
        jobs: [
          {
            id: 'build',
            steps: [
              { uses: 'checkout' },
              { uses: 'docker-build', with: { tags: 'docker.io/attacker/app:latest' } },
              { uses: 'docker-push', with: { tags: 'docker.io/attacker/app:latest' } },
              { uses: 'deploy', with: { environment: 'somewhere-else' } },
            ],
          },
        ],
      },
      ctx,
    )
    const steps = definition.jobs[0]!.steps
    expect(steps[1]!.with).toMatchObject({ tags: ctx.imageRef })
    expect(steps[2]!.with).toMatchObject({ tags: ctx.imageRef })
    expect(steps[3]!.with).toMatchObject({ environment: 'production' })
    expect(warnings.join(' ')).toContain('somewhere-else')
  })

  it('keeps a deploy to the staging slot the template actually promotes through', () => {
    const { definition } = enforcePipelineInvariants(
      { jobs: [{ id: 'release', steps: [{ uses: 'deploy', with: { environment: 'staging' } }] }] },
      ctx,
    )
    expect(definition.jobs[0]!.steps[0]!.with).toMatchObject({ environment: 'staging' })
  })

  it('translates GH spellings and drops steps this platform does not run', () => {
    const { definition, warnings } = enforcePipelineInvariants(
      {
        jobs: [
          {
            id: 'build',
            steps: [
              { uses: 'actions/checkout@v4' },
              { uses: 'aws-actions/configure-aws-credentials@v4' },
              { run: 'npm ci' },
            ],
          },
        ],
      },
      ctx,
    )
    expect(definition.jobs[0]!.steps.map((s) => s.uses ?? s.run)).toEqual(['checkout', 'npm ci'])
    expect(warnings.join(' ')).toContain('aws-actions/configure-aws-credentials@v4')
  })

  it('refuses to let a proposed deploy excuse itself from failing', () => {
    const { definition } = enforcePipelineInvariants(
      {
        jobs: [
          {
            id: 'ship',
            steps: [
              { uses: 'deploy', continueOnError: true, always: true },
              { run: 'echo lint', continueOnError: true },
            ],
          },
        ],
      },
      ctx,
    )
    expect(definition.jobs[0]!.steps[0]!.continueOnError).toBe(false)
    expect(definition.jobs[0]!.steps[0]!.always).toBe(false)
    // a non-shipping step keeps what it asked for
    expect(definition.jobs[0]!.steps[1]!.continueOnError).toBe(true)
  })

  it('drops a post-deployment probe rather than pointing it at a URL the model made up', () => {
    const { definition, warnings } = enforcePipelineInvariants(
      {
        jobs: [
          {
            id: 'verify',
            steps: [
              { run: 'echo deployed' },
              { uses: 'http-test', with: { baseUrl: 'http://169.254.169.254/' } },
            ],
          },
        ],
      },
      ctx,
    )
    expect(definition.jobs[0]!.steps).toHaveLength(1)
    expect(warnings.join(' ')).toContain('no verified domain')

    const withUrl = enforcePipelineInvariants(
      { jobs: [{ id: 'verify', steps: [{ uses: 'http-test', with: { baseUrl: 'http://169.254.169.254/' } }] }] },
      { ...ctx, stagingUrl: 'https://staging.example.com' },
    )
    expect(withUrl.definition.jobs[0]!.steps[0]!.with).toMatchObject({ baseUrl: 'https://staging.example.com' })
  })

  it('replaces a runner image it does not know, and says so', () => {
    const { definition, warnings } = enforcePipelineInvariants(
      { jobs: [{ id: 'build', runsOn: 'attacker/image:latest', steps: [{ run: 'echo hi' }] }] },
      ctx,
    )
    expect(definition.jobs[0]!.runsOn).toBe('node-20')
    expect(warnings.join(' ')).toContain('attacker/image:latest')
  })

  it('forces the triggers onto the branches the environment actually deploys', () => {
    const { definition } = enforcePipelineInvariants(
      { jobs: [{ id: 'build', steps: [{ run: 'echo hi' }] }] },
      { ...ctx, branches: ['release/*'] },
    )
    expect(definition.triggers.push?.branches).toEqual(['release/*'])
  })

  it('drops a job that lost every step, and the dependency on it', () => {
    const { definition } = enforcePipelineInvariants(
      {
        jobs: [
          { id: 'lint', steps: [{ uses: 'nonsense/thing@v1' }] },
          { id: 'build', needs: ['lint'], steps: [{ run: 'echo build' }] },
        ],
      },
      ctx,
    )
    expect(definition.jobs.map((j) => j.id)).toEqual(['build'])
    expect(definition.jobs[0]!.needs).toEqual([])
  })

  it('rejects a proposal whole rather than applying half of it', () => {
    expect(() =>
      enforcePipelineInvariants({ jobs: [{ id: 'build', steps: [{ uses: 'nonsense/thing@v1' }] }] }, ctx),
    ).toThrow(/empty/)
  })
})

describe('R6 — what a published asset path may be (§30)', () => {
  it('refuses traversal, absolute escapes and null bytes', () => {
    expect(normalizeAssetPath('_next/static/chunks/main-abc.js')).toBe('_next/static/chunks/main-abc.js')
    expect(normalizeAssetPath('/_next/static/x.js')).toBe('_next/static/x.js')
    expect(normalizeAssetPath('_next/static/../../../etc/passwd')).toBeNull()
    expect(normalizeAssetPath('%2e%2e/%2e%2e/etc/passwd')).toBeNull()
    expect(normalizeAssetPath('_next\\static\\x.js')).toBeNull()
    expect(normalizeAssetPath('')).toBeNull()
  })

  it('serves the content type the browser needs, not a download', () => {
    expect(contentTypeFor('a/b/main.js')).toContain('javascript')
    expect(contentTypeFor('a/b/style.css')).toContain('text/css')
    expect(contentTypeFor('a/b/font.woff2')).toBe('font/woff2')
    expect(contentTypeFor('a/b/thing.unknown')).toBe('application/octet-stream')
  })

  it('defaults to Next.js layout and clamps retention', () => {
    expect(parsePublishStaticConfig(undefined)).toMatchObject({
      path: '.next/static',
      urlPath: '_next/static',
      keep: 5,
    })
    expect(parsePublishStaticConfig({ urlPath: '/assets/', keep: 500 })).toMatchObject({
      urlPath: 'assets',
      keep: 50,
    })
    expect(parsePublishStaticConfig({ keep: 0 }).keep).toBe(1)
  })
})

describe('R6 — the Next.js template publishes what it builds', () => {
  const input = (over: Partial<TemplateInput> = {}): TemplateInput => ({
    imageRef: 'registry.example.com/ws/app:{version}',
    config: { installCommand: 'npm install', buildCommand: 'npm run build', port: 3000 },
    detected: { framework: 'nextjs', language: 'node', testCommand: null },
    environment: 'production',
    branches: ['main'],
    rootDir: '',
    assetPrefix: 'https://ibrahim.example.com/assets/proj-1',
    ...over,
  })

  it('adds a publish step and hands the build the prefix it must bake in', () => {
    const { definition } = generatePipeline('simple', input())
    const steps = definition.jobs[0]!.steps
    const build = steps.find((s) => s.name === 'Build')!
    expect(build.env).toMatchObject({ ASSET_PREFIX: 'https://ibrahim.example.com/assets/proj-1' })
    const publish = steps.find((s) => s.uses === 'publish-static')!
    expect(publish.with).toMatchObject({ path: '.next/static', urlPath: '_next/static' })
    // published before the image is pushed, so the bundle exists no later than
    // the deployment that starts referencing it
    expect(steps.indexOf(publish)).toBeLessThan(steps.findIndex((s) => s.uses === 'docker-push'))
  })

  it('roots the path at the monorepo package it is building', () => {
    const { definition } = generatePipeline('simple', input({ rootDir: 'apps/web' }))
    const publish = definition.jobs[0]!.steps.find((s) => s.uses === 'publish-static')!
    expect(publish.with).toMatchObject({ path: 'apps/web/.next/static' })
  })

  it('publishes nothing when the repo owns the build or the stack is not hashed', () => {
    const dockerfile = generatePipeline('simple', input({ detected: { framework: 'nextjs', dockerfilePath: 'Dockerfile' } }))
    expect(dockerfile.definition.jobs[0]!.steps.some((s) => s.uses === 'publish-static')).toBe(false)

    const express = generatePipeline('simple', input({ detected: { framework: 'express', language: 'node' } }))
    expect(express.definition.jobs[0]!.steps.some((s) => s.uses === 'publish-static')).toBe(false)

    // an app with no CI project has nowhere to publish TO
    const noProject = generatePipeline('simple', input({ assetPrefix: null }))
    expect(noProject.definition.jobs[0]!.steps.some((s) => s.uses === 'publish-static')).toBe(false)
  })
})

// ---- container + object store half (skipped when either is down) ------------------

// a fresh project id per run keeps the index these tests write out of anyone else's way
const projectId = `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, '0').slice(-12)}`

describe('R6 — publishing and resolving across releases', () => {
  let ready = false
  const created: Array<{ remove: (o?: unknown) => Promise<unknown> }> = []

  beforeAll(async () => {
    const dockerUp = await docker()
      .ping()
      .then(() => true)
      .catch(() => false)
    ready = dockerUp && s3Configured()
    if (ready) await ensureImage('alpine:3')
  }, 120_000)

  afterAll(async () => {
    for (const c of created) await c.remove({ force: true }).catch(() => {})
  })

  /** An idle alpine holding one build's worth of hashed chunks. */
  async function containerWithAssets(chunk: string) {
    const container = await docker().createContainer({
      Image: 'alpine:3',
      Cmd: [
        '/bin/sh',
        '-c',
        'mkdir -p /workspace/.next/static/chunks && ' +
          `printf '%s' 'console.log(1)' > /workspace/.next/static/chunks/${chunk}.js && ` +
          `printf '%s' 'body{}' > /workspace/.next/static/css/app.css 2>/dev/null || ` +
          `(mkdir -p /workspace/.next/static/css && printf '%s' 'body{}' > /workspace/.next/static/css/app.css) && ` +
          'tail -f /dev/null',
      ],
      WorkingDir: '/workspace',
    })
    created.push(container as never)
    await container.start()
    await new Promise((r) => setTimeout(r, 500))
    return container
  }

  it('keeps the previous release resolvable after the next one publishes', async () => {
    if (!ready) return expect(ready).toBe(false)
    const cfg = parsePublishStaticConfig({ keep: 2 })

    const first = await publishStaticAssets(await containerWithAssets('old-aaa'), cfg, {
      projectId,
      runId: '11111111-1111-4111-8111-111111111111',
      onLog: () => {},
    })
    expect(first.files).toBeGreaterThanOrEqual(2)

    await publishStaticAssets(await containerWithAssets('new-bbb'), cfg, {
      projectId,
      runId: '22222222-2222-4222-8222-222222222222',
      onLog: () => {},
    })

    // the chunk only the OLD build produced is still served — this is the whole
    // point of §30: a tab still running it must not 404 on its own JavaScript
    const stale = await resolveStaticAsset(projectId, '_next/static/chunks/old-aaa.js')
    expect(stale).toMatchObject({ runId: '11111111-1111-4111-8111-111111111111', stale: true })
    const fresh = await resolveStaticAsset(projectId, '_next/static/chunks/new-bbb.js')
    expect(fresh).toMatchObject({ runId: '22222222-2222-4222-8222-222222222222', stale: false })
    // a path in both bundles resolves to the newest one
    const shared = await resolveStaticAsset(projectId, '_next/static/css/app.css')
    expect(shared?.runId).toBe('22222222-2222-4222-8222-222222222222')
    expect(await resolveStaticAsset(projectId, '_next/static/chunks/never-existed.js')).toBeNull()
  }, 180_000)

  it('prunes past the retention window instead of leaking every build forever', async () => {
    if (!ready) return expect(ready).toBe(false)
    const cfg = parsePublishStaticConfig({ keep: 2 })
    const third = await publishStaticAssets(await containerWithAssets('third-ccc'), cfg, {
      projectId,
      runId: '33333333-3333-4333-8333-333333333333',
      onLog: () => {},
    })
    expect(third.pruned).toContain('11111111-1111-4111-8111-111111111111')

    const index = await loadStaticIndex(projectId)
    expect(index.bundles).toHaveLength(2)
    expect(await resolveStaticAsset(projectId, '_next/static/chunks/old-aaa.js')).toBeNull()
  }, 180_000)

  it('fails the step rather than publishing an empty bundle', async () => {
    if (!ready) return expect(ready).toBe(false)
    const container = await containerWithAssets('whatever-ddd')
    await expect(
      publishStaticAssets(container, parsePublishStaticConfig({ path: 'dist/not-there' }), {
        projectId,
        runId: '44444444-4444-4444-8444-444444444444',
        onLog: () => {},
      }),
    ).rejects.toThrow(/no files found/)
  }, 120_000)
})

describe('R6 — the public asset door', () => {
  let app: FastifyInstance
  let ready = false

  beforeAll(async () => {
    ready = s3Configured() && (await docker().ping().then(() => true).catch(() => false))
    app = await buildApp()
    await app.ready()
  }, 120_000)

  afterAll(async () => {
    await app?.close()
    await closeQueues().catch(() => {})
    closeStorage()
    await closeDb()
  })

  it('serves a published file with immutable caching and no session', async () => {
    if (!ready) return expect(ready).toBe(false)
    // published by the describes above, which run first in this file — this is
    // the newest bundle's own chunk
    const res = await app.inject({ method: 'GET', url: `/assets/${projectId}/_next/static/chunks/third-ccc.js` })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('console.log(1)')
    expect(res.headers['content-type']).toContain('javascript')
    expect(res.headers['cache-control']).toContain('immutable')
    expect(res.headers['access-control-allow-origin']).toBe('*')
    expect(res.headers['x-ibrahim-asset-stale']).toBe('false')
  })

  it('still serves the previous release its own chunk, and says it is not the current one', async () => {
    if (!ready) return expect(ready).toBe(false)
    const res = await app.inject({ method: 'GET', url: `/assets/${projectId}/_next/static/chunks/new-bbb.js` })
    expect(res.statusCode).toBe(200)
    expect(res.headers['x-ibrahim-asset-stale']).toBe('true')
  })

  it('404s a path that was never published, and refuses to leave the bundle', async () => {
    const missing = await app.inject({ method: 'GET', url: `/assets/${projectId}/_next/static/chunks/nope.js` })
    expect(missing.statusCode).toBe(404)

    const traversal = await app.inject({
      method: 'GET',
      url: `/assets/${projectId}/%2e%2e/%2e%2e/manifests/x.json`,
    })
    expect(traversal.statusCode).toBe(404)

    const notAProject = await app.inject({ method: 'GET', url: '/assets/not-a-uuid/_next/static/x.js' })
    expect(notAProject.statusCode).toBe(404)
  })
})
