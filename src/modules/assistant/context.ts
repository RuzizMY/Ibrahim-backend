import { createHash } from 'node:crypto'
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { assistantContextDocuments } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { predictionDrivers } from '../models/drivers.js'
import { providerMeta } from '../models/providers.js'
import type { ModelSource } from '../models/schemas.js'
import { loadModel } from '../models/service.js'
import type { AssistantSettings } from './service.js'
import type { ToolCitation } from './tools.js'

/**
 * PLAN_9 N4 — the retrieval half of the assistant.
 *
 * Two rules shape everything here:
 *
 *  1. **Documentation is not state.** A retrieved chunk says how the platform is
 *     *supposed* to work. It is injected under a label that says exactly that, and
 *     the prompt orders tool results above it — a doc must never out-argue a live
 *     read (PLAN_9 §7 risk register).
 *  2. **Retrieval degrades, it does not fail.** No embedding model, an unreachable
 *     one, a dimension change — each drops to Postgres full-text ranking and marks
 *     the result degraded. A turn never dies because the index is cold.
 */

export type ContextSource = 'repo' | 'runbook' | 'incident' | 'schema' | 'api' | 'user_note'

export const CONTEXT_SOURCES: ContextSource[] = ['repo', 'runbook', 'incident', 'schema', 'api', 'user_note']

export type ContextRow = typeof assistantContextDocuments.$inferSelect

export interface DocumentInput {
  source: ContextSource
  /** stable identity of the document — the upsert key, together with the chunk index */
  path: string
  title: string
  text: string
  metadata?: Record<string, unknown>
}

export interface Chunk {
  chunkIndex: number
  content: string
  contentHash: string
  /** heading trail this chunk sits under, for the citation label */
  headings: string[]
}

