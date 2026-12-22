import { createReadStream } from 'node:fs'
import type { Readable } from 'node:stream'
import * as tarStream from 'tar-stream'
import { config } from '../../../config.js'
import { docker, ensureImage, followDockerStream, readFileFromContainer } from '../dockerhost.js'
import { registryRepository } from '../layercache.js'
import type { ImageArchive } from './archive.js'
import { registryConfigJson } from './buildkit.js'
import type { RegistryAuth } from './types.js'

/**
 * docs/BUILDKIT.md B3 — push an image archive straight to its registry, with
 * no Docker daemon in the path.
 *
 * `crane` in a short-lived helper container reads the archive as an OCI image
 * layout and uploads its blobs and manifest as they are, so the registry ends
 * up with BuildKit's manifest byte for byte: the digest recorded on the
 * release and signed is the image that was built and scanned. A docker-style
 * push would re-serialize the manifest.
 *
 * The helper runs on the host network by default, so it reaches the registry
 * the way the daemon's own push did (`localhost:5000` on the build host means
 * the build host). A registry the daemon is told to reach over plain HTTP
 * (`insecure-registries`) is pushed with `--insecure` — read from the daemon,
 * so there is one list, not two.
 */

/** the helper could not run at all — the caller falls back to a daemon push */
export class PusherUnavailableError extends Error {}

const ROOT = '/ibrahim'

/** the helper's program; the push arguments arrive as "$@" and are never parsed by the shell */
export const PUSH_SCRIPT = ['set -e', `mkdir -p ${ROOT}/layout`, `tar -xf ${ROOT}/image.tar -C ${ROOT}/layout`, `rm -f ${ROOT}/image.tar`, 'exec crane push "$@"'].join('\n')

export function pushArgs(ref: string, insecure: boolean): string[] {
  return ['--image-refs', `${ROOT}/refs`, ...(insecure ? ['--insecure'] : []), `${ROOT}/layout`, ref]
}

/** the digest out of crane's `--image-refs` file (`repo:tag@sha256:…`), or null */
export function digestFromRefs(text: string | null): string | null {
  for (const line of (text ?? '').split('\n')) {
    const match = /@(sha256:[a-f0-9]{64})\s*$/.exec(line.trim())
    if (match) return match[1]!
  }
  return null
}

/** the registry host a reference names, or null for a reference with none */
export function registryHost(ref: string): string | null {
  return registryRepository(ref)?.split('/')[0] ?? null
}

/** does the daemon reach this registry over plain HTTP? (`insecure-registries`) */
async function daemonCallsInsecure(host: string): Promise<boolean> {
  const info = (await docker()
    .info()
    .catch(() => null)) as { RegistryConfig?: { IndexConfigs?: Record<string, { Secure?: boolean }> } } | null
  return info?.RegistryConfig?.IndexConfigs?.[host]?.Secure === false
}

function inputTar(archive: ImageArchive, registryConfig: string | null): Readable {
  const pack = tarStream.pack()
  pack.entry({ name: 'ibrahim/', type: 'directory', mode: 0o755 })
  pack.entry({ name: 'ibrahim/auth/', type: 'directory', mode: 0o700 })
  pack.entry({ name: 'ibrahim/auth/config.json', mode: 0o600 }, registryConfig ?? '{}')
  const entry = pack.entry({ name: 'ibrahim/image.tar', size: archive.bytes, mode: 0o644 }, (err) => {
    if (err) pack.destroy(err)
    else pack.finalize()
  })
  const file = createReadStream(archive.path)
  file.on('error', (err) => pack.destroy(err))
  file.pipe(entry)
  return pack
}

export interface PushArchiveInput {
  archive: ImageArchive
  ref: string
  auth: RegistryAuth | undefined
  labels: Record<string, string>
  onLog: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
  /** polled every 10s; a reason stops the push */
  stopReason: () => Promise<string | null>
}

/** Load an archive into the daemon — the fall back when the pusher cannot run. */
export async function loadArchive(archive: ImageArchive): Promise<void> {
  const stream = await docker().loadImage(createReadStream(archive.path))
  await followDockerStream(stream as unknown as NodeJS.ReadableStream)
}

/** Push the archive as `ref`; resolves to the digest the registry now holds. */
export async function pushArchive(input: PushArchiveInput): Promise<string> {
  const host = registryHost(input.ref)
  if (!host) throw new Error(`docker-push: ${input.ref} names no registry to push to`)

  let helper
  try {
    await ensureImage(config.PIPELINE_PUSH_IMAGE)
    const network = config.PIPELINE_PUSH_NETWORK.trim()
    helper = await docker().createContainer({
      Image: config.PIPELINE_PUSH_IMAGE,
      Entrypoint: ['/busybox/sh', '-c', PUSH_SCRIPT, 'ibrahim-push'],
      Cmd: pushArgs(input.ref, await daemonCallsInsecure(host)),
      // empty but for where the login is: a pusher has no business with the build's secrets
      Env: [`DOCKER_CONFIG=${ROOT}/auth`],
      WorkingDir: ROOT,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      HostConfig: { AutoRemove: false, ...(network ? { NetworkMode: network } : {}) },
      Labels: { ...input.labels, 'ibrahim.role': 'image-push' },
    })
  } catch (err) {
    throw new PusherUnavailableError((err as Error).message.split('\n')[0])
  }

  let stopped: string | null = null
  let watch: NodeJS.Timeout | null = null
  try {
    await helper.putArchive(inputTar(input.archive, registryConfigJson(input.auth, input.ref)), { path: '/' })
    const attached = (await helper.attach({ stream: true, stdout: true, stderr: true })) as unknown as Readable
    const lines: string[] = []
    const sink = {
      write(chunk: Buffer) {
        for (const line of chunk.toString('utf8').split('\n')) if (line.trim()) lines.push(line.trimEnd().slice(0, 2000))
        return true
      },
    }
    docker().modem.demuxStream(attached, sink as unknown as NodeJS.WritableStream, sink as unknown as NodeJS.WritableStream)
    await helper.start()
    watch = setInterval(() => {
      void input.stopReason().then((reason) => {
        if (reason && !stopped) {
          stopped = reason
          void helper.kill().catch(() => {})
        }
      })
    }, 10_000)
    const { StatusCode } = (await helper.wait()) as { StatusCode: number }
    // crane logs one line per blob; the head and tail are what anyone reads
    const shown = lines.length > 40 ? [...lines.slice(0, 20), `… ${lines.length - 40} more lines …`, ...lines.slice(-20)] : lines
    for (const line of shown) input.onLog(StatusCode === 0 ? 'stdout' : 'stderr', line)
    if (stopped) throw new Error(stopped)
    if (StatusCode !== 0) throw new Error(`docker-push: pushing ${input.ref} failed (crane exited ${StatusCode})`)
    const digest = digestFromRefs(await readFileFromContainer(helper, `${ROOT}/refs`, 64 * 1024))
    if (!digest) throw new Error(`docker-push: ${input.ref} was pushed but the registry reported no digest`)
    return digest
  } finally {
    if (watch) clearInterval(watch)
    await helper.remove({ force: true }).catch(() => {})
  }
}
