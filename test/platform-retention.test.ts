import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { analyticsEvents, pipelineRuns, releases, testRuns } from '../src/db/schema/pipelines.js'
import { workflowRuns, workflowTaskRuns } from '../src/db/schema/workflows.js'
import { newId } from '../src/lib/ids.js'
import { runPlatformRetentionSweep } from '../src/modules/retention/sweep.js'
import { ensurePipelineRunPartitions } from '../src/modules/pipelines/service.js'
import { ensureRunPartitions } from '../src/modules/workflows/service.js'

/**
 * P1 platform retention — bounded-batch deletes. Scoped to a throwaway workspace so
 * the sweep cannot touch rows other suites running in parallel are relying on.
 */

const ws = newId()
const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString()

beforeAll(async () => {
  // best effort: a local DB that already routed rows into a default partition refuses
  // a new month partition, and the default partition takes the inserts anyway
  await ensureRunPartitions().catch(() => {})
  await ensurePipelineRunPartitions().catch(() => {})
})

afterAll(async () => {
  await db.delete(auditLogs).where(eq(auditLogs.workspaceId, ws))
  await db.delete(analyticsEvents).where(eq(analyticsEvents.workspaceId, ws))
  await db.delete(workflowRuns).where(eq(workflowRuns.workspaceId, ws))
  await db.delete(workflowTaskRuns).where(eq(workflowTaskRuns.workspaceId, ws))
  await db.delete(pipelineRuns).where(eq(pipelineRuns.workspaceId, ws))
  await db.delete(releases).where(eq(releases.workspaceId, ws))
  await db.delete(testRuns).where(eq(testRuns.workspaceId, ws))
  await closeDb()
})

describe('platform retention sweep', () => {
  it('deletes append-only rows past the window in bounded batches, keeps the rest', async () => {
    const projectId = newId()
    await db.insert(auditLogs).values([
      ...Array.from({ length: 25 }, () => ({ workspaceId: ws, action: 'x.old', resourceType: 't', createdAt: daysAgo(400) })),
      { workspaceId: ws, action: 'x.new', resourceType: 't', createdAt: daysAgo(10) },
    ])
    await db.insert(analyticsEvents).values([
      ...Array.from({ length: 7 }, () => ({ workspaceId: ws, projectId, visitorId: 'v', path: '/', ts: daysAgo(100) })),
      { workspaceId: ws, projectId, visitorId: 'v', path: '/fresh', ts: daysAgo(1) },
    ])

    // batch of 10 with at most 2 batches: 25 old audit rows → 20 now, 5 left, flagged incomplete
    const first = await runPlatformRetentionSweep({
      workspaceId: ws,
      batchSize: 10,
      maxBatches: 2,
      days: { audit_logs: 365, analytics_events: 90, workflow_runs: 0, pipeline_runs: 0 },
    })
    expect(first.deleted.audit_logs).toBe(20)
    expect(first.incomplete).toContain('audit_logs')
    expect(first.deleted.analytics_events).toBe(7)
    expect(first.errors).toEqual({})

    const second = await runPlatformRetentionSweep({
      workspaceId: ws,
      batchSize: 10,
      maxBatches: 2,
      days: { audit_logs: 365, analytics_events: 90, workflow_runs: 0, pipeline_runs: 0 },
    })
    expect(second.deleted.audit_logs).toBe(5)
    expect(second.incomplete).not.toContain('audit_logs')

    const audit = await db.select().from(auditLogs).where(eq(auditLogs.workspaceId, ws))
    expect(audit.map((r) => r.action)).toEqual(['x.new'])
    const events = await db.select().from(analyticsEvents).where(eq(analyticsEvents.workspaceId, ws))
    expect(events.map((r) => r.path)).toEqual(['/fresh'])
  })

  it('0 days keeps a table forever', async () => {
    await db.insert(auditLogs).values({ workspaceId: ws, action: 'x.ancient', resourceType: 't', createdAt: daysAgo(4000) })
    const report = await runPlatformRetentionSweep({ workspaceId: ws, days: { audit_logs: 0, workflow_runs: 0, pipeline_runs: 0 } })
    expect(report.deleted.audit_logs).toBeUndefined()
    const rows = await db.select().from(auditLogs).where(eq(auditLogs.workspaceId, ws))
    expect(rows.some((r) => r.action === 'x.ancient')).toBe(true)
  })

  it('runs: terminal only, newest N per parent survive, released pipeline runs survive, children go too', async () => {
    const workflowId = newId()
    const projectId = newId()
    // created now; the sweep's clock is moved 200 days ahead so they all count as old
    // (run tables are monthly-partitioned — an old created_at would need an old partition)
    const wfRuns = [
      ...Array.from({ length: 5 }, (_, i) => ({ status: 'success' as const, offset: i })),
      { status: 'running' as const, offset: 10 },
    ].map(({ status, offset }) => ({
      id: newId(),
      workflowId,
      workspaceId: ws,
      status,
      trigger: 'manual' as const,
      createdAt: new Date(Date.now() - 60_000 + offset * 1000).toISOString(),
    }))
    await db.insert(workflowRuns).values(wfRuns)
    // the running row is the newest; keep=2 spares it plus the two newest terminal runs
    await db.insert(workflowTaskRuns).values({ runId: wfRuns[0]!.id, workflowId, workspaceId: ws, taskId: 't1' })

    const pRuns = Array.from({ length: 4 }, (_, i) => ({
      id: newId(),
      projectId,
      workspaceId: ws,
      number: i + 1,
      trigger: 'manual' as const,
      status: 'ready' as const,
      createdAt: new Date(Date.now() - 60_000 + i * 1000).toISOString(),
    }))
    await db.insert(pipelineRuns).values(pRuns)
    await db.insert(releases).values({
      workspaceId: ws,
      projectId,
      runId: pRuns[0]!.id,
      number: 1,
      version: 'v1',
      commitSha: 'abc',
      repo: 'o/r',
    })
    await db.insert(testRuns).values({ workspaceId: ws, projectId, runId: pRuns[1]!.id, jobId: 'j', stepName: 's', reportPath: 'x' })

    const report = await runPlatformRetentionSweep({
      workspaceId: ws,
      now: new Date(Date.now() + 200 * 86_400_000),
      keepLatestRuns: 2,
      days: { workflow_runs: 90, pipeline_runs: 90, audit_logs: 0, analytics_events: 0 },
    })

    // 6 workflow runs: the running one never goes; of the rest, newest 2 overall are
    // [running, success#4] → successes #0..#3 go
    expect(report.deleted.workflow_runs).toBe(4)
    const leftWf = await db.select().from(workflowRuns).where(eq(workflowRuns.workspaceId, ws))
    expect(leftWf.map((r) => r.id).sort()).toEqual([wfRuns[4]!.id, wfRuns[5]!.id].sort())
    const leftTasks = await db.select().from(workflowTaskRuns).where(eq(workflowTaskRuns.workspaceId, ws))
    expect(leftTasks).toHaveLength(0)

    // 4 pipeline runs: newest 2 kept, #0 kept (a release points at it), #1 deleted with its test row
    expect(report.deleted.pipeline_runs).toBe(1)
    const leftP = await db.select().from(pipelineRuns).where(eq(pipelineRuns.workspaceId, ws))
    expect(leftP.map((r) => r.number).sort()).toEqual([1, 3, 4])
    const leftTests = await db.select().from(testRuns).where(eq(testRuns.workspaceId, ws))
    expect(leftTests).toHaveLength(0)
  })
})
