import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { servicesDeploy } from '../../db/schema/deployments.js'
import { projects } from '../../db/schema/pipelines.js'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import {
  loadTarget,
  resolveDefaultTargetId,
  triggerDeployment,
  uniqueServiceSlug,
} from '../deployments/service.js'
import { driverForProject, loadConnection, loadProject } from '../pipelines/service.js'
import { enqueuePipelineRun } from '../pipelines/scheduling.js'
import { staticAssetBaseUrl } from '../pipelines/staticassets.js'
import type { CommitRef } from '../pipelines/service.js'
import { credentialsFor, ensurePullSecret, imageBaseFor, registryConfigured } from './registry.js'
import { generatePipeline, PIPELINE_TEMPLATES, type PipelineTemplate } from './templates.js'
import type { AppConfig, AppDetected } from './schemas.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'
import { emitAppEvent } from './timeline.js'

/**
 * PLAN_6 A2 — Magic Deploy (§9).
 *
 * Provisioning WRITES ROWS AND CALLS THE SHIPPED ENGINES. It contains no build
 * loop, no docker call and no deploy driver: it generates the pipeline definition
 * `pipelines/runner.ts` already executes, creates the `services_deploy` row
 * `deployments/runner.ts` already deploys, and then calls both through their
 * existing entry points. If this file grew an executor, the plan would be wrong.
 */

// The pipeline generators live in `templates.ts` (A7): A2 writes whichever
// template the app is configured with, and `simple` is the default the wizard
// picks. Re-exported here so the shipped A2 import path keeps working.
export { buildSimplePipeline, generateDockerfile } from './templates.js'

// ---- deploy config per target type -----------------------------------------------------

function deployConfigFor(
  targetType: string,
  app: ApplicationRow,
  imageBase: string,
  cfg: AppConfig,
  namespace: string,
): Record<string, unknown> {
  const port = cfg.port ?? 3000
  if (targetType === 'kubernetes') {
    return {
      namespace,
      deployment: app.slug,
      container: app.slug,
      image: `${imageBase}:{version}`,
      port,
      // named by registry.ts and created at provision time
      imagePullSecret: 'ibrahim-registry',
    }
  }
  // ssh / docker_swarm: a plain pull-and-restart, the smallest thing that works
  return {
    image: `${imageBase}:{version}`,
    port,
    deployScript: sshDeployScript(app.slug, imageBase, port),
  }
}

/**
 * The identity the deploy runner exports into the script's shell (see
 * `applications/telemetry.ts`), forwarded into the container. Without this the
 * process would emit telemetry that belongs to no application, and the app's own
 * Logs and Metrics tabs would stay empty while the data sat in `/logs` unattributed.
 */
const IDENTITY_ENV_KEYS = [
  'IBRAHIM_APP_ID',
  'IBRAHIM_ENVIRONMENT',
  'OTEL_SERVICE_NAME',
  'OTEL_RESOURCE_ATTRIBUTES',
] as const

/** Marker that says a stored script is ours and carries the identity block. */
export const IDENTITY_SCRIPT_MARKER = 'IBRAHIM_APP_ID'

export function sshDeployScript(slug: string, imageBase: string, port: number): string {
  const identityFlags = IDENTITY_ENV_KEYS.map((key) => `-e ${key}="$${key}"`).join(' ')
  return [
    `docker pull ${imageBase}:{version}`,
    `docker rm -f ${slug} || true`,
    `docker run -d --name ${slug} --restart unless-stopped -p ${port}:${port} ` +
      `${identityFlags} --label ibrahim.app-id="$IBRAHIM_APP_ID" ${imageBase}:{version}`,
  ].join('\n')
}

// ---- provisioning ------------------------------------------------------------------------

export interface ProvisionResult {
  app: ApplicationRow
  serviceId: string
  imageBase: string
  created: boolean
}

/**
 * Idempotent. First call writes the pipeline definition, the deploy service, the
 * registry pull secret and the repo webhook; later calls just resolve what exists.
 */
