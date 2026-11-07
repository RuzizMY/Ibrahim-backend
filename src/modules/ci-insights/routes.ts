import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, gte, inArray, lt } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { ciAutoRetries, ciJobPolicies, ciSettings } from '../../db/schema/ci-insights.js'
import { pipelineRuns } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { normalizePipelineDef, type PipelineSource } from '../pipelines/schemas.js'
import { loadProject, loadRun } from '../pipelines/service.js'
import {
  bucketFor,
  flattenExecutions,
  jobHealth,
  kpis,
  runSummary,
  runnerReport,
  series,
  testReport,
  type Execution,
  type RunLike,
} from './analysis.js'
import { forbiddenSteps, NEVER_AUTO_RETRY } from './autoretry.js'
import { getSettings, loadRuns, loadTestRuns, MAX_WINDOW_DAYS, projectNames, type Scope } from './service.js'

/**
 * docs/CI.md — CI health under `/ci/*`.
 *
 * Reads ride `read:pipelines` and writes `write:pipelines`: CI health shows
 * nothing a token could not already list run by run, and a new scope would lock
 * every issued token out of it. Cost settings are admin-only — the rate is what
 * every figure on the page is multiplied by.
 */

const DAY = 86_400_000

const windowSchema = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  projectId: z.string().uuid().optional(),
  branch: z.string().max(200).optional(),
})

function parseWindow(req: { query: unknown; workspaceId?: string | null }) {
  const q = windowSchema.parse(req.query ?? {})
  const to = q.to ? new Date(q.to) : new Date()
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 7 * DAY)
  if (to <= from) throw errors.badRequest('invalid_window', '`to` must be after `from`')
  if (to.getTime() - from.getTime() > MAX_WINDOW_DAYS * DAY) {
    throw errors.badRequest('window_too_wide', `A CI health window is at most ${MAX_WINDOW_DAYS} days`)
  }
  const len = to.getTime() - from.getTime()
  const scope: Scope = {
    workspaceId: req.workspaceId!,
    from: from.toISOString(),
    to: to.toISOString(),
    projectId: q.projectId,
    branch: q.branch,
  }
  const previous: Scope = { ...scope, from: new Date(from.getTime() - len).toISOString(), to: scope.from }
  return { scope, previous, fromMs: from.getTime(), toMs: to.getTime(), len }
}

const executionsQuery = z.object({
  jobId: z.string().max(64).optional(),
  status: z.enum(['success', 'error', 'canceled']).optional(),
  flaky: z.enum(['true', 'false']).optional(),
  runner: z.string().max(300).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
})

const settingsSchema = z
  .object({
    costPerMinute: z.number().min(0).max(1000).optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    autoRetryEnabled: z.boolean().optional(),
  })
  .strict()

const policySchema = z
  .object({
    autoRetry: z.boolean(),
    maxRetries: z.number().int().min(1).max(3).default(1),
    note: z.string().max(500).default(''),
  })
  .strict()

const serializeExecution = (e: Execution) => ({ ...e })

