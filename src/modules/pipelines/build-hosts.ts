import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'
import { asc } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { buildHosts, type BuildHostRow } from '../../db/schema/platform-settings.js'
import { onPlatformChange } from '../../lib/platform-settings/index.js'
import { vault } from '../../lib/vault.js'
import { acquireLock, releaseLock, renewLock } from '../../queue/lock.js'
import { describeDockerHost, envBuildHost, type RuntimeBuildHost } from './build-host-context.js'
import Docker from 'dockerode'
import { dockerClientFor, dockerOptionsFor } from './dockerhost.js'

/**
 * docs/PLATFORM_SETTINGS.md P1 — the build-host registry at run time: which hosts
 * exist, where a run goes, and the per-host run slots.
 */

export const NIL_WORKSPACE = '00000000-0000-0000-0000-000000000000'
export const SSH_KEY = 'sshPrivateKey'
export const SSH_PASSPHRASE = 'sshPassphrase'

const SLOT_TTL_MS = 60_000
const PING_TIMEOUT_MS = 5_000
const DOWN_MS = 60_000

export const runSlotKey = (hostId: string, n: number) => `ibrahim:build-host:${hostId}:run:${n}`

// ---- the registry, cached ------------------------------------------------------------------

let cache: { at: number; hosts: RuntimeBuildHost[]; rows: BuildHostRow[] } | null = null
const CACHE_MS = 15_000
onPlatformChange('build_hosts', () => {
  cache = null
})

export function toRuntimeHost(row: BuildHostRow, secrets: { sshKey: string | null; sshPassphrase: string | null }): RuntimeBuildHost {
  return {
    id: row.id,
    source: 'registry',
    name: row.name,
    dockerHost: row.dockerHost,
    sshKey: secrets.sshKey,
    sshPassphrase: secrets.sshPassphrase,
    version: row.updatedAt,
    maxRuns: row.maxRuns,
    buildSlots: row.buildSlots,
    buildkitAddr: row.buildkitAddr.trim(),
    buildkitNetwork: row.buildkitNetwork.trim(),
    buildkitConcurrency: row.buildkitConcurrency ?? config.PIPELINE_BUILDKIT_CONCURRENCY,
  }
}

export async function hostSecrets(id: string): Promise<{ sshKey: string | null; sshPassphrase: string | null }> {
  const all = await vault.getAll('build_host', id).catch(() => ({}) as Record<string, string>)
  return { sshKey: all[SSH_KEY] ?? null, sshPassphrase: all[SSH_PASSPHRASE] ?? null }
}

/** Every registry host with its credentials. Empty while break-glass is on. */
export async function registryHosts(): Promise<RuntimeBuildHost[]> {
  if (config.IBRAHIM_IGNORE_DB_SETTINGS) return []
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.hosts
  const rows = await db.select().from(buildHosts).orderBy(asc(buildHosts.name))
  const hosts = await Promise.all(rows.map(async (r) => toRuntimeHost(r, await hostSecrets(r.id))))
  cache = { at: Date.now(), hosts, rows }
  return hosts
}

async function registryRows(): Promise<BuildHostRow[]> {
  await registryHosts()
  return cache?.rows ?? []
}

// ---- placement -----------------------------------------------------------------------------

/** Rendezvous order of hosts for a project: the same project keeps landing on the same machine. Pure. */
export function rankHosts<T extends { id: string | null }>(hosts: T[], projectId: string): T[] {
  const score = (h: T) => BigInt(`0x${createHash('sha256').update(`${projectId}\u0000${h.id}`).digest('hex').slice(0, 15)}`)
  return [...hosts].sort((a, b) => {
    const d = score(b) - score(a)
    return d > 0n ? 1 : d < 0n ? -1 : 0
  })
}

const downUntil = new Map<string, number>()
/** tests: forget which hosts were unreachable */
export const resetHostHealth = (): void => downUntil.clear()
const isDown = (id: string) => (downUntil.get(id) ?? 0) > Date.now()

export interface HostLease {
  host: RuntimeBuildHost
  /** which run slot; -1 for DOCKER_HOST, which has none */
  slot: number
  /** hosts skipped on the way, with why — for the run log */
  skipped: string[]
  release(): Promise<void>
}

export type Placement = { kind: 'placed'; lease: HostLease } | { kind: 'full'; reason: string }

const NO_RELEASE = async () => {}