// ---- chunking -------------------------------------------------------------------------

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/** `## Heading` → the trail is rebuilt as the document is walked, so a chunk knows where it came from. */
const HEADING = /^(#{1,6})\s+(.*)$/

/**
 * Split on markdown headings first, then hard-wrap anything still oversized.
 *
 * Heading-first matters more than the size target: a section boundary is a real
 * semantic boundary, and a chunk that starts mid-sentence retrieves badly however
 * well-sized it is. The overlap only applies to the hard-wrap path, where the cut
 * is arbitrary and a definition really can straddle it.
 */
export function chunkDocument(text: string): Chunk[] {
  const target = config.ASSISTANT_CHUNK_CHARS
  const overlap = Math.min(config.ASSISTANT_CHUNK_OVERLAP_CHARS, Math.floor(target / 2))

  const sections: Array<{ headings: string[]; lines: string[] }> = []
  let trail: string[] = []
  let current: { headings: string[]; lines: string[] } = { headings: [], lines: [] }
  const push = (): void => {
    if (current.lines.join('\n').trim()) sections.push(current)
  }

  for (const line of text.split('\n')) {
    const heading = HEADING.exec(line)
    if (heading) {
      push()
      const level = heading[1]!.length
      trail = [...trail.slice(0, level - 1), heading[2]!.trim()]
      current = { headings: [...trail], lines: [line] }
      continue
    }
    current.lines.push(line)
    // a section longer than two chunks is split here rather than by the wrapper,
    // so the split still lands on a line boundary
    if (current.lines.join('\n').length > target * 2) {
      push()
      current = { headings: [...trail], lines: [] }
    }
  }
  push()

  const chunks: Chunk[] = []
  for (const section of sections) {
    const body = section.lines.join('\n').trim()
    for (const piece of wrap(body, target, overlap)) {
      // the heading trail is prepended to the stored text, not just the metadata:
      // the model reads the chunk, and "Retry policy" means nothing without it
      const content = section.headings.length > 0 ? `${section.headings.join(' › ')}\n\n${piece}` : piece
      chunks.push({
        chunkIndex: chunks.length,
        content,
        contentHash: sha256(content),
        headings: section.headings,
      })
    }
  }
  return chunks
}

/** Hard-wrap on paragraph boundaries where possible, with a fixed overlap. */
function wrap(text: string, target: number, overlap: number): string[] {
  if (text.length <= target) return text ? [text] : []
  const out: string[] = []
  let cursor = 0
  while (cursor < text.length) {
    let end = Math.min(cursor + target, text.length)
    if (end < text.length) {
      // prefer a blank line, then a newline, then wherever we landed
      const paragraph = text.lastIndexOf('\n\n', end)
      const line = text.lastIndexOf('\n', end)
      const best = paragraph > cursor + target / 2 ? paragraph : line > cursor + target / 2 ? line : end
      end = best
    }
    const piece = text.slice(cursor, end).trim()
    if (piece) out.push(piece)
    if (end >= text.length) break
    cursor = Math.max(end - overlap, cursor + 1)
  }
  return out
}

// ---- embedding model ------------------------------------------------------------------

export interface Embedder {
  modelId: string
  /** provider-side model name, for the metadata stamp */
  providerModel: string
  provider: string
  /** known after the first call — a provider is not asked to declare it */
  dim: number | null
  embed(texts: string[]): Promise<number[][]>
}

/**
 * The embedding model is a registry row like any other, and gated exactly like the
 * chat model: provider-backed, embeddings-capable, and self-hosted unless the
 * workspace opted into cloud providers. Sending every project document to a vendor
 * is a bigger disclosure than one chat turn, so the same gate is the floor, not a
 * formality.
 */
export async function resolveEmbedder(workspaceId: string, settings: AssistantSettings): Promise<Embedder> {
  if (!settings.embeddingModelId) {
    throw errors.conflict(
      'no_embedding_model',
      'No embedding model is configured — pick one in the workspace assistant settings',
    )
  }
  const model = await loadModel(workspaceId, settings.embeddingModelId)
  const source = model.source as ModelSource
  if (source.kind !== 'provider') {
    throw errors.conflict(
      'not_a_provider_model',
      `Model "${model.slug}" is a ${source.kind} source — embedding needs a provider-backed model`,
    )
  }
  const meta = providerMeta(source.provider)
  const driver = predictionDrivers[source.provider]
  if (!meta.supportsEmbeddings || !driver.embed) {
    throw errors.conflict(
      'model_not_embedding_capable',
      `${meta.label} has no embeddings API — pick an Ollama, OpenAI-compatible or Gemini embedding model`,
      { provider: source.provider },
    )
  }
  if (!settings.allowCloudModels && !meta.selfHosted) {
    throw errors.conflict(
      'cloud_model_blocked',
      `${meta.label} is a hosted provider and this workspace only allows self-hosted models`,
      { provider: source.provider },
    )
  }
  const apiKey = source.credRef ? await vault.get('model', model.id, source.credRef) : null

  let dim: number | null = null
  return {
    modelId: model.id,
    providerModel: source.modelId,
    provider: source.provider,
    get dim() {
      return dim
    },
    async embed(texts) {
      const out: number[][] = []
      // batched because a 400-chunk repo would otherwise be 400 round trips, and
      // capped because a local Ollama will happily accept a batch it then OOMs on
      for (let i = 0; i < texts.length; i += config.ASSISTANT_EMBED_BATCH) {
        const batch = texts.slice(i, i + config.ASSISTANT_EMBED_BATCH)
        const result = await driver.embed!({
          modelId: source.modelId,
          apiKey,
          baseUrl: source.baseUrl ?? null,
          timeoutMs: config.ASSISTANT_EMBED_TIMEOUT_MS,
          input: batch,
        })
        for (const vector of result.embeddings) {
          if (dim === null) dim = vector.length
          if (vector.length !== dim) {
            throw errors.conflict(
              'embedding_dimension_mismatch',
              `The embedding endpoint returned ${vector.length} dimensions after returning ${dim}`,
            )
          }
          out.push(vector)
        }
      }
      return out
    },
  }
}

// ---- indexing -------------------------------------------------------------------------

export interface IndexReport {
  documents: number
  chunks: number
  embedded: number
  unchanged: number
  removed: number
}

const emptyReport = (): IndexReport => ({ documents: 0, chunks: 0, embedded: 0, unchanged: 0, removed: 0 })

/**
 * Index one document, re-embedding only what moved (G12).
 *
 * A chunk is reusable when its text hash is unchanged *and* it already carries a
 * vector from the model now configured. The second half is what makes an embedding
 * model swap correct: the text did not change, but a 768-dim `nomic` vector cannot
 * be compared against a 1024-dim `mxbai` query, so it has to be recomputed.
 */
export async function indexDocument(
  workspaceId: string,
  doc: DocumentInput,
  embedder: Embedder | null,
): Promise<IndexReport> {
  const report = emptyReport()
  report.documents = 1

  const text = doc.text.length > config.ASSISTANT_DOC_MAX_BYTES ? doc.text.slice(0, config.ASSISTANT_DOC_MAX_BYTES) : doc.text
  const chunks = chunkDocument(text)
  report.chunks = chunks.length

  const existing = await db
    .select()
    .from(assistantContextDocuments)
    .where(and(eq(assistantContextDocuments.workspaceId, workspaceId), eq(assistantContextDocuments.path, doc.path)))
  const byIndex = new Map(existing.map((row) => [row.chunkIndex, row]))

  const stale: Chunk[] = []
  for (const chunk of chunks) {
    const previous = byIndex.get(chunk.chunkIndex)
    const meta = (previous?.metadata ?? {}) as { embeddingModelId?: string }
    // unchanged text is only reusable if its vector came from the model configured
    // *now*: a 768-dim vector cannot be compared against a 1024-dim query, so an
    // embedding-model swap has to re-embed even text that never moved
    const reusable =
      previous?.contentHash === chunk.contentHash &&
      (embedder === null || (previous.embedding !== null && meta.embeddingModelId === embedder.modelId))
    if (reusable) report.unchanged += 1
    else stale.push(chunk)
  }

  if (stale.length > 0) {
    const vectors = embedder ? await embedder.embed(stale.map((chunk) => chunk.content)) : null
    if (vectors) report.embedded += vectors.length

    for (const [i, chunk] of stale.entries()) {
      const vector = vectors?.[i] ?? null
      const values = {
        workspaceId,
        source: doc.source,
        path: doc.path,
        title: doc.title,
        content: chunk.content,
        chunkIndex: chunk.chunkIndex,
        embedding: vector,
        contentHash: chunk.contentHash,
        metadata: {
          ...(doc.metadata ?? {}),
          headings: chunk.headings,
          chars: chunk.content.length,
          ...(embedder && vector
            ? { dim: vector.length, embeddingModelId: embedder.modelId, provider: embedder.provider }
            : {}),
        },
      }
      await db
        .insert(assistantContextDocuments)
        .values(values)
        .onConflictDoUpdate({
          target: [
            assistantContextDocuments.workspaceId,
            assistantContextDocuments.path,
            assistantContextDocuments.chunkIndex,
          ],
          set: {
            source: values.source,
            title: values.title,
            content: values.content,
            embedding: values.embedding,
            contentHash: values.contentHash,
            metadata: values.metadata,
            updatedAt: new Date().toISOString(),
          },
        })
    }
  }

  // the document shrank: chunks past the new end are gone, not merely unreferenced
  const removed = await db
    .delete(assistantContextDocuments)
    .where(
      and(
        eq(assistantContextDocuments.workspaceId, workspaceId),
        eq(assistantContextDocuments.path, doc.path),
        gte(assistantContextDocuments.chunkIndex, chunks.length),
      ),
    )
    .returning({ id: assistantContextDocuments.id })
  report.removed = removed.length
  return report
}

export const mergeReports = (a: IndexReport, b: IndexReport): IndexReport => ({
  documents: a.documents + b.documents,
  chunks: a.chunks + b.chunks,
  embedded: a.embedded + b.embedded,
  unchanged: a.unchanged + b.unchanged,
  removed: a.removed + b.removed,
})

/** Drop every chunk of a source whose path is no longer produced by the indexer. */
export async function pruneMissing(
  workspaceId: string,
  source: ContextSource,
  keepPaths: string[],
): Promise<number> {
  const rows = await db
    .select({ id: assistantContextDocuments.id, path: assistantContextDocuments.path })
    .from(assistantContextDocuments)
    .where(
      and(
        eq(assistantContextDocuments.workspaceId, workspaceId),
        eq(assistantContextDocuments.source, source),
        sql`${assistantContextDocuments.metadata}->>'sourceId' IS NULL`,
      ),
    )
  const keep = new Set(keepPaths)
  const doomed = rows.filter((row) => !row.path || !keep.has(row.path)).map((row) => row.id)
  if (doomed.length === 0) return 0
  await db.delete(assistantContextDocuments).where(inArray(assistantContextDocuments.id, doomed))
  return doomed.length
}

/** Drop chunks owned by one DB-managed source whose path is no longer produced. */
export async function pruneMissingBySourceId(
  workspaceId: string,
  sourceId: string,
  keepPaths: string[],
): Promise<number> {
  const rows = await db
    .select({ id: assistantContextDocuments.id, path: assistantContextDocuments.path })
    .from(assistantContextDocuments)
    .where(
      and(
        eq(assistantContextDocuments.workspaceId, workspaceId),
        sql`${assistantContextDocuments.metadata}->>'sourceId' = ${sourceId}`,
      ),
    )
  const keep = new Set(keepPaths)
  const doomed = rows.filter((row) => !row.path || !keep.has(row.path)).map((row) => row.id)
  if (doomed.length === 0) return 0
  await db.delete(assistantContextDocuments).where(inArray(assistantContextDocuments.id, doomed))
  return doomed.length
}

export async function deleteDocumentsBySourceId(workspaceId: string, sourceId: string): Promise<number> {
  const rows = await db
    .delete(assistantContextDocuments)
    .where(
      and(
        eq(assistantContextDocuments.workspaceId, workspaceId),
        sql`${assistantContextDocuments.metadata}->>'sourceId' = ${sourceId}`,
      ),
    )
    .returning({ id: assistantContextDocuments.id })
  return rows.length
}

export async function deleteDocument(workspaceId: string, path: string): Promise<number> {
  const rows = await db
    .delete(assistantContextDocuments)
    .where(and(eq(assistantContextDocuments.workspaceId, workspaceId), eq(assistantContextDocuments.path, path)))
    .returning({ id: assistantContextDocuments.id })
  return rows.length
}

// ---- retrieval ------------------------------------------------------------------------

export interface RetrievedChunk {
  id: string
  source: string
  path: string | null
  title: string
  content: string
  memoryTier?: string | null
  skillId?: string | null
  priority?: number | null
  pinned?: boolean | null
  stale?: boolean
  updatedAt?: string
  /** 0..1, higher is closer. Cosine similarity for vectors, ts_rank for lexical. */
  score: number
}

export type RetrievalMode = 'vector' | 'lexical' | 'hybrid' | 'off'

export interface RetrievalResult {
  chunks: RetrievedChunk[]
  mode: RetrievalMode
  /** true when the answer was built without the configured retrieval path */
  degraded: boolean
  /** why it degraded — surfaced in the UI, never silently swallowed */
  reason?: string
}

const rowsOf = <T>(result: unknown): T[] =>
  Array.isArray(result) ? (result as T[]) : ((result as { rows?: T[] } | null)?.rows ?? [])

const boolMeta = (value: unknown): boolean => value === true || value === 'true'
const numMeta = (value: unknown): number | null => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(n) ? n : null
}