export async function ciInsightsRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pipelines')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pipelines')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:pipelines')]

  const withProjects = async <T extends { projectId: string }>(workspaceId: string, rows: T[]) => {
    const names = await projectNames(workspaceId, rows.map((r) => r.projectId))
    return rows.map((r) => {
      const p = names.get(r.projectId)
      return { ...r, projectName: p?.name ?? null, repo: p?.repo ?? null, applicationId: p?.applicationId ?? null, applicationName: p?.applicationName ?? null }
    })
  }

  // ---- overview -----------------------------------------------------------------

  app.get('/ci/summary', { preHandler: read }, async (req) => {
    const w = parseWindow(req)
    const settings = await getSettings(w.scope.workspaceId)
    const [cur, prev] = await Promise.all([loadRuns(w.scope), loadRuns(w.previous)])
    const bucket = bucketFor(w.len)
    return {
      window: { from: w.scope.from, to: w.scope.to, bucketMs: bucket },
      previousWindow: { from: w.previous.from, to: w.previous.to },
      kpis: kpis(cur.executions, settings.costPerMinute),
      previous: kpis(prev.executions, settings.costPerMinute),
      series: series(cur.executions, w.fromMs, w.toMs, bucket),
      previousSeries: series(prev.executions, w.fromMs - w.len, w.fromMs, bucket),
      currency: settings.currency,
      costConfigured: settings.costPerMinute > 0,
      truncated: cur.truncated || prev.truncated,
    }
  })

  // ---- jobs ---------------------------------------------------------------------

  app.get('/ci/jobs', { preHandler: read }, async (req) => {
    const w = parseWindow(req)
    const settings = await getSettings(w.scope.workspaceId)
    const [cur, prev] = await Promise.all([loadRuns(w.scope), loadRuns(w.previous)])
    const rows = jobHealth(cur.executions, prev.executions, settings.costPerMinute)
    const policies = rows.length
      ? await db
          .select()
          .from(ciJobPolicies)
          .where(and(eq(ciJobPolicies.workspaceId, w.scope.workspaceId), inArray(ciJobPolicies.projectId, [...new Set(rows.map((r) => r.projectId))])))
      : []
    const items = (await withProjects(w.scope.workspaceId, rows)).map((r) => {
      const p = policies.find((x) => x.projectId === r.projectId && x.jobId === r.jobId)
      return { ...r, autoRetry: p ? { enabled: p.autoRetry, maxRetries: p.maxRetries } : null }
    })
    return { items, currency: settings.currency, truncated: cur.truncated }
  })

  // ---- executions ---------------------------------------------------------------

  app.get('/ci/executions', { preHandler: read }, async (req) => {
    const w = parseWindow(req)
    const q = executionsQuery.parse(req.query ?? {})
    const cur = await loadRuns(w.scope)
    let list = cur.executions
    if (q.jobId) list = list.filter((e) => e.jobId === q.jobId)
    if (q.status) list = list.filter((e) => e.status === q.status)
    if (q.flaky) list = list.filter((e) => (e.flaky !== null) === (q.flaky === 'true'))
    if (q.runner) list = list.filter((e) => e.runner?.host === q.runner)
    list = [...list].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    const page = list.slice(q.offset, q.offset + q.limit)
    return {
      items: await withProjects(w.scope.workspaceId, page.map(serializeExecution)),
      total: list.length,
      truncated: cur.truncated,
    }
  })

  // ---- tests --------------------------------------------------------------------

  app.get('/ci/tests', { preHandler: read }, async (req) => {
    const w = parseWindow(req)
    const cur = await loadRuns(w.scope)
    const shaByRun = new Map(cur.runs.map((r) => [r.id, r.commit?.sha ?? null]))
    const rows = await loadTestRuns(w.scope, cur.runs.map((r) => r.id))
    const report = testReport(rows, (id) => shaByRun.get(id) ?? null)
    const tests = report.tests.slice(0, 500)
    return {
      items: await withProjects(w.scope.workspaceId, tests),
      reports: report.reports,
      failingTests: report.tests.length,
      flakyTests: report.tests.filter((t) => t.flaky).length,
      truncated: cur.truncated || report.tests.length > tests.length,
    }
  })

  // ---- runners ------------------------------------------------------------------

  app.get('/ci/runners', { preHandler: read }, async (req) => {
    const w = parseWindow(req)
    const settings = await getSettings(w.scope.workspaceId)
    const [cur, prev] = await Promise.all([loadRuns(w.scope), loadRuns(w.previous)])
    const bucket = bucketFor(w.len)
    const attributed = (list: Execution[]) => list.filter((e) => e.runner)
    return {
      ...runnerReport(cur.executions, w.len, settings.costPerMinute),
      previousFleet: runnerReport(prev.executions, w.len, settings.costPerMinute).fleet,
      series: series(attributed(cur.executions), w.fromMs, w.toMs, bucket),
      previousSeries: series(attributed(prev.executions), w.fromMs - w.len, w.fromMs, bucket),
      window: { from: w.scope.from, to: w.scope.to, bucketMs: bucket },
      currency: settings.currency,
      truncated: cur.truncated,
    }
  })

  // ---- one run, in sentences --------------------------------------------------------

  app.get('/ci/runs/:runId/summary', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    const run = await loadRun(req.workspaceId!, runId)
    const since = new Date(new Date(run.createdAt).getTime() - 30 * DAY).toISOString()
    const history = await db
      .select()
      .from(pipelineRuns)
      .where(and(eq(pipelineRuns.projectId, run.projectId), gte(pipelineRuns.createdAt, since), lt(pipelineRuns.createdAt, run.createdAt)))
      .orderBy(desc(pipelineRuns.createdAt))
      .limit(300)
    const usualDurationsMs = history
      .filter((r) => r.status === 'ready' && r.durationMs !== null)
      .slice(0, 20)
      .map((r) => r.durationMs!)
    const flakyHistory = new Map<string, number>()
    for (const e of flattenExecutions([...history, run] as unknown as RunLike[])) {
      if (e.flaky === 'failed_then_passed') flakyHistory.set(e.jobId, (flakyHistory.get(e.jobId) ?? 0) + 1)
    }
    const [as] = await db.select().from(ciAutoRetries).where(eq(ciAutoRetries.fromRunId, run.id)).limit(1)
    const [of] = await db.select().from(ciAutoRetries).where(eq(ciAutoRetries.toRunId, run.id)).limit(1)
    const numberOf = async (id: string) => {
      const [r] = await db.select({ number: pipelineRuns.number }).from(pipelineRuns).where(eq(pipelineRuns.id, id)).limit(1)
      return r?.number ?? 0
    }
    return {
      runId: run.id,
      lines: runSummary({
        run: run as unknown as RunLike,
        usualDurationsMs,
        flakyHistory,
        autoRetriedAs: as ? { number: await numberOf(as.toRunId), reason: as.reason } : null,
        autoRetryOf: of ? { number: await numberOf(of.fromRunId) } : null,
      }),
      autoRetriedAs: as ? { runId: as.toRunId } : null,
      autoRetryOf: of ? { runId: of.fromRunId } : null,
    }
  })

  // ---- settings -----------------------------------------------------------------

  app.get('/ci/settings', { preHandler: read }, async (req) => getSettings(req.workspaceId!))

  app.put('/ci/settings', { preHandler: admin }, async (req) => {
    const body = settingsSchema.parse(req.body ?? {})
    const current = await getSettings(req.workspaceId!)
    const next = { ...current, ...body }
    await db
      .insert(ciSettings)
      .values({
        workspaceId: req.workspaceId!,
        costPerMinute: next.costPerMinute,
        currency: next.currency,
        autoRetryEnabled: next.autoRetryEnabled,
        updatedBy: req.auth!.userId,
      })
      .onConflictDoUpdate({
        target: ciSettings.workspaceId,
        set: {
          costPerMinute: next.costPerMinute,
          currency: next.currency,
          autoRetryEnabled: next.autoRetryEnabled,
          updatedBy: req.auth!.userId,
          updatedAt: new Date().toISOString(),
        },
      })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'ci.settings_update',
      resourceType: 'workspace',
      resourceId: req.workspaceId!,
      metadata: body,
      ip: req.ip,
    })
    return getSettings(req.workspaceId!)
  })

  // ---- auto-retry policies --------------------------------------------------------

  app.get('/ci/policies', { preHandler: read }, async (req) => {
    const rows = await db.select().from(ciJobPolicies).where(eq(ciJobPolicies.workspaceId, req.workspaceId!))
    return { items: await withProjects(req.workspaceId!, rows), neverRetried: [...NEVER_AUTO_RETRY] }
  })

  app.put('/ci/policies/:projectId/:jobId', { preHandler: write }, async (req) => {
    const { projectId, jobId } = req.params as { projectId: string; jobId: string }
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(jobId)) throw errors.badRequest('invalid_job', 'Not a pipeline job id')
    const body = policySchema.parse(req.body ?? {})
    const project = await loadProject(req.workspaceId!, projectId)
    // A visual pipeline can be checked now; a YAML one is fetched at run time,
    // so the runner re-checks the same rule against the definition it runs.
    const source = project.pipelineSource as PipelineSource
    if (body.autoRetry && source.type === 'visual') {
      const def = normalizePipelineDef(source.definition)
      const job = def.jobs.find((j) => j.id === jobId)
      if (!job) throw errors.badRequest('unknown_job', `This pipeline has no job "${jobId}"`)
      const forbidden = forbiddenSteps(job)
      if (forbidden.length > 0) {
        throw errors.badRequest(
          'job_not_retryable',
          `${jobId} runs ${forbidden.join(', ')} — a job that ships, gates or generates load is never retried automatically`,
        )
      }
    }
    const now = new Date().toISOString()
    const [row] = await db
      .insert(ciJobPolicies)
      .values({
        workspaceId: req.workspaceId!,
        projectId,
        jobId,
        autoRetry: body.autoRetry,
        maxRetries: body.maxRetries,
        note: body.note,
        approvedBy: body.autoRetry ? req.auth!.userId : null,
        approvedAt: body.autoRetry ? now : null,
      })
      .onConflictDoUpdate({
        target: [ciJobPolicies.projectId, ciJobPolicies.jobId],
        set: {
          autoRetry: body.autoRetry,
          maxRetries: body.maxRetries,
          note: body.note,
          approvedBy: body.autoRetry ? req.auth!.userId : null,
          approvedAt: body.autoRetry ? now : null,
          updatedAt: now,
        },
      })
      .returning()
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: body.autoRetry ? 'ci.auto_retry_approve' : 'ci.auto_retry_revoke',
      resourceType: 'project',
      resourceId: projectId,
      metadata: { jobId, maxRetries: body.maxRetries },
      ip: req.ip,
    })
    return row
  })

  app.delete('/ci/policies/:projectId/:jobId', { preHandler: write }, async (req, reply) => {
    const { projectId, jobId } = req.params as { projectId: string; jobId: string }
    await loadProject(req.workspaceId!, projectId)
    await db
      .delete(ciJobPolicies)
      .where(and(eq(ciJobPolicies.workspaceId, req.workspaceId!), eq(ciJobPolicies.projectId, projectId), eq(ciJobPolicies.jobId, jobId)))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'ci.auto_retry_revoke',
      resourceType: 'project',
      resourceId: projectId,
      metadata: { jobId },
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  app.get('/ci/auto-retries', { preHandler: read }, async (req) => {
    const w = parseWindow(req)
    const conds = [eq(ciAutoRetries.workspaceId, w.scope.workspaceId), gte(ciAutoRetries.createdAt, w.scope.from), lt(ciAutoRetries.createdAt, w.scope.to)]
    if (w.scope.projectId) conds.push(eq(ciAutoRetries.projectId, w.scope.projectId))
    const rows = await db.select().from(ciAutoRetries).where(and(...conds)).orderBy(desc(ciAutoRetries.createdAt)).limit(200)
    return { items: await withProjects(w.scope.workspaceId, rows) }
  })
}
