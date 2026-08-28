import type { Readable } from 'node:stream'
import type Docker from 'dockerode'
import * as tarStream from 'tar-stream'
import { config } from '../../config.js'
import {
  deleteObject,
  getObjectStream,
  headObject,
  putObject,
  s3Configured,
  sanitizeSegment,
} from '../../lib/storage.js'

/**
 * PLAN_11 R6 §30 — per-release static assets.
 *
 * The image is already immutable; what §30 asks for on top is that **deployment
 * A's assets keep being served after deployment B goes live**. A browser holding
 * a page rendered by the old release still references the old release's hashed
 * chunks, and those chunks exist in no running container the moment the rollout
 * finishes — so the page 404s on its own JavaScript for as long as that tab is
 * open.
 *
 * The fix is to stop serving those files from the workload at all: a
 * `publish-static` step copies the built asset directory into the shipped object
 * store under the RUN that produced it, and `GET /assets/:projectId/*` resolves a
 * path across the retained bundles, newest first. Nothing is overwritten between
 * releases, so an old chunk stays reachable until its bundle ages out.
 *
 * No migration: the key layout is derived from ids that already exist, and the
 * only index is an object in the same bucket.
 *
 * The one thing the platform cannot do for the app is point the browser here —
 * that is `assetPrefix` (Next.js) or its framework equivalent, which is baked in
 * at BUILD time. The generated pipeline exports `ASSET_PREFIX` for the build step
 * and the UI shows the URL; a repo that never reads it is simply unchanged.
 */

/** Caps: a bundle is hashed front-end assets, not a place to park a dataset. */
const MAX_FILES = 5_000
const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_FILE_BYTES = 64 * 1024 * 1024

/** How many bundles stay resolvable when the step does not say. */
export const DEFAULT_KEEP = 5

const CONTENT_TYPES: Record<string, string> = {
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  wasm: 'application/wasm',
  webmanifest: 'application/manifest+json',
  xml: 'application/xml',
}

export const contentTypeFor = (path: string): string => {
  const ext = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : ''
  return CONTENT_TYPES[ext] ?? 'application/octet-stream'
}

// ---- key layout -------------------------------------------------------------------------

const root = (projectId: string): string => `app-static/${sanitizeSegment(projectId)}`
const indexKey = (projectId: string): string => `${root(projectId)}/index.json`
const manifestKey = (projectId: string, runId: string): string =>
  `${root(projectId)}/manifests/${sanitizeSegment(runId)}.json`
const objectKey = (projectId: string, runId: string, path: string): string =>
  `${root(projectId)}/bundles/${sanitizeSegment(runId)}/${path}`

/**
 * Normalize a request path into the frame a manifest is keyed by. Returns null
 * for anything that tries to leave it — the path arrives from the open internet
 * and is concatenated into an object key.
 */
export function normalizeAssetPath(raw: string): string | null {
  const decoded = (() => {
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  })()
  const trimmed = decoded.replace(/^\/+/, '').split('?')[0]!.split('#')[0]!
  if (!trimmed || trimmed.length > 1024) return null
  if (trimmed.includes('\0') || trimmed.includes('\\')) return null
  const segments = trimmed.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  return segments.join('/')
}

// ---- the published record ----------------------------------------------------------------

export interface StaticBundle {
  runId: string
  publishedAt: string
  /** URL frame the files were published under, e.g. `_next/static` */
  urlPath: string
  files: number
  bytes: number
}

export interface StaticIndex {
  bundles: StaticBundle[]
}

interface StaticManifest {
  runId: string
  urlPath: string
  publishedAt: string
  /** path (already inside `urlPath`) → size in bytes */
  files: Record<string, number>
}

async function readJson<T>(key: string): Promise<T | null> {
  if (!s3Configured()) return null
  if (!(await headObject(key))) return null
  try {
    const stream = await getObjectStream(key)
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T
  } catch {
    return null
  }
}

const writeJson = (key: string, value: unknown): Promise<void> =>
  putObject(key, Buffer.from(JSON.stringify(value)), 'application/json')

export async function loadStaticIndex(projectId: string): Promise<StaticIndex> {
  return (await readJson<StaticIndex>(indexKey(projectId))) ?? { bundles: [] }
}