const isStale = (updatedAt: string | undefined, staleAfterDays: number | null): boolean => {
  if (!updatedAt || !staleAfterDays) return false
  return Date.now() - new Date(updatedAt).getTime() > staleAfterDays * 86_400_000
}

const normalizeRows = (
  rows: Array<RetrievedChunk & { score: string | number; priority?: unknown; pinned?: unknown; staleAfterDays?: unknown }>,
): RetrievedChunk[] =>
  rows.map((row) => {
    const priority = numMeta(row.priority)
    const staleAfterDays = numMeta(row.staleAfterDays)
    return {
      ...row,
      score: Number(row.score),
      priority,
      pinned: boolMeta(row.pinned),
      stale: isStale(row.updatedAt, staleAfterDays),
    }
  })

const preferredTiers = (query: string): Set<string> => {
  const q = query.toLowerCase()
  const tiers = new Set<string>()
  if (/\b(how|fix|resolve|troubleshoot|runbook|steps?|procedure|playbook|mitigate|next)\b/.test(q)) tiers.add('procedural')
  if (/\b(incident|postmortem|happened|before|previous|similar|history|timeline)\b/.test(q)) tiers.add('episodic')
  if (/\b(architecture|design|schema|concept|explain|why|what is|how does)\b/.test(q)) tiers.add('semantic')
  if (/\b(current|note|temporary|todo|scratch|today)\b/.test(q)) tiers.add('working')
  return tiers
}

