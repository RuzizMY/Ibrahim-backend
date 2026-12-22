import { Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { and, eq } from 'drizzle-orm'
import type { Job } from 'bullmq'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { deployments, servicesDeploy } from '../../db/schema/deployments.js'
import { artifacts as artifactRows, releases } from '../../db/schema/pipelines.js'
import { s3Configured, signedGetUrl } from '../../lib/storage.js'
import { emitEvent } from '../../events/index.js'
import { runArchive } from '../../telemetry-store/index.js'
import { vault } from '../../lib/vault.js'
import type { QueuePayloads } from '../../queue/types.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { createRedis } from '../../redis.js'
import {
  makeMasker,
  registerBaseSecretsProvider,
  registerDeployHandler,
  registerExtraSecretsProvider,
} from '../pipelines/runner.js'
// PLAN_6 A2 timeline seam — additive emits at the existing transitions
import { emitForService } from '../applications/timeline.js'
import { runSecretsFor } from '../applications/registry.js'
// PLAN_6 × PLAN_7 — an app-owned service deploys with its telemetry identity, and
// registers with observe the moment it is live. Both are additive and best-effort.
import { onAppDeploymentHealthy } from '../applications/metrics.js'
import { workloadForEnvironment } from '../applications/env-workload.js'
import { ensureEnvironmentNamespace } from '../applications/env-namespace.js'
import { retestOnDeploy } from '../pentest/auto-assess.js'
import { containerResources, resourcesForService } from '../applications/scaling.js'
import { resilienceForService } from '../applications/resilience.js'
import { appIdentityForService } from '../applications/telemetry.js'
import { markVolumesApplied, volumesForService } from '../applications/storage.js'
import { describeObservation, judge, observe, type CanaryVerdict } from './canary.js'
import { analyzeRumCanary } from '../rum/canary.js'
import {
  prepareAwsAlbCanary,
  promoteAwsAlb,
  routerCanarySteps,
  setAwsAlbTraffic,
  trafficRouterFor,
  type TrafficRouterConfig,
} from './traffic-router.js'
import {
  deployDrivers,
  type DeployArtifact,
  type DeployContext,
  type DeployLogSink,
  type TrafficShift,
} from './drivers.js'
import {
  findRollbackCandidate,
  loadServiceDeploy,
  resolveEnvVars,
  resolveGroupSecrets,
  triggerDeployment,
  type DeploymentRow,
  type ServiceDeployRow,
} from './service.js'
import {
  environmentSchema,
  type CanaryAnalysisConfig,
  type CanaryConfig,
  type HealthCheckConfig,
  type TargetSecrets,
  type TriggeredBy,
} from './schemas.js'

const log = pino({ name: 'deploy-runner', level: config.LOG_LEVEL })

/**
 * Deployment runner (§13.3, plan 10 task 3): status machine
 * pending → in_progress → healthy | unhealthy | failed, log lines streamed to
 * `deployment:{id}` and archived to ES, health-check monitor with
 * failureThreshold, canary step progression + blue/green promote, auto- and
 * manual rollback as a NEW deployment. Per-job isolation: never throws.
 */

// worker-side singletons — the worker process has no Fastify app decoration
let runnerRedis: Redis | null = null
function redis(): Redis {
  if (!runnerRedis) runnerRedis = createRedis('deploy-runner')
  return runnerRedis
}

export function closeDeploymentRunner(): void {
  runnerRedis?.disconnect()
  runnerRedis = null
}

const nowIso = (): string => new Date().toISOString()

/**
 * Set by `POST /deployments/:id/cancel`. The runner polls it into `ctx.isCanceled`,
 * which every driver already checks between its steps.
 */
export const deployCancelKey = (deploymentId: string): string => `deploy-cancel:${deploymentId}`
const CANCEL_POLL_MS = 3000

// ---- log plumbing (mirrors the pipeline RunLog, §22.7 scrubbed) ---------------------

interface DeployLogLine {
  stream: 'stdout' | 'stderr' | 'system'
  line: string
  t: string
}

class DeployLog {
  readonly lines: DeployLogLine[] = []
  constructor(
    private readonly r: Redis,
    private readonly deploymentId: string,
    private readonly mask: (line: string) => string,
  ) {}

  write(stream: DeployLogLine['stream'], raw: string): void {
    const entry: DeployLogLine = { stream, line: this.mask(raw), t: nowIso() }
    if (this.lines.length < config.DEPLOY_LOG_MAX_LINES) this.lines.push(entry)
    // fire-and-forget: log streaming must never fail the deployment
    void publishRealtimeEvent(this.r, `deployment:${this.deploymentId}`, entry, 'log').catch(() => {})
  }

  status(payload: Record<string, unknown>): void {
    void publishRealtimeEvent(this.r, `deployment:${this.deploymentId}`, payload, 'status').catch(() => {})
  }
}

// ---- health-check monitor (§13.3) ---------------------------------------------------

async function probeOnce(hc: NonNullable<HealthCheckConfig>, host: string): Promise<boolean> {
  if (hc.type === 'http') {
    try {
      const res = await fetch(`http://${host}:${hc.port}${hc.path}`, {
        signal: AbortSignal.timeout(config.DEPLOY_PROBE_TIMEOUT_MS),
      })
      return res.ok
    } catch {
      return false
    }
  }
  // tcp: a completed connect is a pass
  return new Promise((resolve) => {
    const socket = new Socket()
    const done = (ok: boolean): void => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(config.DEPLOY_PROBE_TIMEOUT_MS, () => done(false))
    socket.once('error', () => done(false))
    socket.connect(hc.port, host, () => done(true))
  })
}

/** probe origin: explicit hc.host, else the ssh target host, else deployConfig.healthHost */
function probeHost(ctx: DeployContext, hc: NonNullable<HealthCheckConfig>): string | null {
  if (hc.host) return hc.host
  const targetCfg = (ctx.target.config as Record<string, unknown> | null) ?? {}
  if (ctx.target.type === 'ssh' && typeof targetCfg.host === 'string') return targetCfg.host
  const deployCfg = (ctx.service.deployConfig as Record<string, unknown> | null) ?? {}
  if (typeof deployCfg.healthHost === 'string' && deployCfg.healthHost) return deployCfg.healthHost
  return null
}

/**
 * Watch health for `windowMs` (0 = a single confirming pass). Returns false as
 * soon as `failureThreshold` consecutive probes fail; true when the window
 * elapses (or the first pass, for a zero window) without hitting it.
 */
async function watchHealth(ctx: DeployContext, hc: NonNullable<HealthCheckConfig>, windowMs: number): Promise<boolean> {
  const host = probeHost(ctx, hc)
  if (!host) {
    ctx.log('system', 'health check configured but no reachable host — relying on driver rollout status')
    return true
  }
  const end = Date.now() + windowMs
  let fails = 0
  for (;;) {
    const ok = await probeOnce(hc, host)
    if (ok) {
      fails = 0
      if (Date.now() >= end) return true
    } else {
      fails++
      ctx.log('system', `health check failed (${fails}/${hc.failureThreshold}) ${hc.type}://${host}:${hc.port}`)
      if (fails >= hc.failureThreshold) return false
    }
    await sleep(hc.intervalSeconds * 1000)
  }
}

// ---- canary analysis (PLAN_11 R3 §27) ------------------------------------------------

/**
 * Judge one canary step against the telemetry gathered while it held.
 *
 * `inconclusive` is a first-class outcome, not a soft pass: below `minSamples`
 * the step keeps waiting (up to `maxExtraHoldMinutes`) for enough traffic to
 * mean something. Only when that runs out does `onInconclusive` decide, and it
 * defaults to failing — a release nobody could verify must not become a release
 * that shipped because nothing objected.
 */
async function analyzeStep(
  ctx: DeployContext,
  logger: DeployLog,
  cfg: CanaryAnalysisConfig,
  window: { start: Date; end: Date },
  deployStartedAt: Date,
): Promise<CanaryVerdict> {
  const scope = {
    workspaceId: ctx.deployment.workspaceId,
    service: cfg.service ?? ctx.service.slug,
    environment: ctx.deployment.environment,
  }
  const baseline = await observe({
    ...scope,
    from: new Date(deployStartedAt.getTime() - cfg.baselineMinutes * 60_000),
    to: deployStartedAt,
  })
  logger.write('system', `baseline (${cfg.baselineMinutes}m before this deploy): ${describeObservation(baseline)}`)

  const deadline = Date.now() + cfg.maxExtraHoldMinutes * 60_000
  for (;;) {
    const observed = await observe({ ...scope, from: window.start, to: new Date() })
    const verdict = judge(observed, baseline.source === 'none' ? null : baseline, cfg)
    if (verdict.outcome !== 'inconclusive') return verdict
    logger.write('system', `canary analysis inconclusive: ${verdict.reason}`)
    if (Date.now() >= deadline || cfg.maxExtraHoldMinutes === 0) return verdict
    // hold, do not promote. A quiet service gets more time, never a free pass.
    logger.write('system', `holding at the current weight for more traffic (up to ${cfg.maxExtraHoldMinutes}m)`)
    await sleep(Math.min(30_000, Math.max(5_000, deadline - Date.now())))
    if (ctx.isCanceled?.()) return verdict
  }
}

/** PLAN_11 R3 §44 — every weight change is an event, honoured or approximated. */
async function emitTrafficShifted(
  ctx: DeployContext,
  shift: TrafficShift,
  stepLabel: string,
): Promise<void> {
  emitEvent({
    workspaceId: ctx.deployment.workspaceId,
    kind: 'deployment.traffic_shifted',
    resourceType: 'deployment',
    resourceId: ctx.deployment.id,
    payload: {
      serviceId: ctx.service.id,
      service: ctx.service.slug,
      environment: ctx.deployment.environment,
      version: ctx.deployment.version,
      weightPct: shift.weightPct,
      routing: shift.routing,
      honored: shift.honored,
    },
  })
  await emitForService(ctx.service.id, {
    deploymentId: ctx.deployment.id,
    type: 'TrafficShifted',
    phase: 'deploying',
    status: 'running',
    // an approximated weight says so here too — the timeline is the thing people
    // read afterwards to work out what actually happened
    message: shift.honored
      ? `${stepLabel}: ${shift.weightPct}% of traffic on ${ctx.deployment.version}`
      : `${stepLabel}: ${shift.detail}`,
    data: { weightPct: shift.weightPct, routing: shift.routing, honored: shift.honored, detail: shift.detail },
  })
}

// ---- processor ----------------------------------------------------------------------

export async function processDeployment(job: Pick<Job<QueuePayloads['deployments']>, 'data'>): Promise<void> {
  const { deploymentId } = job.data
  try {
    await executeDeployment(deploymentId)
  } catch (err) {
    log.error({ err: (err as Error).message, deploymentId }, 'deployment escaped')
    await db
      .update(deployments)
      .set({ status: 'failed', error: (err as Error).message, finishedAt: nowIso() })
      .where(and(eq(deployments.id, deploymentId), eq(deployments.status, 'in_progress')))
      .catch(() => {})
  }
}

async function patchDeployment(id: string, patch: Partial<typeof deployments.$inferInsert>): Promise<void> {
  await db.update(deployments).set(patch).where(eq(deployments.id, id))
}

function emitDeploymentEvent(deployment: DeploymentRow, service: ServiceDeployRow, kind: string): void {
  emitEvent({
    workspaceId: deployment.workspaceId,
    kind,
    resourceType: 'deployment',
    resourceId: deployment.id,
    payload: {
      serviceId: service.id,
      serviceName: service.name,
      // slug too: a monitored service correlates deployments by `payload.service`
      // matching its own slug, which survives a display-name change
      service: service.slug,
      environment: deployment.environment,
      version: deployment.version,
      commitSha: deployment.commitSha,
      strategy: deployment.strategy,
      triggeredBy: (deployment.triggeredBy as TriggeredBy).kind,
    },
  })
}

async function executeDeployment(deploymentId: string): Promise<void> {
/**
 * The image the deployment's release pushed, by tag and by digest. A rollback
 * carries the OLD release's id, so it gets the old digest too — the tag alone
 * may have been overwritten since.
 *
 * Never fatal: without it the kubernetes driver falls back to pulling the tag
 * with `imagePullPolicy: Always`.
 */
async function releaseImageForDeploy(deployment: DeploymentRow): Promise<DeployContext['releaseImage']> {
  if (!deployment.releaseId) return undefined
  const [row] = await db
    .select({ ref: releases.imageRef, digest: releases.imageDigest })
    .from(releases)
    .where(and(eq(releases.id, deployment.releaseId), eq(releases.workspaceId, deployment.workspaceId)))
    .limit(1)
    .catch(() => [])
  return row ? { ref: row.ref, digest: row.digest } : undefined
}

/**
 * The release's build outputs, each with a URL the target host can fetch.
 *
 * Only script targets get these (ssh · agent): a container target pulls an
 * image and needs nothing here, and a signed URL written into a workload spec
 * would outlive the deploy that minted it.
 *
 * Never fatal. A deploy that runs `docker pull` does not care whether an
 * artifact was uploaded, so a missing bucket, an unsigned key or a release with
 * no artifacts all mean "no variables", not "failed deployment".
 */
async function artifactsForDeploy(
  deployment: DeploymentRow,
  targetType: string,
  log: DeployLogSink,
): Promise<DeployArtifact[] | undefined> {
  if (targetType !== 'ssh' && targetType !== 'agent') return undefined
  if (!deployment.releaseId || !s3Configured()) return undefined
  const rows = await db
    .select()
    .from(artifactRows)
    .where(
      and(eq(artifactRows.releaseId, deployment.releaseId), eq(artifactRows.workspaceId, deployment.workspaceId)),
    )
  if (rows.length === 0) return undefined

  // valid for the whole rollout plus slack: the script may fetch late, and a URL
  // that expires mid-deploy fails in a way that looks like a broken artifact
  const expiresIn = Math.max(15 * 60, Math.ceil(config.DEPLOY_ROLLOUT_TIMEOUT_MS / 1000) + 300)
  const signed: DeployArtifact[] = []
  for (const row of rows) {
    try {
      signed.push({
        name: row.name,
        url: await signedGetUrl(row.storageKey, { expiresIn }),
        sha256: row.sha256,
        sizeBytes: row.sizeBytes,
      })
    } catch (err) {
      log('system', `artifact ${row.name} could not be signed: ${(err as Error).message}`)
    }
  }
  if (signed.length === 0) return undefined
  // names only — the URL itself is a bearer credential and never goes in a log
  log(
    'system',
    signed.length === 1
      ? `artifact available to the deploy script as $IBRAHIM_ARTIFACT_URL (${signed[0]!.name})`
      : `${signed.length} artifacts available to the deploy script as $IBRAHIM_ARTIFACTS (${signed
          .map((a) => a.name)
          .join(', ')}) — $IBRAHIM_ARTIFACT_URL is not set when there is more than one`,
  )
  return signed
}

  const r = redis()
  const [deployment] = await db.select().from(deployments).where(eq(deployments.id, deploymentId)).limit(1)
  if (!deployment || deployment.status !== 'pending') return // gone or already claimed

  let service: ServiceDeployRow
  let ctx: DeployContext
  let logger: DeployLog
  try {
    // An application's environments share ONE service row; each deploys onto its
    // own target and its own workload names (applications/env-workload.ts) so a
    // staging deploy never replaces production's container, and vice versa.
    const workload = await workloadForEnvironment(
      await loadServiceDeploy(deployment.workspaceId, deployment.serviceId),
      deployment.environment,
    )
    service = workload.service
    const target = workload.target
    const targetSecrets = (await vault.getAll('deployment', target.id)) as TargetSecrets
    const groupSecrets = await resolveGroupSecrets(deployment.workspaceId, {
      projectId: service.projectId,
      serviceId: service.id,
    })
    const { env: varEnv, secretValues } = await resolveEnvVars(service.id, deployment.environment)
    // the application identity is the LOWEST precedence layer: it is stamped on every
    // app-owned deploy so logs, traces and metrics correlate without configuration,
    // and a user variable of the same name still wins — an app that sets its own
    // OTEL_SERVICE_NAME meant it
    const identity = await appIdentityForService(service.id, deployment.environment).catch(() => null)
    const env = { ...(identity?.env ?? {}), ...groupSecrets, ...varEnv } // service env vars win on clash
    // what the Scaling tab asked each instance to request — best-effort, a deploy
    // must not fail because a placement hint could not be read
    const instanceResources = await resourcesForService(service.id, deployment.environment).catch(() => null)
    // docs/APP_STORAGE.md — NOT best-effort: deploying without a disk the app
    // expects would start it against an empty folder, which reads as data loss
    const volumes = await volumesForService(service.id, deployment.environment)
    // R1 resilience defaults — on unless this environment opted out
    const resilience = await resilienceForService(service.id, deployment.environment).catch(() => true)
    logger = new DeployLog(
      r,
      deployment.id,
      makeMasker([...Object.values(targetSecrets), ...Object.values(groupSecrets), ...secretValues]),
    )
    ctx = {
      target,
      service,
      deployment,
      secrets: targetSecrets,
      env,
      // k8s stdout carries no resource attributes, so the identity rides on the pod
      // template instead — the T5 kubernetes filter reads it off the labels
      identity: identity ? { labels: identity.labels, env: identity.env } : undefined,
      resources: instanceResources ? containerResources(instanceResources) : undefined,
      volumes: target.type === 'kubernetes' ? volumes : undefined,
      resilience,
      log: ((stream, line) => logger.write(stream, line)) satisfies DeployLogSink,
      ...(workload.approvalScript !== null ? { approvalScript: workload.approvalScript } : {}),
    }
    if (workload.name) logger.write('system', `${deployment.environment} runs as ${workload.name} on ${target.name}`)
    if (volumes?.length && target.type !== 'kubernetes') {
      logger.write(
        'system',
        `this environment has ${volumes.length} disk${volumes.length === 1 ? '' : 's'} configured, but disks are only mounted on Kubernetes targets — ${target.type} deploys without them`,
      )
    }
    for (const note of workload.notes) logger.write('system', note)
    if (workload.ownNamespace && target.type === 'kubernetes') {
      const cfg = (service.deployConfig ?? {}) as Record<string, unknown>
      await ensureEnvironmentNamespace(
        target,
        targetSecrets,
        deployment.workspaceId,
        workload.ownNamespace,
        deployment.environment,
        typeof cfg.imagePullSecret === 'string' && cfg.imagePullSecret.length > 0,
        (line) => logger.write('system', line),
      )
    }
    // what CI built, fetchable by a host that does not run containers
    ctx.artifacts = await artifactsForDeploy(deployment, target.type, ctx.log)
    // and the digest it pushed, so a container target can pin the tag to it
    ctx.releaseImage = await releaseImageForDeploy(deployment)
  } catch (err) {
    await patchDeployment(deployment.id, { status: 'failed', error: (err as Error).message, finishedAt: nowIso() })
    return
  }

  let canceled = false
  const cancelPoll = setInterval(() => {
    r.exists(deployCancelKey(deployment.id))
      .then((n) => {
        if (n > 0 && !canceled) {
          canceled = true
          logger.write('system', 'cancel requested — stopping at the next step')
        }
      })
      .catch(() => undefined)
  }, CANCEL_POLL_MS)
  cancelPoll.unref()
  ctx.isCanceled = () => canceled

  const startedAt = nowIso()
  await patchDeployment(deployment.id, { status: 'in_progress', startedAt })
  logger.status({ deploymentId: deployment.id, status: 'in_progress' })
  emitDeploymentEvent(deployment, service, 'deployment.started')
  await emitForService(service.id, {
    deploymentId: deployment.id,
    type: 'DeploymentStarted',
    phase: 'deploying',
    status: 'running',
    message: `Deploying ${deployment.version} to ${deployment.environment}`,
    data: { environment: deployment.environment, version: deployment.version, strategy: deployment.strategy },
  })
  logger.write(
    'system',
    `deploy ${service.name} → ${deployment.environment} version=${deployment.version} strategy=${deployment.strategy}`,
  )

  const finish = async (status: 'healthy' | 'unhealthy' | 'failed', error: string | null): Promise<void> => {
    clearInterval(cancelPoll)
    if (canceled && status !== 'healthy') {
      status = 'failed'
      error = 'canceled'
    }
    const finishedAt = nowIso()
    const logRef = await archiveDeployment(deployment, service, status, logger.lines, startedAt, finishedAt)
    await patchDeployment(deployment.id, { status, error, finishedAt, logRef })
    logger.status({ deploymentId: deployment.id, status, error })
    emitDeploymentEvent(deployment, service, `deployment.${status}`)
    await emitForService(service.id, {
      deploymentId: deployment.id,
      type:
        status === 'healthy'
          ? 'DeploymentSucceeded'
          : status === 'unhealthy'
            ? 'HealthCheckFailed'
            : 'DeploymentFailed',
      phase: status === 'healthy' ? 'success' : 'failed',
      status: status === 'healthy' ? 'success' : 'failed',
      message: error ?? (status === 'healthy' ? `${deployment.version} is live` : `Deployment ${status}`),
      durationMs: new Date(finishedAt).getTime() - new Date(startedAt).getTime(),
      data: { environment: deployment.environment, version: deployment.version, status },
    })

    if (ctx.volumes?.length) {
      await markVolumesApplied(service.id, deployment.environment, status === 'healthy' ? null : (error ?? `deployment ${status}`)).catch(
        () => undefined,
      )
    }

    if (status === 'healthy') {
      // live now → monitored now: creates the observe service (probe when a domain is
      // active, our own telemetry otherwise) and samples the first runtime point
      await onAppDeploymentHealthy(service.id, deployment.environment).catch(() => undefined)
      // PENTEST Phase 4 — a healthy deploy retests the linked target's findings.
      // Opt-in and explicit (the deploy service is linked by hand); never throws here.
      await retestOnDeploy({ workspaceId: deployment.workspaceId, deployServiceId: service.id, deploymentId: deployment.id }).catch(() => undefined)
    }

    const triggeredBy = deployment.triggeredBy as TriggeredBy
    if (status === 'healthy' && triggeredBy.kind === 'rollback') {
      // §13.3: the deployment we replaced is now formally rolled back
      await db
        .update(deployments)
        .set({ status: 'rolled_back' })
        .where(eq(deployments.id, triggeredBy.fromDeploymentId))
        .catch(() => {})
      // the phase belongs to the deployment that WAS rolled back, not to this one
      await emitForService(service.id, {
        deploymentId: triggeredBy.fromDeploymentId,
        type: 'RollbackCompleted',
        phase: 'rolled_back',
        status: 'success',
        message: `Rolled back to ${deployment.version}`,
        data: { replacedBy: deployment.id, version: deployment.version },
      })
    }
    if (status === 'unhealthy' && service.autoRollback && triggeredBy.kind !== 'rollback') {
      const candidate = await findRollbackCandidate(deployment).catch(() => null)
      if (candidate) {
        logger.write('system', `auto-rollback → redeploying ${candidate.version} (deployment ${candidate.id})`)
        await triggerDeployment(service, {
          environment: deployment.environment,
          version: candidate.version,
          commitSha: candidate.commitSha,
          releaseId: candidate.releaseId,
          triggeredBy: { kind: 'rollback', fromDeploymentId: deployment.id },
        }).catch((err) => logger.write('system', `auto-rollback trigger failed: ${(err as Error).message}`))
      } else {
        logger.write('system', 'auto-rollback: no previous healthy deployment to roll back to')
      }
    }
  }

  await runStrategy(ctx, logger, finish)
}

async function runStrategy(
  ctx: DeployContext,
  logger: DeployLog,
  finish: (status: 'healthy' | 'unhealthy' | 'failed', error: string | null) => Promise<void>,
): Promise<void> {
  const driver = deployDrivers[ctx.target.type]
  const hc = ctx.service.healthCheck as HealthCheckConfig
  const router = await trafficRouterFor(ctx)

  try {
    await driver.deploy(ctx)
    if (router?.type === 'aws_alb' && router.strategy === 'gradual') {
      await prepareAwsAlbCanary(ctx, router)
    }
  } catch (err) {
    return finish('failed', (err as Error).message)
  }

  try {
    if (router?.type === 'aws_alb' && router.strategy === 'gradual') {
      return runExternalRouterCanary(ctx, logger, finish, router, hc)
    }

    // A gradual rollout chosen on the environment rides the shipped canary loop:
    // the k8s driver's setTrafficWeight is already the weighted-ingress write.
    // The environment's preset decides the steps; the service's own analysis
    // (if any) still judges each one.
    const ingressGradual = router?.type === 'kubernetes_ingress' && router.strategy === 'gradual'
    if (ingressGradual || ctx.service.strategy === 'canary') {
      const serviceCanary = ctx.service.canary as CanaryConfig | null
      const canary: CanaryConfig = ingressGradual
        ? { ...serviceCanary, steps: routerCanarySteps(router!) }
        : serviceCanary ?? { steps: [{ weightPct: 100, holdMinutes: 0 }] }
      const analysis = canary.analysis ?? null
      const deployStartedAt = new Date()
      for (const [index, step] of canary.steps.entries()) {
        const label = `canary step ${index + 1}/${canary.steps.length}`
        logger.write('system', `${label}: ${step.weightPct}% for ${step.holdMinutes}m`)
        const shift = await driver.setTrafficWeight?.(ctx, step.weightPct)
        if (shift) await emitTrafficShifted(ctx, shift, label)
        const holdStart = new Date()

        if (hc && !(await watchHealth(ctx, hc, step.holdMinutes * 60_000))) {
          return finish('unhealthy', `health check failed during canary step ${index + 1} (${step.weightPct}%)`)
        }
        // no health check: the hold still has to elapse, or analysis would judge
        // a window that never happened
        if (!hc && step.holdMinutes > 0) await sleep(step.holdMinutes * 60_000)

        if (!analysis) continue
        const verdict = await analyzeStep(ctx, logger, analysis, { start: holdStart, end: new Date() }, deployStartedAt)
        for (const check of verdict.checks) {
          logger.write('system', `  ${check.ok ? 'ok' : 'FAIL'} ${check.name}: ${check.value} (limit ${check.limit})`)
        }
        // docs/ANALYTICS.md R5 — real users of THIS release against the other versions live
        // in the same hold. It can only fail a step; inconclusive is logged and never holds.
        const rumVerdict = analysis.rum
          ? await analyzeRumCanary({
              workspaceId: ctx.deployment.workspaceId,
              serviceId: ctx.service.id,
              deployment: { version: ctx.deployment.version, commitSha: ctx.deployment.commitSha },
              cfg: analysis.rum,
              from: holdStart,
              to: new Date(),
            })
          : null
        if (rumVerdict) {
          logger.write('system', `  real users: ${rumVerdict.outcome} — ${rumVerdict.reason}`)
          for (const check of rumVerdict.checks) {
            logger.write('system', `  ${check.ok ? 'ok' : 'FAIL'} ${check.name}: ${check.value} (limit ${check.limit})`)
          }
        }
        const failed = verdict.outcome === 'fail' || rumVerdict?.outcome === 'fail'
        // the measured numbers ride on the timeline beside their limits, so the
        // canary strip can show what was seen and not only what was decided
        await emitForService(ctx.service.id, {
          deploymentId: ctx.deployment.id,
          type: 'CanaryAnalysis',
          phase: failed ? 'failed' : 'deploying',
          status: failed ? 'failed' : verdict.outcome === 'pass' ? 'success' : 'info',
          message: `${label}: ${verdict.outcome === 'fail' || rumVerdict?.outcome !== 'fail' ? verdict.reason : rumVerdict.reason}`,
          data: {
            weightPct: step.weightPct,
            outcome: failed ? 'fail' : verdict.outcome,
            checks: verdict.checks,
            samples: verdict.observed.samples,
            errorRatePct: verdict.observed.errorRatePct,
            latencyP95Ms: verdict.observed.latencyP95Ms,
            source: verdict.observed.source,
            ...(rumVerdict
              ? {
                  rum: {
                    outcome: rumVerdict.outcome,
                    reason: rumVerdict.reason,
                    checks: rumVerdict.checks,
                    versions: rumVerdict.versions,
                    sessions: rumVerdict.canary?.sessions ?? 0,
                    stableSessions: rumVerdict.stable?.sessions ?? 0,
                  },
                }
              : {}),
          },
        })
        if (verdict.outcome === 'fail') {
          // §27: rolls back on being WRONG, with no probe having gone red
          return finish('unhealthy', `${label} failed analysis — ${verdict.reason}`)
        }
        if (rumVerdict?.outcome === 'fail') {
          return finish('unhealthy', `${label} failed real-user analysis — ${rumVerdict.reason}`)
        }
        if (verdict.outcome === 'inconclusive') {
          if (analysis.onInconclusive === 'fail') {
            return finish('unhealthy', `${label} could not be verified — ${verdict.reason}`)
          }
          logger.write('system', `${label}: still inconclusive, promoting anyway (onInconclusive=promote)`)
          continue
        }
        logger.write('system', `${label} passed analysis — ${verdict.reason}`)
      }
      const finalShift = await (driver.promote ? driver.promote(ctx) : driver.setTrafficWeight?.(ctx, 100))
      if (finalShift) await emitTrafficShifted(ctx, finalShift, 'canary complete')
      return finish('healthy', null)
    }

    if (ctx.service.strategy === 'blue_green') {
      if (hc && !(await watchHealth(ctx, hc, 0))) {
        return finish('unhealthy', 'health check failed before blue/green switch')
      }
      await driver.promote?.(ctx)
      logger.write('system', 'blue/green: traffic switched to new version')
      return finish('healthy', null)
    }

    // rolling
    if (hc && !(await watchHealth(ctx, hc, 0))) {
      return finish('unhealthy', `health check failed past threshold (${hc.failureThreshold})`)
    }
    return finish('healthy', null)
  } catch (err) {
    return finish('failed', (err as Error).message)
  }
}

async function runExternalRouterCanary(
  ctx: DeployContext,
  logger: DeployLog,
  finish: (status: 'healthy' | 'unhealthy' | 'failed', error: string | null) => Promise<void>,
  router: TrafficRouterConfig,
  hc: HealthCheckConfig,
): Promise<void> {
  try {
    const steps = routerCanarySteps(router)
    for (const [index, step] of steps.entries()) {
      const label = `aws alb step ${index + 1}/${steps.length}`
      logger.write('system', `${label}: ${step.weightPct}% for ${step.holdMinutes}m`)
      const shift = await setAwsAlbTraffic(ctx, router, step.weightPct)
      await emitTrafficShifted(ctx, shift, label)
      if (hc && !(await watchHealth(ctx, hc, step.holdMinutes * 60_000))) {
        if (router.autoRollback !== false) {
          logger.write('system', 'aws_alb: health check failed, returning traffic to stable')
          await setAwsAlbTraffic(ctx, router, 0).catch((err) =>
            logger.write('system', `aws_alb rollback weight reset failed: ${(err as Error).message}`),
          )
        }
        return finish('unhealthy', `health check failed during AWS ALB rollout step ${index + 1} (${step.weightPct}%)`)
      }
      if (!hc && step.holdMinutes > 0) await sleep(step.holdMinutes * 60_000)
    }
    await promoteAwsAlb(ctx, router)
    logger.write('system', 'aws_alb: canary promoted and old stable targets draining')
    return finish('healthy', null)
  } catch (err) {
    if (router.autoRollback !== false) {
      await setAwsAlbTraffic(ctx, router, 0).catch((resetErr) =>
        logger.write('system', `aws_alb rollback weight reset failed: ${(resetErr as Error).message}`),
      )
    }
    return finish('failed', (err as Error).message)
  }
}

/** Archive the finished deployment (scrubbed logs) to the run archive → logRef. */
async function archiveDeployment(
  deployment: DeploymentRow,
  service: ServiceDeployRow,
  status: string,
  lines: DeployLogLine[],
  startedAt: string,
  finishedAt: string,
): Promise<string | null> {
  try {
    return await runArchive.put('deployment', {
      '@timestamp': finishedAt,
      workspaceId: deployment.workspaceId,
      kind: 'deployment.log',
      resourceType: 'deployment',
      resourceId: deployment.id,
      serviceId: service.id,
      serviceName: service.name,
      environment: deployment.environment,
      version: deployment.version,
      status,
      startedAt,
      finishedAt,
      logs: lines,
    })
  } catch (err) {
    log.warn({ err: (err as Error).message, deploymentId: deployment.id }, 'deployment archive drop: es unreachable')
    return null
  }
}

// ---- plan-09 integration seams (registered at module load; worker imports this) ------

/**
 * PLAN_6 A7 — the release gate. One optional hook consulted before a pipeline
 * deploy creates a deployment; the applications module registers it to enforce
 * an environment's `requiresApproval`. Unregistered (or a project no Application
 * wraps) means allow, so nothing about the shipped path changes until someone
 * turns approvals on.
 */
export type DeployGate = (req: {
  workspaceId: string
  projectId: string
  environment: string
  runId: string
  branch?: string
  sha?: string
}) => Promise<{ allow: boolean; reason?: string }>

let deployGate: DeployGate | null = null

export function registerDeployGate(gate: DeployGate): void {
  deployGate = gate
}

// deploy step + autoDeploy branch rule → create a deployment for the linked service
registerDeployHandler(async (req) => {
  const parsedEnv = environmentSchema.safeParse(req.environment)
  if (!parsedEnv.success) {
    log.warn({ environment: req.environment, projectId: req.projectId }, 'deploy skipped: unknown environment')
    return
  }
  const [service] = await db
    .select()
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.workspaceId, req.workspaceId), eq(servicesDeploy.projectId, req.projectId)))
    .limit(1)
  if (!service) {
    log.info({ projectId: req.projectId }, 'deploy skipped: no deployable service linked to project')
    return
  }
  // an ungated deploy is the default; a gated one throws, which fails the deploy
  // STEP with the reason rather than reporting a release that never happened
  const verdict = (await deployGate?.({
    workspaceId: req.workspaceId,
    projectId: req.projectId,
    runId: req.runId,
    environment: parsedEnv.data,
    branch: req.branch ?? undefined,
    sha: req.sha ?? undefined,
  })) ?? { allow: true }
  if (!verdict.allow) {
    throw new Error(verdict.reason ?? 'deployment is waiting for approval')
  }
  await triggerDeployment(service, {
    environment: parsedEnv.data,
    version: req.sha ? req.sha.slice(0, 12) : 'latest',
    commitSha: req.sha ?? '',
    releaseId: req.releaseId,
    triggeredBy: { kind: 'pipeline', runId: req.runId },
  })
})

// §13.4: secret groups (workspace + project scope) injected into pipeline run env
registerExtraSecretsProvider((workspaceId, projectId) => resolveGroupSecrets(workspaceId, { projectId }))

// PLAN_6 A2: managed-registry credentials, minted per run and merged UNDERNEATH
// everything above so a BYO REGISTRY_* secret still wins
registerBaseSecretsProvider((workspaceId) => runSecretsFor(workspaceId))
