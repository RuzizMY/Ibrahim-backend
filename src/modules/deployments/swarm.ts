import { setTimeout as sleep } from 'node:timers/promises'
import Docker from 'dockerode'
import { config } from '../../config.js'
import { assertPublicTarget } from '../../lib/ssrf.js'
import type { DeployContext, DeployDriver, TrafficShift } from './drivers.js'
import type { DeployTargetRow, ServiceDeployRow } from './service.js'
import type { DrainConfig, TargetSecrets } from './schemas.js'

/**
 * PLAN_11 R4 — the docker_swarm deploy target.
 *
 * A Swarm service update IS a rolling deploy: the manager replaces tasks in
 * batches and reports progress on `UpdateStatus`, so `deploy()` is one API call
 * plus a watch, exactly like the k8s driver's rollout.
 *
 * Swarm has no weighted routing — its ingress mesh load-balances evenly across a
 * service's tasks. `setTrafficWeight` therefore scales a canary service and
 * reports `honored: false`, which is the same honest fallback R3 gave a cluster
 * without a canary-capable ingress.
 */

const deployCfg = (service: ServiceDeployRow): Record<string, unknown> =>
  (service.deployConfig as Record<string, unknown> | null) ?? {}

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null)

/**
 * The manager's address is user input, so it goes through the same guard every
 * other outbound target does before we open a socket to it. A private manager is
 * legitimate — and is exactly what the workspace egress allow-list is for.
 */
export async function swarmClient(target: DeployTargetRow, secrets: TargetSecrets): Promise<Docker> {
  const cfg = (target.config as Record<string, unknown> | null) ?? {}
  const host = str(cfg.host)
  if (!host) throw new Error('docker_swarm target requires config.host')
  const port = typeof cfg.port === 'number' ? cfg.port : secrets.dockerCert ? 2376 : 2375
  const protocol = secrets.dockerCert ? 'https' : 'http'
  await assertPublicTarget(new URL(`${protocol}://${host}:${port}`), target.workspaceId)
  return new Docker({
    host,
    port,
    protocol,
    ...(secrets.dockerCa && secrets.dockerCert && secrets.dockerKey
      ? { ca: secrets.dockerCa, cert: secrets.dockerCert, key: secrets.dockerKey }
      : {}),
  })
}

interface SwarmServiceSpec {
  Name?: string
  TaskTemplate?: {
    ContainerSpec?: { Image?: string; Env?: string[]; Labels?: Record<string, string>; StopGracePeriod?: number }
    [key: string]: unknown
  }
  Mode?: { Replicated?: { Replicas?: number } }
  [key: string]: unknown
}

interface SwarmService {
  ID: string
  Version: { Index: number }
  Spec: SwarmServiceSpec
  UpdateStatus?: { State?: string; Message?: string }
}

/** Terminal update states. `paused` is terminal AND a failure — the update stuck. */
const UPDATE_DONE = new Set(['completed', 'paused', 'rollback_completed'])

/**
 * Merge the new image and the identity into the service's EXISTING spec.
 *
 * Swarm's update endpoint replaces the whole spec, so anything not carried
 * forward is deleted — networks, mounts, secrets, placement. Reading the spec
 * and editing it is not a convenience here, it is the only correct way to do it.
 */
export function swarmUpdateSpec(
  current: SwarmServiceSpec,
  image: string,
  identity?: DeployContext['identity'],
  drain?: DrainConfig,
): SwarmServiceSpec {
  const containerSpec = { ...(current.TaskTemplate?.ContainerSpec ?? {}) }
  containerSpec.Image = image
  if (identity) {
    containerSpec.Labels = { ...(containerSpec.Labels ?? {}), ...identity.labels }
    // env merges by NAME, the way the k8s patch does: a variable the service
    // already declares is left exactly as it was
    const existing = containerSpec.Env ?? []
    const declared = new Set(existing.map((entry) => entry.split('=')[0]))
    containerSpec.Env = [
      ...existing,
      ...Object.entries(identity.env)
        .filter(([name]) => !declared.has(name))
        .map(([name, value]) => `${name}=${value}`),
    ]
  }
  // PLAN_11 R3 §29 — swarm spells the grace period in nanoseconds
  if (drain) containerSpec.StopGracePeriod = drain.gracePeriodSeconds * 1_000_000_000
  return { ...current, TaskTemplate: { ...(current.TaskTemplate ?? {}), ContainerSpec: containerSpec } }
}

