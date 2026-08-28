import type { Dirent } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, extname, join, relative, sep } from 'node:path'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import { createRedis } from '../../redis.js'
import {
  indexDocument,
  mergeReports,
  pruneMissing,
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

async function discover(): Promise<DiscoveredFile[]> {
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
    const files = await discover()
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
