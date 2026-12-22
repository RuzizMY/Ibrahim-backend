import { config } from '../../config.js'

/**
 * docs/CI_GAPS.md G2 — Docker layer cache in the app's own registry.
 *
 * `docker-build` pulls `<repository>:buildcache` and builds with it as
 * `cachefrom`; a build that is allowed to write the cache (not a pull request)
 * tags its result with that name and `docker-push` publishes it after the
 * image. No new storage, and it works across runner hosts — the cache lives
 * wherever the image does.
 *
 * The classic builder, not BuildKit: over the Engine API, BuildKit (`version=2`)
 * needs a client gRPC session for registry auth and base-image resolution, which
 * dockerode does not provide — builds failed with "no active session … context
 * deadline exceeded". The classic builder reuses a `cachefrom` image's layers
 * once it is pulled locally; only the final stage of a multi-stage Dockerfile is
 * cached, builder stages rebuild unless their layers repeat.
 */

export const CACHE_TAG = 'buildcache'

export function layerCacheEnabled(w: Record<string, unknown>): boolean {
  return config.PIPELINE_DOCKER_LAYER_CACHE && w.cache !== false && w.cache !== 'false'
}

/** `ghcr.io/acme/web:abc123` → `ghcr.io/acme/web`; null when the reference names no registry host. */
export function registryRepository(ref: string): string | null {
  const noDigest = ref.split('@')[0]!
  const slash = noDigest.lastIndexOf('/')
  const colon = noDigest.lastIndexOf(':')
  const repo = colon > slash ? noDigest.slice(0, colon) : noDigest
  const first = repo.split('/')[0]!
  // a bare `web:abc` or `acme/web` would be resolved against Docker Hub — a
  // cache nobody configured, on an account that is not ours to write to
  if (!repo.includes('/') || !(first.includes('.') || first.includes(':') || first === 'localhost')) return null
  return repo
}

/**
 * The cache reference a build reads (and, outside pull requests, writes):
 * `with.cacheRef` when given and it names a registry, else `<repository>:buildcache`.
 */
export function cacheRefFor(tag: string, override: unknown): string | null {
  if (typeof override === 'string' && override.trim()) {
    return registryRepository(override.trim()) ? override.trim() : null
  }
  const repo = registryRepository(tag)
  return repo ? `${repo}:${CACHE_TAG}` : null
}

/** `ghcr.io/acme/web:buildcache` → `{ repo, tag }` for `image.tag()`. */
export function splitRef(ref: string): { repo: string; tag: string } {
  const slash = ref.lastIndexOf('/')
  const colon = ref.lastIndexOf(':')
  return colon > slash ? { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) } : { repo: ref, tag: 'latest' }
}