async function updateService(
  docker: Docker,
  name: string,
  mutate: (spec: SwarmServiceSpec) => SwarmServiceSpec,
): Promise<void> {
  const service = docker.getService(name)
  const current = (await service.inspect()) as SwarmService
  await service.update({ ...mutate(current.Spec), version: current.Version.Index })
}

/**
 * Create the service when the swarm has none.
 *
 * The driver has always UPDATED an existing service, which is right for a swarm
 * somebody already runs `docker service create` against — and an error for every
 * application the wizard provisions. This is the create half, kept as small as
 * the k8s one: image, replicas, the identity, and the published port so the
 * ingress mesh actually routes to it.
 *
 * No registry auth is sent: the manager pulls with whatever credentials it
 * already holds (`docker login` on the manager, or an unauthenticated registry),
 * the same assumption the ssh and agent drivers make about their host.
 */
async function ensureService(
  docker: Docker,
  name: string,
  image: string,
  cfg: Record<string, unknown>,
  ctx: DeployContext,
): Promise<boolean> {
  const existing = await docker
    .getService(name)
    .inspect()
    .catch(() => null)
  if (existing) return false

  const port = typeof cfg.port === 'number' ? cfg.port : undefined
  const published = typeof cfg.publishPort === 'number' ? cfg.publishPort : port
  const replicas = typeof cfg.replicas === 'number' ? cfg.replicas : 1
  const drain = (ctx.service.drain as DrainConfig) ?? null

  ctx.log('system', `swarm: service ${name} does not exist — creating it`)
  await docker.createService({
    Name: name,
    TaskTemplate: {
      ContainerSpec: {
        Image: image,
        ...(ctx.identity ? { Labels: { ...ctx.identity.labels } } : {}),
        ...(ctx.identity
          ? { Env: Object.entries(ctx.identity.env).map(([key, value]) => `${key}=${value}`) }
          : {}),
        ...(drain ? { StopGracePeriod: drain.gracePeriodSeconds * 1_000_000_000 } : {}),
      },
    },
    Mode: { Replicated: { Replicas: replicas } },
    ...(port && published
      ? { EndpointSpec: { Ports: [{ Protocol: 'tcp', TargetPort: port, PublishedPort: published, PublishMode: 'ingress' }] } }
      : {}),
  } as unknown as Docker.CreateServiceOptions)
  return true
}

/**
 * A brand-new service has no `UpdateStatus` at all, so `watchUpdate` would read
 * it as "completed" the instant it was created and report a rollout that has not
 * happened yet. Converging on the TASKS is the only honest answer for a create.
 */
async function watchConverge(docker: Docker, name: string, replicas: number, ctx: DeployContext): Promise<void> {
  const deadline = Date.now() + config.DEPLOY_ROLLOUT_TIMEOUT_MS
  let last = ''
  for (;;) {
    if (ctx.isCanceled?.()) throw new Error('deployment canceled')
    const tasks = (await docker.listTasks({ filters: { service: [name] } })) as Array<{
      Status?: { State?: string; Err?: string }
      DesiredState?: string
    }>
    const wanted = tasks.filter((t) => t.DesiredState === 'running')
    const running = wanted.filter((t) => t.Status?.State === 'running').length
    const failed = wanted.find((t) => t.Status?.State === 'failed' || t.Status?.State === 'rejected')
    const state = `${running}/${replicas} running`
    if (state !== last) {
      ctx.log('system', `swarm: ${name} ${state}`)
      last = state
    }
    if (running >= replicas) return
    if (failed) throw new Error(`swarm task ${failed.Status?.State}${failed.Status?.Err ? `: ${failed.Status.Err}` : ''}`)
    if (Date.now() > deadline) {
      throw new Error(`swarm service ${name} did not converge within ${config.DEPLOY_ROLLOUT_TIMEOUT_MS}ms (${state})`)
    }
    await sleep(2000)
  }
}

async function watchUpdate(docker: Docker, name: string, ctx: DeployContext): Promise<void> {
  const deadline = Date.now() + config.DEPLOY_ROLLOUT_TIMEOUT_MS
  let last = ''
  for (;;) {
    if (ctx.isCanceled?.()) throw new Error('deployment canceled')
    const service = (await docker.getService(name).inspect()) as SwarmService
    const state = service.UpdateStatus?.State ?? 'completed'
    if (state !== last) {
      ctx.log('system', `swarm: ${name} update ${state}`)
      last = state
    }
    if (UPDATE_DONE.has(state)) {
      if (state === 'completed') return
      // `paused` and `rollback_completed` both mean the new tasks did not stay
      // up. Reporting either as success would be reporting a rollback as a ship.
      throw new Error(`swarm update ${state}${service.UpdateStatus?.Message ? `: ${service.UpdateStatus.Message}` : ''}`)
    }
    if (Date.now() > deadline) throw new Error(`swarm update of ${name} timed out after ${config.DEPLOY_ROLLOUT_TIMEOUT_MS}ms`)
    await sleep(2000)
  }
}