export async function provisionApplication(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  actorId: string | null,
): Promise<ProvisionResult> {
  if (!registryConfigured()) {
    throw errors.badRequest(
      'registry_unconfigured',
      'No container registry is configured. Set REGISTRY_SERVER (and credentials) so built images can be pushed and pulled.',
    )
  }
  const imageBase = imageBaseFor(app.workspaceId, app.slug)
  const cfg = (app.config ?? {}) as AppConfig
  const detected = (app.detected ?? {}) as AppDetected

  // ---- deploy service
  let serviceId = app.serviceId
  let created = false
  if (!serviceId) {
    // Every application created before the wizard asked "where does this run"
    // has `targetId: null` on all of its environments. Falling back to the
    // workspace default rescues those without a backfill — and the fallback is
    // WRITTEN BACK, so the Environment tab shows the host it actually picked
    // rather than an empty box beside a running deployment.
    let targetId = environment.targetId
    if (!targetId) {
      targetId = await resolveDefaultTargetId(app.workspaceId)
      if (targetId) {
        await db
          .update(appEnvironments)
          .set({ targetId })
          .where(and(eq(appEnvironments.id, environment.id), eq(appEnvironments.workspaceId, app.workspaceId)))
        environment = { ...environment, targetId }
      }
    }
    if (!targetId) {
      throw errors.badRequest(
        'target_required',
        `Environment "${environment.name}" has no deploy target, and this workspace has no default. ` +
          'Pick one on the Environment tab, or create a deploy target first.',
      )
    }
    const target = await loadTarget(app.workspaceId, targetId)
    const namespace =
      (typeof (target.config as Record<string, unknown>).namespace === 'string'
        ? ((target.config as Record<string, unknown>).namespace as string)
        : '') || 'default'

    const [service] = await db
      .insert(servicesDeploy)
      .values({
        workspaceId: app.workspaceId,
        slug: await uniqueServiceSlug(app.workspaceId, app.name),
        name: app.name,
        projectId: app.projectId,
        targetId,
        strategy: 'rolling',
        // detected port → a TCP probe. An HTTP probe would need a path we do not
        // know, and a wrong path fails a healthy deploy
        healthCheck: cfg.port ? { type: 'tcp', port: cfg.port } : null,
        deployConfig: deployConfigFor(target.type, app, imageBase, cfg, namespace),
        autoRollback: true,
        createdBy: actorId,
      })
      .returning()
    if (!service) throw errors.internal('deploy service insert failed')
    serviceId = service.id
    created = true

    if (target.type === 'kubernetes') {
      const creds = await credentialsFor(app.workspaceId)
      // a missing pull secret surfaces as ImagePullBackOff, which A3 explains —
      // it must not stop the first deploy from being attempted
      if (creds) await ensurePullSecret(target, namespace, creds).catch(() => undefined)
    }

    const [updated] = await db
      .update(applications)
      .set({ serviceId })
      .where(eq(applications.id, app.id))
      .returning()
    if (updated) app = updated
  }

  // A service provisioned before the telemetry seam existed still runs a script with
  // no identity block, so its container would emit logs and spans that correlate to
  // no application. Rewriting it is safe precisely BECAUSE the script is generated:
  // the moment it stops looking like the one we wrote, it is left alone.
  await backfillIdentityScript(app, serviceId!, imageBase, cfg)

  // ---- pipeline definition + webhook
  if (app.projectId) {
    const project = await loadProject(app.workspaceId, app.projectId)
    const source = project.pipelineSource as { type: string }
    if (source.type !== 'visual') {
      const template: PipelineTemplate = PIPELINE_TEMPLATES.includes(cfg.template as PipelineTemplate)
        ? (cfg.template as PipelineTemplate)
        : 'simple'
      const { definition } = generatePipeline(template, {
        imageRef: `${imageBase}:{version}`,
        config: cfg,
        detected,
        environment: environment.slot,
        branches: [environment.branchPattern],
        rootDir: cfg.rootDir ?? '',
        // PLAN_11 R6 §30 — the project exists by now, so its asset store does too
        assetPrefix: staticAssetBaseUrl(project.id),
      })
      await db
        .update(projects)
        .set({
          pipelineSource: { type: 'visual', definition },
          branchRules: [
            { pattern: environment.branchPattern, environment: environment.slot, autoDeploy: environment.autoDeploy },
          ],
        })
        .where(eq(projects.id, project.id))
      created = true
    }
    // push → deploy after the first run; provider unreachable must not block it
    if (!project.providerWebhookId) {
      await installWebhook(project.id, app.workspaceId).catch(() => undefined)
    }
  }

  return { app, serviceId: serviceId!, imageBase, created }
}

async function backfillIdentityScript(
  app: ApplicationRow,
  serviceId: string,
  imageBase: string,
  cfg: AppConfig,
): Promise<void> {
  const [service] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
    .limit(1)
  if (!service) return
  const deployConfig = (service.deployConfig as Record<string, unknown> | null) ?? {}
  const script = deployConfig.deployScript
  if (typeof script !== 'string') return
  if (script.includes(IDENTITY_SCRIPT_MARKER)) return
  if (!script.includes(`docker run -d --name ${app.slug}`)) return

  await db
    .update(servicesDeploy)
    .set({
      deployConfig: { ...deployConfig, deployScript: sshDeployScript(app.slug, imageBase, cfg.port ?? 3000) },
    })
    .where(eq(servicesDeploy.id, serviceId))
}

