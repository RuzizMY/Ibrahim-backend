import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, ne, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { deployments, deployTargets, envVars, secretGroups, servicesDeploy } from '../../db/schema/deployments.js'
import { k8sClusters } from '../../db/schema/k8s.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import { getMemberRole } from '../../plugins/auth.js'
import { telemetryReader } from '../../telemetry-store/index.js'
import { openStream } from '../realtime/routes.js'
import { loadRelease } from '../pipelines/releases.js'
import { hashScript } from './agent.js'
import { rollbackDeployment } from './rollback.js'
import { deployCancelKey } from './runner.js'
import { emitForService } from '../applications/timeline.js'
import { NO_SOURCE, deploymentSources, type DeploymentSource } from './source.js'
import { deployDrivers } from './drivers.js'
import {
  createSecretGroupSchema,
  createServiceSchema,
  createTargetSchema,
  deploymentEventsQuerySchema,
  deploymentsQuerySchema,
  deployRequestSchema,
  envQuerySchema,
  envVarsPutSchema,
  patchSecretGroupSchema,
  patchServiceSchema,
  patchTargetSchema,
  secretGroupKeySchema,
  validateTargetInput,
  type TargetSecrets,
  type TargetType,
  type TrafficRouting,
} from './schemas.js'
import {
  loadDeployment,
  loadSecretGroup,
  loadServiceDeploy,
  loadTarget,
  serviceTimeline,
  targetsById,
  triggerDeployment,
  uniqueServiceSlug,
  type DeploymentRow,
  type DeployTargetRow,
  type SecretGroupRow,
  type ServiceDeployRow,
} from './service.js'

