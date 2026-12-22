import { and, eq } from 'drizzle-orm'
import { syncEnvironmentBranches } from './branch-sync.js'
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
import type { ReleaseRow } from '../pipelines/releases.js'
import { credentialsFor, ensurePullSecret, imageBaseForWorkspace, registryConfiguredFor } from './registry.js'
import { NEXT_CONFIG_FILES, nextStandaloneOf, readsStandalone } from './nextjs.js'
import {
  generatePipeline,
  IMAGE_STEP_NAME,
  imageStepInput,
  imageStepRunFor,
  PIPELINE_TEMPLATES,
  repairNextStandalone,
  repairNodeBaseImage,
  syncDockerignore,
  rewriteImageStep,
  type PipelineStepDef,
  type PipelineTemplate,
} from './templates.js'
import type { AppConfig, AppDetected } from './schemas.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'
import { emitAppEvent } from './timeline.js'
import { flushPendingVars } from './environments.js'
import {
  RUNTIMES_BY_TARGET,
  prebuiltImageOf,
  prebuiltTagOf,
  runtimeOf,
  runtimeSupportedBy,
  type AppRuntime,
  recipeOf,
  scriptDeployScript,
  staticDeployScript,
  type ScriptRecipe,
} from './recipes.js'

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

export function deployConfigFor(
  targetType: string,
  app: ApplicationRow,
  imageBase: string,
  cfg: AppConfig,
  namespace: string,
  targetConfig: Record<string, unknown> = {},
  /**
   * How far this environment's HOST port sits from the app's port, when another
   * environment of the same app already publishes that port on the same host
   * (applications/env-workload.ts). 0 = the shipped shape, byte for byte.
   */
  opts: { hostPortShift?: number } = {},
): Record<string, unknown> {
  const shift = opts.hostPortShift ?? 0
  // A prebuilt image listens where its author decided, or nowhere at all (a
  // worker, a connector). Guessing 3000 would publish a port nothing answers on.
  const prebuilt = prebuiltImageOf(cfg) !== null
  const port = cfg.port ?? (prebuilt ? undefined : 3000)
  const inherit = (key: string): string | undefined => {
    const value = targetConfig[key]
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }
  if (targetType === 'kubernetes') {
    return {
      namespace,
      deployment: app.slug,
      container: app.slug,
      image: `${imageBase}:{version}`,
      ...(port ? { port } : {}),
      // named by registry.ts and created at provision time. A prebuilt image is
      // not in our registry, so our pull secret says nothing about it.
      ...(prebuilt ? {} : { imagePullSecret: 'ibrahim-registry' }),
    }
  }
  /**
   * The hosted providers do not run our image — Vercel builds the repository
   * itself, and Railway points a service it already owns at a reference. So what
   * a deploy config carries for them is WHERE to deploy, not what to run, and
   * the answer lives on the target: one Vercel project (or one Railway service)
   * is one application, the way one k8s Deployment is.
   */
  if (targetType === 'vercel') {
    return {
      project: inherit('project') ?? app.slug,
      ...(inherit('teamId') ? { teamId: inherit('teamId') } : {}),
    }
  }
  if (targetType === 'railway') {
    return {
      // an image-backed Railway service gets the exact reference this release
      // published; the ids say which service and which of its environments
      image: `${imageBase}:{version}`,
      ...(inherit('serviceId') ? { serviceId: inherit('serviceId') } : {}),
      ...(inherit('environmentId') ? { environmentId: inherit('environmentId') } : {}),
    }
  }
  if (targetType === 'docker_swarm') {
    // a swarm target speaks services, not shell: the driver reads `{ service,
    // image }` and would have thrown on the ssh-shaped config this used to write
    return {
      service: app.slug,
      image: `${imageBase}:{version}`,
      ...(port ? { port, publishPort: port } : {}),
      replicas: 1,
    }
  }
  // ssh / agent. WHAT runs here is the app's own question (PLAN_13 S0): a
  // container is the default and the only thing that shipped before, but both
  // drivers execute arbitrary shell, so a process on the host and a folder of
  // static files are the same driver with a different script.
  if (prebuilt) {
    return {
      image: `${imageBase}:{version}`,
      ...(port ? { port } : {}),
      runtime: 'container',
      deployScript: prebuiltDeployScript(app.slug, imageBase, port, port ? port + shift : undefined),
    }
  }
  const runtime = runtimeOf(cfg)
  if (runtime === 'script') {
    const recipe = recipeOf(cfg)
    const stored = typeof cfg.deployScript === 'string' ? cfg.deployScript.trim() : ''
    return {
      // the port the unit is told to listen on when the config names none
      port: cfg.port ?? (recipe === 'java_jar' ? 8080 : port),
      runtime,
      scriptRecipe: recipe,
      // `custom` generates nothing — the operator's script IS the answer, and a
      // starting point they did not ask for is a script they must read before
      // they can delete it. An empty one fails the deploy with the driver's own
      // "requires { deployScript }", which is the honest message.
      deployScript:
        recipe === 'custom'
          ? stored
          : stored ||
            scriptDeployScript(recipe, {
              slug: app.slug,
              cfg,
              installDir: cfg.installDir ?? undefined,
              nextStandalone: nextStandaloneOf(app.detected as AppDetected | null, cfg),
            }),
    }
  }
  if (runtime === 'static') {
    return {
      runtime,
      deployScript:
        (typeof cfg.deployScript === 'string' && cfg.deployScript.trim()) ||
        staticDeployScript({ slug: app.slug, cfg, installDir: cfg.installDir ?? undefined, webRoot: cfg.webRoot ?? undefined }),
    }
  }
  return {
    image: `${imageBase}:{version}`,
    port,
    runtime: 'container',
    deployScript: sshDeployScript(app.slug, imageBase, port ?? 3000, (port ?? 3000) + shift),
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

export function sshDeployScript(slug: string, imageBase: string, port: number, hostPort: number = port): string {
  const identityFlags = IDENTITY_ENV_KEYS.map((key) => `-e ${key}="$${key}"`).join(' ')
  return [
    `docker pull ${imageBase}:{version}`,
    `docker rm -f ${slug} || true`,
    `docker run -d --name ${slug} --restart unless-stopped -p ${hostPort}:${port} ` +
      `${identityFlags} --label ibrahim.app-id="$IBRAHIM_APP_ID" ${imageBase}:{version}`,
  ].join('\n')
}

/**
 * The ssh / agent script for an image built somewhere else.
 *
 * It differs from `sshDeployScript` in the one way that matters for software
 * nobody here wrote: the application's VARIABLES reach the container. An image
 * we built is configured by its own code and reads the identity block; a
 * Debezium or a Postgres is configured by environment and nothing else, so one
 * that started without it would start wrong. The drivers export every variable
 * into the script's shell and name them in `IBRAHIM_ENV_KEYS`; `-e KEY` with no
 * value forwards each one, which keeps the values off the command line and out
 * of `ps`.
 */
export function prebuiltDeployScript(
  slug: string,
  imageBase: string,
  port: number | undefined,
  hostPort: number | undefined = port,
): string {
  const identityFlags = IDENTITY_ENV_KEYS.map((key) => `-e ${key}="$${key}"`).join(' ')
  const publish = port ? `-p ${hostPort ?? port}:${port} ` : ''
  return [
    `docker pull ${imageBase}:{version}`,
    `docker rm -f ${slug} || true`,
    `env_flags=""`,
    `for key in \${IBRAHIM_ENV_KEYS:-}; do env_flags="$env_flags -e $key"; done`,
    `docker run -d --name ${slug} --restart unless-stopped ${publish}` +
      `$env_flags ${identityFlags} --label ibrahim.app-id="$IBRAHIM_APP_ID" ${imageBase}:{version}`,
  ].join('\n')
}

/**
 * PLAN_13 S0 — refuse a (runtime, target) pair the driver cannot honour, at the
 * moment it is written rather than at the moment it would fail.
 *
 * PLAN_11 R3's `honored: false` precedent does not extend here. An approximated
 * traffic split is still a deploy; "a bare process on Kubernetes" approximates
 * nothing — the driver speaks Deployments and has nowhere to put a shell script,
 * so accepting it would store a configuration whose only possible outcome is a
 * failed release at 3am.
 */
export async function assertRuntimeCompatible(
  workspaceId: string,
  runtime: AppRuntime,
  targetId: string | null | undefined,
): Promise<void> {
  if (!targetId) return
  const target = await loadTarget(workspaceId, targetId).catch(() => null)
  if (!target) return
  if (runtimeSupportedBy(runtime, target.type)) return
  const allowed = (RUNTIMES_BY_TARGET[target.type] ?? ['container']).join(', ')
  throw errors.badRequest(
    'runtime_unsupported',
    `A ${target.type} target cannot run "${runtime}". ${target.name} supports: ${allowed}.`,
  )
}

/**
 * A prebuilt image and a repository are two answers to "where does the thing
 * that runs come from", and an application gets one. Refused at write time: an
 * app carrying both would build an image on every push and deploy a different
 * one, and nothing on any screen would say which.
 */
export function assertPrebuiltConfig(cfg: unknown, hasRepository: boolean): void {
  if (!prebuiltImageOf(cfg)) return
  if (hasRepository) {
    throw errors.badRequest(
      'image_source_conflict',
      'An application runs a prebuilt image or builds a repository, not both. Remove `config.image`, or do not connect a repository.',
    )
  }
  if (runtimeOf(cfg) !== 'container') {
    throw errors.badRequest('image_needs_container_runtime', 'A prebuilt image can only run as a container.')
  }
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
  app = await backfillNextStandalone(app)
  const cfg = (app.config ?? {}) as AppConfig
  const runtime = runtimeOf(cfg)
  // PLAN_13 S0 — a registry is only in the path when an IMAGE is what ships. A
  // pm2 or systemd deploy publishes an artifact and the host fetches it, so
  // demanding REGISTRY_SERVER here would refuse the one shape that needs no
  // container infrastructure at all.
  //
  // The same is true of a prebuilt image: it is pulled from wherever it already
  // lives, by a host that either can reach it or cannot, and our registry is not
  // part of that conversation.
  const prebuiltImage = prebuiltImageOf(cfg)
  const needsRegistry = !prebuiltImage && (runtime === 'container' || runtime === 'managed')
  const hasRegistry = await registryConfiguredFor(app.workspaceId)
  if (needsRegistry && !hasRegistry) {
    throw errors.badRequest(
      'registry_unconfigured',
      'No container registry is configured. Add one under Settings → Container registry so built images can be pushed and pulled.',
    )
  }
  // a placeholder, never used by a non-container pipeline or deploy config —
  // `buildSteps` emits no docker step and `deployConfigFor` writes no image
  const imageBase =
    prebuiltImage ?? (hasRegistry ? await imageBaseForWorkspace(app.workspaceId, app.slug) : `local/${app.slug}`)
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
    // Railway names a service and one of its environments, and neither can be
    // guessed. Refusing here points at the field to fill; letting it through
    // would fail mid-deploy with a driver message about a config nobody wrote.
    if (target.type === 'railway') {
      const tcfg = (target.config as Record<string, unknown> | null) ?? {}
      if (typeof tcfg.serviceId !== 'string' || typeof tcfg.environmentId !== 'string') {
        throw errors.badRequest(
          'railway_ids_required',
          `Deploy target "${target.name}" has no Railway service and environment id. ` +
            'Add them to the target under Deployments → Targets before deploying an application onto it.',
        )
      }
    }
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
        deployConfig: deployConfigFor(
          target.type,
          app,
          imageBase,
          cfg,
          namespace,
          (target.config as Record<string, unknown> | null) ?? {},
        ),
        autoRollback: true,
        createdBy: actorId,
      })
      .returning()
    if (!service) throw errors.internal('deploy service insert failed')
    serviceId = service.id
    created = true

    if (target.type === 'kubernetes' && !prebuiltImage) {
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
  // Variables typed before a service existed were waiting in the vault — they
  // become real rows now, so the first deployment already runs with them. Run on
  // every pass, not only when the service was just created: an application can
  // also gain its service by being linked to an existing one.
  await flushPendingVars({ ...app, serviceId: serviceId! })

  // A service provisioned before the telemetry seam existed still runs a script with
  // no identity block, so its container would emit logs and spans that correlate to
  // no application. Rewriting it is safe precisely BECAUSE the script is generated:
  // the moment it stops looking like the one we wrote, it is left alone.
  // a prebuilt application's image is a setting somebody can change; every
  // reconcile below assumes an image WE name, and is skipped for one we do not
  if (prebuiltImage) {
    await reconcilePrebuiltImage(app, serviceId!, prebuiltImage, cfg)
    return { app, serviceId: serviceId!, imageBase, created }
  }
  await backfillIdentityScript(app, serviceId!, imageBase, cfg)
  // a swarm service provisioned before the shape above was written carries a
  // deployScript no swarm driver reads — it fails at deploy, every time. Same
  // rule as the script backfill: repaired only while it still looks like ours.
  await backfillSwarmConfig(app, serviceId!, imageBase, cfg)
  // PLAN_13 S0 — the service is created once, but the runtime is a decision
  // somebody can revisit. Rewritten only while the stored script is still the
  // one we generated: the moment an operator has edited it, their script is the
  // answer and a "reconcile" that discarded it would be data loss.
  await reconcileRuntimeConfig(app, serviceId!, imageBase, cfg)
  // The registry is a workspace setting somebody can change, but the image name
  // was written into the service and the pipeline once. Left alone, the build
  // keeps pushing to the old path and the cluster keeps pulling from it.
  if (needsRegistry && hasRegistry) await reconcileImageBase(app, serviceId!, imageBase)
  await reconcilePort(app, serviceId!, cfg)
  await repairGeneratedDockerfile(app, cfg)

  // ---- pipeline definition + webhook
  if (app.projectId) {
    const project = await loadProject(app.workspaceId, app.projectId)
    const source = project.pipelineSource as { type: string; chosen?: boolean }
    // `yaml` is also the default every project is created with, and that one is
    // replaced. A repository file somebody deliberately went back to (`chosen`,
    // written by returnToRepositoryPipeline) is theirs and is never regenerated.
    if (source.type !== 'visual' && !source.chosen) {
      const template: PipelineTemplate = PIPELINE_TEMPLATES.includes(cfg.template as PipelineTemplate)
        ? (cfg.template as PipelineTemplate)
        : 'simple'
      const { definition } = generatePipeline(template, {
        imageRef: `${imageBase}:{version}`,
        runtime: runtimeOf(cfg),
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
      // the generator knows one environment; the app may have several
      await syncEnvironmentBranches(app)
      created = true
    }
    // push → deploy after the first run; provider unreachable must not block it
    if (!project.providerWebhookId) {
      await installWebhook(project.id, app.workspaceId).catch(() => undefined)
    }
  }

  return { app, serviceId: serviceId!, imageBase, created }
}

/**
 * Follow a changed registry: point the deploy config's `image` and the
 * pipeline's build/publish tags at the current image base.
 *
 * Only a reference that still has the shape we generate — `<anything>/<slug>:{version}`,
 * or the registry-less `<slug>:{version}` — is rewritten. A name somebody typed
 * is theirs. Both sides move together on purpose: one without the other is a
 * build that publishes an image the deploy never asks for.
 */
async function reconcileImageBase(app: ApplicationRow, serviceId: string, imageBase: string): Promise<void> {
  const want = `${imageBase}:{version}`
  const ours = (ref: unknown): ref is string =>
    typeof ref === 'string' &&
    ref !== want &&
    (ref === `${app.slug}:{version}` || ref.endsWith(`/${app.slug}:{version}`))

  const [service] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
    .limit(1)
  const deployConfig = (service?.deployConfig as Record<string, unknown> | null) ?? {}
  if (service && ours(deployConfig.image)) {
    await db
      .update(servicesDeploy)
      .set({ deployConfig: { ...deployConfig, image: want } })
      .where(eq(servicesDeploy.id, serviceId))
  }

  if (!app.projectId) return
  const project = await loadProject(app.workspaceId, app.projectId)
  const source = project.pipelineSource as {
    type: string
    definition?: { jobs?: { steps?: { uses?: string; with?: Record<string, unknown> }[] }[] }
  }
  if (source.type !== 'visual' || !Array.isArray(source.definition?.jobs)) return
  let changed = false
  let jobs = source.definition.jobs.map((job) => ({
    ...job,
    steps: (job.steps ?? []).map((step) => {
      if ((step.uses !== 'docker-build' && step.uses !== 'docker-push') || !ours(step.with?.tags)) return step
      changed = true
      return { ...step, with: { ...step.with, tags: want } }
    }),
  }))
  if (!changed) return
  await db
    .update(projects)
    .set({ pipelineSource: { ...source, definition: { ...source.definition, jobs } } })
    .where(eq(projects.id, project.id))
}

/**
 * Follow a prebuilt application whose image or port was edited after its
 * service was written.
 *
 * Same entitlement as every other reconcile here: the stored config is replaced
 * only while it is still exactly what we would have generated from the image
 * and port it records. A script an operator has added a volume or a network to
 * is theirs, and stays.
 */
async function reconcilePrebuiltImage(
  app: ApplicationRow,
  serviceId: string,
  image: string,
  cfg: AppConfig,
): Promise<void> {
  const [service] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
    .limit(1)
  if (!service?.targetId) return
  const deployConfig = (service.deployConfig as Record<string, unknown> | null) ?? {}
  const had = typeof deployConfig.image === 'string' ? deployConfig.image : ''
  const hadPort = typeof deployConfig.port === 'number' ? deployConfig.port : undefined
  const wantPort = cfg.port ?? undefined
  if (had === `${image}:{version}` && hadPort === wantPort) return
  if (!had.endsWith(':{version}')) return

  const script = deployConfig.deployScript
  if (typeof script === 'string') {
    const generatedBefore = prebuiltDeployScript(app.slug, had.slice(0, -':{version}'.length), hadPort)
    if (script.trim() !== generatedBefore.trim()) return
  }
  const target = await loadTarget(app.workspaceId, service.targetId).catch(() => null)
  if (!target) return
  const namespace = typeof deployConfig.namespace === 'string' ? deployConfig.namespace : 'default'
  const health = service.healthCheck as { type?: string; port?: number } | null
  await db
    .update(servicesDeploy)
    .set({
      deployConfig: deployConfigFor(target.type, app, image, cfg, namespace, (target.config ?? {}) as Record<string, unknown>),
      ...(health?.type === 'tcp' && health.port === hadPort && wantPort ? { healthCheck: { ...health, port: wantPort } } : {}),
    })
    .where(eq(servicesDeploy.id, serviceId))
}

/**
 * A pipeline generated while `engines.node` was pasted straight into the image
 * tag carries `FROM node:>=18-slim` in its stored definition, and fails every
 * build with "invalid reference format". The definition is written once, so
 * fixing the generator alone would leave those applications broken forever.
 */
async function repairGeneratedDockerfile(app: ApplicationRow, cfg: AppConfig): Promise<void> {
  if (!app.projectId) return
  const project = await loadProject(app.workspaceId, app.projectId)
  const source = project.pipelineSource as {
    type: string
    definition?: { jobs?: { steps?: PipelineStepDef[] }[] }
  }
  if (source.type !== 'visual' || !Array.isArray(source.definition?.jobs)) return
  let changed = false
  // a Vite image generated before `reachableViteStart` starts `vite preview` on
  // loopback, where no probe reaches it; moved only while the lines are ours
  const imageInput = imageStepInput(cfg, (app.detected ?? {}) as AppDetected, runtimeOf(cfg))
  const viteWas = imageStepRunFor(imageInput, { viteReachable: false })
  const viteWant = imageStepRunFor(imageInput)
  let jobs = source.definition.jobs.map((job) => ({
    ...job,
    steps: (job.steps ?? []).map((step) => {
      if (typeof step.run !== 'string') return step
      let run = repairNodeBaseImage(step.run)
      if (step.name === IMAGE_STEP_NAME && viteWant !== null && viteWas !== viteWant) {
        run = rewriteImageStep(run, viteWas, viteWant) ?? run
      }
      if (run === step.run) return step
      changed = true
      return { ...step, run }
    }),
  }))
  // after the base-image repair, so the Dockerfile it reads already has a plain major
  const standalone = nextStandaloneOf(app.detected as AppDetected | null, cfg)
    ? repairNextStandalone(jobs, { rootDir: cfg.rootDir ?? '', runtime: runtimeOf(cfg) })
    : null
  if (standalone) {
    jobs = standalone
    changed = true
  }
  // last, so it reads the Dockerfile the repairs above left: a generated image
  // step stored before the generator wrote a `.dockerignore` sent the whole
  // built checkout (`.git`, `.next/cache`) to the Docker host on every build
  jobs = jobs.map((job) => ({
    ...job,
    steps: (job.steps ?? []).map((step) => {
      if (step.name !== IMAGE_STEP_NAME || typeof step.run !== 'string') return step
      const run = syncDockerignore(step.run)
      if (run === null) return step
      changed = true
      return { ...step, run }
    }),
  }))
  if (!changed) return
  await db
    .update(projects)
    .set({ pipelineSource: { ...source, definition: { ...source.definition, jobs } } })
    .where(eq(projects.id, project.id))
}

/**
 * nextjs.ts — an application detected before `nextStandalone` existed has no
 * answer stored, which reads as "not standalone", so none of the standalone
 * handling would ever reach it without somebody pressing re-detect. The
 * question is one file read, so it is asked here, once: the answer (true OR
 * false) is written back and the next provision skips this. A read that fails
 * stores nothing and is asked again on the next deploy.
 */
async function backfillNextStandalone(app: ApplicationRow): Promise<ApplicationRow> {
  const detected = (app.detected ?? {}) as AppDetected & { nextStandalone?: unknown }
  if (detected.framework !== 'nextjs' || typeof detected.nextStandalone === 'boolean' || !app.projectId) return app
  try {
    const project = await loadProject(app.workspaceId, app.projectId)
    const driver = await driverForProject(project)
    const root = ((app.config ?? {}) as AppConfig).rootDir?.replace(/^\/+|\/+$/g, '') ?? ''
    const texts = await Promise.all(
      NEXT_CONFIG_FILES.map((file) => driver.fetchFile(project.repo, project.defaultBranch, root ? `${root}/${file}` : file)),
    )
    const next = { ...detected, nextStandalone: texts.some((text) => readsStandalone(text)) }
    await db.update(applications).set({ detected: next }).where(eq(applications.id, app.id))
    return { ...app, detected: next }
  } catch {
    return app
  }
}

/**
 * The port is a setting somebody can correct after the first deploy — usually
 * because the app turned out to listen somewhere else. The service keeps its own
 * copy (`deployConfig.port`, and the TCP health check made from it), which the
 * kubernetes driver reads to move the probe and the Service.
 */
async function reconcilePort(app: ApplicationRow, serviceId: string, cfg: AppConfig): Promise<void> {
  if (!cfg.port) return
  const [service] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
    .limit(1)
  if (!service?.targetId) return
  const deployConfig = (service.deployConfig as Record<string, unknown> | null) ?? {}
  const had = deployConfig.port
  // a config with no numeric port (a script, a manifest, a hosted provider) has
  // nothing of ours to move
  if (typeof had !== 'number' || had === cfg.port) return
  const target = await loadTarget(app.workspaceId, service.targetId).catch(() => null)
  if (target?.type !== 'kubernetes') return
  const health = service.healthCheck as { type?: string; port?: number } | null
  await db
    .update(servicesDeploy)
    .set({
      deployConfig: { ...deployConfig, port: cfg.port },
      ...(health?.type === 'tcp' && health.port === had ? { healthCheck: { ...health, port: cfg.port } } : {}),
    })
    .where(eq(servicesDeploy.id, serviceId))
}

async function reconcileRuntimeConfig(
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
  if (!service?.targetId) return
  const deployConfig = (service.deployConfig as Record<string, unknown> | null) ?? {}
  const want = runtimeOf(cfg)
  // absent reads as `container` — every service written before PLAN_13
  const have = runtimeOf(deployConfig)
  const recipe = recipeOf(cfg)
  if (have === want && deployConfig.scriptRecipe === (want === 'script' ? recipe : undefined)) return

  const target = await loadTarget(app.workspaceId, service.targetId).catch(() => null)
  if (!target) return
  if (!runtimeSupportedBy(want, target.type)) {
    throw errors.badRequest(
      'runtime_unsupported',
      `A ${target.type} target cannot run "${want}". Change the runtime or the deploy target.`,
    )
  }

  // is the stored script still ours? compare against what we WOULD have written
  // for the runtime currently recorded, which is the only thing we are entitled
  // to replace
  const stored = typeof deployConfig.deployScript === 'string' ? deployConfig.deployScript : ''
  const generatedBefore =
    have === 'script'
      ? scriptDeployScript((deployConfig.scriptRecipe as ScriptRecipe) ?? 'pm2', {
          slug: app.slug,
          cfg,
          installDir: cfg.installDir ?? undefined,
          nextStandalone: nextStandaloneOf(app.detected as AppDetected | null, cfg),
        })
      : have === 'static'
        ? staticDeployScript({ slug: app.slug, cfg, installDir: cfg.installDir ?? undefined, webRoot: cfg.webRoot ?? undefined })
        : sshDeployScript(app.slug, imageBase, cfg.port ?? 3000)
  if (stored && stored.trim() !== generatedBefore.trim()) return

  const namespace = typeof deployConfig.namespace === 'string' ? deployConfig.namespace : app.slug
  await db
    .update(servicesDeploy)
    .set({
      deployConfig: deployConfigFor(target.type, app, imageBase, cfg, namespace, (target.config ?? {}) as Record<string, unknown>),
    })
    .where(eq(servicesDeploy.id, serviceId))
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

/**
 * Rewrite a `docker_swarm` service that was provisioned with the ssh shape.
 *
 * Safe precisely BECAUSE the old config is generated: the moment it stops
 * looking like the one we wrote — a service name already set, or a deploy script
 * somebody edited — it is left alone.
 */
async function backfillSwarmConfig(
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
  // the service knows its own target, which is also the only reading that stays
  // right when an environment is repointed after provisioning
  if (!service.targetId) return
  const target = await loadTarget(app.workspaceId, service.targetId).catch(() => null)
  if (target?.type !== 'docker_swarm') return
  const deployConfig = (service.deployConfig as Record<string, unknown> | null) ?? {}
  if (typeof deployConfig.service === 'string' && deployConfig.service) return
  const script = deployConfig.deployScript
  if (typeof script !== 'string' || !script.includes(`docker run -d --name ${app.slug}`)) return

  const port = cfg.port ?? 3000
  const { deployScript: _dropped, ...rest } = deployConfig
  await db
    .update(servicesDeploy)
    .set({
      deployConfig: {
        ...rest,
        service: app.slug,
        image: `${imageBase}:{version}`,
        port,
        publishPort: typeof rest.publishPort === 'number' ? rest.publishPort : port,
        replicas: typeof rest.replicas === 'number' ? rest.replicas : 1,
      },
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
  opts: { actorId: string | null; branch?: string; sha?: string; tag?: string; release?: ReleaseRow; noCache?: boolean },
): Promise<DeployResult> {
  const provisioned = await provisionApplication(app, environment, opts.actorId)
  if (opts.release) return promoteRelease(app, environment, provisioned.serviceId, opts.release, opts.actorId)
  const target = app
  // No branch asked for: the environment's own branch when it names one
  // (staging → `staging`), the repository default when it is a glob.
  const envBranch = /[*?[\]{}]/.test(environment.branchPattern) ? null : environment.branchPattern || null

  await emitAppEvent({
    workspaceId: app.workspaceId,
    appId: app.id,
    environmentId: environment.id,
    type: 'DeploymentRequested',
    phase: 'queued',
    status: 'running',
    message: `Deploy to ${environment.name} requested`,
    data: { environment: environment.slot, branch: opts.branch ?? envBranch ?? environment.branchPattern },
  })

  if (target.projectId) {
    const project = await loadProject(app.workspaceId, target.projectId)
    const driver = await driverForProject(project)
    let branch = opts.branch ?? envBranch ?? project.defaultBranch
    let commit: CommitRef
    if (opts.sha) {
      const c = await driver.getCommit(project.repo, opts.sha)
      commit = { sha: c.sha, shortSha: c.shortSha, message: c.message, author: c.author, authorAvatar: c.authorAvatar, branch }
    } else {
      let [head] = await driver.listCommits(project.repo, branch, 1).catch((err) => {
        if (opts.branch || branch === project.defaultBranch) throw err
        return []
      })
      // the environment's branch was a default nobody created (`staging` on a
      // repo with only `main`) — build the repository default, as before
      if (!head && !opts.branch && branch !== project.defaultBranch) {
        branch = project.defaultBranch
        ;[head] = await driver.listCommits(project.repo, branch, 1)
      }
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
    if (opts.noCache) commit.noCache = true
    // the run carries the environment the caller deployed to — the pipeline's
    // own deploy step names the one it was provisioned for (pipelines/runner.ts → deployTargetFor)
    const run = await enqueuePipelineRun(project, 'manual', commit, environment.slot)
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
    // a prebuilt application's version IS the tag: the one asked for, else the
    // one it is configured with. Anything else keeps the old behaviour.
    version: prebuiltImageOf(app.config)
      ? (opts.tag ?? prebuiltTagOf(app.config))
      : (opts.sha?.slice(0, 12) ?? 'latest'),
    commitSha: opts.sha ?? '',
    triggeredBy: { kind: 'manual', userId: opts.actorId ?? '' },
    createdBy: opts.actorId,
  })
  return { runId: null, deploymentId: deployment.id, environmentId: environment.id, phase: 'deploying' }
}

/**
 * The release another environment already runs, deployed here as built — the
 * same image, nothing compiled again (PLAN_11 §22). Refused for a revoked
 * release or one this application's pipeline did not produce.
 */
export function assertPromotable(app: ApplicationRow, release: ReleaseRow): void {
  if (release.status === 'revoked') {
    throw errors.conflict('release_revoked', `Release #${release.number} was revoked and cannot be deployed`)
  }
  if (!app.projectId || release.projectId !== app.projectId) {
    throw errors.badRequest('release_project_mismatch', `Release #${release.number} was not built by this application`)
  }
}

async function promoteRelease(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  serviceId: string,
  release: ReleaseRow,
  actorId: string | null,
): Promise<DeployResult> {
  assertPromotable(app, release)
  const [service] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
    .limit(1)
  if (!service) throw errors.internal('deploy service missing after provisioning')

  await emitAppEvent({
    workspaceId: app.workspaceId,
    appId: app.id,
    environmentId: environment.id,
    type: 'DeploymentRequested',
    phase: 'queued',
    status: 'running',
    message: `Promote release #${release.number} (${release.version}) to ${environment.name}`,
    data: { environment: environment.slot, releaseId: release.id, version: release.version },
  })
  const deployment = await triggerDeployment(service, {
    environment: environment.slot,
    version: release.version,
    commitSha: release.commitSha,
    releaseId: release.id,
    triggeredBy: { kind: 'manual', userId: actorId ?? '' },
    createdBy: actorId,
  })
  return { runId: release.runId, deploymentId: deployment.id, environmentId: environment.id, phase: 'deploying' }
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
