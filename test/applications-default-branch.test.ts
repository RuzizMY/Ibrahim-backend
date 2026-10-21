import { randomUUID } from 'node:crypto'
import { afterAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeDb, db } from '../src/db/index.js'
import { appEnvironments, applications } from '../src/db/schema/applications.js'
import { gitConnections, projects } from '../src/db/schema/pipelines.js'
import { followDefaultBranch } from '../src/modules/applications/branch-sync.js'

// Provisioning copies the repository default into production's branch. Changing
// the default later has to carry production with it, or the overview lists and
// deploys the old branch while the picker says the new one. Postgres required.

const workspaceId = randomUUID()

async function seed() {
  const [conn] = await db
    .insert(gitConnections)
    .values({ workspaceId, provider: 'github', authType: 'pat', accountLogin: 'acme', baseUrl: 'http://127.0.0.1:1' })
    .returning()
  const [project] = await db
    .insert(projects)
    .values({
      workspaceId,
      slug: `p-${Date.now()}`,
      name: 'web',
      gitConnectionId: conn!.id,
      repo: 'acme/web',
      defaultBranch: 'develop',
      pipelineSource: { type: 'visual', definition: { jobs: [], triggers: { push: { branches: ['main', 'staging'] } } } },
      branchRules: [
        { pattern: 'staging', environment: 'staging', autoDeploy: true },
        { pattern: 'main', environment: 'production', autoDeploy: true },
      ],
      webhookToken: `wt-${randomUUID()}`,
    })
    .returning()
  const [app] = await db
    .insert(applications)
    .values({ workspaceId, slug: `a-${Date.now()}`, name: 'web', projectId: project!.id })
    .returning()
  await db.insert(appEnvironments).values([
    { workspaceId, appId: app!.id, name: 'Staging', slot: 'staging', branchPattern: 'staging', autoDeploy: true, order: 1 },
    { workspaceId, appId: app!.id, name: 'Production', slot: 'production', branchPattern: 'main', autoDeploy: true, order: 2 },
  ])
  return { projectId: project!.id, appId: app!.id }
}

afterAll(async () => {
  await db.delete(appEnvironments).where(eq(appEnvironments.workspaceId, workspaceId))
  await db.delete(applications).where(eq(applications.workspaceId, workspaceId))
  await db.delete(projects).where(eq(projects.workspaceId, workspaceId))
  await db.delete(gitConnections).where(eq(gitConnections.workspaceId, workspaceId))
  await closeDb()
})

describe('followDefaultBranch', () => {
  it('moves environments on the old default, re-points rules and push trigger, leaves the rest', async () => {
    const { projectId, appId } = await seed()
    await followDefaultBranch(workspaceId, projectId, 'main', 'develop')

    const envs = await db.select().from(appEnvironments).where(eq(appEnvironments.appId, appId))
    const bySlot = Object.fromEntries(envs.map((e) => [e.slot, e.branchPattern]))
    expect(bySlot).toEqual({ staging: 'staging', production: 'develop' })

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId))
    expect(project!.branchRules).toEqual([
      { pattern: 'staging', environment: 'staging', autoDeploy: true },
      { pattern: 'develop', environment: 'production', autoDeploy: true },
    ])
    const def = (project!.pipelineSource as { definition: { triggers: { push: { branches: string[] } } } }).definition
    expect(def.triggers.push.branches).toEqual(['staging', 'develop'])
  })

  it('is a no-op when the default did not change', async () => {
    const { projectId, appId } = await seed()
    await followDefaultBranch(workspaceId, projectId, 'main', 'main')
    const envs = await db.select().from(appEnvironments).where(eq(appEnvironments.appId, appId))
    expect(envs.find((e) => e.slot === 'production')!.branchPattern).toBe('main')
  })
})
