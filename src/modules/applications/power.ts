import { AppsV1Api, AutoscalingV2Api, PatchStrategy, setHeaderOptions } from '@kubernetes/client-node'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { kubeClientFor, sshRun } from '../deployments/drivers.js'
import type { TargetSecrets } from '../deployments/schemas.js'
import { swarmClient } from '../deployments/swarm.js'
import { applyScaling, hpaNameFor, intentOf, loadScaling } from './scaling.js'
import { resolveAppTarget, type AppDeployContext, type ApplicationRow, type AppEnvironmentRow } from './service.js'

/**
 * The power switch — stop an environment's workload without deleting it, and
 * start it again.
 *
 * There is no `stopped` column: the state is READ from where the app runs
 * (replicas on the Deployment, replicas on the Swarm service, `State.Running` on
 * the container), the way scaling reads `live` back. A stored flag would drift
 * the first time somebody ran `kubectl scale` by hand.
 *
 * Only targets where stopping is a reversible, one-call operation are offered:
 *   - kubernetes: drop our HPA, replicas → 0. Start re-applies the stored scaling
 *     intent, so autoscaling comes back exactly as it was configured.
 *   - docker_swarm: replicas → 0; start restores the deploy config's count.
 *   - ssh: `docker stop` / `docker start` — only for the script WE generated, the
 *     one that names the container after the slug. A hand-written script could
 *     run anything (pm2, systemd, compose) and guessing its stop command would
 *     act on something that is not this application.
 * Everything else answers `supported: false` with the reason, never a no-op
 * that reports success.
 */

export type PowerState = 'running' | 'stopped' | 'unknown'

export interface PowerStatus {
  state: PowerState
  supported: boolean
  /** why the switch is not offered — set exactly when `supported` is false */
  reason: string | null
  /** what was read, in words — "0 of 0 instances", "container exited" */
  detail: string | null
  targetType: string | null
}

export interface PowerResult extends PowerStatus {
  message: string
}

const strategicMerge = setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch)
const shq = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

/** The kubernetes client throws an ApiException carrying the HTTP status as `code`. */
const isNotFound = (err: unknown): boolean => {
  const e = err as { code?: unknown; statusCode?: unknown; response?: { statusCode?: unknown } } | null
  return e?.code === 404 || e?.statusCode === 404 || e?.response?.statusCode === 404
}

/**
 * Every environment but production runs as its own `<slug>-<slot>` Deployment, created
 * by that environment's first deploy. Until then there is nothing to stop or start.
 */
const notDeployedReason = (ctx: AppDeployContext, environment: AppEnvironmentRow): string =>
  `There is no Deployment named ${ctx.deploymentName} in namespace ${ctx.namespace}: ${environment.name} has not been deployed yet, so there is nothing running to stop or start. Deploy it first.`

const secretsOf = async (ctx: AppDeployContext): Promise<TargetSecrets> =>
  (await vault.getAll('deployment', ctx.target.id)) as TargetSecrets

type Support = { ok: true } | { ok: false; reason: string }

function supportOf(app: ApplicationRow, ctx: AppDeployContext): Support {
  const cfg = (ctx.service.deployConfig ?? {}) as Record<string, unknown>
  switch (ctx.target.type) {
    case 'kubernetes':
      return { ok: true }
    case 'docker_swarm':
      return str(cfg.service) ?? str(cfg.serviceName)
        ? { ok: true }
        : { ok: false, reason: 'The deploy config names no Swarm service yet. Deploy once first.' }
    case 'ssh': {
      const script = typeof cfg.deployScript === 'string' ? cfg.deployScript : ''
      return script.includes(`docker run -d --name ${ctx.deploymentName}`)
        ? { ok: true }
        : {
            ok: false,
            reason:
              'This application deploys with its own script, so Ibrahim cannot tell what stopping it means. Stop it on the server the way the script started it.',
          }
    }
    case 'agent':
      return {
        ok: false,
        reason:
          'A Fleet Agent target runs scripts only under a dual-control approval, and a stop command would need its own. Stop the container from the node’s terminal instead.',
      }
    case 'vercel':
    case 'railway':
      return {
        ok: false,
        reason: `${ctx.target.type === 'vercel' ? 'Vercel' : 'Railway'} has no pause for a deployment here. Remove the domain or delete the application to take it offline.`,
      }
    default:
      return { ok: false, reason: `A ${ctx.target.type} target cannot be stopped from here.` }
  }
}

