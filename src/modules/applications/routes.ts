import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { listScope } from '../teams/list-scope.js'
import { assertObjectAccess } from '../teams/gate.js'
import { syncEnvironmentBranches } from './branch-sync.js'
import { and, desc, eq, ilike, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { appInstanceLogs } from './podlogs.js'
import { vault } from '../../lib/vault.js'
import { decodeCursor, toPage } from '../../lib/pagination.js'
import {
  approveDeploy,
  checkApproval,
  gatedDeploy,
  listApprovals,
  loadApproval,
  rejectDeploy,
  serializeApproval,
  settleApproval,
} from './approvals.js'
import { loadTarget, resolveDefaultTargetId } from '../deployments/service.js'
import { loadAccount } from '../cloud-accounts/service.js'
import { applyAutofix } from './autofix.js'
import {
  credentialsFor,
  normalizeRegistryServer,
  refreshPullSecrets,
  registryView,
  removeWorkspaceRegistry,
  saveWorkspaceRegistry,
  testRegistry,
} from './registry.js'
import { detectRepo, listRepoFolders } from './detect.js'
import { nextStandaloneOf } from './nextjs.js'
import { proposePipeline, recommendTemplate } from './generate.js'
import {
  addDomain,
  detectDnsProvider,
  listDomains,
  loadDomain,
  moveDomain,
  removeDomain,
  splitDomainInput,
  verifyDomain,
} from './domains.js'
import {
  assertAppWritable,
  assertEnvironmentConfirmed,
  copyVars,
  deleteVar,
  diffEnvironments,
  discardPendingVars,
  flushPendingVars,
  listVarsView,
  pendingRestart,
  putVars,
} from './environments.js'
import {
  applyScaling,
  intentOf,
  loadDrain,
  loadScaling,
  resourcesOf,
  markApplied,
  readLiveScaling,
  saveDrain,
  saveScaling,
} from './scaling.js'
import {
  applyResilienceNow,
  assessResilience,
  resilienceEnabled,
  saveResilienceSettings,
} from './resilience.js'
import { readPower, startApplication, stopApplication } from './power.js'
import { appMetrics, infrastructureSummary } from './metrics.js'
import {
  applyGeneratedDefinition,
  environmentUrl,
  commitDiff,
  latestChanges,
  pipelineSourceView,
  pipelineView,
  returnToRepositoryPipeline,
  saveDefinition,
  savePipelineSource,
  takeOverRepositoryPipeline,
  syncBuildStep,
  syncImageStep,
  switchTemplate,
  templateInputFor,
} from './pipeline.js'
import { enqueueDomainCheck } from './scheduling.js'
import { assertNamespaceAllowed, createEnvironment, setupEnvironment, setupPreview } from './env-setup.js'
import { loadRelease } from '../pipelines/releases.js'
import { deleteProject } from '../pipelines/delete.js'
import { loadProject } from '../pipelines/service.js'
import { findFailureByRef, listFailures, loadFailure, seedBuiltinFailureRules, serializeFailure } from './explain.js'
import { latestAttempt, loadLogs, simplify } from './logs.js'
import {
  assertPrebuiltConfig,
  assertPromotable,
  assertRuntimeCompatible,
  deployApplication,
  provisionApplication,
  resolveEnvironment,
} from './provision.js'
import {
  APP_RUNTIMES,
  RECIPE_COPY,
  RUNTIMES_BY_TARGET,
  RUNTIME_COPY,
  SCRIPT_RECIPES,
  runtimeOf,
  recipeOf,
  scriptDeployScript,
  staticDeployScript,
} from './recipes.js'
import { getMemberRole } from '../../plugins/auth.js'
import {
  appChannel,
  eventsForDeployments,
  groupAttempts,
  listAppEvents,
  phaseOf,
  serializeAppEvent,
} from './timeline.js'
import {
  adoptApplicationSchema,
  appInstanceLogsQuerySchema,
  appLogsQuerySchema,
  appMetricsQuerySchema,
  approvalDecisionSchema,
  approvalsQuerySchema,
  changesQuerySchema,
  commitDiffParamsSchema,
  commitDiffQuerySchema,
  appVarDeleteSchema,
  appVarsCopySchema,
  envSetupPreviewQuerySchema,
  envSetupSchema,
  appVarsDiffQuerySchema,
  appVarsPutSchema,
  autofixRequestSchema,
  createApplicationSchema,
  createDomainSchema,
  createEnvironmentSchema,
  deployRequestSchema,
  detectRequestSchema,
  repoFoldersSchema,
  failuresQuerySchema,
  generatePipelineSchema,
  listApplicationsQuerySchema,
  pipelineQuerySchema,
  savePipelineSourceSchema,
  takeOverPipelineSchema,
  savePipelineSchema,
  switchTemplateSchema,
  scalingPutSchema,
  scalingQuerySchema,
  timelineQuerySchema,
  patchApplicationSchema,
  patchEnvironmentSchema,
  runtimeScriptSchema,
  type AppKind,
  type TrafficRouterConfig,
} from './schemas.js'
import type { TemplateInput } from './templates.js'
import { NO_SOURCE, deploymentSources } from '../deployments/source.js'
import { resolveAttempt } from './attempt.js'
import {
  assertLinksInWorkspace,
  createDefaultEnvironments,
  createProjectForApplication,
  driverForWorkspaceConnection,
  findExistingAdoption,
  listAdoptable,
  listAppDeployments,
  listEnvironments,
  loadApplication,
  loadEnvironment,
  loadRepos,
  persistRollups,
  resolveAdoption,
  rollupApplications,
  serializeApplication,
  serializeEnvironment,
  uniqueAppSlug,
  type ApplicationRow,
  type AppEnvironmentRow,
} from './service.js'

async function assertTrafficRouterCompatible(
  workspaceId: string,
  targetId: string | null | undefined,
  router: TrafficRouterConfig | null | undefined,
): Promise<void> {
  if (!router || router.type === 'none') return
  if (router.type === 'aws_alb') {
    const accountId = router.aws?.cloudAccountId
    if (!accountId) throw errors.badRequest('traffic_router_invalid', 'AWS load balancer routing requires an AWS account')
    const account = await loadAccount(workspaceId, accountId)
    if (account.provider !== 'aws') {
      throw errors.badRequest('traffic_router_invalid', 'AWS load balancer routing must use an AWS cloud account')
    }
    return
  }
  if (router.type === 'kubernetes_ingress') {
    if (!targetId) throw errors.badRequest('traffic_router_invalid', 'Kubernetes ingress routing needs a Kubernetes target')
    const target = await loadTarget(workspaceId, targetId)
    if (target.type !== 'kubernetes') {
      throw errors.badRequest('traffic_router_invalid', 'Kubernetes ingress routing can only be used with a Kubernetes target')
    }
    const routing = (target.config as Record<string, unknown> | null)?.trafficRouting
    if (routing !== 'ingress-nginx' && routing !== 'traefik') {
      throw errors.badRequest('traffic_router_invalid', 'Test the Kubernetes target first; weighted ingress routing was not detected')
    }
    return
  }
  throw errors.badRequest('traffic_router_invalid', 'Host proxy routing is not implemented yet')
}

/**
 * PLAN_6 A0 API — `/applications/*`.
 *
 * A façade over rows that already exist: nothing here executes a build or a
 * deploy, and `/pipelines/*` + `/deployments/*` keep behaving exactly as before.
 * Access is the workspace role and nothing below it (PLAN_6_IMPLT H2 removed) —
 * reads Viewer+, writes Editor+, matching the deployment module it wraps.
 */

export async function applicationRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:deployments')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:deployments')]
  // detection reads a repository through a stored git connection — same grade as
  // the repo browser it follows in the wizard, not a deployment read
  const readRepo: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:pipelines')]

  /**
   * A2 live timeline. An unregistered prefix is a hard 403; a wrongly-written one
   * is a cross-tenant stream. The channel carries an APP id, not a workspace id,
   * so authorization loads the app and checks ITS workspace against the caller's
   * membership — never the id in the string.
   */
  app.realtime.registerAuthorizer('app', async (channel, ctx) => {
    const appId = channel.slice('app:'.length)
    if (!/^[0-9a-f-]{36}$/i.test(appId)) return false
    const [row] = await db
      .select({ workspaceId: applications.workspaceId })
      .from(applications)
      .where(eq(applications.id, appId))
      .limit(1)
    if (!row) return false
    return (await getMemberRole(row.workspaceId, ctx.userId)) !== null
  })

  // A3 — the failure catalog ships as rows, not code. Idempotent, best-effort:
  // the in-code catalog classifies regardless, so a failed seed costs editability,
  // never explanations.
  void seedBuiltinFailureRules()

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
      resourceType: 'application',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- workspace container registry (KUBERNETES.md §28 CS4) ---------------------------

  // Admin: it changes what every deploy in the workspace pushes to and pulls from
  const registryAdmin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:deployments')]
  const registryBody = z.object({
    server: z.string().min(1).max(253),
    pathPrefix: z.string().max(200).default(''),
    username: z.string().max(256).default(''),
    /** blank on an edit keeps the stored one */
    password: z.string().max(8192).default(''),
  })

  app.get('/registry', { preHandler: read }, async (req) => registryView(req.workspaceId!))

  /** Test what was typed, or — with no password — what is stored for that server. */
  app.post('/registry/test', { preHandler: registryAdmin }, async (req) => {
    const body = registryBody.parse(req.body)
    const server = normalizeRegistryServer(body.server)
    let password = body.password
    if (!password) {
      const stored = await credentialsFor(req.workspaceId!)
      if (stored && stored.server === server) password = stored.password
    }
    return testRegistry(req.workspaceId!, { server, username: body.username.trim(), password })
  })

  app.put('/registry', { preHandler: registryAdmin }, async (req) => {
    const body = registryBody.parse(req.body)
    const stored = await saveWorkspaceRegistry(req.workspaceId!, body)
    // a pull secret made with the old credential fails the NEXT deploy at image
    // pull, so they are rewritten now rather than discovered then
    const pullSecrets = await refreshPullSecrets(req.workspaceId!)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'registry.update',
      resourceType: 'workspace',
      resourceId: req.workspaceId!,
      metadata: { server: stored.server, pathPrefix: stored.pathPrefix, username: stored.username },
      ip: req.ip,
    })
    return { registry: await registryView(req.workspaceId!), pullSecrets }
  })

  /** Back to the deployment-wide default (or to none). Images already pushed stay where they are. */
  app.delete('/registry', { preHandler: registryAdmin }, async (req) => {
    await removeWorkspaceRegistry(req.workspaceId!)
    const pullSecrets = await refreshPullSecrets(req.workspaceId!)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'registry.remove',
      resourceType: 'workspace',
      resourceId: req.workspaceId!,
      ip: req.ip,
    })
    return { registry: await registryView(req.workspaceId!), pullSecrets }
  })

  /**
   * PLAN_13 S0 — the catalog behind the "how it runs" half of the placement
   * question. Served rather than duplicated in the client: which runtimes a
   * target can honour is a property of the DRIVERS, and a second copy in the UI
   * would be a second answer that drifts.
   */
  app.get('/applications/runtimes', { preHandler: read }, async () => ({
    runtimes: APP_RUNTIMES.map((id) => ({
      id,
      ...RUNTIME_COPY[id],
      targets: Object.entries(RUNTIMES_BY_TARGET)
        .filter(([, list]) => list.includes(id))
        .map(([type]) => type),
    })),
    recipes: SCRIPT_RECIPES.map((id) => ({ id, ...RECIPE_COPY[id] })),
    byTarget: RUNTIMES_BY_TARGET,
  }))

  /**
   * The script a given runtime + recipe would generate, for a config that may not
   * be saved yet (the wizard). Generates only — nothing is written, nothing is
   * read, and the answer is a pure function of the body.
   */
  app.post('/applications/runtime-script', { preHandler: read }, async (req) => {
    const body = runtimeScriptSchema.parse(req.body ?? {})
    const cfg = body.config
    const runtime = runtimeOf(cfg)
    const input = {
      slug: body.slug,
      cfg,
      installDir: cfg.installDir ?? undefined,
      nextStandalone: nextStandaloneOf(body.detected, cfg),
    }
    if (runtime === 'static') return { script: staticDeployScript({ ...input, webRoot: cfg.webRoot ?? undefined }) }
    // `recipe` is the one this config MEANS — named, or the default its start
    // command implies — so a screen can show the choice without re-deriving it
    if (runtime === 'script') {
      const recipe = recipeOf(cfg)
      return { script: scriptDeployScript(recipe, input), recipe }
    }
    return { script: '' }
  })

  // ---- applications ---------------------------------------------------------------------

  app.get('/applications', { preHandler: read }, async (req) => {
    const query = listApplicationsQuerySchema.parse(req.query ?? {})
    const conds = [eq(applications.workspaceId, req.workspaceId!), ...(await listScope(req, 'application', applications.id))]
    if (!query.includeArchived) conds.push(isNull(applications.archivedAt))
    if (query.kind) conds.push(eq(applications.kind, query.kind))
    if (query.q) conds.push(ilike(applications.name, `%${query.q}%`))
    if (query.label) conds.push(sql`${applications.labels} @> ARRAY[${query.label}]::text[]`)
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(applications.createdAt, c.createdAt),
          and(eq(applications.createdAt, c.createdAt), lt(applications.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(applications)
      .where(and(...conds))
      .orderBy(desc(applications.createdAt), desc(applications.id))
      .limit(query.limit + 1)

    const page = toPage(rows, query.limit)
    const rollups = await rollupApplications(req.workspaceId!, page.items)
    void persistRollups(rollups, page.items)
    const repos = await loadRepos(page.items.map((a) => a.projectId).filter((v): v is string => !!v))

    // status is a projection, so filtering happens after the rollup — a stale
    // cached column must never hide a live app from its own filter
    const items = page.items
      .map((row) =>
        serializeApplication(row, {
          rollup: rollups.get(row.id),
          repo: row.projectId ? (repos.get(row.projectId) ?? null) : null,
        }),
      )
      .filter((item) => !query.status || item.status === query.status)

    return { items, nextCursor: page.nextCursor }
  })

  app.post('/applications', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const body = createApplicationSchema.parse(req.body)
    if (body.source && body.projectId) {
      throw errors.badRequest('source_conflict', 'Pass either `source` (bind a new repository) or `projectId`')
    }
    assertPrebuiltConfig(body.config, Boolean(body.source || body.projectId))
    await assertLinksInWorkspace(req.workspaceId!, { projectId: body.projectId, serviceId: body.serviceId })
    // a build secret belongs to a pipeline — refused before anything is written,
    // rather than creating the application and quietly dropping the value
    const buildVars = body.vars.filter((v) => v.scope !== 'runtime')
    const runtimeVars = body.vars.filter((v) => v.scope !== 'build')
    if (buildVars.length > 0 && !body.source && !body.projectId) {
      throw errors.badRequest(
        'build_secret_needs_repository',
        `${buildVars[0]!.key} is marked as needed at build time, but this application has no repository to build. ` +
          'Connect one, or mark the variable as runtime only.',
      )
    }

    const slug = body.slug
      ? await uniqueAppSlug(req.workspaceId!, body.slug)
      : await uniqueAppSlug(req.workspaceId!, body.name)

    // A1 — binding a repository writes the CI project row first, so the
    // Application never exists pointing at a project that failed to create
    // PLAN_13 S0 — refuse an impossible (runtime, target) pair before anything is
    // written, not on the first deploy. Checked here rather than only in the
    // wizard because any client can POST this.
    const createTargetId = body.targetId ?? (await resolveDefaultTargetId(req.workspaceId!))
    await assertRuntimeCompatible(req.workspaceId!, runtimeOf(body.config), createTargetId)

    const project = body.source
      ? await createProjectForApplication(
          req.workspaceId!,
          req.auth!.userId,
          body.source,
          body.name,
          body.detected?.framework ?? null,
        )
      : null

    const [row] = await db
      .insert(applications)
      .values({
        workspaceId: req.workspaceId!,
        slug,
        name: body.name,
        description: body.description,
        kind: body.kind,
        projectId: project?.id ?? body.projectId ?? null,
        serviceId: body.serviceId ?? null,
        detected: body.detected ?? {},
        config: body.config,
        labels: body.labels,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('application insert failed')

    // §16 — an application that named no target inherits the workspace's. A
    // self-hosted platform cannot invent a machine, but it can stop asking for
    // one it already knows about; without this an app is created with nowhere to
    // run and its first Deploy answers `target_required`.
    const envs = await createDefaultEnvironments(req.workspaceId!, row.id, body.environments, {
      defaultBranch: project?.defaultBranch,
      targetId: createTargetId,
    })
    // Variables given in the wizard. Runtime ones land on every environment just
    // created (pending until the first deploy creates the service); build ones
    // become secrets on the pipeline, the same store Settings → Build secrets edits.
    if (runtimeVars.length > 0) {
      const input = runtimeVars.map((v) => ({ key: v.key, value: v.value, isSecret: v.isSecret }))
      for (const slot of new Set(envs.map((e) => e.slot))) await putVars(row, slot, input)
    }
    const buildProjectId = row.projectId
    if (buildProjectId) {
      for (const v of buildVars) await vault.put(req.workspaceId!, 'pipeline', buildProjectId, v.key, v.value)
    }
    if (body.vars.length > 0) {
      await audit(req, 'application.env_vars_set', row.id, {
        // values never enter the audit trail, keys do
        runtimeKeys: runtimeVars.map((v) => v.key),
        buildKeys: buildVars.map((v) => v.key),
        at: 'create',
      })
    }
    await audit(req, 'application.create', row.id, {
      name: row.name,
      kind: row.kind,
      slug: row.slug,
      projectId: row.projectId,
      repo: project?.repo,
    })
    return reply.status(201).send(serializeApplication(row, { environments: envs }))
  })

  /**
   * Adoption (§A0) — wrap an existing CI project and/or deploy service. This is
   * the whole upgrade path for current users: no row is copied, moved or deleted,
   * they just gain an Application view over what they already run.
   */
  app.post('/applications/adopt', { preHandler: write }, async (req, reply) => {
    const body = adoptApplicationSchema.parse(req.body)
    const source = await resolveAdoption(req.workspaceId!, body)

    const existing = await findExistingAdoption(req.workspaceId!, source)
    if (existing) {
      throw errors.conflict('already_adopted', `Already wrapped by application "${existing.name}"`, {
        applicationId: existing.id,
      })
    }

    const slug = await uniqueAppSlug(req.workspaceId!, source.name)
    const [row] = await db
      .insert(applications)
      .values({
        workspaceId: req.workspaceId!,
        slug,
        name: source.name,
        kind: body.kind ?? 'web',
        projectId: source.projectId,
        serviceId: source.serviceId,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('application insert failed')

    const envs = await createDefaultEnvironments(req.workspaceId!, row.id, body.environments, {
      defaultBranch: source.defaultBranch,
      targetId: source.targetId,
    })
    await audit(req, 'application.adopt', row.id, {
      projectId: source.projectId,
      serviceId: source.serviceId,
    })

    const rollups = await rollupApplications(req.workspaceId!, [row])
    return reply
      .status(201)
      .send(serializeApplication(row, { environments: envs, rollup: rollups.get(row.id) }))
  })

  /** CI projects and deploy services no Application wraps yet. */
  app.get('/applications/adoptable', { preHandler: read }, async (req) => listAdoptable(req.workspaceId!))

  // ---- A1 detection (§8) -----------------------------------------------------------------

  /**
   * Scan a repository and recommend a configuration. Creates nothing — the wizard
   * calls this while the user watches, and calls it again with a `rootDir` when
   * the repo turns out to be a monorepo.
   */
  app.post('/applications/detect', { preHandler: readRepo }, async (req) => {
    const body = detectRequestSchema.parse(req.body)
    const driver = await driverForWorkspaceConnection(req.workspaceId!, body.connectionId)

    let ref = body.ref
    if (!ref) {
      // no branch given — ask the provider for the repo's own default rather than
      // guessing "main" and detecting an empty tree
      const repos = await driver.listRepos(body.repo.split('/')[1]).catch(() => [])
      ref = repos.find((r) => r.fullName === body.repo)?.defaultBranch ?? 'main'
    }

    const detection = await detectRepo(driver, body.repo, ref, { rootDir: body.rootDir, kind: body.kind })
    return { ref, ...detection, recommendedTemplate: recommendTemplate(body.kind ?? detection.kind, detection) }
  })

  /**
   * The wizard's folder browser — sub-folders of one path, so an application
   * detection did not list (deeper, past its bound, unrecognized) is one click
   * away rather than a path to type from memory.
   */
  app.post('/applications/detect/folders', { preHandler: readRepo }, async (req) => {
    const body = repoFoldersSchema.parse(req.body)
    const driver = await driverForWorkspaceConnection(req.workspaceId!, body.connectionId)
    return { path: body.path.replace(/^\/+|\/+$/g, ''), ...(await listRepoFolders(driver, body.repo, body.ref, body.path)) }
  })

  /**
   * PLAN_11 R5 §38 — propose a pipeline for what was detected.
   *
   * Preview by default and before the application exists; `apply` needs an
   * `appId` and saves through the same `saveDefinition` the canvas uses, so the
   * model's graph is validated by the shipped schema on the way in exactly like
   * a hand-drawn one. Writing is why this needs the write role even to preview:
   * a preview spends a model call on the workspace's credential.
   */
  app.post('/applications/detect/pipeline', { preHandler: write }, async (req) => {
    const body = generatePipelineSchema.parse(req.body ?? {})

    let row: ApplicationRow | null = null
    let environment: AppEnvironmentRow | null = null
    let input: TemplateInput

    if (body.appId) {
      row = await loadApplication(req.workspaceId!, body.appId)
      environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
      const stagingSlot = body.stagingSlot ?? null
      const stagingUrl = await environmentUrl(row, stagingSlot).catch(() => null)
      input = await templateInputFor(row, environment, stagingSlot, stagingUrl)
    } else {
      // pre-create: the wizard has a detection and nothing else. The image
      // reference is a placeholder because the app has no slug yet — which is
      // exactly why `apply` refuses this path: the definition is re-pinned
      // against the real project when it is applied.
      const cfg = body.config ?? {}
      input = {
        imageRef: 'app:{version}',
        config: cfg,
        detected: body.detected ?? {},
        environment: body.environmentSlot,
        branches: [body.branch ?? 'main'],
        rootDir: cfg.rootDir ?? '',
        stagingEnvironment: body.stagingSlot ?? null,
        stagingUrl: null,
        assetPrefix: null,
      }
    }

    const kind = body.kind ?? (row?.kind as AppKind | undefined)
    const template = body.template ?? recommendTemplate(kind, input.detected)
    const proposal = await proposePipeline({
      workspaceId: req.workspaceId!,
      template,
      kind,
      input,
      useModel: body.useModel,
      definition: body.definition,
    })

    if (!body.apply) return { ...proposal, applied: false }

    await applyGeneratedDefinition(row!, environment!, proposal.definition, {
      autoDeploy: proposal.environment.autoDeploy,
    })
    // the template the app is configured with follows what was actually applied,
    // so a later regeneration starts from the same place
    await db
      .update(applications)
      .set({ config: { ...((row!.config ?? {}) as Record<string, unknown>), template: proposal.template } })
      .where(and(eq(applications.id, row!.id), eq(applications.workspaceId, req.workspaceId!)))
    await audit(req, 'application.pipeline_generate', row!.id, {
      template: proposal.template,
      source: proposal.source,
      modelId: proposal.model?.id ?? null,
    })
    return { ...proposal, applied: true }
  })

  app.get('/applications/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadApplication(req.workspaceId!, id)
    const [envs, rollups, repos] = await Promise.all([
      listEnvironments(req.workspaceId!, row.id),
      rollupApplications(req.workspaceId!, [row]),
      loadRepos(row.projectId ? [row.projectId] : []),
    ])
    void persistRollups(rollups, [row])
    return serializeApplication(row, {
      environments: envs,
      rollup: rollups.get(row.id),
      repo: row.projectId ? (repos.get(row.projectId) ?? null) : null,
    })
  })

  app.patch('/applications/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchApplicationSchema.parse(req.body ?? {})
    const existing = await loadApplication(req.workspaceId!, id)
    await assertLinksInWorkspace(req.workspaceId!, { projectId: body.projectId, serviceId: body.serviceId })

    if (body.config !== undefined) {
      assertPrebuiltConfig(body.config, Boolean(body.projectId === undefined ? existing.projectId : body.projectId))
      const runtime = runtimeOf(body.config)
      for (const env of await listEnvironments(req.workspaceId!, id)) {
        await assertRuntimeCompatible(req.workspaceId!, runtime, env.targetId)
      }
    }

    const patch: Partial<typeof applications.$inferInsert> = {}
    for (const key of ['name', 'description', 'kind', 'projectId', 'serviceId', 'detected', 'config', 'labels'] as const) {
      if (body[key] !== undefined) (patch as Record<string, unknown>)[key] = body[key]
    }
    if (body.archived !== undefined) patch.archivedAt = body.archived ? new Date().toISOString() : null

    let row = existing
    if (Object.keys(patch).length > 0) {
      const [updated] = await db
        .update(applications)
        .set(patch)
        .where(and(eq(applications.id, id), eq(applications.workspaceId, req.workspaceId!)))
        .returning()
      row = updated ?? existing
    }
    // linking a deploy service is the other way an application gains one — its
    // pending variables move onto it, or they would vanish from every read
    if (!existing.serviceId && row.serviceId) await flushPendingVars(row)
    // the start command and port are baked into the stored image step; saving
    // them without following there would build the old image on the next push
    const imageStep = body.config !== undefined ? await syncImageStep(existing, row) : undefined
    // the build command is in the stored "Build" step the same way — after the
    // image step, which re-reads the project, so the two writes never race
    const buildStep = body.config !== undefined ? await syncBuildStep(existing, row) : undefined
    await audit(req, 'application.update', id, {
      fields: Object.keys(body),
      ...(imageStep ? { imageStep: imageStep.status } : {}),
      ...(buildStep ? { buildStep: buildStep.status } : {}),
    })
    const envs = await listEnvironments(req.workspaceId!, id)
    return {
      ...serializeApplication(row, { environments: envs }),
      ...(imageStep ? { imageStep } : {}),
      ...(buildStep ? { buildStep } : {}),
    }
  })

  /**
   * Deletes the Application AND its pipeline (CI project: build history, build
   * secrets, webhook). One delete, not two — a pipeline left behind by a deleted
   * app is a build nobody can see. The deploy service, the deployments and what is
   * already running are untouched: deleting must never take a live app offline.
   * A pipeline another application still wraps is kept.
   *
   * The pipeline goes FIRST: its unfinished builds are stopped (a build of a
   * deleted app must not go on to deploy) and its rows removed, and only then is
   * the application row deleted. A failure on the way therefore leaves the app in
   * place — visible, and the delete can be pressed again — instead of an app-less
   * pipeline that no screen lists and that keeps building on every push.
   */
  app.delete('/applications/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadApplication(req.workspaceId!, id)
    let pipelineDeleted = false
    if (row.projectId) {
      const [other] = await db
        .select({ id: applications.id })
        .from(applications)
        .where(
          and(
            eq(applications.workspaceId, req.workspaceId!),
            eq(applications.projectId, row.projectId),
            ne(applications.id, id),
          ),
        )
        .limit(1)
      if (!other) {
        // only "already gone" is tolerated; any other read failure must stop the delete
        const project = await loadProject(req.workspaceId!, row.projectId).catch((err: unknown) => {
          if ((err as { statusCode?: number }).statusCode === 404) return null
          throw err
        })
        if (project) {
          await deleteProject(project, app.redis)
          pipelineDeleted = true
        }
      }
    }
    await db.transaction(async (tx) => {
      await tx.delete(appEnvironments).where(eq(appEnvironments.appId, id))
      await tx.delete(applications).where(and(eq(applications.id, id), eq(applications.workspaceId, req.workspaceId!)))
    })
    await discardPendingVars(id)
    await audit(req, 'application.delete', id, {
      name: row.name,
      projectId: row.projectId,
      serviceId: row.serviceId,
      pipelineDeleted,
    })
    return reply.status(204).send()
  })

  /** Deployment history behind the app — the A6 version list, available already. */
  app.get('/applications/:id/deployments', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { limit } = req.query as { limit?: string }
    const row = await loadApplication(req.workspaceId!, id)
    const parsed = Math.min(Math.max(Number(limit ?? 20) || 20, 1), 100)
    const rows = await listAppDeployments(row, parsed)
    // §33's phase per deployment, projected from the event stream rather than
    // read off a column — `deployments.status` stays the durable 6-value truth
    const events = await eventsForDeployments(
      req.workspaceId!,
      rows.map((d) => d.id),
    )
    const sources = await deploymentSources(rows)
    return {
      items: rows.map((d) => ({ ...d, ...(sources.get(d.id) ?? NO_SOURCE), phase: phaseOf(events.get(d.id) ?? []) })),
    }
  })

  /**
   * One attempt, by a deployment id or a build's run id — at any age, and only
   * if it belongs to this application. The attempt page reads this instead of
   * searching the newest N deployments for its own subject.
   */
  app.get('/applications/:id/attempts/:ref', { preHandler: read }, async (req) => {
    const { id, ref } = req.params as { id: string; ref: string }
    const row = await loadApplication(req.workspaceId!, id)
    return resolveAttempt(row, ref)
  })

  // ---- A2 Magic Deploy (§9) + timeline (§13, §33) ------------------------------------------

  /**
   * The Deploy button. Provisions on first use — pipeline definition, deploy
   * service, registry pull secret, repo webhook — then hands off to the shipped
   * pipeline runner (with a repo) or the shipped deploy runner (image-only).
   */
  app.post('/applications/:id/deploy', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = deployRequestSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    if (row.archivedAt) throw errors.conflict('application_archived', 'Un-archive the application before deploying')

    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    // docs/TEAMS.md TM3 — a protected environment (one with grants) needs "operate" on it to deploy,
    // whichever environment the body named or the default resolved to
    await assertObjectAccess(req, 'environment', environment.id, 'operate')
    // A person deploying to production from the browser types its name back, the same
    // guard as every other production write. An API token is automation that already
    // holds write access on purpose, so it is not asked to type anything.
    if (req.auth!.kind === 'session') assertEnvironmentConfirmed(environment, body.confirmEnvironment)

    // A7 §11 — a gated environment turns the Deploy button into a request. The
    // same gate covers pipeline deploys and branch rules, so there is no path
    // that reaches production around it.
    // a promotion names a release: refuse a bad one BEFORE it can become an
    // approval request, and gate it on the release's own commit and build, so an
    // approved request deploys that image rather than building the commit again
    const release = body.releaseId ? await loadRelease(req.workspaceId!, body.releaseId) : undefined
    if (release) assertPromotable(row, release)
    // an image-only application deploys a tag somebody else built: nothing here to build from nothing
    if (body.noCache && !row.projectId) {
      throw errors.badRequest('nothing_to_build', 'This application deploys a prebuilt image; there is no build to run without cache')
    }

    const verdict = await checkApproval({
      app: row,
      environment,
      sha: release?.commitSha ?? body.sha,
      branch: body.branch,
      runId: release?.runId,
      actorId: req.auth!.userId,
    })
    if (!verdict.allow) {
      await audit(req, 'application.deploy_blocked', row.id, {
        environment: environment.slot,
        approvalId: verdict.approval?.id,
      })
      return reply.status(202).send({
        runId: null,
        deploymentId: null,
        environmentId: environment.id,
        phase: 'awaiting_approval',
        approval: verdict.approval ? serializeApproval(verdict.approval) : null,
        message: verdict.reason,
      })
    }

    const result = await deployApplication(row, environment, {
      actorId: req.auth!.userId,
      branch: body.branch,
      sha: body.sha,
      tag: body.tag,
      release,
      noCache: body.noCache,
    })
    if (verdict.approval) await settleApproval(verdict.approval, result)
    await audit(req, release ? 'application.promote' : 'application.deploy', row.id, {
      environment: environment.slot,
      releaseId: release?.id,
      ...(body.noCache ? { noCache: true } : {}),
      runId: result.runId,
      deploymentId: result.deploymentId,
    })
    return reply.status(202).send(result)
  })

  /** Provision without deploying — lets the UI show what Magic Deploy would create. */
  app.post('/applications/:id/provision', { preHandler: write, config: { requireIdempotency: true } }, async (req) => {
    const { id } = req.params as { id: string }
    const body = deployRequestSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    const result = await provisionApplication(row, environment, req.auth!.userId)
    await audit(req, 'application.provision', row.id, { environment: environment.slot, created: result.created })
    return { serviceId: result.serviceId, imageBase: result.imageBase, created: result.created }
  })

  app.get('/applications/:id/timeline', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = timelineQuerySchema.parse(req.query ?? {})
    await loadApplication(req.workspaceId!, id)
    const rows = await listAppEvents(req.workspaceId!, id, query)
    const attempts = groupAttempts(rows)
    return {
      // the NEWEST attempt's phase. Folding every attempt's events through one
      // phaseOf stops at the first terminal phase it meets, so an old failure
      // would keep the app reading "failed" after a later deploy went live.
      phase: attempts[0]?.phase ?? 'pending',
      attempts,
      events: rows.map(serializeAppEvent),
      channel: appChannel(id),
    }
  })

  // ---- A3 failure UX (§14) + two-mode logs (§15) --------------------------------------------

  /** Explanations for this app, newest first — the "what has been going wrong" list. */
  app.get('/applications/:id/failures', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { limit } = failuresQuerySchema.parse(req.query ?? {})
    await loadApplication(req.workspaceId!, id)
    const rows = await listFailures(req.workspaceId!, id, limit)
    return { items: rows.map(serializeFailure) }
  })

  /**
   * One attempt's explanation. `ref` is a deployment id, a run id, a failure id
   * or `latest` — every screen that links here holds a different one of those,
   * and none of them should have to know which.
   */
  app.get('/applications/:id/failures/:ref', { preHandler: read }, async (req) => {
    const { id, ref } = req.params as { id: string; ref: string }
    const row = await loadApplication(req.workspaceId!, id)
    if (ref === 'latest') {
      const [latest] = await listFailures(req.workspaceId!, id, 1)
      if (!latest) return { failure: null }
      return { failure: serializeFailure(latest) }
    }
    if (!/^[0-9a-f-]{36}$/i.test(ref)) throw errors.badRequest('invalid_ref', 'Expected a uuid or "latest"')
    const failure = await findFailureByRef(row.workspaceId, row.id, ref)
    return { failure: failure ? serializeFailure(failure) : null }
  })

  /**
   * "Fix Automatically". Executes the action STORED ON THE FAILURE — the body
   * carries only what a human must supply (a value, the production
   * confirmation), never the action itself.
   */
  app.post('/applications/:id/failures/:failureId/autofix', { preHandler: write }, async (req) => {
    const { id, failureId } = req.params as { id: string; failureId: string }
    const body = autofixRequestSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const failure = await loadFailure(req.workspaceId!, id, failureId)
    if (!failure) throw errors.notFound('failure', failureId)

    const result = await applyAutofix({
      app: row,
      failure,
      actorId: req.auth!.userId,
      value: body.value,
      isSecret: body.isSecret,
      confirmEnvironment: body.confirmEnvironment,
    })
    await audit(req, 'application.autofix', id, {
      failureId,
      cause: failure.cause,
      action: result.action,
      // NOT `applied`: the event store already maps `payload.applied` as a long
      // (apps/routes.ts counts statements with it), and a boolean there makes
      // Elasticsearch reject the whole audit document
      outcome: result.applied ? 'applied' : 'skipped',
    })
    const updated = await loadFailure(req.workspaceId!, id, failureId)
    return { ...result, failure: updated ? serializeFailure(updated) : null }
  })

  /**
   * §15 — the same stream, two readings. Simple mode is rule-based extraction
   * over the technical lines (no model, no cost, no invention); technical mode
   * is exactly what the runner wrote, plus the channel to keep streaming it.
   */
  /**
   * What the instances are printing right now, read from the cluster. Works with
   * no collector installed, which is the case the Runtime tab could not answer.
   */
  app.get('/applications/:id/logs/instances', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = appInstanceLogsQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, query.environmentId)
    return appInstanceLogs(row, environment, { tailLines: query.tailLines, previous: query.previous })
  })

  app.get('/applications/:id/logs', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = appLogsQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)

    const attempt =
      query.deploymentId || query.runId
        ? { deploymentId: query.deploymentId ?? null, runId: query.runId ?? null }
        : await latestAttempt(row)

    const logs = await loadLogs({
      workspaceId: req.workspaceId!,
      deploymentId: attempt.deploymentId,
      runId: attempt.runId,
      limit: query.limit,
    })

    const base = {
      mode: query.mode,
      origin: logs.origin,
      sourceId: logs.sourceId,
      deploymentId: attempt.deploymentId,
      runId: attempt.runId,
      status: logs.status,
      live: logs.live,
      channel: logs.channel,
    }
    if (query.mode === 'technical') return { ...base, lines: logs.lines }

    const summary = simplify(logs.lines, {
      source: logs.origin ?? 'unknown',
      status: logs.status,
      error: logs.error,
    })
    return { ...base, ...summary, lineCount: logs.lines.length }
  })

  // ---- environments ---------------------------------------------------------------------

  app.get('/applications/:id/environments', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadApplication(req.workspaceId!, id)
    const rows = await listEnvironments(req.workspaceId!, id)
    return { items: rows.map(serializeEnvironment) }
  })

  app.post('/applications/:id/environments', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createEnvironmentSchema.parse(req.body)
    const appRow = await loadApplication(req.workspaceId!, id)
    const targetId = body.targetId ?? (await resolveDefaultTargetId(req.workspaceId!))
    await assertTrafficRouterCompatible(req.workspaceId!, targetId, body.trafficRouter)
    const row = await createEnvironment(appRow, { ...body, targetId })
    await audit(req, 'application.environment_create', id, { environmentId: row.id, name: row.name, slot: row.slot })
    return reply.status(201).send(serializeEnvironment(row))
  })

  /**
   * The guided "New environment" wizard, read half: the source environment's
   * settings with a per-key hint ("usually differs here") and a web address to
   * start from. Secret values are never in it — a secret's hint is from its key.
   */
  app.get('/applications/:id/environments/setup/preview', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = envSetupPreviewQuerySchema.parse(req.query ?? {})
    const appRow = await loadApplication(req.workspaceId!, id)
    const from = query.fromEnvironmentId ? await loadEnvironment(req.workspaceId!, id, query.fromEnvironmentId) : null
    return setupPreview(appRow, { from, name: query.name })
  })

  /**
   * The wizard, write half — create, copy settings, add the web address, first
   * deploy. Only the row is all-or-nothing; every later step reports its own
   * outcome so a failed domain never costs the settings already copied.
   */
  app.post(
    '/applications/:id/environments/setup',
    { preHandler: write, config: { requireIdempotency: true } },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const body = envSetupSchema.parse(req.body)
      const appRow = await loadApplication(req.workspaceId!, id)
      assertAppWritable(appRow)
      if (body.settings) await loadEnvironment(req.workspaceId!, id, body.settings.fromEnvironmentId)
      const result = await setupEnvironment(appRow, body, req.auth!.userId)
      await audit(req, 'application.environment_create', id, {
        environmentId: result.environment.id,
        name: result.environment.name,
        slot: result.environment.slot,
        guided: true,
        // keys, never values
        copiedFrom: body.settings?.fromEnvironmentId ?? null,
        setKeys: [...(body.settings?.overrides ?? []), ...body.vars].map((v) => v.key),
        domain: body.domain?.trim() || null,
        steps: result.steps.map((s) => `${s.step}:${s.status}`),
      })
      if (result.deploy) {
        await audit(req, 'application.deploy', id, {
          environment: result.environment.slot,
          runId: result.deploy.runId,
          deploymentId: result.deploy.deploymentId,
        })
      }
      return reply.status(201).send(result)
    },
  )

  app.patch('/applications/:id/environments/:envId', { preHandler: write }, async (req) => {
    const { id, envId } = req.params as { id: string; envId: string }
    const body = patchEnvironmentSchema.parse(req.body ?? {})
    const appRow = await loadApplication(req.workspaceId!, id)
    const existing = await loadEnvironment(req.workspaceId!, id, envId)
    if (body.targetId !== undefined) {
      await assertRuntimeCompatible(req.workspaceId!, runtimeOf(appRow.config), body.targetId)
    }
    assertNamespaceAllowed(
      body.slot ?? existing.slot,
      body.namespace !== undefined ? body.namespace || null : existing.namespace,
    )
    await assertTrafficRouterCompatible(
      req.workspaceId!,
      body.targetId !== undefined ? body.targetId : existing.targetId,
      body.trafficRouter !== undefined ? body.trafficRouter : ((existing.trafficRouter as TrafficRouterConfig | null) ?? null),
    )

    const patch: Partial<typeof appEnvironments.$inferInsert> = {}
    for (const key of [
      'name',
      'slot',
      'branchPattern',
      'autoDeploy',
      'targetId',
      'trafficRouter',
      'requiresApproval',
      'order',
    ] as const) {
      if (body[key] !== undefined) (patch as Record<string, unknown>)[key] = body[key]
    }
    if (body.namespace !== undefined) patch.namespace = body.namespace || null

    let row = existing
    if (Object.keys(patch).length > 0) {
      const [updated] = await db
        .update(appEnvironments)
        .set(patch)
        .where(and(eq(appEnvironments.id, envId), eq(appEnvironments.workspaceId, req.workspaceId!)))
        .returning()
      row = updated ?? existing
    }
    if (patch.slot !== undefined || patch.branchPattern !== undefined || patch.autoDeploy !== undefined) {
      await syncEnvironmentBranches(appRow, [{ slot: existing.slot, branchPattern: existing.branchPattern }])
    }
    await audit(req, 'application.environment_update', id, { environmentId: envId, fields: Object.keys(body) })
    return serializeEnvironment(row)
  })

  app.delete('/applications/:id/environments/:envId', { preHandler: write }, async (req, reply) => {
    const { id, envId } = req.params as { id: string; envId: string }
    const appRow = await loadApplication(req.workspaceId!, id)
    const row = await loadEnvironment(req.workspaceId!, id, envId)
    // env vars are keyed on (serviceId, slot) and shared by every environment on
    // that slot — deleting the last row for a slot would orphan them silently
    const siblings = await listEnvironments(req.workspaceId!, id)
    if (siblings.length <= 1) {
      throw errors.conflict('last_environment', 'An application must keep at least one environment')
    }
    await db
      .delete(appEnvironments)
      .where(and(eq(appEnvironments.id, envId), eq(appEnvironments.workspaceId, req.workspaceId!)))
    await syncEnvironmentBranches(appRow, [{ slot: row.slot, branchPattern: row.branchPattern }])
    await audit(req, 'application.environment_delete', id, { environmentId: envId, name: row.name })
    return reply.status(204).send()
  })

  // ---- A4 variables, secrets, promotion (§16) ---------------------------------------------

  /**
   * Variables for one environment. Secret values are NEVER in the response —
   * `set: true` and nothing else (§28) — so this endpoint is safe to hand to a
   * Viewer who can see that the app is configured without seeing its keys.
   */
  app.get('/applications/:id/environments/:envId/vars', { preHandler: read }, async (req) => {
    const { id, envId } = req.params as { id: string; envId: string }
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await loadEnvironment(req.workspaceId!, id, envId)
    const [items, pending] = await Promise.all([
      listVarsView(row, environment.slot),
      pendingRestart(row, environment.slot),
    ])
    return {
      environment: serializeEnvironment(environment),
      items,
      ...pending,
    }
  })

  app.put('/applications/:id/environments/:envId/vars', { preHandler: write }, async (req) => {
    const { id, envId } = req.params as { id: string; envId: string }
    const body = appVarsPutSchema.parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const environment = await loadEnvironment(req.workspaceId!, id, envId)
    assertEnvironmentConfirmed(environment, body.confirmEnvironment)

    const result = await putVars(row, environment.slot, body.vars)
    await audit(req, 'application.env_vars_set', id, {
      environmentId: envId,
      environment: environment.slot,
      // values never enter the audit trail, keys do
      keys: body.vars.map((v) => v.key),
    })

    // §16 — a var change without a deploy is stored but not running; the caller
    // either takes the redeploy now or gets the badge that says so
    const deployed = body.redeploy
      ? await gatedDeploy(row, environment, { actorId: req.auth!.userId })
      : null
    const pending = await pendingRestart(row, environment.slot)
    return { ...result, ...pending, deploy: deployed }
  })

  app.delete('/applications/:id/environments/:envId/vars/:key', { preHandler: write }, async (req, reply) => {
    const { id, envId, key } = req.params as { id: string; envId: string; key: string }
    const query = appVarDeleteSchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const environment = await loadEnvironment(req.workspaceId!, id, envId)
    assertEnvironmentConfirmed(environment, query.confirmEnvironment)

    const removed = await deleteVar(row, environment.slot, key)
    if (!removed) throw errors.notFound('variable', key)
    await audit(req, 'application.env_var_delete', id, { environmentId: envId, environment: environment.slot, key })
    return reply.status(204).send()
  })

  /**
   * The promotion preview. Compares values — including secrets, server-side —
   * and returns only what CHANGED, never a secret's contents on either side.
   */
  app.get('/applications/:id/environments/:envId/vars/diff', { preHandler: read }, async (req) => {
    const { id, envId } = req.params as { id: string; envId: string }
    const query = appVarsDiffQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const [to, from] = await Promise.all([
      loadEnvironment(req.workspaceId!, id, envId),
      loadEnvironment(req.workspaceId!, id, query.fromEnvironmentId),
    ])
    return diffEnvironments(row, from, to)
  })

  /**
   * Copy Development → Staging → Production. Secrets move vault → vault inside
   * this process: a promotion never puts a secret value on the wire, in either
   * direction, and production still demands its name typed back.
   */
  app.post('/applications/:id/environments/:envId/copy-from', { preHandler: write }, async (req) => {
    const { id, envId } = req.params as { id: string; envId: string }
    const body = appVarsCopySchema.parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const [to, from] = await Promise.all([
      loadEnvironment(req.workspaceId!, id, envId),
      loadEnvironment(req.workspaceId!, id, body.fromEnvironmentId),
    ])
    assertEnvironmentConfirmed(to, body.confirmEnvironment)

    const result = await copyVars(row, from, to, {
      keys: body.keys,
      overwrite: body.overwrite,
      prune: body.prune,
    })
    await audit(req, 'application.env_vars_promote', id, {
      from: from.name,
      to: to.name,
      added: result.added.length,
      updated: result.updated.length,
      removed: result.removed.length,
    })
    const deployed = body.redeploy ? await gatedDeploy(row, to, { actorId: req.auth!.userId }) : null
    const pending = await pendingRestart(row, to.slot)
    return { ...result, ...pending, deploy: deployed }
  })

  // ---- A5 domains + SSL (§17) ---------------------------------------------------------------

  app.get('/applications/:id/domains', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadApplication(req.workspaceId!, id)
    return { items: await listDomains(row) }
  })

  /**
   * Which connected DNS provider holds a hostname — what the form says before
   * anything is added. Reads only.
   */
  app.get('/applications/:id/domains/detect', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { domain } = z.object({ domain: z.string().min(3).max(253) }).parse(req.query ?? {})
    await loadApplication(req.workspaceId!, id)
    return detectDnsProvider(req.workspaceId!, domain)
  })

  /**
   * Add a hostname. Routes it (Service + Ingress), publishes the DNS record when
   * the workspace connected a provider, and hands it to the check loop — the
   * request never blocks on DNS propagation.
   */
  app.post('/applications/:id/domains', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createDomainSchema.parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    const { domain, pathPrefix } = splitDomainInput(body.domain, body.pathPrefix)

    // `auto` is resolved here, so what is stored is always what was done
    const dns =
      body.provider === 'auto'
        ? await detectDnsProvider(req.workspaceId!, domain)
        : { provider: body.provider, cloudAccountId: body.cloudAccountId ?? null }

    const result = await addDomain({
      app: row,
      environment,
      domain,
      pathPrefix,
      stripPrefix: body.stripPrefix,
      provider: dns.provider,
      cloudAccountId: dns.cloudAccountId,
      actorId: req.auth!.userId,
    })
    await audit(req, 'application.domain_add', id, {
      domain: result.domain,
      ...(result.pathPrefix ? { pathPrefix: result.pathPrefix, stripPrefix: result.stripPrefix } : {}),
      provider: result.provider,
      environment: environment.slot,
    })
    // a record we just published often resolves within seconds — ask for a
    // second look without making the user press anything
    await enqueueDomainCheck(req.workspaceId!).catch(() => undefined)
    return reply.status(201).send(result)
  })

  /** "Check now" — the same code path the background sweep runs. */
  app.post('/applications/:id/domains/:domainId/verify', { preHandler: write }, async (req) => {
    const { id, domainId } = req.params as { id: string; domainId: string }
    const row = await loadApplication(req.workspaceId!, id)
    return verifyDomain(row, domainId)
  })

  /** Move a domain to another environment — the hostname stays, its Ingress changes. */
  app.patch('/applications/:id/domains/:domainId', { preHandler: write }, async (req) => {
    const { id, domainId } = req.params as { id: string; domainId: string }
    const body = z.object({ environmentId: z.string().min(1) }).strict().parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const before = await loadDomain(row, domainId)
    const result = await moveDomain(row, domainId, body.environmentId)
    await audit(req, 'application.domain_move', id, {
      domain: before.row.domain,
      from: before.ext.environmentId,
      to: body.environmentId,
    })
    return result
  })

  app.delete('/applications/:id/domains/:domainId', { preHandler: write }, async (req, reply) => {
    const { id, domainId } = req.params as { id: string; domainId: string }
    const row = await loadApplication(req.workspaceId!, id)
    const { row: domain } = await loadDomain(row, domainId)
    await removeDomain(row, domainId)
    await audit(req, 'application.domain_remove', id, {
      domain: domain.domain,
      ...(domain.pathPrefix ? { pathPrefix: domain.pathPrefix } : {}),
    })
    return reply.status(204).send()
  })

  // ---- A6 metrics (§21) + infrastructure summary (§20) --------------------------------------

  /**
   * §21's seven series for one environment. Every series is present even when
   * nothing collects it yet, with a `source` saying so — "not measured" and
   * "measured as zero" are different facts and the chart has to tell them apart.
   */
  app.get('/applications/:id/metrics', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = appMetricsQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, query.environmentId)
    const metrics = await appMetrics(row, environment, query.range)
    return { environment: serializeEnvironment(environment), ...metrics }
  })

  /** §20 — the one-screen rollup over clusters, nodes, apps and deploys. */
  app.get('/applications/summary', { preHandler: read }, async (req) => infrastructureSummary(req.workspaceId!))

  // ---- A7 pipeline builder + templates (§10, §11, §12) ---------------------------------------

  app.get('/applications/:id/pipeline', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = pipelineQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, query.environmentId)
    return pipelineView(row, environment)
  })

  /** Save the canvas. Validated by the shipped pipeline schema + DAG check. */
  app.put('/applications/:id/pipeline', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = savePipelineSchema.parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const definition = await saveDefinition(row, body.definition)
    await audit(req, 'application.pipeline_update', id, { jobs: definition.jobs.length })
    return { definition }
  })

  /**
   * The YAML tier: the same stored definition as the canvas, rendered by the
   * server (or the user's own text while it still matches). A repository file is
   * returned read-only, read from the default branch.
   */
  app.get('/applications/:id/pipeline/source', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadApplication(req.workspaceId!, id)
    return pipelineSourceView(row)
  })

  /** Save — or with `dryRun`, only check — the YAML editor's text. 409 `pipeline_changed` on a stale `hash`. */
  app.put('/applications/:id/pipeline/source', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = savePipelineSourceSchema.parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    if (!body.dryRun) assertAppWritable(row)
    const result = await savePipelineSource(row, body)
    if (result.saved) {
      await audit(req, 'application.pipeline_update', id, { jobs: result.definition.jobs.length, via: 'yaml' })
    }
    return result
  })

  /** "Manage in Ibrahim" — take a repository pipeline file over. Previews unless `apply`. */
  app.post('/applications/:id/pipeline/take-over', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = takeOverPipelineSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    if (body.apply) assertAppWritable(row)
    const result = await takeOverRepositoryPipeline(row, body)
    if (result.applied) {
      await audit(req, 'application.pipeline_take_over', id, { path: result.path, branch: result.branch })
    }
    return result
  })

  /** Undo a take-over: builds read the repository file again; edits made here are dropped. */
  app.post('/applications/:id/pipeline/return-to-repository', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const result = await returnToRepositoryPipeline(row)
    await audit(req, 'application.pipeline_return_to_repository', id, result)
    return result
  })

  /**
   * §11 — switch template. Previews by default: regenerating over a hand-edited
   * canvas is destructive, so the diff comes first and `apply` is a second call.
   */
  app.post('/applications/:id/pipeline/template', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = switchTemplateSchema.parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    if (body.apply) assertAppWritable(row)

    const result = await switchTemplate(row, environment, body.template, {
      apply: body.apply,
      stagingSlot: body.stagingSlot ?? null,
    })

    if (body.apply) {
      // the template's intent lands on the app and the environment together —
      // a "Safe" pipeline whose environment never asked for approval is not Safe
      await db
        .update(applications)
        .set({ config: { ...((row.config ?? {}) as Record<string, unknown>), template: body.template } })
        .where(and(eq(applications.id, row.id), eq(applications.workspaceId, req.workspaceId!)))
      await db
        .update(appEnvironments)
        .set({
          autoDeploy: result.environment.autoDeploy,
          requiresApproval: result.environment.requiresApproval,
        })
        .where(eq(appEnvironments.id, environment.id))
      // after the environment write: the rules carry its autoDeploy
      await syncEnvironmentBranches(row)
      await audit(req, 'application.template_switch', id, {
        template: body.template,
        environment: environment.slot,
        requiresApproval: result.environment.requiresApproval,
      })
    }
    return result
  })

  /** §12 — the commits on this environment's branch, with their pipeline stages. */
  app.get('/applications/:id/changes', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = changesQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, query.environmentId)
    return await latestChanges(row, environment, query.limit, query.branch)
  })

  /** What one commit changed, or with `?base=` everything between two (compare with live). */
  app.get('/applications/:id/commits/:sha/diff', { preHandler: read }, async (req) => {
    const { id, sha } = commitDiffParamsSchema.parse(req.params)
    const { base } = commitDiffQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    return await commitDiff(row, sha, base)
  })

  // ---- A7 approvals -------------------------------------------------------------------------

  app.get('/applications/:id/approvals', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { limit } = approvalsQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    return { items: (await listApprovals(row, limit)).map(serializeApproval) }
  })

  /**
   * Approve and release. The image for the commit is already built and pushed by
   * the time the gate stops it, so approving deploys THAT image instead of
   * rebuilding the same commit.
   */
  app.post('/applications/:id/approvals/:approvalId/approve', { preHandler: write }, async (req) => {
    const { id, approvalId } = req.params as { id: string; approvalId: string }
    const body = approvalDecisionSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const approval = await loadApproval(row, approvalId)
    const result = await approveDeploy(row, approval, req.auth!.userId, body.reason)
    await audit(req, 'application.approval_grant', id, {
      approvalId,
      environmentId: approval.environmentId,
      sha: approval.commitSha,
    })
    return { ...result, approval: serializeApproval(result.approval) }
  })

  app.post('/applications/:id/approvals/:approvalId/reject', { preHandler: write }, async (req) => {
    const { id, approvalId } = req.params as { id: string; approvalId: string }
    const body = approvalDecisionSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const approval = await loadApproval(row, approvalId)
    const updated = await rejectDeploy(row, approval, req.auth!.userId, body.reason)
    await audit(req, 'application.approval_reject', id, { approvalId, environmentId: approval.environmentId })
    return serializeApproval(updated)
  })

  // ---- A5 scaling (§18) ---------------------------------------------------------------------

  /**
   * The intent, plus what the cluster is actually running. Both, always: a
   * stepper showing "3" over a cluster running 1 is worse than no stepper.
   */
  app.get('/applications/:id/scaling', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = scalingQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, query.environmentId)
    const stored = await loadScaling(row, environment.id)
    return {
      environment: serializeEnvironment(environment),
      ...intentOf(stored),
      resources: resourcesOf(stored),
      appliedAt: stored?.appliedAt ?? null,
      lastError: stored?.lastError ?? null,
      // PLAN_11 R3 §29 — a property of the workload, not of this environment's
      // replica count, but this is where someone asking "why did my deploy drop
      // requests" comes looking
      drain: await loadDrain(row),
      live: await readLiveScaling(row, environment),
    }
  })

  app.put('/applications/:id/scaling', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = scalingPutSchema.parse(req.body)
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    assertEnvironmentConfirmed(environment, body.confirmEnvironment)

    const intent = {
      instances: body.instances,
      autoscale: body.autoscale,
      minInstances: body.minInstances,
      maxInstances: body.maxInstances,
      cpuTargetPct: body.cpuTargetPct,
      memoryTargetPct: body.memoryTargetPct ?? null,
    }
    const stored = await saveScaling(row, environment, intent, body.resources)
    // takes effect on the NEXT deploy: it is rendered into the workload spec by
    // the deploy driver, not patched onto a running Deployment behind the user
    if (body.drain !== undefined) await saveDrain(row, body.drain)

    // the row is the intent and is saved either way — a cluster that refuses the
    // change must not also lose what the user asked for
    let result: Awaited<ReturnType<typeof applyScaling>>
    try {
      result = await applyScaling(row, environment, intent, body.resources)
      await markApplied(stored.id, result)
    } catch (err) {
      const message = (err as Error).message
      await markApplied(stored.id, { applied: false, mode: 'none', message }, message)
      throw err
    }

    await audit(req, 'application.scaling_set', id, {
      environment: environment.slot,
      instances: intent.instances,
      autoscale: intent.autoscale,
      mode: result.mode,
      ...(body.resources !== undefined ? { resources: body.resources } : {}),
    })
    return {
      environment: serializeEnvironment(environment),
      ...intent,
      resources: resourcesOf(stored),
      drain: await loadDrain(row),
      appliedAt: result.applied ? new Date().toISOString() : null,
      lastError: null,
      applied: result.applied,
      mode: result.mode,
      message: result.message,
      live: await readLiveScaling(row, environment),
    }
  })

  // ---- R2 resilience: would this environment survive losing a server? ----------------------

  app.get('/applications/:id/resilience', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = scalingQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, query.environmentId)
    let view: Awaited<ReturnType<typeof assessResilience>>
    try {
      view = await assessResilience(row, environment)
    } catch (err) {
      throw new AppError('cluster_unreachable', `The cluster could not be read: ${(err as Error).message}`, 502)
    }
    return { environment: serializeEnvironment(environment), ...view }
  })

  const resiliencePutSchema = z.object({
    environmentId: z.string().uuid().optional(),
    /** the R1 defaults for this environment */
    enabled: z.boolean().optional(),
    /** the app must run as exactly one copy (a scheduler, a migrator) */
    singleInstance: z.boolean().optional(),
    confirmEnvironment: z.string().max(80).optional(),
  })

  app.put('/applications/:id/resilience', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = resiliencePutSchema.parse(req.body ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    assertAppWritable(row)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
    const before = resilienceEnabled(row, environment.id)
    const switching = body.enabled !== undefined && body.enabled !== before
    // switching rewrites the pod template, which replaces every instance
    if (switching) assertEnvironmentConfirmed(environment, body.confirmEnvironment)
    const settings = await saveResilienceSettings(row, environment.id, body)
    const applied = switching ? await applyResilienceNow(row, environment) : null
    await audit(req, 'application.resilience_set', id, {
      environment: environment.slot,
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.singleInstance !== undefined ? { singleInstance: body.singleInstance } : {}),
    })
    return {
      environment: serializeEnvironment(environment),
      enabled: !settings.off.includes(environment.id),
      singleInstance: settings.singleInstance,
      message: applied?.message || (switching ? 'Saved — the next deploy applies it.' : 'Saved.'),
    }
  })

  // ---- power: stop / start an environment without deleting it -------------------------------

  const powerSchema = z.object({
    environmentId: z.string().uuid().optional(),
    confirmEnvironment: z.string().optional(),
  })

  /** Read from the target, never stored — see power.ts. */
  app.get('/applications/:id/power', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = scalingQuerySchema.parse(req.query ?? {})
    const row = await loadApplication(req.workspaceId!, id)
    const environment = await resolveEnvironment(req.workspaceId!, row.id, query.environmentId)
    return { environment: serializeEnvironment(environment), ...(await readPower(row, environment)) }
  })

  for (const verb of ['stop', 'start'] as const) {
    app.post(`/applications/:id/${verb}`, { preHandler: write }, async (req) => {
      const { id } = req.params as { id: string }
      const body = powerSchema.parse(req.body ?? {})
      const row = await loadApplication(req.workspaceId!, id)
      assertAppWritable(row)
      const environment = await resolveEnvironment(req.workspaceId!, row.id, body.environmentId)
      assertEnvironmentConfirmed(environment, body.confirmEnvironment)
      const result = verb === 'stop' ? await stopApplication(row, environment) : await startApplication(row, environment)
      await audit(req, `application.${verb}`, id, { environment: environment.slot, targetType: result.targetType })
      return { environment: serializeEnvironment(environment), ...result }
    })
  }
}
