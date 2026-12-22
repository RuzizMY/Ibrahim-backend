import { Transform } from 'node:stream'
import type Docker from 'dockerode'
import { config } from '../../../config.js'
import { acquireBuildSlot, isCorruptLayerCacheError } from '../buildlock.js'
import { currentBuildHost } from '../build-host-context.js'
import { docker, followDockerStream } from '../dockerhost.js'
import { splitRef } from '../layercache.js'
import { buildContextSource, describeContextStats, type BuildContextSource } from './context.js'
import { buildKitOnly } from './features.js'
import type { ImageBuilder, ImageBuildIO, ImageBuildRequest, ImageBuildResult } from './types.js'

/**
 * The classic builder over the Engine API (dockerode) — every `docker-build`
 * until docs/BUILDKIT.md B1, and the fallback after it.
 *
 * Never BuildKit (`version: '2'`) through this path: BuildKit resolves base
 * images through a client gRPC session (`/session`) that dockerode never opens,
 * so every FROM failed with "no active session … context deadline exceeded".
 * The classic builder reuses layers from a `cachefrom` image only when it is
 * present locally, so the cache is pulled first — a missing or unreadable one
 * is a slower build, never a failed one.
 */

/**
 * How long a docker build may move no context bytes, or hold a delivered
 * context without a word, before it is called dead rather than slow.
 */
export const BUILD_CONTEXT_STALL_MS = 5 * 60_000

export const classicBuilder: ImageBuilder = {
  name: 'classic',
  async build(req: ImageBuildRequest, io: ImageBuildIO): Promise<ImageBuildResult> {
    // docs/BUILDKIT.md B4 — nothing here can mount a secret or an ssh key or
    // build for another platform; building without them would be a different image
    const only = buildKitOnly(req)
    if (only.length > 0) {
      io.log('stderr', `docker build stopped — ${only.join(', ')} need the BuildKit builder (with.builder: buildkit and PIPELINE_BUILDKIT_ADDR)`)
      return { ok: false }
    }
    const { cacheRef, writesCache, registryAuth, tag } = req

    let cacheReady = false
    if (cacheRef && req.noCache) {
      io.log('system', `layer cache: not read — a build without cache${writesCache ? `; this build refreshes ${cacheRef}` : ''}`)
    } else if (cacheRef) {
      try {
        const { repo, tag: cacheTag } = splitRef(cacheRef)
        await followDockerStream(await docker().pull(`${repo}:${cacheTag}`, registryAuth ? { authconfig: registryAuth } : {}))
        cacheReady = true
        io.log('system', `layer cache: from ${cacheRef}${writesCache ? '' : ' (read only — pull request)'}`)
      } catch (err) {
        io.log('system', `layer cache: ${cacheRef} not available yet (${(err as Error).message.split('\n')[0]}) — building without it`)
      }
    }

    const context = await buildContextSource(req.container, req.contextSegments, req.dockerfile)

    // Take the Docker host in turns (pipelines/buildlock.ts): parallel classic
    // builds restoring the same cached layer can corrupt its image store.
    // The job's timeout clock stops while it queues — waiting is not work.
    io.jobClock?.pause()
    const slot = await acquireBuildSlot({
      redis: io.redis,
      // the build host's own slots (docs/PLATFORM_SETTINGS.md P1), else PIPELINE_DOCKER_BUILD_SLOTS
      slots: currentBuildHost().buildSlots,
      maxWaitMs: config.PIPELINE_DOCKER_SLOT_WAIT_MS,
      isCanceled: () => io.isCanceled(),
      onWait: (waitedMs, first) =>
        io.log(
          'system',
          first ? 'waiting for the Docker host — another build is using it' : `still waiting for the Docker host (${Math.round(waitedMs / 1000)}s)`,
        ),
      onLockError: (err) => io.log('system', `build lock unavailable (${err.message.split('\n')[0]}) — building without it`),
    }).finally(() => io.jobClock?.resume())
    if (!slot.acquired) {
      io.log(
        'stderr',
        slot.reason === 'canceled'
          ? 'docker build stopped — the run was canceled while waiting for the Docker host'
          : `docker build stopped — waited ${Math.round(slot.waitedMs / 1000)}s for the Docker host and it never freed up (limit: PIPELINE_DOCKER_SLOT_WAIT_MS)`,
      )
      return { ok: false }
    }
    io.note?.({ builder: 'classic', name: null, queueMs: slot.waitedMs })
    if (slot.waitedMs >= 1_000) io.log('system', `got the Docker host after ${Math.round(slot.waitedMs / 1000)}s`)
    // without a job clock, the timeout counts from getting the Docker host
    const stepStartedAt = Date.now()

    try {
      const attempt = (mode: 'cached' | 'no-cache') =>
        buildOnce({ req, io, context, mode, cacheFrom: mode === 'cached' && cacheReady ? cacheRef : null, stepStartedAt })
      let outcome: 'built' | 'stopped'
      try {
        // a build without cache: `nocache`, so the host's own layers are not reused either
        outcome = await attempt(req.noCache ? 'no-cache' : 'cached')
      } catch (err) {
        if (req.noCache) throw err
        if (!isCorruptLayerCacheError(err)) throw err
        io.log(
          'system',
          `layer cache: the Docker host's image store refused a cached layer (${(err as Error).message.split('\n')[0]}) — building again without any cache. ` +
            'The host still holds the broken record: prune its dangling images and build cache to make cached builds fast again.',
        )
        outcome = await attempt('no-cache')
      }
      if (outcome === 'stopped') return { ok: false }

      let cacheToPublish: string | null = null
      if (cacheRef && writesCache) {
        // a cache that could not be named is a slower next build, never a failed one
        await docker()
          .getImage(tag)
          .tag(splitRef(cacheRef))
          .then(() => {
            cacheToPublish = cacheRef
          })
          .catch((err) => io.log('system', `layer cache: could not tag ${cacheRef} (${(err as Error).message})`))
      }
      return { ok: true, imageRef: tag, cacheToPublish, archive: null }
    } finally {
      await slot.held.release()
    }
  },
}

