import type { Dirent } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, extname, join, relative, sep } from 'node:path'
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { assistantContextSources } from '../../db/schema.js'
import { AppError } from '../../lib/errors.js'
import { platformS3Region } from '../../lib/storage.js'
import { createRedis } from '../../redis.js'
import {
  indexDocument,
  mergeReports,
  pruneMissing,
  pruneMissingBySourceId,
  resolveEmbedder,
  type ContextSource,
  type DocumentInput,
  type Embedder,
  type IndexReport,
} from './context.js'
import { loadSettings } from './service.js'

/**
 * PLAN_9 N4 — the document indexer (G12).
 *
 * It reads project documentation off disk because that is what the platform's
 * knowledge actually is: the plans, the API reference and the endpoint modules.
 * `ASSISTANT_DOCS_DIR` names the roots (comma-separated, so a deployment can point
 * at both the service and the frontend repo); blank means this deployment has no
 * filesystem docs, and the run then covers hand-written notes only rather than
 * pretending to have indexed something.
 */

/** Directories that would drown the index in third-party or generated text. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  'coverage',
  '.turbo',
  '.vercel',
  'drizzle',
  'vendor',
  '__pycache__',
])

const MAX_DEPTH = 6

/** A `.md` anywhere, and TypeScript only under an `endpoints` folder (PLAN_9 §11). */
function classify(path: string): ContextSource | null {
  const ext = extname(path).toLowerCase()
  if (ext === '.md') return 'repo'
  if ((ext === '.ts' || ext === '.tsx') && path.split(sep).includes('endpoints')) return 'api'
  return null
}

interface DiscoveredFile {
  absolute: string
  /** `<rootName>/<relative>` — the upsert identity, stable across re-runs */
  path: string
  source: ContextSource
  metadata?: Record<string, unknown>
}

async function walk(root: string, rootName: string, dir: string, depth: number, out: DiscoveredFile[]): Promise<void> {
  if (depth > MAX_DEPTH) return
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return // an unreadable directory is skipped, not fatal: the rest still indexes
  }
  for (const entry of entries) {
    const absolute = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      await walk(root, rootName, absolute, depth + 1, out)
      continue
    }
    if (!entry.isFile()) continue
    const source = classify(absolute)
    if (!source) continue
    out.push({ absolute, path: `${rootName}/${relative(root, absolute)}`, source })
  }
}

export const docRoots = (): string[] =>
  config.ASSISTANT_DOCS_DIR.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)

async function discoverEnvRoots(): Promise<DiscoveredFile[]> {
  const files: DiscoveredFile[] = []
  for (const root of docRoots()) {
    try {
      if (!(await stat(root)).isDirectory()) continue
    } catch {
      continue // a configured root that does not exist is reported by the run, not thrown
    }
    await walk(root, basename(root) || 'docs', root, 0, files)
  }
  return files
}

export type ContextSourceKind = 'filesystem' | 's3' | 'r2' | 'minio'
export type ContextMemoryTier = 'working' | 'episodic' | 'semantic' | 'procedural'

export interface AssistantContextSourceRow {
  id: string
  workspaceId: string
  name: string
  kind: ContextSourceKind
  source: ContextSource
  memoryTier: ContextMemoryTier
  enabled: boolean
  visibility: 'internal' | 'portal'
  pinned: boolean
  priority: number
  staleAfterDays: number | null
  reindexEveryHours: number | null
  config: Record<string, unknown>
  lastIndexedAt: string | null
  lastError: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

export async function listContextSources(workspaceId: string): Promise<AssistantContextSourceRow[]> {
  const rows = await db
    .select()
    .from(assistantContextSources)
    .where(eq(assistantContextSources.workspaceId, workspaceId))
    .orderBy(assistantContextSources.name)
  return rows as AssistantContextSourceRow[]
}

async function discoverFilesystemSource(source: AssistantContextSourceRow): Promise<DiscoveredFile[]> {
  const root = String(source.config.root ?? '')
  if (!root) throw new AppError('invalid_context_source', `"${source.name}" has no filesystem root`, 400)
  try {
    if (!(await stat(root)).isDirectory()) return []
  } catch {
    return []
  }
  const files: DiscoveredFile[] = []
  await walk(root, source.name, root, 0, files)
  return files.map((file) => ({
    ...file,
    source: source.source,
    path: `${source.kind}:${source.id}:${relative(root, file.absolute)}`,
    metadata: sourceMetadata(source, file.path),
  }))
}

interface ProviderConfig {
  endpoint?: string
  region: string
  accessKey?: string
  secretKey?: string
  forcePathStyle?: boolean
  vars: string
}

function providerConfig(kind: ContextSourceKind): ProviderConfig {
  switch (kind) {
    case 's3':
      return {
        endpoint: config.DATASET_S3_ENDPOINT,
        region: config.DATASET_S3_REGION,
        accessKey: config.DATASET_S3_ACCESS_KEY,
        secretKey: config.DATASET_S3_SECRET_KEY,
        vars: 'DATASET_S3_ACCESS_KEY / DATASET_S3_SECRET_KEY',
      }
    case 'r2':
      return {
        endpoint: config.DATASET_R2_ENDPOINT,
        region: 'auto',
        accessKey: config.DATASET_R2_ACCESS_KEY,
        secretKey: config.DATASET_R2_SECRET_KEY,
        forcePathStyle: true,
        vars: 'DATASET_R2_ENDPOINT / DATASET_R2_ACCESS_KEY / DATASET_R2_SECRET_KEY',
      }
    case 'minio':
      return {
        endpoint: config.S3_ENDPOINT,
        region: platformS3Region(),
        accessKey: config.S3_ACCESS_KEY,
        secretKey: config.S3_SECRET_KEY,
        forcePathStyle: true,
        vars: 'S3_ENDPOINT / S3_ACCESS_KEY / S3_SECRET_KEY',
      }
    case 'filesystem':
      throw new AppError('invalid_context_source', 'filesystem is not an object-storage provider', 400)
  }
}

const objectClients = new Map<ContextSourceKind, S3Client>()

function objectClient(kind: ContextSourceKind): S3Client {
  const cached = objectClients.get(kind)
  if (cached) return cached
  const cfg = providerConfig(kind)
  if (!cfg.accessKey || !cfg.secretKey || (kind !== 's3' && !cfg.endpoint)) {
    throw new AppError('object_storage_not_configured', `Indexing ${kind} context needs ${cfg.vars} configured`, 503)
  }
  const client = new S3Client({
    ...(cfg.endpoint ? { endpoint: cfg.endpoint, forcePathStyle: cfg.forcePathStyle ?? true } : {}),
    region: cfg.region,
    credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey },
  })
  objectClients.set(kind, client)
  return client
}

