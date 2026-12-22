import { AsyncLocalStorage } from 'node:async_hooks'
import { config } from '../../config.js'

/**
 * docs/PLATFORM_SETTINGS.md P1 — which Docker host the code running now belongs to.
 *
 * A pipeline run is placed on ONE host for its whole life (job containers, sidecars,
 * the run's shared workspace volume and the image build must share a daemon). The
 * runner opens a context for the run and fills it in once the run is placed; every
 * Docker call under it — `docker()`, the build-slot key, BuildKit's address and
 * network, the runner identity — reads it from here. Outside a run (the API, debug
 * sessions, workflow docker tasks) there is no context and the answer is DOCKER_HOST,
 * exactly as before the registry existed.
 *
 * No imports beyond config, so dockerhost.ts can depend on it without a cycle.
 */

export interface RuntimeBuildHost {
  /** registry row id; null = the environment's DOCKER_HOST */
  id: string | null
  source: 'env' | 'registry'
  name: string
  /** ssh://… · tcp://… · unix://… ; null = Docker's own default socket */
  dockerHost: string | null
  sshKey: string | null
  sshPassphrase: string | null
  /** last change to the row — part of the client cache key, so an edit reconnects */
  version: string
  maxRuns: number
  /** classic-builder slots on this daemon */
  buildSlots: number
  buildkitAddr: string
  buildkitNetwork: string
  buildkitConcurrency: number
}

/** DOCKER_HOST and the global settings, read fresh — they can change live (P0). */
export function envBuildHost(): RuntimeBuildHost {
  const dockerHost = process.env.DOCKER_HOST?.trim() || null
  return {
    id: null,
    source: 'env',
    name: describeDockerHost(dockerHost),
    dockerHost,
    sshKey: null,
    sshPassphrase: null,
    version: 'env',
    maxRuns: Number.POSITIVE_INFINITY,
    buildSlots: config.PIPELINE_DOCKER_BUILD_SLOTS,
    buildkitAddr: config.PIPELINE_BUILDKIT_ADDR.trim(),
    buildkitNetwork: config.PIPELINE_BUILDKIT_NETWORK.trim(),
    buildkitConcurrency: config.PIPELINE_BUILDKIT_CONCURRENCY,
  }
}

/** A Docker host address as a short machine name, never the username. */
export function describeDockerHost(dockerHost: string | null): string {
  if (!dockerHost || dockerHost.startsWith('unix://') || dockerHost.startsWith('npipe://')) return 'local docker'
  try {
    return new URL(dockerHost).hostname || dockerHost
  } catch {
    return dockerHost
  }
}

interface HostSlot {
  host: RuntimeBuildHost | null
}

const storage = new AsyncLocalStorage<HostSlot>()

/** Run `fn` with an empty host slot the caller fills in with `setCurrentBuildHost`. */
export function withBuildHostSlot<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ host: null }, fn)
}

/** Place the current run. A no-op outside `withBuildHostSlot`. */
export function setCurrentBuildHost(host: RuntimeBuildHost): void {
  const slot = storage.getStore()
  if (slot) slot.host = host
}

/** The host the current code belongs to: the run's, else DOCKER_HOST. */
export function currentBuildHost(): RuntimeBuildHost {
  return storage.getStore()?.host ?? envBuildHost()
}

/** Run `fn` against a specific host (a Test, a cleanup) outside a run. */
export function withBuildHost<T>(host: RuntimeBuildHost, fn: () => Promise<T>): Promise<T> {
  return storage.run({ host }, fn)
}