// ---- reading a file out of the job container ---------------------------------------------

interface CollectedFile {
  path: string
  body: Buffer
}

/**
 * Stream one directory out of the job container. Entries are re-rooted onto the
 * directory the caller named, so `path: '.next/static'` yields `chunks/x.js`
 * rather than `static/chunks/x.js`.
 */
async function collectDirectory(
  container: Docker.Container,
  dir: string,
  onLog: (line: string) => void,
): Promise<{ files: CollectedFile[]; truncated: boolean }> {
  const absolute = `/workspace/${dir.replace(/^\/+|\/+$/g, '')}`
  let archive: Readable
  try {
    archive = (await container.getArchive({ path: absolute })) as unknown as Readable
  } catch {
    return { files: [], truncated: false }
  }

  const files: CollectedFile[] = []
  let bytes = 0
  let truncated = false
  const extract = tarStream.extract()
  await new Promise<void>((resolve, reject) => {
    extract.on('entry', (header, stream, next) => {
      // getArchive roots every entry at basename(absolute)
      const relative = header.name.split('/').slice(1).join('/')
      const size = header.size ?? 0
      const skip =
        header.type !== 'file' ||
        !relative ||
        size > MAX_FILE_BYTES ||
        files.length >= MAX_FILES ||
        bytes + size > MAX_TOTAL_BYTES
      if (skip) {
        if (header.type === 'file' && relative) truncated = true
        stream.resume()
        stream.on('end', next)
        return
      }
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('end', () => {
        const body = Buffer.concat(chunks)
        bytes += body.byteLength
        files.push({ path: relative, body })
        next()
      })
      stream.on('error', () => next())
    })
    extract.on('finish', resolve)
    extract.on('error', reject)
    archive.pipe(extract)
  })
  if (truncated) {
    onLog(
      `asset scan hit its cap (${MAX_FILES} files / ${Math.round(MAX_TOTAL_BYTES / 1024 / 1024)}MB / ` +
        `${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB per file) — some files were not published`,
    )
  }
  return { files, truncated }
}

// ---- publishing --------------------------------------------------------------------------

export interface PublishStaticConfig {
  /** directory in the workspace holding the built assets */
  path: string
  /** URL frame those files are served under */
  urlPath: string
  /** how many bundles (this one included) stay resolvable */
  keep: number
}

export function parsePublishStaticConfig(raw: Record<string, unknown> | undefined): PublishStaticConfig {
  const w = raw ?? {}
  const path = typeof w.path === 'string' && w.path.trim() ? w.path.trim() : '.next/static'
  const rawUrl = typeof w.urlPath === 'string' && w.urlPath.trim() ? w.urlPath.trim() : '_next/static'
  const keepRaw = Number(w.keep)
  return {
    path,
    // a leading slash is the spelling everyone writes; the store is keyed without one
    urlPath: rawUrl.replace(/^\/+|\/+$/g, ''),
    keep: Number.isFinite(keepRaw) ? Math.min(50, Math.max(1, Math.round(keepRaw))) : DEFAULT_KEEP,
  }
}

export interface PublishResult {
  files: number
  bytes: number
  urlPath: string
  /** bundles removed by retention, oldest first */
  pruned: string[]
}

/**
 * Copy the built asset directory into the store under this run and make it the
 * newest resolvable bundle.
 *
 * Retention prunes by DELETING the files a pruned manifest names, rather than by
 * listing the bucket: the manifest is the only record of what was written, so a
 * bundle whose manifest is gone is a bundle we would otherwise leak forever.
 */