async function resolve(app: ApplicationRow, environment: AppEnvironmentRow): Promise<AppDeployContext | null> {
  try {
    return await resolveAppTarget(app, environment)
  } catch {
    return null
  }
}

export async function readPower(app: ApplicationRow, environment: AppEnvironmentRow): Promise<PowerStatus> {
  const ctx = await resolve(app, environment)
  if (!ctx) {
    return {
      state: 'unknown',
      supported: false,
      reason: 'This application has not been deployed yet, so there is nothing running to stop.',
      detail: null,
      targetType: null,
    }
  }
  const support = supportOf(app, ctx)
  const base = { targetType: ctx.target.type, supported: support.ok, reason: support.ok ? null : support.reason }
  if (!support.ok) return { ...base, state: 'unknown', detail: null }

  // best-effort, like readLiveScaling: an unreachable host must not break the page
  try {
    const secrets = await secretsOf(ctx)
    if (ctx.target.type === 'kubernetes') {
      const kc = await kubeClientFor(ctx.target, secrets)
      const dep = await kc
        .makeApiClient(AppsV1Api)
        .readNamespacedDeployment({ name: ctx.deploymentName, namespace: ctx.namespace })
        .catch((err: unknown) => {
          if (isNotFound(err)) return null
          throw err
        })
      if (!dep) return { ...base, supported: false, reason: notDeployedReason(ctx, environment), state: 'unknown', detail: null }
      const want = dep.spec?.replicas ?? 1
      const ready = dep.status?.readyReplicas ?? 0
      return { ...base, state: want === 0 ? 'stopped' : 'running', detail: `${ready} of ${want} instances ready` }
    }
    if (ctx.target.type === 'docker_swarm') {
      const cfg = (ctx.service.deployConfig ?? {}) as Record<string, unknown>
      const docker = await swarmClient(ctx.target, secrets)
      const svc = (await docker.getService((str(cfg.service) ?? str(cfg.serviceName))!).inspect()) as {
        Spec: { Mode?: { Replicated?: { Replicas?: number } } }
      }
      const replicas = svc.Spec.Mode?.Replicated?.Replicas ?? 1
      return { ...base, state: replicas === 0 ? 'stopped' : 'running', detail: `${replicas} task${replicas === 1 ? '' : 's'} wanted` }
    }
    // ssh
    const { exit, output } = await sshRun(ctx.target, secrets, `docker inspect -f '{{.State.Status}}' ${shq(ctx.deploymentName)}`)
    if (exit !== 0) return { ...base, state: 'unknown', detail: `no container named ${ctx.deploymentName} on the host` }
    const status = output.split('\n').pop()?.trim() ?? ''
    return { ...base, state: status === 'running' ? 'running' : 'stopped', detail: `container ${status || 'unknown'}` }
  } catch (err) {
    return { ...base, state: 'unknown', detail: `could not read the target: ${(err as Error).message}` }
  }
}

async function contextOrThrow(app: ApplicationRow, environment: AppEnvironmentRow): Promise<AppDeployContext> {
  const ctx = await resolveAppTarget(app, environment)
  const support = supportOf(app, ctx)
  if (!support.ok) throw errors.conflict('power_unsupported', support.reason)
  return ctx
}

