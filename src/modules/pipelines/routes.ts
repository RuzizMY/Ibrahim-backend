import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { gitConnections, pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import { getMemberRole } from '../../plugins/auth.js'
import { followDefaultBranch } from '../applications/branch-sync.js'
import { emitForProject } from '../applications/timeline.js'
import { openStream } from '../realtime/routes.js'
import { listArtifacts } from './artifacts.js'
import { expandLibraryRefs } from './library.js'
import { libraryRoutes } from './library-routes.js'
import { oidcIssuer } from './oidc.js'
import { approvePlacement, placementApproval, placementHash, revokePlacement } from './placement.js'
import { debugTicket, endDebugSession, loadDebugSession, serializeDebugSession, startDebugSession } from './debug.js'
import { listScanRunsForRun, rollUpScans, serializeScanRun } from './scan.js'
import { generateSigningKey, removeSigningKey, signingConfigured, signingPublicKey, storeSigningKey } from './signing.js'
import { listReleases, loadRelease, releaseForRun, revokeRelease, serializeRelease } from './releases.js'
import { listTestRunsForRun, rollUp, serializeTestRun } from './testreport.js'
import { loadStaticIndex, staticAssetBaseUrl } from './staticassets.js'
import { gitConnectionRoutes } from './git-routes.js'
import { edgeRoutes } from './edge-routes.js'
import { normalizePipelineDef, createProjectSchema, patchProjectSchema, type PipelineSource } from './schemas.js'
import {
  enqueuePipelineRun,
  pipelineActiveKey,
  pipelineAliveKey,
  pipelineCancelKey,
  removePipelineSchedules,
  syncPipelineSchedules,
} from './scheduling.js'
import { retryPipelineRun } from './retry.js'
import {
  detectFramework,
  driverForProject,
  resolvePipelineDef,
  latestRunsBySha,
  loadConnection,
  loadProject,
  loadRun,
  newProjectToken,
  uniqueProjectSlug,
  type CommitRef,
  type PipelineRunRow,
  type ProjectRow,
} from './service.js'
import { gitWebhookRoutes } from './webhooks.js'
import { webhookStatusFor } from './webhook-setup.js'

/** Projects + runs API + badge (§12.2, plan 09 tasks 2 & 5). */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const runsQuerySchema = listQuerySchema.extend({
  status: z.enum(['queued', 'building', 'ready', 'error', 'canceled']).optional(),
  branch: z.string().max(200).optional(),
})

const dispatchSchema = z.object({ branch: z.string().max(200).optional(), sha: z.string().max(64).optional() }).default({})

const webhookUrl = (provider: string, token: string): string =>
  `${config.PUBLIC_URL}/api/v1/hooks/git/${provider}/${token}`

const serializeProject = (row: ProjectRow, provider?: string) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  slug: row.slug,
  name: row.name,
  gitConnectionId: row.gitConnectionId,
  repo: row.repo,
  defaultBranch: row.defaultBranch,
  framework: row.framework,
  pipelineSource: row.pipelineSource,
  branchRules: row.branchRules,
  team: row.team,
  concurrencyLimit: row.concurrencyLimit,
  autoCancelSuperseded: row.autoCancelSuperseded,
  ...(provider ? { webhookUrl: webhookUrl(provider, row.webhookToken) } : {}),
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeRun = (row: PipelineRunRow) => ({
  id: row.id,
  projectId: row.projectId,
  number: row.number,
  trigger: row.trigger,
  commit: row.commit,
  environment: row.environment,
  status: row.status,
  jobs: row.jobs,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
  durationMs: row.durationMs,
  artifactRefs: row.artifactRefs,
  error: row.error,
  createdAt: row.createdAt,
})

/** Visual pipeline sources are validated (zod + DAG) at write time (§12.1). */
async function validatePipelineSource(workspaceId: string, source: PipelineSource): Promise<void> {
  if (source.type === 'visual') await expandLibraryRefs(workspaceId, normalizePipelineDef(source.definition))
}

const BADGE_COLORS: Record<string, string> = {
  ready: '#4c1',
  error: '#e05d44',
  building: '#007ec6',
  queued: '#9f9f9f',
  canceled: '#9f9f9f',
  none: '#9f9f9f',
}

function badgeSvg(status: string): string {
  const color = BADGE_COLORS[status] ?? BADGE_COLORS.none!
  const label = 'pipeline'
  const labelW = 6 * label.length + 12
  const valueW = 6 * status.length + 12
  const total = labelW + valueW
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${label}: ${status}">` +
    `<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>` +
    `<rect rx="3" width="${total}" height="20" fill="#555"/>` +
    `<rect rx="3" x="${labelW}" width="${valueW}" height="20" fill="${color}"/>` +
    `<rect rx="3" width="${total}" height="20" fill="url(#s)"/>` +
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">` +
    `<text x="${labelW / 2}" y="14">${label}</text>` +
    `<text x="${labelW + valueW / 2}" y="14">${status}</text></g></svg>`
  )
}