export const dockerSwarmDriver: DeployDriver = {
  async test(target, secrets) {
    try {
      const docker = await swarmClient(target, secrets)
      const swarm = (await docker.swarmInspect()) as { ID?: string }
      const services = await docker.listServices()
      return { ok: true, message: `connected to swarm ${swarm.ID?.slice(0, 12) ?? '?'} (${services.length} services)` }
    } catch (err) {
      const message = (err as Error).message
      // the most common misconfiguration by a distance, and the error Docker
      // returns for it names neither TLS nor the port
      const hint = /socket hang up|EPROTO|wrong version number/i.test(message)
        ? ' — the daemon looks like it wants TLS; set the dockerCa/dockerCert/dockerKey secrets'
        : ''
      return { ok: false, message: `${message}${hint}` }
    }
  },

  async probeTrafficRouting() {
    // swarm's routing mesh balances evenly across a service's tasks; there is no
    // weight to set, only a count of tasks to change
    return 'replicas'
  },

  async deploy(ctx) {
    const cfg = deployCfg(ctx.service)
    const name = str(cfg.service) ?? str(cfg.serviceName)
    const imageTemplate = str(cfg.image)
    if (!name || !imageTemplate) throw new Error('docker_swarm deployConfig requires { service, image }')
    const image = imageTemplate.replaceAll('{version}', ctx.deployment.version)
    const drain = (ctx.service.drain as DrainConfig) ?? null

    const docker = await swarmClient(ctx.target, ctx.secrets)
    ctx.log('system', `swarm: ${name} → ${image}${drain ? ` (stop grace ${drain.gracePeriodSeconds}s)` : ''}`)
    if (await ensureService(docker, name, image, cfg, ctx)) {
      await watchConverge(docker, name, typeof cfg.replicas === 'number' ? cfg.replicas : 1, ctx)
      return
    }
    await updateService(docker, name, (spec) => swarmUpdateSpec(spec, image, ctx.identity, drain))
    await watchUpdate(docker, name, ctx)
  },

  async setTrafficWeight(ctx, weightPct): Promise<TrafficShift> {
    const cfg = deployCfg(ctx.service)
    const canary = str(cfg.canaryService)
    const detail = 'Swarm balances evenly across a service’s tasks; there is no weight to set'
    if (!canary) {
      ctx.log('system', `canary weight ${weightPct}%: ${detail}, and no canaryService to scale`)
      return { weightPct, routing: 'replicas', honored: false, detail: `${detail}; nothing to scale` }
    }
    const docker = await swarmClient(ctx.target, ctx.secrets)
    const stable = str(cfg.service)
    const baseReplicas = stable
      ? (((await docker.getService(stable).inspect()) as SwarmService).Spec.Mode?.Replicated?.Replicas ?? 1)
      : 1
    const replicas = Math.max(1, Math.ceil((baseReplicas * weightPct) / 100))
    ctx.log('system', `canary weight ${weightPct}%: ${detail} — approximating with ${replicas} of ${baseReplicas} tasks on ${canary}`)
    await updateService(docker, canary, (spec) => ({
      ...spec,
      Mode: { ...(spec.Mode ?? {}), Replicated: { ...(spec.Mode?.Replicated ?? {}), Replicas: replicas } },
    }))
    return {
      weightPct,
      routing: 'replicas',
      honored: false,
      detail: `${replicas} of ${baseReplicas} tasks on the new version`,
    }
  },

  /** blue/green: move the stable service onto the image the canary proved out. */
  async promote(ctx) {
    const cfg = deployCfg(ctx.service)
    const stable = str(cfg.service)
    const imageTemplate = str(cfg.image)
    if (!stable || !imageTemplate) {
      ctx.log('system', 'swarm promote: no deployConfig.service to switch')
      return
    }
    const image = imageTemplate.replaceAll('{version}', ctx.deployment.version)
    const docker = await swarmClient(ctx.target, ctx.secrets)
    ctx.log('system', `swarm promote: ${stable} → ${image}`)
    await updateService(docker, stable, (spec) =>
      swarmUpdateSpec(spec, image, ctx.identity, (ctx.service.drain as DrainConfig) ?? null),
    )
    await watchUpdate(docker, stable, ctx)
  },
}