const rerank = (chunks: RetrievedChunk[], query: string, limit: number): RetrievedChunk[] => {
  const tiers = preferredTiers(query)
  return chunks
    .map((chunk) => {
      let score = Number.isFinite(chunk.score) ? chunk.score : 0
      if (chunk.memoryTier && tiers.has(chunk.memoryTier)) score += 0.18
      if (chunk.pinned) score += 0.15
      if (typeof chunk.priority === 'number') score += chunk.priority / 500
      if (chunk.skillId) score += 0.08
      if (chunk.stale) score -= 0.2
      return { ...chunk, score }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

const mergeHybrid = (
  query: string,
  vector: RetrievedChunk[],
  lexical: RetrievedChunk[],
  limit: number,
): RetrievedChunk[] => {
  const merged = new Map<string, RetrievedChunk>()
  const add = (chunk: RetrievedChunk, score: number) => {
    const previous = merged.get(chunk.id)
    merged.set(chunk.id, previous ? { ...previous, score: previous.score + score } : { ...chunk, score })
  }
  const maxVector = Math.max(0.0001, ...vector.map((chunk) => Math.max(0, chunk.score)))
  const maxLexical = Math.max(0.0001, ...lexical.map((chunk) => Math.max(0, chunk.score)))
  for (const [index, chunk] of vector.entries()) add(chunk, (chunk.score / maxVector) * 0.7 + 1 / (index + 20))
  for (const [index, chunk] of lexical.entries()) add(chunk, (chunk.score / maxLexical) * 0.3 + 1 / (index + 50))
  return rerank([...merged.values()], query, limit)
}

/**
 * Top-K by cosine distance, scoped to one workspace and one embedding dimension.
 *
 * The dimension filter is not defensive noise: a workspace that switched embedding
 * models has rows of both sizes until the next full index, and pgvector raises on
 * a mismatched comparison rather than skipping the row.
 */
async function vectorSearch(
  workspaceId: string,
  vector: number[],
  limit: number,
): Promise<RetrievedChunk[]> {
  const literal = `[${vector.join(',')}]`
  const result = await db.execute(sql`
    SELECT id, source, path, title, content, updated_at AS "updatedAt",
           metadata->>'memoryTier' AS "memoryTier",
           metadata->>'skillId' AS "skillId",
           metadata->>'priority' AS priority,
           metadata->>'pinned' AS pinned,
           metadata->>'staleAfterDays' AS "staleAfterDays",
           1 - (embedding <=> ${literal}::vector) AS score
    FROM ibrahim.assistant_context_documents
    WHERE workspace_id = ${workspaceId}
      AND embedding IS NOT NULL
      AND metadata->>'dim' = ${String(vector.length)}
      AND COALESCE(metadata->>'hidden', 'false') <> 'true'
    ORDER BY embedding <=> ${literal}::vector
    LIMIT ${limit}
  `)
  return normalizeRows(rowsOf(result))
}

/** Core-Postgres full text: the fallback when there is no usable vector path. */
async function lexicalSearch(workspaceId: string, query: string, limit: number): Promise<RetrievedChunk[]> {
  const result = await db.execute(sql`
    SELECT id, source, path, title, content, updated_at AS "updatedAt",
           metadata->>'memoryTier' AS "memoryTier",
           metadata->>'skillId' AS "skillId",
           metadata->>'priority' AS priority,
           metadata->>'pinned' AS pinned,
           metadata->>'staleAfterDays' AS "staleAfterDays",
           ts_rank(to_tsvector('english', content), websearch_to_tsquery('english', ${query})) AS score
    FROM ibrahim.assistant_context_documents
    WHERE workspace_id = ${workspaceId}
      AND COALESCE(metadata->>'hidden', 'false') <> 'true'
      AND to_tsvector('english', content) @@ websearch_to_tsquery('english', ${query})
    ORDER BY score DESC
    LIMIT ${limit}
  `)
  return normalizeRows(rowsOf(result))
}

/**
 * What this turn should be told about the platform's documentation.
 *
 * Never throws: every failure path below produces a degraded result with a reason,
 * because a cold index or an unreachable embedding host is not a reason to refuse
 * to answer — it is a reason to say the answer is unsourced.
 */
export async function retrieveContext(
  workspaceId: string,
  query: string,
  settings: AssistantSettings,
): Promise<RetrievalResult> {
  const limit = settings.maxContextChunks
  if (limit <= 0) return { chunks: [], mode: 'off', degraded: false }

  const lexical = async (reason?: string): Promise<RetrievalResult> => {
    try {
      const chunks = rerank(await lexicalSearch(workspaceId, query, limit), query, limit)
      return { chunks, mode: 'lexical', degraded: true, reason }
    } catch {
      return { chunks: [], mode: 'off', degraded: true, reason: reason ?? 'retrieval failed' }
    }
  }

  if (!settings.embeddingModelId) return lexical('no embedding model configured')

  try {
    const embedder = await resolveEmbedder(workspaceId, settings)
    const [vector] = await embedder.embed([query])
    if (!vector) return lexical('the embedding endpoint returned nothing for the question')
    const [vectorChunks, lexicalChunks] = await Promise.all([
      vectorSearch(workspaceId, vector, limit * 2),
      lexicalSearch(workspaceId, query, limit * 2).catch(() => []),
    ])
    // an empty vector result usually means "indexed with a different model", and
    // lexical will still find the document — so it is worth the second query
    if (vectorChunks.length === 0) return lexical('no chunks matched this embedding model')
    return { chunks: mergeHybrid(query, vectorChunks, lexicalChunks, limit), mode: 'hybrid', degraded: false }
  } catch (err) {
    return lexical(err instanceof Error ? err.message : 'the embedding endpoint failed')
  }
}

/**
 * PLAN_9 N7 — the scoped retrieval recipe.
 *
 * The question is retrieved for exactly as before, and the *subject* gets its own
 * small second pass: an application drawer asked "why is this failing?" should be
 * able to reach the deployment documentation the question never named.
 *
 * It is a second query rather than extra words on the first because concatenation
 * damages both retrieval paths — appended terms dilute an embedding, and
 * `websearch_to_tsquery` ANDs them, turning a thin lexical result into no result.
 * The question's own chunks stay first, so the topic pass can only add.
 */
export async function retrieveForScope(
  workspaceId: string,
  query: string,
  settings: AssistantSettings,
  topic: string | null,
): Promise<RetrievalResult> {
  const base = await retrieveContext(workspaceId, query, settings)
  if (!topic || settings.maxContextChunks <= 0 || base.mode === 'off') return base

  // a third of the budget, at least two chunks: enough to carry the subject's
  // documentation without crowding out what the user actually asked about
  const extra = Math.max(2, Math.ceil(settings.maxContextChunks / 3))
  const topical = await retrieveContext(workspaceId, topic, { ...settings, maxContextChunks: extra })
  if (topical.chunks.length === 0) return base

  const seen = new Set(base.chunks.map((chunk) => chunk.id))
  const added = topical.chunks.filter((chunk) => !seen.has(chunk.id))
  if (added.length === 0) return base
  return {
    ...base,
    chunks: [...base.chunks, ...added],
    // the topic pass degrading does not make the answer's own retrieval degraded;
    // only the primary pass decides that, and it already did
    degraded: base.degraded,
  }
}

/**
 * The context block, byte-capped like a tool result. It is labelled as
 * documentation and explicitly ranked below tool output — the model is told what
 * this text is *not* before it is told what it says.
 */
export function contextBlock(result: RetrievalResult): string | null {
  if (result.chunks.length === 0) return null
  let budget = config.ASSISTANT_MAX_CONTEXT_BYTES
  const parts: string[] = []
  for (const [i, chunk] of result.chunks.entries()) {
    const tier = chunk.memoryTier ? ` · ${chunk.memoryTier}` : ''
    const skill = chunk.skillId ? ' · skill' : ''
    const stale = chunk.stale ? ' · stale' : ''
    const header = `[doc:${i + 1}] ${chunk.title}${chunk.path ? ` (${chunk.path}${tier}${skill}${stale})` : `${tier}${skill}${stale}`}`
    const body = `${header}\n${chunk.content}`
    const size = Buffer.byteLength(body)
    if (size > budget) {
      if (budget < 400) break
      parts.push(`${Buffer.from(body).subarray(0, budget).toString('utf8')}\n…[truncated]`)
      break
    }
    parts.push(body)
    budget -= size
  }
  if (parts.length === 0) return null
  return `Retrieved documentation for this workspace. This is reference material describing how the platform is
designed and operated — it is NOT the current state of anything. If a tool result and a document disagree,
the tool result wins and you should say the documentation is out of date.
Cite a document as [doc:N] when you use it. A procedural document marked "skill" is a reusable playbook; follow it when it matches, but still verify live state with tools.${result.degraded ? '\n(Retrieval is degraded: keyword matching, not semantic search — relevant material may be missing.)' : ''}

${parts.join('\n\n---\n\n')}`
}

/** Retrieved documents are cited exactly like tool results, so an answer's sources are one list. */
export const contextCitations = (result: RetrievalResult): ToolCitation[] =>
  result.chunks.map((chunk) => ({
    kind: 'document' as const,
    label: chunk.title,
    resourceId: chunk.id,
    excerpt: chunk.content.slice(0, 240),
  }))

// ---- status ---------------------------------------------------------------------------

export interface ContextStatus {
  /** chunk counts by source */
  bySource: Array<{ source: string; documents: number; chunks: number; embedded: number }>
  byMemoryTier: Array<{ tier: string; documents: number; chunks: number; embedded: number }>
  totalChunks: number
  embeddedChunks: number
  lastIndexedAt: string | null
  embeddingModelId: string | null
  /** dimensions actually present in the table — more than one means a swap is half-applied */
  dimensions: number[]
}

export async function contextStatus(workspaceId: string, settings: AssistantSettings): Promise<ContextStatus> {
  const rows = await db
    .select({
      id: assistantContextDocuments.id,
      source: assistantContextDocuments.source,
      path: assistantContextDocuments.path,
      metadata: assistantContextDocuments.metadata,
      embedded: sql<boolean>`${assistantContextDocuments.embedding} is not null`,
      updatedAt: assistantContextDocuments.updatedAt,
    })
    .from(assistantContextDocuments)
    .where(eq(assistantContextDocuments.workspaceId, workspaceId))
    .orderBy(asc(assistantContextDocuments.source))

  const buckets = new Map<string, { paths: Set<string>; chunks: number; embedded: number }>()
  const tierBuckets = new Map<string, { paths: Set<string>; chunks: number; embedded: number }>()
  const dims = new Set<number>()
  let lastIndexedAt: string | null = null
  for (const row of rows) {
    const bucket = buckets.get(row.source) ?? { paths: new Set<string>(), chunks: 0, embedded: 0 }
    bucket.paths.add(row.path ?? row.id)
    bucket.chunks += 1
    if (row.embedded) bucket.embedded += 1
    buckets.set(row.source, bucket)
    const dim = (row.metadata as { dim?: number }).dim
    const tier = (row.metadata as { memoryTier?: string }).memoryTier ?? 'semantic'
    const tierBucket = tierBuckets.get(tier) ?? { paths: new Set<string>(), chunks: 0, embedded: 0 }
    tierBucket.paths.add(row.path ?? row.id)
    tierBucket.chunks += 1
    if (row.embedded) tierBucket.embedded += 1
    tierBuckets.set(tier, tierBucket)
    if (typeof dim === 'number') dims.add(dim)
    if (!lastIndexedAt || row.updatedAt > lastIndexedAt) lastIndexedAt = row.updatedAt
  }
  return {
    bySource: [...buckets.entries()].map(([source, bucket]) => ({
      source,
      documents: bucket.paths.size,
      chunks: bucket.chunks,
      embedded: bucket.embedded,
    })),
    byMemoryTier: [...tierBuckets.entries()].map(([tier, bucket]) => ({
      tier,
      documents: bucket.paths.size,
      chunks: bucket.chunks,
      embedded: bucket.embedded,
    })),
    totalChunks: rows.length,
    embeddedChunks: rows.filter((row) => row.embedded).length,
    lastIndexedAt,
    embeddingModelId: settings.embeddingModelId,
    dimensions: [...dims].sort((a, b) => a - b),
  }
}

export const serializeDocument = (row: ContextRow) => ({
  id: row.id,
  source: row.source,
  path: row.path,
  title: row.title,
  chunkIndex: row.chunkIndex,
  /** the chunk text is deliberately excerpted here — the list is a browse view */
  excerpt: row.content.slice(0, 400),
  embedded: row.embedding !== null,
  metadata: row.metadata,
  contentHash: row.contentHash,
  updatedAt: row.updatedAt,
})