export async function stopApplication(app: ApplicationRow, environment: AppEnvironmentRow): Promise<PowerResult> {
  const ctx = await contextOrThrow(app, environment)
  const secrets = await secretsOf(ctx)
  let message: string

  if (ctx.target.type === 'kubernetes') {
    const kc = await kubeClientFor(ctx.target, secrets)
    // an HPA has minReplicas ≥ 1 and would scale straight back up; the stored
    // intent still says autoscale, so Start brings it back
    await kc
      .makeApiClient(AutoscalingV2Api)
      .deleteNamespacedHorizontalPodAutoscaler({ name: hpaNameFor(ctx.deploymentName), namespace: ctx.namespace })
      .catch(() => undefined)
    await kc
      .makeApiClient(AppsV1Api)
      .patchNamespacedDeployment(
        { name: ctx.deploymentName, namespace: ctx.namespace, body: { spec: { replicas: 0 } } },
        strategicMerge,
      )
      .catch((err: unknown) => {
        if (isNotFound(err)) throw errors.conflict('not_deployed', notDeployedReason(ctx, environment))
        throw err
      })
    message = `Stopped ${environment.name}: scaled to 0 instances. The Deployment, its config and its domains are kept.`
  } else if (ctx.target.type === 'docker_swarm') {
    const cfg = (ctx.service.deployConfig ?? {}) as Record<string, unknown>
    const docker = await swarmClient(ctx.target, secrets)
    await setSwarmReplicas(docker, (str(cfg.service) ?? str(cfg.serviceName))!, 0)
    message = `Stopped ${environment.name}: the Swarm service now runs 0 tasks.`
  } else {
    const { exit, output } = await sshRun(ctx.target, secrets, `docker stop ${shq(ctx.deploymentName)}`)
    if (exit !== 0) throw errors.badRequest('stop_failed', `docker stop exited with code ${exit}: ${output || 'no output'}`)
    message = `Stopped ${environment.name}: the container is stopped and stays stopped across a host reboot.`
  }
  return { ...(await readPower(app, environment)), message }
}

export async function startApplication(app: ApplicationRow, environment: AppEnvironmentRow): Promise<PowerResult> {
  const ctx = await contextOrThrow(app, environment)
  const secrets = await secretsOf(ctx)
  let message: string

  if (ctx.target.type === 'kubernetes') {
    // the scaling row is the intent; replaying it restores the HPA or the count
    const intent = intentOf(await loadScaling(app, environment.id))
    const result = await applyScaling(app, environment, { ...intent, instances: Math.max(1, intent.instances) }).catch(
      (err: unknown) => {
        if (isNotFound(err)) throw errors.conflict('not_deployed', notDeployedReason(ctx, environment))
        throw err
      },
    )
    message = `Started ${environment.name}. ${result.message}`
  } else if (ctx.target.type === 'docker_swarm') {
    const cfg = (ctx.service.deployConfig ?? {}) as Record<string, unknown>
    const replicas = typeof cfg.replicas === 'number' && cfg.replicas > 0 ? cfg.replicas : 1
    const docker = await swarmClient(ctx.target, secrets)
    await setSwarmReplicas(docker, (str(cfg.service) ?? str(cfg.serviceName))!, replicas)
    message = `Started ${environment.name}: ${replicas} task${replicas === 1 ? '' : 's'}.`
  } else {
    const { exit, output } = await sshRun(ctx.target, secrets, `docker start ${shq(ctx.deploymentName)}`)
    if (exit !== 0) {
      throw errors.badRequest(
        'start_failed',
        `docker start exited with code ${exit}: ${output || 'no output'}. If the container was removed, deploy again.`,
      )
    }
    message = `Started ${environment.name}.`
  }
  return { ...(await readPower(app, environment)), message }
}

/** Swarm's update replaces the whole spec, so the count is edited onto the one read back. */
async function setSwarmReplicas(docker: Awaited<ReturnType<typeof swarmClient>>, name: string, replicas: number) {
  const service = docker.getService(name)
  const current = (await service.inspect()) as { Version: { Index: number }; Spec: Record<string, unknown> & { Mode?: { Replicated?: object } } }
  if (current.Spec.Mode && !current.Spec.Mode.Replicated) {
    throw errors.conflict('power_unsupported', `Swarm service ${name} is global, not replicated, so it cannot be scaled to 0.`)
  }
  await service.update({
    ...current.Spec,
    Mode: { ...(current.Spec.Mode ?? {}), Replicated: { ...(current.Spec.Mode?.Replicated ?? {}), Replicas: replicas } },
    version: current.Version.Index,
  })
}