async function installWebhook(projectId: string, workspaceId: string): Promise<void> {
  const project = await loadProject(workspaceId, projectId)
  const conn = await loadConnection(workspaceId, project.gitConnectionId)
  const driver = await driverForProject(project)
  // same URL shape the shipped project-create path installs (§22.8 HMAC token)
  const url = `${config.PUBLIC_URL}/api/v1/hooks/git/${conn.provider}/${project.webhookToken}`
  const hook = await driver.createWebhook(project.repo, url, project.webhookToken)
  await db.update(projects).set({ providerWebhookId: hook.id }).where(eq(projects.id, project.id))
}

// ---- deploying ---------------------------------------------------------------------------

export interface DeployResult {
  runId: string | null
  deploymentId: string | null
  environmentId: string
  phase: 'queued' | 'deploying'
}

/**
 * The Deploy button. Provisions if needed, then hands off:
 *   with a repo   → a pipeline run (build → push → deploy, through the shipped runner)
 *   without one   → a deployment straight from the last built image
 * Nothing is executed here; both paths end in an existing queue.
 */
export async function deployApplication(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  opts: { actorId: string | null; branch?: string; sha?: string },
): Promise<DeployResult> {
  const provisioned = await provisionApplication(app, environment, opts.actorId)
  const target = app

  await emitAppEvent({
    workspaceId: app.workspaceId,
    appId: app.id,
    environmentId: environment.id,
    type: 'DeploymentRequested',
    phase: 'queued',
    status: 'running',
    message: `Deploy to ${environment.name} requested`,
    data: { environment: environment.slot, branch: opts.branch ?? environment.branchPattern },
  })

  if (target.projectId) {
    const project = await loadProject(app.workspaceId, target.projectId)
    const driver = await driverForProject(project)
    const branch = opts.branch ?? project.defaultBranch
    let commit: CommitRef
    if (opts.sha) {
      const c = await driver.getCommit(project.repo, opts.sha)
      commit = { sha: c.sha, shortSha: c.shortSha, message: c.message, author: c.author, authorAvatar: c.authorAvatar, branch }
    } else {
      const [head] = await driver.listCommits(project.repo, branch, 1)
      if (!head) throw errors.badRequest('empty_branch', `No commits on branch ${branch}`)
      commit = {
        sha: head.sha,
        shortSha: head.shortSha,
        message: head.message,
        author: head.author,
        authorAvatar: head.authorAvatar,
        branch,
      }
    }
    const run = await enqueuePipelineRun(project, 'manual', commit)
    await emitAppEvent({
      workspaceId: app.workspaceId,
      appId: app.id,
      environmentId: environment.id,
      runId: run.id,
      type: 'RepositoryPush',
      phase: 'queued',
      status: 'info',
      message: commit.message,
      data: { sha: commit.sha, shortSha: commit.shortSha, author: commit.author, branch },
    })
    return { runId: run.id, deploymentId: null, environmentId: environment.id, phase: 'queued' }
  }

  // image-only application: redeploy whatever tag the config names
  const service = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, provisioned.serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
    .limit(1)
    .then((rows) => rows[0])
  if (!service) throw errors.internal('deploy service missing after provisioning')

  const deployment = await triggerDeployment(service, {
    environment: environment.slot,
    version: opts.sha?.slice(0, 12) ?? 'latest',
    commitSha: opts.sha ?? '',
    triggeredBy: { kind: 'manual', userId: opts.actorId ?? '' },
    createdBy: opts.actorId,
  })
  return { runId: null, deploymentId: deployment.id, environmentId: environment.id, phase: 'deploying' }
}

/** Environment to deploy to: the named one, else production, else the first. */
export async function resolveEnvironment(
  workspaceId: string,
  appId: string,
  environmentId?: string,
): Promise<AppEnvironmentRow> {
  const rows = await db
    .select()
    .from(appEnvironments)
    .where(and(eq(appEnvironments.appId, appId), eq(appEnvironments.workspaceId, workspaceId)))
    .orderBy(appEnvironments.order)
  if (rows.length === 0) throw errors.badRequest('no_environment', 'This application has no environments')
  if (environmentId) {
    const hit = rows.find((row) => row.id === environmentId)
    if (!hit) throw errors.notFound('app environment', environmentId)
    return hit
  }
  return rows.find((row) => row.slot === 'production') ?? rows[0]!
}