/** Deployment manager API (§13.2, plan 10). */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const serializeTarget = (row: DeployTargetRow, secretKeys: string[]) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  type: row.type,
  config: row.config,
  /** where this workspace deploys when an application did not say */
  isDefault: row.isDefault,
  /** write-only material — presence flags only (§13.4) */
  secrets: Object.fromEntries(secretKeys.map((key) => [key, { set: true }])),
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeService = (row: ServiceDeployRow, target?: DeployTargetRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  slug: row.slug,
  name: row.name,
  projectId: row.projectId,
  targetId: row.targetId,
  ...(target
    ? {
        target: {
          id: target.id,
          name: target.name,
          type: target.type,
          // PLAN_11 R3 §27 — so the canary UI knows whether the weight it shows
          // is a real share of requests or an approximation by pod count
          trafficRouting:
            ((target.config as Record<string, unknown> | null)?.trafficRouting as TrafficRouting | undefined) ?? null,
        },
      }
    : {}),
  strategy: row.strategy,
  canary: row.canary,
  healthCheck: row.healthCheck,
  /** PLAN_11 R3 §29 — graceful shutdown; null keeps the cluster defaults */
  drain: row.drain,
  deployConfig: row.deployConfig,
  autoRollback: row.autoRollback,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeDeployment = (row: DeploymentRow, source: DeploymentSource = NO_SOURCE) => ({
  id: row.id,
  serviceId: row.serviceId,
  environment: row.environment,
  releaseId: row.releaseId,
  version: row.version,
  commitSha: row.commitSha,
  branch: source.branch,
  commitMessage: source.commitMessage,
  runNumber: source.runNumber,
  run: source.run,
  stages: source.stages,
  author: source.author,
  status: row.status,
  strategy: row.strategy,
  triggeredBy: row.triggeredBy,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
  logRef: row.logRef,
  error: row.error,
  createdAt: row.createdAt,
})

const serializeGroup = (row: SecretGroupRow, keys: Array<{ id: string; key: string }>) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  scope: row.scope,
  projectId: row.projectId,
  serviceId: row.serviceId,
  /** values are write-only (§13.4) */
  keys: keys.map((k) => ({ key: k.key, set: true })),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export async function deploymentRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:deployments')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:deployments')]

  // §20: deployment log/status channel — any workspace member may subscribe
  app.realtime.registerAuthorizer('deployment', async (channel, ctx) => {
    const id = channel.slice('deployment:'.length)
    if (!UUID_RE.test(id)) return false
    const [row] = await db
      .select({ workspaceId: deployments.workspaceId })
      .from(deployments)
      .where(eq(deployments.id, id))
      .limit(1)
    if (!row) return false
    return (await getMemberRole(row.workspaceId, ctx.userId)) !== null
  })

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    resourceType: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType,
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- deploy targets (§13.2) -------------------------------------------------------

  const putTargetSecrets = async (workspaceId: string, targetId: string, secrets: TargetSecrets): Promise<void> => {
    for (const [key, value] of Object.entries(secrets)) {
      if (typeof value === 'string' && value.length > 0) {
        await vault.put(workspaceId, 'deployment', targetId, key, value)
      }
    }
  }

  app.get('/deploy-targets', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(deployTargets.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(deployTargets.createdAt, c.createdAt), and(eq(deployTargets.createdAt, c.createdAt), lt(deployTargets.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(deployTargets)
      .where(and(...conds))
      .orderBy(desc(deployTargets.createdAt), desc(deployTargets.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    const items = await Promise.all(
      page.items.map(async (row) => serializeTarget(row, (await vault.listKeys('deployment', row.id)).map((k) => k.key))),
    )
    return { items, nextCursor: page.nextCursor }
  })

  app.post('/deploy-targets', { preHandler: write }, async (req, reply) => {
    const body = createTargetSchema.parse(req.body)
    validateTargetInput(body.type, body.config, body.secrets, true)
    // The first target a workspace creates is where it deploys — there is nothing
    // else it could mean, and making that explicit here is what lets the New
    // Application wizard stop asking.
    const existing = await db
      .select({ id: deployTargets.id })
      .from(deployTargets)
      .where(eq(deployTargets.workspaceId, req.workspaceId!))
      .limit(1)
    const [row] = await db
      .insert(deployTargets)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        type: body.type,
        config: body.config,
        isDefault: existing.length === 0,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('deploy target insert failed')
    await putTargetSecrets(req.workspaceId!, row.id, body.secrets)
    await audit(req, 'deploy_target.create', 'deploy_target', row.id, { name: row.name, type: row.type })
    return reply.status(201).send(serializeTarget(row, Object.keys(body.secrets)))
  })

  app.get('/deploy-targets/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadTarget(req.workspaceId!, id)
    return serializeTarget(row, (await vault.listKeys('deployment', id)).map((k) => k.key))
  })

  app.patch('/deploy-targets/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchTargetSchema.parse(req.body)
    const existing = await loadTarget(req.workspaceId!, id)
    const config = (body.config ?? existing.config) as Record<string, unknown>
    validateTargetInput(existing.type, config, body.secrets ?? {}, false)
    const [row] = await db
      .update(deployTargets)
      .set({ ...(body.name ? { name: body.name } : {}), ...(body.config ? { config: body.config } : {}) })
      .where(and(eq(deployTargets.id, id), eq(deployTargets.workspaceId, req.workspaceId!)))
      .returning()
    if (body.secrets) await putTargetSecrets(req.workspaceId!, id, body.secrets)
    await audit(req, 'deploy_target.update', 'deploy_target', id, { fields: Object.keys(body) })
    const updated = row ?? existing
    return serializeTarget(updated, (await vault.listKeys('deployment', id)).map((k) => k.key))
  })

  app.delete('/deploy-targets/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const target = await loadTarget(req.workspaceId!, id)
    const [dependent] = await db
      .select({ id: servicesDeploy.id, name: servicesDeploy.name })
      .from(servicesDeploy)
      .where(and(eq(servicesDeploy.targetId, id), eq(servicesDeploy.workspaceId, req.workspaceId!)))
      .limit(1)
    if (dependent) {
      throw errors.conflict('target_in_use', `Deploy target is used by service "${dependent.name}"`, {
        serviceId: dependent.id,
      })
    }
    // an environment names its target directly, with no service in between
    const [env] = await db
      .select({ id: appEnvironments.id, name: appEnvironments.name, appId: applications.id, appName: applications.name })
      .from(appEnvironments)
      .innerJoin(applications, eq(applications.id, appEnvironments.appId))
      .where(and(eq(appEnvironments.targetId, id), eq(appEnvironments.workspaceId, req.workspaceId!)))
      .limit(1)
    if (env) {
      throw errors.conflict(
        'target_in_use',
        `Deploy target is used by the ${env.name} environment of application "${env.appName}"`,
        { appId: env.appId, environmentId: env.id },
      )
    }
    // an adopted cluster has no kubeconfig of its own — it reads this target's
    const [cluster] = await db
      .select({ id: k8sClusters.id, name: k8sClusters.name })
      .from(k8sClusters)
      .where(and(eq(k8sClusters.deployTargetId, id), eq(k8sClusters.workspaceId, req.workspaceId!)))
      .limit(1)
    if (cluster) {
      throw errors.conflict(
        'target_in_use',
        `Deploy target holds the credential for Kubernetes cluster "${cluster.name}". Remove the cluster first.`,
        { clusterId: cluster.id },
      )
    }
    await vault.removeAll('deployment', id)
    await db.delete(deployTargets).where(and(eq(deployTargets.id, id), eq(deployTargets.workspaceId, req.workspaceId!)))
    await audit(req, 'deploy_target.delete', 'deploy_target', id, { name: target.name })
    return reply.status(204).send()
  })

  /**
   * Make this the workspace's default deploy target — where an application goes
   * when nobody named one. Exactly one row may hold the flag (partial unique
   * index), so the switch clears the others in the same transaction rather than
   * leaving two rows both claiming to be the default.
   */
  app.post('/deploy-targets/:id/default', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const target = await loadTarget(req.workspaceId!, id)
    const row = await db.transaction(async (tx) => {
      await tx
        .update(deployTargets)
        .set({ isDefault: false })
        .where(and(eq(deployTargets.workspaceId, req.workspaceId!), ne(deployTargets.id, id)))
      const [updated] = await tx
        .update(deployTargets)
        .set({ isDefault: true })
        .where(and(eq(deployTargets.id, id), eq(deployTargets.workspaceId, req.workspaceId!)))
        .returning()
      return updated
    })
    await audit(req, 'deploy_target.set_default', 'deploy_target', id, { name: target.name })
    return serializeTarget(row ?? target, (await vault.listKeys('deployment', id)).map((k) => k.key))
  })

  /**
   * Dual control for an `agent` target (PLAN_2 §2.4 × WORKFLOW_DAG W5).
   *
   * `run-script` needs a second approver, and a rollout at 3am has nobody to ask.
   * So the approval is taken here, in advance, and pinned to a hash of the exact
   * script that will run: edit the deploy script and the hash no longer matches,
   * which revokes it. The approver must be an admin and must not be whoever
   * created the service — a self-approved script is not dual control.
   *
   * Nothing is stored that the deploy path does not re-derive: the hash is
   * recomputed from `services_deploy.deployConfig` at deploy time and compared.
   */
  app.post(
    '/deploy-targets/:id/approve-script',
    { preHandler: [app.requireRole('admin'), app.requireScope('write:deployments')] },
    async (req) => {
      const { id } = req.params as { id: string }
      const body = z.object({ serviceId: z.string().uuid() }).parse(req.body)
      const target = await loadTarget(req.workspaceId!, id)
      if (target.type !== 'agent') {
        throw errors.badRequest('not_an_agent_target', 'Script approval only applies to Fleet Agent deploy targets')
      }
      const service = await loadServiceDeploy(req.workspaceId!, body.serviceId)
      if (service.targetId !== target.id) {
        throw errors.badRequest('service_target_mismatch', `Service "${service.name}" does not deploy to this target`)
      }
      const script = (service.deployConfig as Record<string, unknown> | null)?.deployScript
      if (typeof script !== 'string' || !script) {
        throw errors.badRequest('no_deploy_script', `Service "${service.name}" has no deployConfig.deployScript to approve`)
      }
      if (service.createdBy && service.createdBy === req.auth!.userId) {
        throw errors.conflict('approval_self', 'The approver must be someone other than whoever created this service')
      }

      const approval = {
        approvedBy: req.auth!.userId,
        approvedAt: new Date().toISOString(),
        scriptHash: hashScript(script),
      }
      const config = (target.config as Record<string, unknown> | null) ?? {}
      const approvals = { ...((config.scriptApprovals as Record<string, unknown> | undefined) ?? {}) }
      approvals[service.id] = approval
      const [row] = await db
        .update(deployTargets)
        .set({ config: { ...config, scriptApprovals: approvals } })
        .where(and(eq(deployTargets.id, id), eq(deployTargets.workspaceId, req.workspaceId!)))
        .returning()
      await audit(req, 'deploy_target.approve_script', 'deploy_target', id, {
        serviceId: service.id,
        scriptHash: approval.scriptHash,
      })
      return serializeTarget(row ?? target, (await vault.listKeys('deployment', id)).map((k) => k.key))
    },
  )

  app.post('/deploy-targets/:id/test', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const target = await loadTarget(req.workspaceId!, id)
    const secrets = (await vault.getAll('deployment', id)) as TargetSecrets
    const driver = deployDrivers[target.type as TargetType]
    const result = await driver.test(target, secrets)

    // PLAN_11 R3 §27 — probe the weighted-routing capability while we are
    // already connected, and cache it on the target the way Cloudflare
    // capabilities are. A capability nobody probed is one nobody can trust, and
    // the canary UI has been implying a weight on the strength of no evidence.
    let trafficRouting: TrafficRouting | null = null
    if (result.ok && driver.probeTrafficRouting) {
      trafficRouting = await driver.probeTrafficRouting(target, secrets).catch(() => null)
      if (trafficRouting) {
        await db
          .update(deployTargets)
          .set({
            config: {
              ...((target.config as Record<string, unknown> | null) ?? {}),
              trafficRouting,
              trafficRoutingProbedAt: new Date().toISOString(),
            },
          })
          .where(eq(deployTargets.id, id))
          .catch(() => {})
      }
    }
    await audit(req, 'deploy_target.test', 'deploy_target', id, { ok: result.ok, trafficRouting })
    return { ...result, trafficRouting }
  })

  // ---- deployable services (§13.2, namespaced vs §11) --------------------------------

  app.get('/services-deploy', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(servicesDeploy.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(servicesDeploy.createdAt, c.createdAt),
          and(eq(servicesDeploy.createdAt, c.createdAt), lt(servicesDeploy.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(servicesDeploy)
      .where(and(...conds))
      .orderBy(desc(servicesDeploy.createdAt), desc(servicesDeploy.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    const targets = await targetsById(req.workspaceId!, page.items.map((r) => r.targetId))
    return { items: page.items.map((r) => serializeService(r, targets.get(r.targetId))), nextCursor: page.nextCursor }
  })

  app.post('/services-deploy', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const body = createServiceSchema.parse(req.body)
    const target = await loadTarget(req.workspaceId!, body.targetId)
    const [row] = await db
      .insert(servicesDeploy)
      .values({
        workspaceId: req.workspaceId!,
        slug: await uniqueServiceSlug(req.workspaceId!, body.name),
        name: body.name,
        projectId: body.projectId ?? null,
        targetId: body.targetId,
        strategy: body.strategy,
        canary: body.canary ?? null,
        healthCheck: body.healthCheck,
        deployConfig: body.deployConfig,
        autoRollback: body.autoRollback,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('service insert failed')
    await audit(req, 'service_deploy.create', 'service_deploy', row.id, { name: row.name })
    return reply.status(201).send(serializeService(row, target))
  })

  app.get('/services-deploy/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadServiceDeploy(req.workspaceId!, id)
    const target = await loadTarget(req.workspaceId!, row.targetId).catch(() => undefined)
    return serializeService(row, target)
  })

  app.patch('/services-deploy/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchServiceSchema.parse(req.body)
    const existing = await loadServiceDeploy(req.workspaceId!, id)
    if (body.targetId) await loadTarget(req.workspaceId!, body.targetId)
    const strategy = body.strategy ?? existing.strategy
    const canary = body.canary !== undefined ? body.canary : (existing.canary as never)
    if (strategy === 'canary' && !canary) {
      throw errors.badRequest('canary_steps_required', 'canary strategy requires canary.steps')
    }
    const patch: Partial<typeof servicesDeploy.$inferInsert> = { ...body }
    if (body.name && body.name !== existing.name) {
      patch.slug = await uniqueServiceSlug(req.workspaceId!, body.name, existing.id)
    }
    if (Object.keys(patch).length === 0) return serializeService(existing)
    const [row] = await db
      .update(servicesDeploy)
      .set(patch)
      .where(and(eq(servicesDeploy.id, id), eq(servicesDeploy.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'service_deploy.update', 'service_deploy', id, { fields: Object.keys(body) })
    return serializeService(row ?? existing)
  })

  app.delete('/services-deploy/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const service = await loadServiceDeploy(req.workspaceId!, id)
    // secret env var values live in the vault keyed by row id — sweep them first
    const vars = await db.select({ id: envVars.id }).from(envVars).where(eq(envVars.serviceId, id))
    for (const row of vars) await vault.removeAll('env_var', row.id)
    await db.delete(envVars).where(eq(envVars.serviceId, id))
    const groups = await db.select({ id: secretGroups.id }).from(secretGroups).where(eq(secretGroups.serviceId, id))
    for (const group of groups) await vault.removeAll('secret_group', group.id)
    await db.delete(secretGroups).where(eq(secretGroups.serviceId, id))
    await db.delete(deployments).where(eq(deployments.serviceId, id))
    await db.delete(servicesDeploy).where(and(eq(servicesDeploy.id, id), eq(servicesDeploy.workspaceId, req.workspaceId!)))
    await audit(req, 'service_deploy.delete', 'service_deploy', id, { name: service.name })
    return reply.status(204).send()
  })

  // §13.2 timeline: which commit/version is live per environment
  app.get('/services-deploy/:id/timeline', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadServiceDeploy(req.workspaceId!, id)
    return { environments: await serviceTimeline(id) }
  })

  // ---- deployments (§13.2) ------------------------------------------------------------

  app.post('/services-deploy/:id/deploy', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = deployRequestSchema.parse(req.body)
    const service = await loadServiceDeploy(req.workspaceId!, id)

    // PLAN_11 §22 promotion: the version and commit come off the release, so
    // "the same artifact" is what actually ships rather than what was retyped
    let releaseId: string | null = null
    let version = body.version ?? ''
    let commitSha = body.commitSha
    if (body.releaseId) {
      const release = await loadRelease(req.workspaceId!, body.releaseId)
      if (release.status === 'revoked') {
        throw errors.conflict('release_revoked', `Release #${release.number} was revoked and cannot be deployed`)
      }
      if (service.projectId && release.projectId !== service.projectId) {
        throw errors.badRequest(
          'release_project_mismatch',
          `Release #${release.number} was built from a different project than this service`,
        )
      }
      releaseId = release.id
      version = release.version
      commitSha = release.commitSha
    }

    const deployment = await triggerDeployment(service, {
      environment: body.environment,
      version,
      commitSha,
      releaseId,
      triggeredBy: { kind: 'manual', userId: req.auth!.userId },
      createdBy: req.auth!.userId,
    })
    await audit(req, 'deployment.trigger', 'deployment', deployment.id, {
      serviceId: service.id,
      environment: body.environment,
      version,
      releaseId,
    })
    return reply.status(202).send(serializeDeployment(deployment))
  })

  app.get('/deployments', { preHandler: read }, async (req) => {
    const query = deploymentsQuerySchema.parse(req.query)
    const conds = [eq(deployments.workspaceId, req.workspaceId!)]
    if (query.serviceId) conds.push(eq(deployments.serviceId, query.serviceId))
    if (query.environment) conds.push(eq(deployments.environment, query.environment))
    if (query.status) conds.push(eq(deployments.status, query.status))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(deployments.createdAt, c.createdAt), and(eq(deployments.createdAt, c.createdAt), lt(deployments.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(deployments)
      .where(and(...conds))
      .orderBy(desc(deployments.createdAt), desc(deployments.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    const sources = await deploymentSources(page.items)
    return { items: page.items.map((d) => serializeDeployment(d, sources.get(d.id))), nextCursor: page.nextCursor }
  })

  app.get('/deployments/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadDeployment(req.workspaceId!, id)
    return serializeDeployment(row, (await deploymentSources([row])).get(row.id))
  })

  // SSE live logs (§13.2) — replays the whole buffered log by default
  app.get('/deployments/:id/logs', { preHandler: read }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadDeployment(req.workspaceId!, id)
    const query = (req.query ?? {}) as Record<string, unknown>
    if (query.lastEventId === undefined) query.lastEventId = '0-0'
    await openStream(app, req, reply, `deployment:${id}`)
  })

  // §13.3 rollback: NEW deployment redeploying the previous healthy version, Editor+
  app.post('/deployments/:id/rollback', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    // production rollback from a browser session: the environment's name typed back
    // (an API token is exempt, as on deploy — see applications/routes.ts)
    if (req.auth!.kind === 'session') {
      const body = z.object({ confirmEnvironment: z.string().max(200).optional() }).parse(req.body ?? {})
      await assertRollbackConfirmed(req.workspaceId!, id, body.confirmEnvironment)
    }
    const { rollback } = await rollbackDeployment(
      { workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip },
      id,
    )
    return reply.status(202).send(serializeDeployment(rollback))
  })

  // Cancel a deployment that has not finished. The runner polls the flag and stops at its
  // next step; the row is ALSO finished here, because a deployment whose worker died
  // (a crash, a restart mid-rollout) has nobody left to read the flag and would read
  // "deploying" forever. A runner that is still alive finishes it the same way.
  app.post('/deployments/:id/cancel', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadDeployment(req.workspaceId!, id)
    if (row.status !== 'pending' && row.status !== 'in_progress') {
      throw errors.conflict('deployment_finished', `Deployment is already ${row.status}`)
    }
    await app.redis.set(deployCancelKey(id), '1', 'EX', 3600)
    const finishedAt = new Date().toISOString()
    const closed = await db
      .update(deployments)
      .set({ status: 'failed', error: 'canceled', finishedAt })
      .where(and(eq(deployments.id, id), or(eq(deployments.status, 'pending'), eq(deployments.status, 'in_progress'))))
      .returning({ id: deployments.id })
    if (closed.length > 0) {
      // the application page reads "a deploy is in flight" from the timeline
      await emitForService(row.serviceId, {
        deploymentId: id,
        type: 'DeploymentFailed',
        phase: 'failed',
        status: 'failed',
        message: 'Deployment canceled',
        data: { environment: row.environment, version: row.version, status: 'failed', canceled: true },
      }).catch(() => undefined)
    }
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'deployment.cancel',
      resourceType: 'deployment',
      resourceId: id,
      ip: req.ip,
    }).catch(() => undefined)
    return reply.status(202).send({ deploymentId: id, canceling: true })
  })

  // ---- env vars (§13.4) ---------------------------------------------------------------

  app.get('/services-deploy/:id/env-vars', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = envQuerySchema.parse(req.query)
    await loadServiceDeploy(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(envVars)
      .where(and(eq(envVars.serviceId, id), eq(envVars.environment, query.environment)))
      .orderBy(envVars.key)
    return {
      items: rows.map((row) => ({
        key: row.key,
        isSecret: row.isSecret,
        // secret values are write-only (§13.4): presence flag instead of plaintext
        ...(row.isSecret ? { set: true } : { value: row.value ?? '' }),
        updatedAt: row.updatedAt,
      })),
    }
  })

  app.put('/services-deploy/:id/env-vars', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const query = envQuerySchema.parse(req.query)
    const body = envVarsPutSchema.parse(req.body)
    await loadServiceDeploy(req.workspaceId!, id)

    for (const v of body.vars) {
      const [row] = await db
        .insert(envVars)
        .values({
          workspaceId: req.workspaceId!,
          serviceId: id,
          environment: query.environment,
          key: v.key,
          value: v.isSecret ? null : v.value,
          isSecret: v.isSecret,
        })
        .onConflictDoUpdate({
          target: [envVars.serviceId, envVars.environment, envVars.key],
          set: { value: v.isSecret ? null : v.value, isSecret: v.isSecret, updatedAt: new Date().toISOString() },
        })
        .returning()
      if (!row) throw errors.internal('env var upsert failed')
      if (v.isSecret) await vault.put(req.workspaceId!, 'env_var', row.id, 'value', v.value)
      else await vault.remove('env_var', row.id, 'value') // secret → plain transition
    }
    await audit(req, 'service_deploy.env_vars_set', 'service_deploy', id, {
      environment: query.environment,
      keys: body.vars.map((v) => v.key),
    })
    return { updated: body.vars.length }
  })

  app.delete('/services-deploy/:id/env-vars/:key', { preHandler: write }, async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string }
    const query = envQuerySchema.parse(req.query)
    await loadServiceDeploy(req.workspaceId!, id)
    const [row] = await db
      .delete(envVars)
      .where(and(eq(envVars.serviceId, id), eq(envVars.environment, query.environment), eq(envVars.key, key)))
      .returning()
    if (row) await vault.removeAll('env_var', row.id)
    await audit(req, 'service_deploy.env_var_delete', 'service_deploy', id, { environment: query.environment, key })
    return reply.status(204).send()
  })

  // ---- secret groups (§13.4) ------------------------------------------------------------

  app.get('/secret-groups', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(secretGroups.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(secretGroups.createdAt, c.createdAt), and(eq(secretGroups.createdAt, c.createdAt), lt(secretGroups.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(secretGroups)
      .where(and(...conds))
      .orderBy(desc(secretGroups.createdAt), desc(secretGroups.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    const items = await Promise.all(
      page.items.map(async (row) => serializeGroup(row, await vault.listKeys('secret_group', row.id))),
    )
    return { items, nextCursor: page.nextCursor }
  })

  app.post('/secret-groups', { preHandler: write }, async (req, reply) => {
    const body = createSecretGroupSchema.parse(req.body)
    if (body.serviceId) await loadServiceDeploy(req.workspaceId!, body.serviceId)
    const [row] = await db
      .insert(secretGroups)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        scope: body.scope,
        projectId: body.scope === 'project' ? body.projectId : null,
        serviceId: body.scope === 'service' ? body.serviceId : null,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('secret group insert failed')
    await audit(req, 'secret_group.create', 'secret_group', row.id, { name: row.name, scope: row.scope })
    return reply.status(201).send(serializeGroup(row, []))
  })

  app.get('/secret-groups/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadSecretGroup(req.workspaceId!, id)
    return serializeGroup(row, await vault.listKeys('secret_group', id))
  })

  app.patch('/secret-groups/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchSecretGroupSchema.parse(req.body)
    await loadSecretGroup(req.workspaceId!, id)
    const [row] = await db
      .update(secretGroups)
      .set({ name: body.name })
      .where(and(eq(secretGroups.id, id), eq(secretGroups.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.internal('secret group update failed')
    await audit(req, 'secret_group.update', 'secret_group', id, { name: body.name })
    return serializeGroup(row, await vault.listKeys('secret_group', id))
  })

  app.delete('/secret-groups/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const group = await loadSecretGroup(req.workspaceId!, id)
    await vault.removeAll('secret_group', id)
    await db.delete(secretGroups).where(and(eq(secretGroups.id, id), eq(secretGroups.workspaceId, req.workspaceId!)))
    await audit(req, 'secret_group.delete', 'secret_group', id, { name: group.name })
    return reply.status(204).send()
  })

  // write-only key upsert — values never readable via API (§13.4)
  app.put('/secret-groups/:id/keys', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = secretGroupKeySchema.parse(req.body)
    await loadSecretGroup(req.workspaceId!, id)
    await vault.put(req.workspaceId!, 'secret_group', id, body.key, body.value)
    await audit(req, 'secret_group.key_set', 'secret_group', id, { key: body.key })
    return reply.status(204).send()
  })

  app.delete('/secret-groups/:id/keys/:key', { preHandler: write }, async (req, reply) => {
    const { id, key } = req.params as { id: string; key: string }
    await loadSecretGroup(req.workspaceId!, id)
    await vault.remove('secret_group', id, key)
    await audit(req, 'secret_group.key_delete', 'secret_group', id, { key })
    return reply.status(204).send()
  })

  // ---- deployment events (§13.2 → plan 08 annotations, plan 15 service events) ----------

  app.get('/events/deployments', { preHandler: read }, async (req) => {
    const query = deploymentEventsQuerySchema.parse(req.query)
    const to = query.to ?? new Date().toISOString()
    const from = query.from ?? new Date(Date.parse(to) - 7 * 24 * 3600_000).toISOString()
    try {
      const res = await telemetryReader.search(
        {
          signal: 'events',
          workspaceId: req.workspaceId!,
          tolerant: true,
          filters: [
            { field: 'resourceType', op: 'eq', value: 'deployment' },
            ...(query.serviceId ? [{ field: 'payload.serviceId', op: 'eq' as const, value: query.serviceId }] : []),
          ],
          from,
          to,
        },
        { limit: 1000, sorts: [{ field: '@timestamp', direction: 'asc' }] },
      )
      type EventDoc = { '@timestamp': string; kind: string; resourceId: string; payload?: Record<string, unknown> }
      return {
        items: res.items.map(({ source }) => {
          const doc = source as EventDoc
          return { time: doc['@timestamp'], kind: doc.kind, deploymentId: doc.resourceId, payload: doc.payload ?? null }
        }),
        from,
        to,
      }
    } catch {
      return { items: [], from, to } // event store unreachable degrades to empty (NFR 7.3)
    }
  })
}

/**
 * A rollback on production needs the environment typed back. The deployment row
 * stores the SLOT; the name a person sees is on the application's environment, so
 * either spelling is accepted.
 */
async function assertRollbackConfirmed(workspaceId: string, id: string, typed?: string): Promise<void> {
  const [row] = await db
    .select({ environment: deployments.environment, serviceId: deployments.serviceId })
    .from(deployments)
    .where(and(eq(deployments.id, id), eq(deployments.workspaceId, workspaceId)))
    .limit(1)
  if (!row || row.environment !== 'production') return
  const [env] = await db
    .select({ name: appEnvironments.name })
    .from(appEnvironments)
    .innerJoin(applications, eq(applications.id, appEnvironments.appId))
    .where(and(eq(applications.serviceId, row.serviceId), eq(appEnvironments.slot, 'production')))
    .limit(1)
  const name = env?.name ?? 'production'
  const t = typed?.trim().toLowerCase()
  if (t && (t === name.trim().toLowerCase() || t === 'production')) return
  throw errors.badRequest('confirmation_required', `This changes ${name}. Type "${name}" to confirm.`, {
    environment: name,
  })
}
