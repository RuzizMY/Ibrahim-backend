import Docker from 'dockerode'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { loadTestRunners } from '../../db/schema/loadtests.js'
import { errors } from '../../lib/errors.js'
import { assertPublicTarget } from '../../lib/ssrf.js'
import { vault } from '../../lib/vault.js'
import { loadCluster } from '../k8s/service.js'
import { docker as platformDocker } from '../pipelines/dockerhost.js'
import { DockerHost, K8sHost, type GeneratorHost } from './hosts.js'

/**
 * K6_TESTING L0 — where a load generator runs.
 *
 * Three answers, resolved in this order:
 *   1. the runner the run (or the test) names
 *   2. the workspace's default runner
 *   3. the platform's own Docker host — the one the build jobs already use
 *
 * (3) needs no row and no credential, which is why a workspace that registers
 * nothing can still run a test. A registered runner is a Docker daemon reached
 * over its API (`tcp`, with a client certificate or without) or over ssh.
 */

export type RunnerRow = typeof loadTestRunners.$inferSelect

export const PLATFORM_RUNNER_LABEL = 'Platform Docker host'

export async function loadRunner(workspaceId: string, id: string): Promise<RunnerRow> {
  const [row] = await db
    .select()
    .from(loadTestRunners)
    .where(and(eq(loadTestRunners.id, id), eq(loadTestRunners.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('load test runner', id)
  return row
}

async function defaultRunner(workspaceId: string): Promise<RunnerRow | null> {
  const [row] = await db
    .select()
    .from(loadTestRunners)
    .where(and(eq(loadTestRunners.workspaceId, workspaceId), eq(loadTestRunners.isDefault, true)))
    .limit(1)
  return row ?? null
}

/**
 * A client for one registered runner. The host is user input, so it goes through
 * the same guard every other outbound target does before a socket opens — a
 * private Docker host is legitimate, and is what the Server Egress allow-list is
 * for (the docker_swarm target's rule).
 */
export async function runnerClient(runner: RunnerRow): Promise<Docker> {
  if (runner.kind === 'k8s') throw new Error(`runner "${runner.name}" is a Kubernetes namespace, not a Docker host`)
  const secrets = await vault.getAll('load_test_runner', runner.id)
  await assertPublicTarget(new URL(`http://${runner.host}:${runner.port}`), runner.workspaceId)

  if (runner.kind === 'ssh') {
    if (!secrets.sshKey) throw new Error(`runner "${runner.name}" has no ssh key stored`)
    return new Docker({
      protocol: 'ssh',
      host: runner.host,
      port: runner.port,
      username: runner.username ?? 'root',
      sshOptions: { privateKey: secrets.sshKey, passphrase: secrets.sshPassphrase },
    } as Docker.DockerOptions)
  }

  const tls = Boolean(secrets.ca && secrets.cert && secrets.key)
  return new Docker({
    host: runner.host,
    port: runner.port,
    protocol: tls ? 'https' : 'http',
    ...(tls ? { ca: secrets.ca, cert: secrets.cert, key: secrets.key } : {}),
  })
}


/** Which row a run would use, without opening a connection — null is the platform host. */
export async function pickRunner(workspaceId: string, requested: string | null | undefined): Promise<RunnerRow | null> {
  if (requested) return loadRunner(workspaceId, requested)
  return defaultRunner(workspaceId)
}

/**
 * L4 — a runner as something a load generator can be started on. The cluster a
 * k8s runner names is read from the registry under THIS workspace, so a runner
 * row can never reach a cluster its workspace could not already open.
 */
export async function resolveHost(workspaceId: string, runnerId: string | null): Promise<GeneratorHost> {
  if (!runnerId) return new DockerHost(platformDocker(), PLATFORM_RUNNER_LABEL, 'platform', null)
  const runner = await loadRunner(workspaceId, runnerId)
  if (runner.kind === 'k8s') {
    if (!runner.clusterId || !runner.namespace) throw new Error(`runner "${runner.name}" names no cluster or namespace`)
    const cluster = await loadCluster(workspaceId, runner.clusterId)
    return new K8sHost(cluster, runner.namespace, runner.name, runner.id)
  }
  return new DockerHost(await runnerClient(runner), runner.name, runner.kind, runner.id)
}

export interface RunnerInfo {
  version: string
  os: string
  cpus: number
  memoryBytes: number
  name: string
}

/** Ask a daemon who it is. Throws with the daemon's own message when it cannot be reached. */
export async function probeDocker(client: Docker): Promise<RunnerInfo> {
  const info = (await Promise.race([
    client.info(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('no answer from the Docker daemon after 10s')), 10_000)),
  ])) as Record<string, unknown>
  return {
    version: String(info.ServerVersion ?? ''),
    os: String(info.OperatingSystem ?? info.OSType ?? ''),
    cpus: Number(info.NCPU ?? 0),
    memoryBytes: Number(info.MemTotal ?? 0),
    name: String(info.Name ?? ''),
  }
}

export const serializeRunner = (row: RunnerRow, secretKeys: string[] = []) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  kind: row.kind,
  host: row.host,
  port: row.port,
  /** k8s only */
  clusterId: row.clusterId,
  namespace: row.namespace,
  username: row.username,
  isDefault: row.isDefault,
  /** tcp: whether a client certificate is stored — a plaintext daemon is named as such, never implied */
  tls: secretKeys.includes('ca') && secretKeys.includes('cert') && secretKeys.includes('key'),
  hasSshKey: secretKeys.includes('sshKey'),
  info: row.info as RunnerInfo | null,
  lastStatus: row.lastStatus,
  lastError: row.lastError,
  lastCheckedAt: row.lastCheckedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})