async function pingHost(host: RuntimeBuildHost): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      dockerClientFor(host).ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${PING_TIMEOUT_MS / 1000}s`)), PING_TIMEOUT_MS)
      }),
    ])
    return null
  } catch (err) {
    return (err as Error).message.split('\n')[0] ?? 'unreachable'
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Where a run goes (docs/PLATFORM_SETTINGS.md §7).
 *
 * No ENABLED host in the registry → DOCKER_HOST, exactly as before. Otherwise the
 * enabled, non-draining hosts in rendezvous order; the first with a free run slot
 * whose Docker answers takes the run. All full → `full`, and the caller requeues.
 */
export async function placeRun(opts: {
  redis: Redis
  projectId: string
  /** tests: the registry to place against instead of the database */
  registry?: { hosts: RuntimeBuildHost[]; rows: BuildHostRow[] }
  /** tests: how a host is checked before it takes the run */
  ping?: (host: RuntimeBuildHost) => Promise<string | null>
}): Promise<Placement> {
  let hosts: RuntimeBuildHost[]
  let rows: BuildHostRow[]
  try {
    hosts = opts.registry?.hosts ?? (await registryHosts())
    rows = opts.registry?.rows ?? (await registryRows())
  } catch {
    // the registry could not be read: build where builds always went
    return { kind: 'placed', lease: { host: envBuildHost(), slot: -1, skipped: ['build-host registry unreadable — using DOCKER_HOST'], release: NO_RELEASE } }
  }
  const state = new Map(rows.map((r) => [r.id, r]))
  const enabled = hosts.filter((h) => state.get(h.id!)?.enabled)
  if (enabled.length === 0) return { kind: 'placed', lease: { host: envBuildHost(), slot: -1, skipped: [], release: NO_RELEASE } }

  const open = enabled.filter((h) => !state.get(h.id!)?.draining)
  if (open.length === 0) return { kind: 'full', reason: 'every build host is draining' }

  const skipped: string[] = []
  for (const host of rankHosts(open, opts.projectId)) {
    if (isDown(host.id!)) {
      skipped.push(`${host.name}: unreachable a moment ago`)
      continue
    }
    for (let n = 0; n < host.maxRuns; n++) {
      const key = runSlotKey(host.id!, n)
      let token: string | null
      try {
        token = await acquireLock(opts.redis, key, SLOT_TTL_MS)
      } catch {
        // Redis is down: place without a slot rather than stop every build
        return { kind: 'placed', lease: { host, slot: -1, skipped, release: NO_RELEASE } }
      }
      if (!token) continue
      const problem = await (opts.ping ?? pingHost)(host)
      if (problem) {
        await releaseLock(opts.redis, key, token).catch(() => {})
        downUntil.set(host.id!, Date.now() + DOWN_MS)
        skipped.push(`${host.name}: ${problem}`)
        break
      }
      return { kind: 'placed', lease: holdLease(opts.redis, host, key, n, token, skipped) }
    }
    if (!isDown(host.id!)) skipped.push(`${host.name}: all ${host.maxRuns} run slots busy`)
  }
  return { kind: 'full', reason: skipped.join('; ') || 'no build host is free' }
}

function holdLease(redis: Redis, host: RuntimeBuildHost, key: string, slot: number, token: string, skipped: string[]): HostLease {
  const renew = setInterval(() => void renewLock(redis, key, token, SLOT_TTL_MS).catch(() => {}), SLOT_TTL_MS / 3)
  renew.unref?.()
  let released = false
  return {
    host,
    slot,
    skipped,
    async release() {
      if (released) return
      released = true
      clearInterval(renew)
      await releaseLock(redis, key, token).catch(() => {})
    },
  }
}

/** Run slots held on a host right now. */
export async function runsInUse(redis: Redis, hostId: string, maxRuns: number): Promise<number> {
  if (maxRuns <= 0) return 0
  const keys = Array.from({ length: Math.min(maxRuns, 200) }, (_, n) => runSlotKey(hostId, n))
  return redis.exists(...keys).catch(() => 0)
}

// ---- test ----------------------------------------------------------------------------------

export interface HostCheck {
  ok: boolean
  at: string
  error?: string
  serverVersion?: string
  os?: string
  cpus?: number
  memoryBytes?: number
  /** null = no network named; false = named but missing on the host */
  buildkitNetwork?: boolean | null
  /** the buildkitd container answering on the named network, when one is set */
  buildkitContainer?: string | null
}

/** Connect with the given credentials and read `docker info`. Never throws. */
export async function checkHost(host: RuntimeBuildHost): Promise<HostCheck> {
  const at = new Date().toISOString()
  // a fresh client, never the cached one: a Test checks the credentials just typed
  const client = new Docker(dockerOptionsFor(host))
  try {
    const info = (await Promise.race([
      client.info(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('no answer in 15s')), 15_000)),
    ])) as { ServerVersion?: string; OperatingSystem?: string; NCPU?: number; MemTotal?: number }
    const check: HostCheck = {
      ok: true,
      at,
      serverVersion: info.ServerVersion,
      os: info.OperatingSystem,
      cpus: info.NCPU,
      memoryBytes: info.MemTotal,
      buildkitNetwork: null,
      buildkitContainer: null,
    }
    if (host.buildkitNetwork) {
      try {
        const net = (await client.getNetwork(host.buildkitNetwork).inspect()) as { Containers?: Record<string, { Name?: string }> }
        check.buildkitNetwork = true
        const want = host.buildkitAddr.replace(/^tcp:\/\//, '').replace(/:\d+$/, '')
        const names = Object.values(net.Containers ?? {}).map((c) => c.Name ?? '')
        check.buildkitContainer = want && names.includes(want) ? want : null
      } catch {
        check.buildkitNetwork = false
      }
    }
    return check
  } catch (err) {
    return { ok: false, at, error: (err as Error).message.split('\n')[0] ?? 'failed' }
  }
}

export const hostLabel = (dockerHost: string): string => describeDockerHost(dockerHost)
