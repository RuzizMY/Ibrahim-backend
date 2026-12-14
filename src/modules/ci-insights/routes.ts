import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, gte, inArray, lt } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { ciAutoRetries, ciJobPolicies, ciPrComments, ciProjectSettings, ciSettings } from '../../db/schema/ci-insights.js'
import { gitConnections, pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { normalizePipelineDef, type PipelineSource } from '../pipelines/schemas.js'
import { driverForProject, loadConnection, loadProject, loadRun, type CommitRef } from '../pipelines/service.js'
import { userName } from '../support/service.js'
import { openCiCases, openJobCase } from './cases.js'
import { PERMISSION_HINT, prCommentsEnabled, publishPrSummary } from './pr-comments.js'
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
import { buildShipVerdict } from './ship-verdict.js'
import { buildCost } from './build-cost.js'
import { applySuggestion, pipelineSuggestions } from './suggestions.js'
import { applications } from '../../db/schema/applications.js'
import { canRead } from '../teams/gate.js'
import { buildRunSummary, getSettings, loadRuns, loadTestRuns, MAX_WINDOW_DAYS, projectNames, type Scope } from './service.js'
import { imageBuildReport } from './image-builds.js'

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
    const cases = await openCiCases(w.scope.workspaceId, [...new Set(rows.map((r) => r.projectId))])
    for (const item of items) Object.assign(item, { openCase: cases.get(`${item.projectId}\u0000${item.jobId}`) ?? null })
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

  // ---- image builds (docs/BUILDKIT.md B5) -------------------------------------------

  app.get('/ci/image-builds', { preHandler: read }, async (req) => {
    const w = parseWindow(req)
    const [cur, prev] = await Promise.all([loadRuns(w.scope), loadRuns(w.previous)])
    return {
      ...imageBuildReport(cur.runs),
      previous: imageBuildReport(prev.runs).byBuilder,
      window: { from: w.scope.from, to: w.scope.to },
      truncated: cur.truncated,
    }
  })

  // ---- one run, in sentences --------------------------------------------------------

  app.get('/ci/runs/:runId/summary', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    return buildRunSummary(await loadRun(req.workspaceId!, runId))
  })

  /** docs/CI_GAPS.md B2 — one build as "safe to ship?", read from the rows each check belongs to */
  app.get('/ci/runs/:runId/verdict', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    return buildShipVerdict(await loadRun(req.workspaceId!, runId), {
      support: canRead(req, 'read:support', 'support'),
      observe: canRead(req, 'read:observe', 'observe'),
    })
  })

  /** docs/CI_GAPS.md B4 — build minutes beside the running cost, and what this change adds to it */
  app.get('/ci/runs/:runId/cost', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    return buildCost(await loadRun(req.workspaceId!, runId))
  })

  // ---- docs/CI_GAPS.md B5 — the pipeline proposing its own fixes -----------------------

  app.get('/ci/projects/:projectId/suggestions', { preHandler: read }, async (req) => {
    const { projectId } = req.params as { projectId: string }
    return pipelineSuggestions(await loadProject(req.workspaceId!, projectId))
  })

  const applySchema = z.object({ suggestionId: z.string().min(1).max(200), hash: z.string().min(1).max(64) }).strict()

  /**
   * Apply one suggestion. Recomputed from the runs at this moment, pinned to the
   * definition version it was shown against (409 `pipeline_changed`), and stored
   * only if `enforceChangeInvariants` accepts the patched definition.
   */
  app.post('/ci/projects/:projectId/suggestions/apply', { preHandler: write }, async (req) => {
    const { projectId } = req.params as { projectId: string }
    const body = applySchema.parse(req.body ?? {})
    const project = await loadProject(req.workspaceId!, projectId)
    const [owner] = await db
      .select({ archivedAt: applications.archivedAt })
      .from(applications)
      .where(and(eq(applications.projectId, projectId), eq(applications.workspaceId, req.workspaceId!)))
      .limit(1)
    if (owner?.archivedAt) throw errors.conflict('application_archived', 'Un-archive the application before changing it')
    const result = await applySuggestion(project, body.suggestionId, body.hash)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action: 'ci.suggestion_apply',
      resourceType: 'project',
      resourceId: projectId,
      metadata: { suggestionId: body.suggestionId, kind: result.suggestion.kind, patch: result.suggestion.patch },
      ip: req.ip,
    })
    return { applied: true, hash: result.hash, suggestion: result.suggestion }
  })

  // ---- a CI issue as a support case (→ tracker) -------------------------------------

  const caseWrite: preHandlerHookHandler[] = [...write, app.requireScope('write:support')]
  const caseSchema = z
    .object({
      note: z.string().max(4000).default(''),
      /** health is read over this many days before now, matching what the person was looking at */
      windowDays: z.number().int().min(1).max(MAX_WINDOW_DAYS).default(14),
      tracker: z.object({ connectorId: z.string().uuid(), target: z.record(z.unknown()).optional() }).optional(),
    })
    .strict()

  app.post('/ci/jobs/:projectId/:jobId/case', { preHandler: caseWrite }, async (req, reply) => {
    const { projectId, jobId } = req.params as { projectId: string; jobId: string }
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(jobId)) throw errors.badRequest('invalid_job', 'Not a pipeline job id')
    const body = caseSchema.parse(req.body ?? {})
    const project = await loadProject(req.workspaceId!, projectId)
    const now = Date.now()
    const scope: Scope = { workspaceId: req.workspaceId!, from: new Date(now - body.windowDays * DAY).toISOString(), to: new Date(now).toISOString(), projectId }
    const previous: Scope = { ...scope, from: new Date(now - 2 * body.windowDays * DAY).toISOString(), to: scope.from }
    const [cur, prev] = await Promise.all([loadRuns(scope), loadRuns(previous)])
    const health = jobHealth(cur.executions, prev.executions, 0).find((r) => r.jobId === jobId) ?? null
    const names = await projectNames(req.workspaceId!, [projectId])
    const result = await openJobCase(app.redis, {
      workspaceId: req.workspaceId!,
      projectId,
      projectName: names.get(projectId)?.applicationName ?? project.name,
      applicationId: names.get(projectId)?.applicationId ?? null,
      health,
      jobId,
      windowDays: body.windowDays,
      note: body.note,
      actor: { id: req.auth?.userId ?? null, name: await userName(req.auth?.userId) },
      tracker: body.tracker ?? null,
    })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action: result.created ? 'ci.case_open' : 'ci.case_reuse',
      resourceType: 'support_case',
      resourceId: result.case.id,
      metadata: { projectId, jobId, tracker: body.tracker?.connectorId ?? null, trackerError: result.trackerError },
      ip: req.ip,
    })
    return reply.status(result.created ? 201 : 200).send(result)
  })

  // ---- per-pipeline settings + PR comments -------------------------------------------

  const projectSettingsSchema = z.object({ prComments: z.boolean() }).strict()

  const prCommentRows = (workspaceId: string, projectId?: string) =>
    db
      .select()
      .from(ciPrComments)
      .where(projectId ? and(eq(ciPrComments.workspaceId, workspaceId), eq(ciPrComments.projectId, projectId)) : eq(ciPrComments.workspaceId, workspaceId))
      .orderBy(desc(ciPrComments.updatedAt))
      .limit(50)

  app.get('/ci/projects/:projectId/settings', { preHandler: read }, async (req) => {
    const { projectId } = req.params as { projectId: string }
    const project = await loadProject(req.workspaceId!, projectId)
    const conn = await loadConnection(req.workspaceId!, project.gitConnectionId).catch(() => null)
    return {
      projectId,
      prComments: await prCommentsEnabled(projectId),
      provider: conn?.provider ?? null,
      permissionHint: conn ? (PERMISSION_HINT[conn.provider] ?? null) : null,
      recentComments: await prCommentRows(req.workspaceId!, projectId),
    }
  })

  app.put('/ci/projects/:projectId/settings', { preHandler: write }, async (req) => {
    const { projectId } = req.params as { projectId: string }
    const body = projectSettingsSchema.parse(req.body ?? {})
    await loadProject(req.workspaceId!, projectId)
    const now = new Date().toISOString()
    await db
      .insert(ciProjectSettings)
      .values({ projectId, workspaceId: req.workspaceId!, prComments: body.prComments, updatedBy: req.auth!.userId, updatedAt: now })
      .onConflictDoUpdate({ target: ciProjectSettings.projectId, set: { prComments: body.prComments, updatedBy: req.auth!.userId, updatedAt: now } })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: body.prComments ? 'ci.pr_comments_on' : 'ci.pr_comments_off',
      resourceType: 'project',
      resourceId: projectId,
      metadata: body,
      ip: req.ip,
    })
    return { projectId, prComments: body.prComments }
  })

  /** Every pipeline's PR-comment switch and its latest posts — the workspace settings tab. */
  app.get('/ci/pr-comments', { preHandler: read }, async (req) => {
    const ws = req.workspaceId!
    const [rows, overrides] = await Promise.all([
      prCommentRows(ws),
      db.select().from(ciProjectSettings).where(eq(ciProjectSettings.workspaceId, ws)),
    ])
    // the hint depends on the provider, which is the project's git connection's
    const ids = [...new Set(rows.map((r) => r.projectId))]
    const providers = ids.length
      ? await db
          .select({ projectId: projects.id, provider: gitConnections.provider })
          .from(projects)
          .innerJoin(gitConnections, eq(gitConnections.id, projects.gitConnectionId))
          .where(and(eq(projects.workspaceId, ws), inArray(projects.id, ids)))
      : []
    const providerOf = new Map(providers.map((p) => [p.projectId, p.provider]))
    return {
      items: (await withProjects(ws, rows)).map((r) => {
        const provider = providerOf.get(r.projectId) ?? null
        return { ...r, provider, permissionHint: provider ? (PERMISSION_HINT[provider] ?? null) : null }
      }),
      disabledProjects: overrides.filter((o) => !o.prComments).map((o) => o.projectId),
    }
  })

  /**
   * What a token can do, as far as the provider says. Only a GitHub classic token
   * lists its scopes; everywhere else the honest answer is "unknown until the
   * first post", and the post's own result (above) is the real check.
   */
  app.post('/ci/projects/:projectId/pr-comments/check', { preHandler: write }, async (req) => {
    const { projectId } = req.params as { projectId: string }
    const project = await loadProject(req.workspaceId!, projectId)
    const conn = await loadConnection(req.workspaceId!, project.gitConnectionId)
    const hint = PERMISSION_HINT[conn.provider] ?? null
    try {
      const who = await (await driverForProject(project)).whoami()
      if (conn.provider === 'github' && who.scopes.length > 0) {
        const ok = who.scopes.includes('repo') || who.scopes.includes('public_repo')
        return { verdict: ok ? 'ok' : 'missing', login: who.login, scopes: who.scopes, hint }
      }
      return { verdict: 'unknown', login: who.login, scopes: who.scopes, hint }
    } catch (err) {
      return { verdict: 'error', login: null, scopes: [], hint, error: err instanceof Error ? err.message : String(err) }
    }
  })

  /** Post (or re-post) one build's summary now — after fixing a token, without pushing again. */
  app.post('/ci/runs/:runId/pr-comment', { preHandler: write }, async (req) => {
    const { runId } = req.params as { runId: string }
    const run = await loadRun(req.workspaceId!, runId)
    if (!(run.commit as CommitRef | null)?.pr) throw errors.badRequest('not_a_pull_request', 'This build was not triggered by a pull request')
    const project = await loadProject(req.workspaceId!, run.projectId)
    return publishPrSummary(app.redis, project, run.id)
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