export async function pipelineRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pipelines')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:pipelines')]

  await app.register(gitConnectionRoutes)
  await app.register(gitWebhookRoutes) // own scope: raw-body parser for HMAC (§22.8)
  await app.register(edgeRoutes)
  // docs/CI_GAPS.md G8 — private, versioned steps and job templates
  await app.register(libraryRoutes)

  // §20: run log/status channel — any workspace member may subscribe
  app.realtime.registerAuthorizer('pipeline-run', async (channel, ctx) => {
    const runId = channel.slice('pipeline-run:'.length)
    if (!UUID_RE.test(runId)) return false
    const [run] = await db
      .select({ workspaceId: pipelineRuns.workspaceId })
      .from(pipelineRuns)
      .where(eq(pipelineRuns.id, runId))
      .limit(1)
    if (!run) return false
    return (await getMemberRole(run.workspaceId, ctx.userId)) !== null
  })

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'project',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- projects (§12.2) -------------------------------------------------------

  app.get('/projects', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(projects.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(or(lt(projects.createdAt, c.createdAt), and(eq(projects.createdAt, c.createdAt), lt(projects.id, c.id)))!)
    }
    const rows = await db
      .select({ project: projects, provider: gitConnections.provider })
      .from(projects)
      .leftJoin(gitConnections, eq(gitConnections.id, projects.gitConnectionId))
      .where(and(...conds))
      .orderBy(desc(projects.createdAt), desc(projects.id))
      .limit(query.limit + 1)
    const page = toPage(rows.map((r) => ({ ...r.project, provider: r.provider })), query.limit)
    return { items: page.items.map((p) => serializeProject(p, p.provider ?? undefined)), nextCursor: page.nextCursor }
  })

  app.post('/projects', { preHandler: write }, async (req, reply) => {
    const body = createProjectSchema.parse(req.body)
    const conn = await loadConnection(req.workspaceId!, body.gitConnectionId)
    await validatePipelineSource(req.workspaceId!, body.pipelineSource)
    const token = newProjectToken()

    const [row] = await db
      .insert(projects)
      .values({
        workspaceId: req.workspaceId!,
        slug: await uniqueProjectSlug(req.workspaceId!, body.name),
        name: body.name,
        gitConnectionId: conn.id,
        repo: body.repo,
        defaultBranch: body.defaultBranch,
        pipelineSource: body.pipelineSource,
        branchRules: body.branchRules,
        team: body.team,
        webhookToken: token,
        concurrencyLimit: body.concurrencyLimit,
        autoCancelSuperseded: body.autoCancelSuperseded,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('project insert failed')

    // framework autodetect + provider webhook install — best-effort, never block create
    let project = row
    try {
      const driver = await driverForProject(row)
      const framework = await detectFramework(driver, row.repo, row.defaultBranch)
      const hook = await driver
        .createWebhook(row.repo, webhookUrl(conn.provider, token), token)
        .catch(() => null)
      const [updated] = await db
        .update(projects)
        .set({ framework, providerWebhookId: hook?.id ?? null })
        .where(eq(projects.id, row.id))
        .returning()
      project = updated ?? row
    } catch {
      // provider unreachable — project still usable via manual dispatch
    }
    await syncPipelineSchedules(project).catch(() => {})
    await audit(req, 'project.create', project.id, { name: project.name, repo: project.repo })
    return reply.status(201).send(serializeProject(project, conn.provider))
  })

  app.get('/projects/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const project = await loadProject(req.workspaceId!, id)
    const conn = await loadConnection(req.workspaceId!, project.gitConnectionId).catch(() => null)
    return serializeProject(project, conn?.provider)
  })

  /**
   * The repo webhook, as the provider reports it. Create installs it best-effort
   * and says nothing when the provider refuses, so this is where a missing hook
   * — and the reason — becomes visible. Reads only.
   */
  app.get('/projects/:id/webhook', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return webhookStatusFor(await loadProject(req.workspaceId!, id), false)
  })

  /**
   * Try to install it now. A provider refusal is the ANSWER, not an error: the
   * response is 200 with `installed: false` and the reason to act on.
   */
  app.post('/projects/:id/webhook', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const status = await webhookStatusFor(await loadProject(req.workspaceId!, id), true)
    await audit(req, 'project.webhook_install', id, { installed: status.installed, hookId: status.hookId })
    return status
  })

  app.patch('/projects/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchProjectSchema.parse(req.body)
    const existing = await loadProject(req.workspaceId!, id)
    if (body.gitConnectionId) await loadConnection(req.workspaceId!, body.gitConnectionId)
    if (body.pipelineSource) await validatePipelineSource(req.workspaceId!, body.pipelineSource)

    const patch: Partial<typeof projects.$inferInsert> = { ...body }
    if (body.name && body.name !== existing.name) {
      patch.slug = await uniqueProjectSlug(req.workspaceId!, body.name, existing.id)
    }
    if (Object.keys(patch).length === 0) return serializeProject(existing)

    const [row] = await db
      .update(projects)
      .set(patch)
      .where(and(eq(projects.id, id), eq(projects.workspaceId, req.workspaceId!)))
      .returning()
    const updated = row ?? existing
    if (body.defaultBranch) {
      await followDefaultBranch(req.workspaceId!, id, existing.defaultBranch, updated.defaultBranch)
    }
    await syncPipelineSchedules(updated).catch(() => {})
    await audit(req, 'project.update', id, { fields: Object.keys(body) })
    const conn = await loadConnection(req.workspaceId!, updated.gitConnectionId).catch(() => null)
    return serializeProject(updated, conn?.provider)
  })

  app.delete('/projects/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const project = await loadProject(req.workspaceId!, id)
    // best-effort provider webhook removal
    if (project.providerWebhookId) {
      try {
        const driver = await driverForProject(project)
        await driver.deleteWebhook(project.repo, project.providerWebhookId)
      } catch {
        // provider unreachable — orphaned hook is harmless (token dies with the project)
      }
    }
    await removePipelineSchedules(id).catch(() => {})
    await vault.removeAll('pipeline', id)
    await db.delete(pipelineRuns).where(eq(pipelineRuns.projectId, id))
    await db.delete(projects).where(and(eq(projects.id, id), eq(projects.workspaceId, req.workspaceId!)))
    await audit(req, 'project.delete', id, { name: project.name })
    return reply.status(204).send()
  })

  // ---- repo proxies (§12.2) -----------------------------------------------------

  app.get('/projects/:id/branches', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const project = await loadProject(req.workspaceId!, id)
    const driver = await driverForProject(project)
    return { items: await driver.listBranches(project.repo) }
  })

  // commits proxied from the provider, merged with each commit's latest run status
  app.get('/projects/:id/commits', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = z
      .object({ branch: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(100).default(20) })
      .parse(req.query)
    const project = await loadProject(req.workspaceId!, id)
    const driver = await driverForProject(project)
    const commits = await driver.listCommits(project.repo, query.branch ?? project.defaultBranch, query.limit)

    const latestBySha = await latestRunsBySha(id, commits.map((c) => c.sha))

    return { items: commits.map((c) => ({ ...c, run: latestBySha.get(c.sha) ?? null })) }
  })

  /**
   * PLAN_11 R6 §30 — what this project has published, newest first, and the base
   * URL `assetPrefix` has to be set to for a browser to ever ask for it. Reads
   * the store's own index: there is no table, so this cannot drift from what is
   * actually resolvable.
   */
  app.get('/projects/:id/static-assets', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const project = await loadProject(req.workspaceId!, id)
    const index = await loadStaticIndex(project.id)
    return {
      baseUrl: staticAssetBaseUrl(project.id),
      bundles: index.bundles,
    }
  })

  // ---- project secrets (env for pipeline runs; plan 10 §13.4 owns groups) --------

  app.get('/projects/:id/secrets', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadProject(req.workspaceId!, id)
    return { items: await vault.listKeys('pipeline', id) }
  })

  app.put('/projects/:id/secrets', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = z.object({ key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), value: z.string().max(65536) }).parse(req.body)
    await loadProject(req.workspaceId!, id)
    await vault.put(req.workspaceId!, 'pipeline', id, body.key, body.value)
    await audit(req, 'project.secret_set', id, { key: body.key })
    return reply.status(204).send()
  })

  app.delete('/projects/:id/secrets/:key', { preHandler: write }, async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string }
    await loadProject(req.workspaceId!, id)
    await vault.remove('pipeline', id, key)
    await audit(req, 'project.secret_delete', id, { key })
    return reply.status(204).send()
  })

  // ---- runs (§12.2) ---------------------------------------------------------------

  app.get('/projects/:id/runs', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadProject(req.workspaceId!, id)
    const query = runsQuerySchema.parse(req.query)
    const conds = [eq(pipelineRuns.projectId, id), eq(pipelineRuns.workspaceId, req.workspaceId!)]
    if (query.status) conds.push(eq(pipelineRuns.status, query.status))
    if (query.branch) conds.push(sql`${pipelineRuns.commit}->>'branch' = ${query.branch}`)
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(pipelineRuns.createdAt, c.createdAt), and(eq(pipelineRuns.createdAt, c.createdAt), lt(pipelineRuns.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(pipelineRuns)
      .where(and(...conds))
      .orderBy(desc(pipelineRuns.createdAt), desc(pipelineRuns.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeRun), nextCursor: page.nextCursor }
  })

  // manual dispatch (§12.2): resolves the commit up front so the run row is
  // immediately meaningful in the UI
  app.post('/projects/:id/runs', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = dispatchSchema.parse(req.body ?? {})
    const project = await loadProject(req.workspaceId!, id)
    const driver = await driverForProject(project)
    const branch = body.branch ?? project.defaultBranch
    let commit: CommitRef
    if (body.sha) {
      const c = await driver.getCommit(project.repo, body.sha)
      commit = { sha: c.sha, shortSha: c.shortSha, message: c.message, author: c.author, authorAvatar: c.authorAvatar, branch: body.branch ?? null }
    } else {
      const [head] = await driver.listCommits(project.repo, branch, 1)
      if (!head) throw errors.badRequest('empty_branch', `No commits on branch ${branch}`)
      commit = { sha: head.sha, shortSha: head.shortSha, message: head.message, author: head.author, authorAvatar: head.authorAvatar, branch }
    }
    const run = await enqueuePipelineRun(project, 'manual', commit)
    return reply.status(202).send(serializeRun(run))
  })

  app.get('/runs/:runId', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    return serializeRun(await loadRun(req.workspaceId!, runId))
  })

  app.post('/runs/:runId/cancel', { preHandler: write }, async (req, reply) => {
    const { runId } = req.params as { runId: string }
    const run = await loadRun(req.workspaceId!, runId)
    if (run.status !== 'queued' && run.status !== 'building') {
      throw errors.conflict('run_finished', `Run is already ${run.status}`)
    }
    // cooperative flag — the runner's poller kills live job containers (§12.3)
    await app.redis.set(pipelineCancelKey(runId), '1', 'EX', 3600)
    let finishedHere = false
    if (run.status === 'queued') {
      const closed = await db
        .update(pipelineRuns)
        .set({ status: 'canceled', error: 'canceled while queued', finishedAt: new Date().toISOString() })
        .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.status, 'queued')))
        .returning({ id: pipelineRuns.id })
      finishedHere = closed.length > 0
    }
    // A `building` run no worker holds — the worker was restarted or killed
    // mid-build — has nobody left to honour the flag, so it would stay
    // `building` forever. Finish it here, and give its concurrency slot back.
    if (run.status === 'building' && (await app.redis.exists(pipelineAliveKey(runId))) === 0) {
      const closed = await db
        .update(pipelineRuns)
        .set({
          status: 'canceled',
          error: 'canceled — the worker running this build had stopped',
          finishedAt: new Date().toISOString(),
        })
        .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.status, 'building')))
        .returning({ id: pipelineRuns.id })
      if (closed.length > 0) {
        const slot = pipelineActiveKey(run.projectId)
        if (Number(await app.redis.get(slot)) > 0) await app.redis.decr(slot)
        finishedHere = true
      }
    }
    // The application page derives "a deploy is in flight" from the timeline,
    // and the runner writes the terminal event when IT finishes a run. A run
    // finished here has no runner, so without this the Deploy button stays busy.
    if (finishedHere) {
      await emitForProject(run.projectId, {
        runId,
        type: 'BuildCanceled',
        phase: 'canceled',
        status: 'skipped',
        message: 'Build canceled',
        data: { runNumber: run.number },
      }).catch(() => {})
    }
    await audit(req, 'project.run_cancel', run.projectId, { runId })
    return reply.status(202).send({ runId, canceling: true })
  })

  // retry (§12.2): a NEW numbered run for the same commit — history stays intact
  app.post('/runs/:runId/retry', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { runId } = req.params as { runId: string }
    const retried = await retryPipelineRun(
      { workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip },
      runId,
    )
    return reply.status(202).send(serializeRun(retried))
  })

  // ---- docs/CI_GAPS.md G11 — what a cloud trust policy needs -------------------------

  app.get('/pipelines/oidc', { preHandler: read }, async () => ({
    enabled: config.PIPELINE_OIDC_ENABLED,
    issuer: oidcIssuer(),
    /** the host part, which is what AWS asks for as the provider URL */
    providerUrl: oidcIssuer().replace(/^https?:\/\//, ''),
    defaultAudience: config.PIPELINE_OIDC_DEFAULT_AUDIENCE,
    ttlSeconds: config.PIPELINE_OIDC_TTL_SECONDS,
    /** a cloud fetches the keys over the internet — a localhost issuer cannot be trusted by one */
    publiclyReachable: !/^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(oidcIssuer()) && oidcIssuer().startsWith('https://'),
  }))

  // ---- docs/CI_GAPS.md G10 — jobs that run on the workspace's own hosts ---------------

  /** The placed jobs in the pipeline as it stands on the default branch, and whether each is approved as written. */
  const placedJobs = async (workspaceId: string, projectId: string) => {
    const project = await loadProject(workspaceId, projectId)
    // a stored definition needs no git call — only a repository file does
    const source = project.pipelineSource as PipelineSource
    const def =
      source.type === 'visual'
        ? await expandLibraryRefs(project.workspaceId, normalizePipelineDef(source.definition))
        : await resolvePipelineDef(project, await driverForProject(project), project.defaultBranch)
    return {
      project,
      jobs: await Promise.all(
        def.jobs
          .filter((j) => j.placement)
          .map(async (job) => {
            const hash = placementHash(job)
            const approval = await placementApproval(project.id, job.id)
            return {
              jobId: job.id,
              name: job.name ?? job.id,
              runsOn: job.runsOn,
              placement: job.placement!,
              steps: job.steps.map((st) => st.name ?? st.uses ?? (st.run ?? '').split('\n')[0]!.slice(0, 80)),
              hash,
              approval: approval
                ? { approvedBy: approval.approvedBy, approvedAt: approval.approvedAt, current: approval.jobHash === hash }
                : null,
            }
          }),
      ),
    }
  }

  app.get('/projects/:id/placements', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return { data: (await placedJobs(req.workspaceId!, id)).jobs }
  })

  /**
   * `run-script` is dual control: the approver must be an admin and not the
   * person who created the pipeline. The hash is computed HERE, from what is on
   * the default branch now — an approval is for what the approver could read.
   */
  app.post(
    '/projects/:id/placements/:jobId/approve',
    { preHandler: [app.requireRole('admin'), app.requireScope('write:pipelines')] },
    async (req) => {
      const { id, jobId } = req.params as { id: string; jobId: string }
      const { project, jobs } = await placedJobs(req.workspaceId!, id)
      const job = jobs.find((j) => j.jobId === jobId)
      if (!job) throw errors.notFound('Placed job', jobId)
      if (project.createdBy && project.createdBy === req.auth!.userId) {
        throw errors.conflict('approval_self', 'The approver must be a different admin than the person who created this pipeline')
      }
      const row = await approvePlacement({ workspaceId: req.workspaceId!, projectId: project.id, jobId, jobHash: job.hash, approvedBy: req.auth!.userId })
      await audit(req, 'pipeline.placement_approve', project.id, { jobId, jobHash: job.hash, placement: job.placement })
      return { ...job, approval: { approvedBy: row.approvedBy, approvedAt: row.approvedAt, current: true } }
    },
  )

  app.delete(
    '/projects/:id/placements/:jobId/approve',
    { preHandler: [app.requireRole('admin'), app.requireScope('write:pipelines')] },
    async (req, reply) => {
      const { id, jobId } = req.params as { id: string; jobId: string }
      const project = await loadProject(req.workspaceId!, id)
      await revokePlacement(project.id, jobId)
      await audit(req, 'pipeline.placement_revoke', project.id, { jobId })
      return reply.status(204).send()
    },
  )

  // ---- docs/CI_GAPS.md G7 — debug a failed job -------------------------------------

  app.post('/runs/:runId/jobs/:jobId/debug', { preHandler: write }, async (req, reply) => {
    const { runId, jobId } = req.params as { runId: string; jobId: string }
    const run = await loadRun(req.workspaceId!, runId)
    const project = await loadProject(req.workspaceId!, run.projectId)
    const session = await startDebugSession({
      app,
      project,
      run,
      jobId,
      userId: req.auth!.userId,
      role: req.memberRole ?? 'viewer',
    })
    await audit(req, 'pipeline_debug.start', project.id, {
      sessionId: session.id,
      runId,
      jobId,
      failingStep: session.failingStep.name,
      withSecrets: session.withSecrets,
    })
    return reply.status(201).send({ ...serializeDebugSession(session), ...debugTicket(app, session) })
  })

  app.get('/debug-sessions/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeDebugSession(await loadDebugSession(app.redis, req.workspaceId!, id))
  })

  /** a fresh ticket to reconnect — the shell is its requester's alone */
  app.post('/debug-sessions/:id/ticket', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const session = await loadDebugSession(app.redis, req.workspaceId!, id)
    if (session.userId !== req.auth!.userId) throw errors.forbidden('Only the person who opened this debug session can use its terminal')
    if (session.status === 'ended' || session.status === 'failed') {
      throw errors.conflict('debug_session_over', session.endedReason ?? session.error ?? 'This debug session is over')
    }
    return debugTicket(app, session)
  })

  /** the requester ends their own; an admin may end anyone's */
  app.delete('/debug-sessions/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const session = await loadDebugSession(app.redis, req.workspaceId!, id)
    const admin = req.memberRole === 'admin' || req.memberRole === 'owner'
    if (session.userId !== req.auth!.userId && !admin) throw errors.forbidden('Only its owner or an admin can end a debug session')
    await endDebugSession(app.redis, session, session.userId === req.auth!.userId ? 'ended by its owner' : 'ended by an admin', req.auth!.userId)
    return reply.status(204).send()
  })

  // SSE live logs (§12.2) — replays the whole buffered log by default
  app.get('/runs/:runId/logs', { preHandler: read }, async (req, reply) => {
    const { runId } = req.params as { runId: string }
    await loadRun(req.workspaceId!, runId)
    const query = (req.query ?? {}) as Record<string, unknown>
    if (query.lastEventId === undefined) query.lastEventId = '0-0'
    await openStream(app, req, reply, `pipeline-run:${runId}`)
  })

  app.get('/runs/:runId/artifacts', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    const run = await loadRun(req.workspaceId!, runId)
    return { items: await listArtifacts((run.artifactRefs as string[] | null) ?? []) }
  })

  // ---- releases (PLAN_11 §22) ------------------------------------------------------

  const releasesQuerySchema = z.object({
    projectId: z.string().uuid().optional(),
    status: z.enum(['available', 'revoked']).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
    before: z.string().datetime({ offset: true }).optional(),
  })

  app.get('/releases', { preHandler: read }, async (req) => {
    const query = releasesQuerySchema.parse(req.query)
    const rows = await listReleases(req.workspaceId!, query)
    return { items: rows.map(serializeRelease) }
  })

  app.get('/releases/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeRelease(await loadRelease(req.workspaceId!, id))
  })

  app.get('/releases/:id/artifacts', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const release = await loadRelease(req.workspaceId!, id)
    return { items: await listArtifacts((release.artifactRefs as string[] | null) ?? []) }
  })

  /**
   * The only mutation a release allows. It does not delete the image and does
   * not touch anything already running — it marks the version undeployable, so
   * `POST /services-deploy/:id/deploy` refuses it from here on.
   */
  app.post('/releases/:id/revoke', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = z.object({ notes: z.string().max(2000).optional() }).parse(req.body ?? {})
    const release = await revokeRelease(req.workspaceId!, id, body.notes ?? null)
    await audit(req, 'release.revoke', release.projectId, { releaseId: id, number: release.number })
    return reply.status(200).send(serializeRelease(release))
  })

  app.get('/runs/:runId/release', { preHandler: read }, async (req, reply) => {
    const { runId } = req.params as { runId: string }
    await loadRun(req.workspaceId!, runId)
    const release = await releaseForRun(req.workspaceId!, runId)
    if (!release) return reply.status(404).send({ error: { code: 'not_found', message: 'This run produced no release' } })
    return serializeRelease(release)
  })

  // ---- test results (PLAN_11 §17) ---------------------------------------------------

  app.get('/runs/:runId/tests', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    await loadRun(req.workspaceId!, runId)
    const rows = await listTestRunsForRun(req.workspaceId!, runId)
    const summary = rollUp(rows)
    return {
      items: rows.map(serializeTestRun),
      summary: summary
        ? {
            suites: summary.suites,
            total: summary.total,
            passed: summary.passed,
            failed: summary.failed,
            skipped: summary.skipped,
            durationMs: summary.durationMs,
          }
        : null,
    }
  })

  // ---- security scans (PLAN_11 R2 §12) ----------------------------------------------

  app.get('/runs/:runId/scans', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    await loadRun(req.workspaceId!, runId)
    const rows = await listScanRunsForRun(req.workspaceId!, runId)
    return { items: rows.map(serializeScanRun), summary: rollUpScans(rows) }
  })

  // ---- image signing key (PLAN_11 R2 §42) -------------------------------------------
  //
  // Workspace-scoped and write-only. It is NOT a pipeline secret: pipeline
  // secrets are injected into every job container, and a signing key every build
  // script can read is not a signing key. Only ever read by the runner.

  app.get('/pipelines/signing-key', { preHandler: read }, async (req) => ({
    configured: await signingConfigured(req.workspaceId!),
    /** present only for a key generated here — what someone verifies signatures with */
    publicKey: await signingPublicKey(req.workspaceId!),
  }))

  /**
   * "Create a signing key" — generated by cosign itself, stored in the vault, never
   * returned (only the public half is). Refuses to replace an existing key unless asked:
   * a new key cannot verify what the old one signed.
   */
  app.post(
    '/pipelines/signing-key/generate',
    { preHandler: [app.requireRole('admin'), app.requireScope('write:pipelines')] },
    async (req) => {
      const body = z.object({ replace: z.boolean().default(false) }).parse(req.body ?? {})
      if (!body.replace && (await signingConfigured(req.workspaceId!))) {
        throw errors.conflict('signing_key_exists', 'This workspace already has a signing key. Replace it only if you mean to — releases signed with the old key will no longer verify against the new one.')
      }
      let result: { publicKey: string }
      try {
        result = await generateSigningKey(req.workspaceId!)
      } catch (err) {
        req.log.warn({ err }, 'signing key generation failed')
        throw errors.badRequest('signing_key_generation_failed', `Could not create the key: ${(err as Error).message}. The platform needs its Docker host to run cosign — or upload a key you made yourself.`)
      }
      await audit(req, 'pipeline.signing_key.generate', req.workspaceId!, { replaced: body.replace })
      return { configured: true, publicKey: result.publicKey }
    },
  )

  app.put(
    '/pipelines/signing-key',
    { preHandler: [app.requireRole('admin'), app.requireScope('write:pipelines')] },
    async (req, reply) => {
      const body = z
        .object({
          privateKey: z.string().min(1).max(65_536),
          password: z.string().max(1024).optional(),
        })
        .parse(req.body ?? {})
      await storeSigningKey(req.workspaceId!, body.privateKey, body.password ?? null)
      await audit(req, 'pipeline.signing_key.set', req.workspaceId!, {})
      return reply.status(204).send()
    },
  )

  app.delete(
    '/pipelines/signing-key',
    { preHandler: [app.requireRole('admin'), app.requireScope('write:pipelines')] },
    async (req, reply) => {
      await removeSigningKey(req.workspaceId!)
      await audit(req, 'pipeline.signing_key.remove', req.workspaceId!, {})
      return reply.status(204).send()
    },
  )

  // ---- status badge (§12.2) — public, no auth, cacheable ---------------------------

  app.get('/projects/:id/badge.svg', async (req, reply) => {
    const { id } = req.params as { id: string }
    const query = z.object({ branch: z.string().max(200).optional() }).parse(req.query)
    let status = 'none'
    if (UUID_RE.test(id)) {
      const conds = [eq(pipelineRuns.projectId, id)]
      if (query.branch) conds.push(sql`${pipelineRuns.commit}->>'branch' = ${query.branch}`)
      const [latest] = await db
        .select({ status: pipelineRuns.status })
        .from(pipelineRuns)
        .where(and(...conds))
        .orderBy(desc(pipelineRuns.createdAt))
        .limit(1)
      if (latest) status = latest.status
    }
    return reply
      .header('content-type', 'image/svg+xml; charset=utf-8')
      .header('cache-control', 'public, max-age=60')
      .send(badgeSvg(status))
  })
}