function sourceMetadata(source: AssistantContextSourceRow, originalPath: string): Record<string, unknown> {
  return {
    sourceId: source.id,
    sourceName: source.name,
    sourceKind: source.kind,
    memoryTier: source.memoryTier,
    visibility: source.visibility,
    pinned: source.pinned,
    priority: source.priority,
    staleAfterDays: source.staleAfterDays,
    reindexEveryHours: source.reindexEveryHours,
    originalPath,
  }
}

async function discoverObjectSource(source: AssistantContextSourceRow): Promise<DocumentInput[]> {
  const bucket = String(source.config.bucket ?? '')
  const prefix = String(source.config.prefix ?? '')
  if (!bucket) throw new AppError('invalid_context_source', `"${source.name}" has no bucket`, 400)

  const client = objectClient(source.kind)
  const docs: DocumentInput[] = []
  let token: string | undefined
  do {
    const listed = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }))
    for (const item of listed.Contents ?? []) {
      const key = item.Key
      if (!key || key.endsWith('/')) continue
      const classified = classify(key)
      if (!classified) continue
      if ((item.Size ?? 0) > config.ASSISTANT_DOC_MAX_BYTES) continue
      const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
      const bytes = await object.Body!.transformToByteArray()
      const text = Buffer.from(bytes).toString('utf8')
      docs.push({
        source: source.source,
        path: `${source.kind}:${source.id}:${bucket}/${key}`,
        title: titleOf(key, text),
        text,
        metadata: {
          ...sourceMetadata(source, `${bucket}/${key}`),
          bucket,
          key,
          etag: item.ETag,
          size: item.Size,
        },
      })
    }
    token = listed.NextContinuationToken
  } while (token)
  return docs
}

async function discoverSource(source: AssistantContextSourceRow): Promise<DocumentInput[]> {
  if (source.kind === 'filesystem') {
    const files = await discoverFilesystemSource(source)
    const docs: DocumentInput[] = []
    for (const file of files) {
      let text: string
      try {
        text = await readFile(file.absolute, 'utf8')
      } catch {
        continue
      }
      if (!text.trim()) continue
      docs.push({
        source: file.source,
        path: file.path,
        title: titleOf(file.absolute, text),
        text,
        metadata: file.metadata,
      })
    }
    return docs
  }
  return discoverObjectSource(source)
}

/** `# Title` on the first non-empty line, else the file name. */
function titleOf(path: string, text: string): string {
  for (const line of text.split('\n', 40)) {
    const heading = /^#\s+(.+)$/.exec(line.trim())
    if (heading) return heading[1]!.trim()
  }
  return basename(path)
}

// ---- run state ------------------------------------------------------------------------

export interface IndexRunState {
  status: 'running' | 'succeeded' | 'failed'
  startedAt: string
  finishedAt?: string
  /** 'vector' when an embedding model was used, 'lexical' when the run stored text only */
  mode: 'vector' | 'lexical'
  report?: IndexReport
  files?: number
  error?: string
}

let redis: Redis | null = null
const client = (): Redis => (redis ??= createRedis('assistant-index'))

export const closeAssistantIndexer = (): void => {
  redis?.disconnect()
  redis = null
  for (const client of objectClients.values()) client.destroy()
  objectClients.clear()
}

