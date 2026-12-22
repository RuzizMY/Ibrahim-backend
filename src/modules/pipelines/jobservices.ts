import type Docker from 'dockerode'
import { docker, ensureImage } from './dockerhost.js'
import type { JobService } from './schemas.js'

/**
 * PLAN_11 §18 — infrastructure-dependent tests.
 *
 * A job may declare `services:` (Postgres, Redis, Kafka…). Each becomes a
 * container on a private per-job bridge network, reachable from the job
 * container by its service id as a hostname. The job container joins the same
 * network, so `postgres://ci@postgres:5432` just works — the exact shape
 * Testcontainers-style integration tests expect, without the job needing a
 * Docker socket of its own.
 *
 * Readiness is decided host-side through the Docker API, never by shelling into
 * the job container: the job image is the user's and may not have `nc`, `curl`
 * or even a shell we can count on. Two signals are supported —
 *   `ready: { logContains }`  wait until the service prints something
 *   `ready: { healthcheck }`  wait until the image's own HEALTHCHECK passes
 * — and when the image declares a HEALTHCHECK we wait on it by default. A
 * service with neither is considered ready once it is running, which is what
 * `docker run` gives you and is honest about being weaker.
 *
 * Service env comes from the service's own `env` block and nothing else — the
 * pipeline's secrets are NOT poured into a Postgres sidecar just because the job
 * has them. Fixture credentials belong in `env`; real ones stay in the job.
 *
 * Nothing here is allowed to leak: the returned `stop()` removes the containers
 * and the network, and the runner calls it from the job's `finally`.
 */

export interface RunningServices {
  networkName: string | null
  /** extra env for the job container: `<ID>_HOST` / `<ID>_PORT` per service */
  env: string[]
  /** live containers, so the run-level cancel poller can kill them too */
  containers: Map<string, Docker.Container>
  stop: () => Promise<void>
}

export const noServices = (): RunningServices => ({
  networkName: null,
  env: [],
  containers: new Map(),
  stop: async () => {},
})

/** `my-db` → `MY_DB`, so a service id maps to a predictable env var prefix. */
export function envPrefix(serviceId: string): string {
  return serviceId.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase()
}

const READY_TIMEOUT_DEFAULT_S = 60
const READY_TIMEOUT_MAX_S = 600

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function tailLogs(container: Docker.Container, tail = 200): Promise<string> {
  try {
    const buf = (await container.logs({ stdout: true, stderr: true, tail })) as unknown as Buffer
    // multiplexed stream frames carry an 8-byte header per chunk; drop control
    // bytes rather than demuxing — this text is only ever substring-matched
    return Buffer.from(buf)
      .toString('utf8')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  } catch {
    return ''
  }
}

/** Poll until the service reports ready, or the timeout expires. */
async function waitReady(
  service: JobService,
  container: Docker.Container,
  onLog: (line: string) => void,
): Promise<{ ok: boolean; reason?: string }> {
  const ready = service.ready ?? {}
  const timeoutS = Math.min(READY_TIMEOUT_MAX_S, Math.max(1, ready.timeoutSeconds ?? READY_TIMEOUT_DEFAULT_S))
  const deadline = Date.now() + timeoutS * 1000

  const info = await container.inspect().catch(() => null)
  const hasHealthcheck = Boolean(info?.State?.Health)
  const wantHealth = ready.healthcheck ?? hasHealthcheck
  const wantLog = typeof ready.logContains === 'string' && ready.logContains.length > 0

  if (!wantHealth && !wantLog) {
    if (info?.State?.Running) return { ok: true }
    return { ok: false, reason: 'container exited before the job started' }
  }
  if (wantHealth && !hasHealthcheck) {
    onLog(`service ${service.id}: ready.healthcheck requested but image ${service.image} declares none`)
    return { ok: false, reason: 'image declares no HEALTHCHECK' }
  }

  while (Date.now() < deadline) {
    const state = await container.inspect().catch(() => null)
    if (!state) return { ok: false, reason: 'service container disappeared' }
    if (!state.State.Running && !state.State.Restarting) {
      return { ok: false, reason: `service exited with code ${state.State.ExitCode}` }
    }
    if (wantHealth) {
      const status = state.State.Health?.Status
      if (status === 'healthy') return { ok: true }
      if (status === 'unhealthy') return { ok: false, reason: 'HEALTHCHECK reported unhealthy' }
    }
    if (wantLog) {
      const text = await tailLogs(container)
      if (text.includes(ready.logContains!)) return { ok: true }
    }
    await delay(1000)
  }
  return { ok: false, reason: `not ready within ${timeoutS}s` }
}

export interface StartServicesInput {
  services: JobService[]
  runId: string
  jobId: string
  labels: Record<string, string>
  onLog: (stream: 'system' | 'stderr', line: string) => void
}

/**
 * Bring up every declared service. Throws with a readable reason if any of them
 * fails to start or become ready — the caller turns that into a failed step,
 * and everything already started is torn down first.
 */
export async function startJobServices(input: StartServicesInput): Promise<RunningServices> {
  if (input.services.length === 0) return noServices()

  const networkName = `ibrahim-ci-${input.runId.replace(/-/g, '').slice(0, 12)}-${input.jobId}`.slice(0, 60)
  const containers = new Map<string, Docker.Container>()
  const env: string[] = []

  const network = await docker().createNetwork({
    Name: networkName,
    Driver: 'bridge',
    Labels: input.labels,
    // no route off the bridge is removed here: services legitimately pull
    // fixtures. Isolation is per-job, so one job cannot see another's database.
  })

  const stop = async (): Promise<void> => {
    for (const container of containers.values()) {
      await container.remove({ force: true }).catch(() => {})
    }
    containers.clear()
    await network.remove().catch(() => {})
  }

  try {
    for (const service of input.services) {
      const image = service.image
      input.onLog('system', `service ${service.id}: starting ${image}`)
      await ensureImage(image)

      const serviceEnv = Object.entries(service.env).map(([k, v]) => `${k}=${v}`)
      const container = await docker().createContainer({
        Image: image,
        ...(service.command.length > 0 ? { Cmd: service.command } : {}),
        Env: serviceEnv,
        Labels: { ...input.labels, 'ibrahim.service': service.id },
        HostConfig: { NetworkMode: networkName, AutoRemove: false },
        NetworkingConfig: { EndpointsConfig: { [networkName]: { Aliases: [service.id] } } },
      })
      containers.set(service.id, container)
      await container.start()

      const verdict = await waitReady(service, container, (line) => input.onLog('system', line))
      if (!verdict.ok) {
        const logs = await tailLogs(container, 40)
        if (logs.trim()) input.onLog('stderr', `service ${service.id} logs:\n${logs.trim()}`)
        throw new Error(`service ${service.id} (${image}) is not ready: ${verdict.reason}`)
      }
      input.onLog('system', `service ${service.id}: ready at host "${service.id}"`)

      const prefix = envPrefix(service.id)
      env.push(`${prefix}_HOST=${service.id}`)
      if (service.ports.length > 0) env.push(`${prefix}_PORT=${service.ports[0]}`)
    }
  } catch (err) {
    await stop()
    throw err
  }

  return { networkName, env, containers, stop }
}
