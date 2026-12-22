import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeDb, db } from '../src/db/index.js'
import { applications } from '../src/db/schema/applications.js'
import { gitConnections, projects } from '../src/db/schema/pipelines.js'
import { syncBuildStep } from '../src/modules/applications/pipeline.js'
import type { ApplicationRow } from '../src/modules/applications/service.js'
import { BUILD_STEP_NAME, buildStepRunFor, generatePipeline, type TemplateInput } from '../src/modules/applications/templates.js'

// A build command saved after the first deploy has to reach the stored "Build"
// step, or the next build runs the old one. Only a step we wrote is rewritten.
// Postgres required for the sync half.

const input = (buildCommand: string | null, extra: Partial<TemplateInput> = {}): TemplateInput => ({
  imageRef: 'app:{version}',
  runtime: 'container',
  config: { installCommand: 'npm ci', buildCommand, startCommand: 'npm start', port: 3000, rootDir: 'web' },
  detected: { language: 'node', framework: 'express' },
  environment: 'production',
  branches: ['main'],
  rootDir: 'web',
  ...extra,
})

describe('buildStepRunFor', () => {
  it('is exactly the run the generated pipeline stores', () => {
    const steps = generatePipeline('simple', input('npm run build')).definition.jobs.flatMap((j) => j.steps)
    const step = steps.find((s) => s.name === BUILD_STEP_NAME)
    expect(step?.run).toBe('cd web && npm run build')
    expect(buildStepRunFor(input('npm run build'))).toBe(step?.run)
  })

  it('is null with no build command, or when a committed Dockerfile owns the build', () => {
    expect(buildStepRunFor(input(null))).toBeNull()
    expect(buildStepRunFor(input('  '))).toBeNull()
    const withDockerfile = input('npm run build', { detected: { language: 'node', dockerfilePath: 'web/Dockerfile' } })
    const generated = generatePipeline('simple', withDockerfile).definition.jobs.flatMap((j) => j.steps)
    expect(generated.find((s) => s.name === BUILD_STEP_NAME)).toBeUndefined()
    expect(buildStepRunFor(withDockerfile)).toBeNull()
  })
})

const workspaceId = randomUUID()

async function seed(buildRun: string | null) {
  const [conn] = await db
    .insert(gitConnections)
    .values({ workspaceId, provider: 'github', authType: 'pat', accountLogin: 'acme', baseUrl: 'http://127.0.0.1:1' })
    .returning()
  const steps = [
    { uses: 'checkout', name: 'Get the code' },
    { name: 'Install dependencies', run: 'cd web && npm ci' },
    ...(buildRun ? [{ name: BUILD_STEP_NAME, run: buildRun }] : []),
  ]
  const [project] = await db
    .insert(projects)
    .values({
      workspaceId,
      slug: `p-${randomUUID().slice(0, 8)}`,
      name: 'web',
      gitConnectionId: conn!.id,
      repo: 'acme/web',
      defaultBranch: 'main',
      pipelineSource: { type: 'visual', definition: { jobs: [{ id: 'build', name: 'Build', steps }] } },
      webhookToken: `wt-${randomUUID()}`,
    })
    .returning()
  const [app] = await db
    .insert(applications)
    .values({
      workspaceId,
      slug: `a-${randomUUID().slice(0, 8)}`,
      name: 'web',
      projectId: project!.id,
      config: { installCommand: 'npm ci', buildCommand: 'npm run build', startCommand: 'npm start', port: 3000, rootDir: 'web' },
      detected: { language: 'node', framework: 'express' },
    })
    .returning()
  return { projectId: project!.id, app: app as ApplicationRow }
}

const withBuild = (app: ApplicationRow, buildCommand: string | null): ApplicationRow => ({
  ...app,
  config: { ...(app.config as object), buildCommand },
})

async function storedBuildRun(projectId: string): Promise<string | undefined> {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId))
  const def = (project!.pipelineSource as { definition: { jobs: { steps: { name?: string; run?: string }[] }[] } }).definition
  return def.jobs.flatMap((j) => j.steps).find((s) => s.name === BUILD_STEP_NAME)?.run
}

afterAll(async () => {
  await db.delete(applications).where(eq(applications.workspaceId, workspaceId))
  await db.delete(projects).where(eq(projects.workspaceId, workspaceId))
  await db.delete(gitConnections).where(eq(gitConnections.workspaceId, workspaceId))
  await closeDb()
})

describe('syncBuildStep', () => {
  it('rewrites the step we wrote', async () => {
    const { projectId, app } = await seed('cd web && npm run build')
    const res = await syncBuildStep(app, withBuild(app, 'npm run build:prod'))
    expect(res).toEqual({ status: 'updated' })
    expect(await storedBuildRun(projectId)).toBe('cd web && npm run build:prod')
  })

  it('leaves a hand-edited step alone', async () => {
    const { projectId, app } = await seed('cd web && npm run build && npm run sitemap')
    const res = await syncBuildStep(app, withBuild(app, 'npm run build:prod'))
    expect(res).toEqual({ status: 'skipped', reason: 'hand_edited' })
    expect(await storedBuildRun(projectId)).toBe('cd web && npm run build && npm run sitemap')
  })

  it('accepts a step already running the new command', async () => {
    const { app } = await seed('cd web && npm run build:prod')
    expect(await syncBuildStep(app, withBuild(app, 'npm run build:prod'))).toEqual({ status: 'unchanged' })
  })

  it('refuses to add or remove the step — that changes the pipeline shape', async () => {
    const { projectId, app } = await seed('cd web && npm run build')
    expect(await syncBuildStep(app, withBuild(app, null))).toEqual({ status: 'skipped', reason: 'shape_change' })
    expect(await storedBuildRun(projectId)).toBe('cd web && npm run build')
    const none = withBuild(app, null)
    expect(await syncBuildStep(none, withBuild(app, 'npm run build'))).toEqual({ status: 'skipped', reason: 'shape_change' })
  })

  it('says so when the stored pipeline has no Build step', async () => {
    const { app } = await seed(null)
    expect(await syncBuildStep(app, withBuild(app, 'npm run build:prod'))).toEqual({ status: 'skipped', reason: 'no_build_step' })
  })

  it('is unchanged when the command did not move', async () => {
    const { app } = await seed('cd web && npm run build')
    expect(await syncBuildStep(app, app)).toEqual({ status: 'unchanged' })
  })
})