export async function publishStaticAssets(
  container: Docker.Container,
  cfg: PublishStaticConfig,
  ctx: { projectId: string; runId: string; onLog: (line: string) => void },
): Promise<PublishResult> {
  if (!s3Configured()) {
    throw new Error('object storage is not configured — set S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY')
  }
  const { files } = await collectDirectory(container, cfg.path, ctx.onLog)
  if (files.length === 0) {
    throw new Error(`no files found at ${cfg.path} — is that the built asset directory?`)
  }

  const manifestFiles: Record<string, number> = {}
  let bytes = 0
  for (const file of files) {
    const path = cfg.urlPath ? `${cfg.urlPath}/${file.path}` : file.path
    // a path we would refuse to serve is a path there is no point storing
    if (!normalizeAssetPath(path)) continue
    await putObject(objectKey(ctx.projectId, ctx.runId, path), file.body, contentTypeFor(path))
    manifestFiles[path] = file.body.byteLength
    bytes += file.body.byteLength
  }

  const publishedAt = new Date().toISOString()
  const manifest: StaticManifest = { runId: ctx.runId, urlPath: cfg.urlPath, publishedAt, files: manifestFiles }
  await writeJson(manifestKey(ctx.projectId, ctx.runId), manifest)

  const index = await loadStaticIndex(ctx.projectId)
  const entry: StaticBundle = {
    runId: ctx.runId,
    publishedAt,
    urlPath: cfg.urlPath,
    files: Object.keys(manifestFiles).length,
    bytes,
  }
  const bundles = [entry, ...index.bundles.filter((b) => b.runId !== ctx.runId)]
  const kept = bundles.slice(0, cfg.keep)
  const dropped = bundles.slice(cfg.keep)
  await writeJson(indexKey(ctx.projectId), { bundles: kept } satisfies StaticIndex)

  const pruned: string[] = []
  for (const bundle of dropped) {
    await removeBundle(ctx.projectId, bundle.runId)
    pruned.push(bundle.runId)
  }
  invalidateAssetCache(ctx.projectId)

  return { files: entry.files, bytes, urlPath: cfg.urlPath, pruned }
}

async function removeBundle(projectId: string, runId: string): Promise<void> {
  const manifest = await readJson<StaticManifest>(manifestKey(projectId, runId))
  for (const path of Object.keys(manifest?.files ?? {})) {
    await deleteObject(objectKey(projectId, runId, path)).catch(() => {})
  }
  await deleteObject(manifestKey(projectId, runId)).catch(() => {})
}

// ---- resolving ---------------------------------------------------------------------------

/**
 * A tiny in-process cache. The index and the manifests are immutable between
 * publishes, and a page load asks for dozens of assets at once — without this
 * every chunk would cost two extra round trips to the object store.
 */
const CACHE_TTL_MS = 15_000
const cache = new Map<string, { at: number; value: unknown }>()

function invalidateAssetCache(projectId: string): void {
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${projectId}:`)) cache.delete(key)
  }
}

async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as T
  const value = await load()
  cache.set(key, { at: Date.now(), value })
  // the cache is per project bundle, not per asset — it stays small, but a
  // long-lived API process with many projects still deserves a ceiling
  if (cache.size > 500) for (const k of [...cache.keys()].slice(0, 100)) cache.delete(k)
  return value
}

export interface ResolvedAsset {
  key: string
  runId: string
  contentType: string
  sizeBytes: number
  /** true when the file came from something older than the newest bundle */
  stale: boolean
}

/**
 * Find a path in the newest bundle that holds it. Falling through to an older
 * bundle IS the feature: that is a browser still running the previous release.
 */
export async function resolveStaticAsset(projectId: string, rawPath: string): Promise<ResolvedAsset | null> {
  const path = normalizeAssetPath(rawPath)
  if (!path) return null
  const index = await cached(`${projectId}:index`, () => loadStaticIndex(projectId))
  let first = true
  for (const bundle of index.bundles) {
    const manifest = await cached(`${projectId}:m:${bundle.runId}`, () =>
      readJson<StaticManifest>(manifestKey(projectId, bundle.runId)),
    )
    const size = manifest?.files[path]
    if (size !== undefined) {
      return {
        key: objectKey(projectId, bundle.runId, path),
        runId: bundle.runId,
        contentType: contentTypeFor(path),
        sizeBytes: size,
        stale: !first,
      }
    }
    first = false
  }
  return null
}

export const openStaticAsset = (key: string): Promise<Readable> => getObjectStream(key)

/** The base every published path hangs off — what `assetPrefix` must be set to. */
export const staticAssetBaseUrl = (projectId: string): string =>
  `${config.PUBLIC_URL.replace(/\/$/, '')}/assets/${projectId}`