const stateKey = (workspaceId: string): string => `assistant:index:${workspaceId}`

export async function readIndexRun(workspaceId: string): Promise<IndexRunState | null> {
  const raw = await client().get(stateKey(workspaceId))
  return raw ? (JSON.parse(raw) as IndexRunState) : null
}

/**
 * Run state lives in Redis, not a table: it is the progress of one background job,
 * it is worthless an hour later, and PLAN_9 N4 adds exactly one table. A lost key
 * reads as "never indexed", which is the honest answer after a Redis flush.
 */
const writeIndexRun = (workspaceId: string, state: IndexRunState): Promise<unknown> =>
  client().set(stateKey(workspaceId), JSON.stringify(state), 'EX', 7 * 24 * 3600)

/** A second concurrent index would fight the same upsert keys for no gain. */
export async function claimIndexRun(workspaceId: string): Promise<boolean> {
  const running = await readIndexRun(workspaceId)
  // a run that died mid-flight must not wedge the workspace forever
  if (running?.status === 'running' && Date.now() - new Date(running.startedAt).getTime() < 30 * 60_000) {
    return false
  }
  return true
}

// ---- the run --------------------------------------------------------------------------

/**
 * Index every discovered document for one workspace.
 *
 * The embedding model is optional on purpose: without one, chunks are still stored
 * and still retrievable through the lexical path. That is PLAN_9_IMPLT §3.3's
 * fallback — retrieval quality drops, nothing else changes.
 */
export async function runIndex(workspaceId: string): Promise<IndexRunState> {
  const startedAt = new Date().toISOString()
  const settings = await loadSettings(workspaceId)

  let embedder: Embedder | null = null
  let embedError: string | undefined
  if (settings.embeddingModelId) {
    try {
      embedder = await resolveEmbedder(workspaceId, settings)
    } catch (err) {
      // a misconfigured embedding model degrades the run to text-only rather than
      // leaving the workspace with no index at all
      embedError = err instanceof Error ? err.message : 'embedding model unavailable'
    }
  }

  const state: IndexRunState = {
    status: 'running',
    startedAt,
    mode: embedder ? 'vector' : 'lexical',
    error: embedError,
  }
  await writeIndexRun(workspaceId, state)

  try {
    const files = await discoverEnvRoots()
    let report: IndexReport = { documents: 0, chunks: 0, embedded: 0, unchanged: 0, removed: 0 }
    const seenBySource = new Map<ContextSource, string[]>()

    for (const file of files) {
      let text: string
      try {
        text = await readFile(file.absolute, 'utf8')
      } catch {
        continue
      }
      if (!text.trim()) continue
      const doc: DocumentInput = {
        source: file.source,
        path: file.path,
        title: titleOf(file.absolute, text),
        text,
        metadata: { file: file.path },
      }
      report = mergeReports(report, await indexDocument(workspaceId, doc, embedder))
      seenBySource.set(file.source, [...(seenBySource.get(file.source) ?? []), file.path])
    }

    // Documents deleted from the repo since the last run must leave the index too,
    // or the assistant keeps citing a plan that no longer exists. Both indexer-owned
    // sources are pruned even when this run found none of them — a source that went
    // to zero is exactly the case a "prune what I saw" loop would miss. Nothing is
    // pruned when no root is configured: that is a deployment with no filesystem
    // docs, not a repo whose docs all vanished.
    if (docRoots().length > 0) {
      for (const source of ['repo', 'api'] as const) {
        report.removed += await pruneMissing(workspaceId, source, seenBySource.get(source) ?? [])
      }
    }

    const configuredSources = (await listContextSources(workspaceId)).filter((source) => source.enabled)
    for (const source of configuredSources) {
      const seen: string[] = []
      try {
        const docs = await discoverSource(source)
        for (const doc of docs) {
          report = mergeReports(report, await indexDocument(workspaceId, doc, embedder))
          seen.push(doc.path)
        }
        report.removed += await pruneMissingBySourceId(workspaceId, source.id, seen)
        await db
          .update(assistantContextSources)
          .set({ lastIndexedAt: new Date().toISOString(), lastError: null, updatedAt: new Date().toISOString() })
          .where(and(eq(assistantContextSources.workspaceId, workspaceId), eq(assistantContextSources.id, source.id)))
      } catch (err) {
        await db
          .update(assistantContextSources)
          .set({
            lastError: err instanceof Error ? err.message : 'indexing failed',
            updatedAt: new Date().toISOString(),
          })
          .where(and(eq(assistantContextSources.workspaceId, workspaceId), eq(assistantContextSources.id, source.id)))
      }
    }

    const done: IndexRunState = {
      ...state,
      status: 'succeeded',
      finishedAt: new Date().toISOString(),
      report,
      files: files.length,
    }
    await writeIndexRun(workspaceId, done)
    return done
  } catch (err) {
    const failed: IndexRunState = {
      ...state,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : 'indexing failed',
    }
    await writeIndexRun(workspaceId, failed)
    return failed
  }
}