/**
 * One build attempt. Re-entrant: the context is re-read from the job container
 * each time, because the daemon consumes the stream it is sent.
 *   cached   — the normal build: `cachefrom` the `:buildcache` when it was pulled
 *   no-cache — `nocache`, after the daemon's own image store refused a cached
 *              layer; the local cache would hit the same record
 */
async function buildOnce(opts: {
  req: ImageBuildRequest
  io: ImageBuildIO
  context: BuildContextSource
  mode: 'cached' | 'no-cache'
  cacheFrom: string | null
  stepStartedAt: number
}): Promise<'built' | 'stopped'> {
  const { req, io, mode, cacheFrom, stepStartedAt } = opts
  const { stream: context, source, stats } = await opts.context.open()

  // The daemon says nothing until it holds the WHOLE context, and the context
  // is the checkout as the build left it crossing the link to the Docker host.
  // Unmetered, a slow transfer and a dead one are the same silent log line —
  // and since this step runs on the host, killing the job container (what
  // cancel and the job timeout do) never ended it.
  let sentBytes = 0
  let lastByteAt = Date.now()
  let contextSent = false
  let daemonAnswered = false
  const sentMb = () => `${(sentBytes / 1_048_576).toFixed(1)} MB`
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      sentBytes += chunk.length
      lastByteAt = Date.now()
      done(null, chunk)
    },
    flush(done) {
      contextSent = true
      for (const line of describeContextStats(stats)) io.log('system', line)
      io.log('system', `build context sent (${sentMb()}) — waiting for the Docker host`)
      done()
    },
  })
  source.on('error', (err) => meter.destroy(err))
  context.on('error', (err) => meter.destroy(err))
  context.pipe(meter)

  const abort = new AbortController()
  let stopReason: string | null = null
  let rejectStopped: (err: Error) => void = () => {}
  const stopped = new Promise<never>((_, reject) => {
    rejectStopped = reject
  })
  stopped.catch(() => {})
  const stop = (reason: string) => {
    if (stopReason) return
    stopReason = reason
    abort.abort()
    meter.destroy()
    rejectStopped(new Error(reason))
  }
  const watch = setInterval(() => {
    if (!daemonAnswered) {
      if (!contextSent) io.log('system', `sending build context… ${sentMb()}`)
      const quietMs = Date.now() - lastByteAt
      if (quietMs > BUILD_CONTEXT_STALL_MS) {
        return stop(
          contextSent
            ? `the Docker host accepted the build context (${sentMb()}) and then said nothing for ${Math.round(quietMs / 1000)}s`
            : `build context stalled at ${sentMb()} — no data reached the Docker host for ${Math.round(quietMs / 1000)}s`,
        )
      }
    }
    // the job's own clock when there is one (it already leaves the queue for
    // the Docker host out); else a full timeout from getting the host
    if (io.jobClock ? io.jobClock.remaining() <= 0 : Date.now() - stepStartedAt > config.PIPELINE_JOB_TIMEOUT_MS) {
      return stop(`docker build stopped — past the job timeout (${config.PIPELINE_JOB_TIMEOUT_MS}ms)`)
    }
    void io.isCanceled().then((canceled) => {
      if (canceled) stop('docker build stopped — the run was canceled')
    })
  }, 10_000)
  try {
    const stream = await Promise.race([
      docker().buildImage(meter as never, {
        t: req.tag,
        dockerfile: req.dockerfile,
        abortSignal: abort.signal,
        ...(cacheFrom ? { cachefrom: [cacheFrom] } : {}),
        ...(mode === 'no-cache' ? { nocache: true } : {}),
      } as Docker.ImageBuildOptions),
      stopped,
    ])
    await Promise.race([
      followDockerStream(stream, (event) => {
        daemonAnswered = true
        if (event.stream?.trim()) io.log('stdout', event.stream.trim())
      }),
      stopped,
    ])
  } catch (err) {
    if (!stopReason) throw err
    io.log('stderr', stopReason)
    return 'stopped'
  } finally {
    clearInterval(watch)
  }
  return 'built'
}
