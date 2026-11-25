import { afterAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { config } from '../src/config.js'
import { db } from '../src/db/index.js'
import { workspaces } from '../src/db/schema/auth.js'
import { workflowRuns, workflows } from '../src/db/schema/workflows.js'
import { createRedis } from '../src/redis.js'
import { admitRun } from '../src/modules/workflows/scheduling.js'

/**
 * ENABLED_MODULES without `workflows`: nothing consumes workflow-runs, so a run a
 * support/alert trigger asks for is recorded as skipped instead of queued forever.
 */
describe('workflow runs when the workflows module is disabled', () => {
  const original = config.ENABLED_MODULES
  const redis = createRedis('test:enabled-modules-workflows')
  const slug = `em-wf-${Date.now()}`
  let workspaceId = ''

  afterAll(async () => {
    ;(config as { ENABLED_MODULES: typeof original }).ENABLED_MODULES = original
    if (workspaceId) await db.delete(workspaces).where(eq(workspaces.id, workspaceId))
    redis.disconnect()
  })

  it('records the run as skipped with the reason', async () => {
    const [ws] = await db.insert(workspaces).values({ name: slug, slug }).returning()
    workspaceId = ws!.id
    const [wf] = await db
      .insert(workflows)
      .values({
        workspaceId,
        slug,
        name: 'disabled module wf',
        trigger: { type: 'manual' },
        source: { type: 'none' },
        action: { type: 'none' },
      } as typeof workflows.$inferInsert)
      .returning()

    ;(config as { ENABLED_MODULES: typeof original }).ENABLED_MODULES = ['support', 'alerts']
    const res = await admitRun(redis, wf!, { trigger: 'support' } as Parameters<typeof admitRun>[2])
    expect(res.status).toBe('skipped')
    const [row] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, res.runId))
    expect(row?.status).toBe('skipped')
    expect(row?.error).toMatch(/workflows module is disabled/)
  })
})
