import { createHash } from 'node:crypto'
import { PassThrough, type Readable } from 'node:stream'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { artifacts } from '../../db/schema/pipelines.js'
import { closeStorage, headObject, putStream, s3Configured, sanitizeSegment, signedGetUrl } from '../../lib/storage.js'

/**
 * Run artifacts (§12.3): uploaded from the job container to S3 (minio in
 * docker-compose), downloaded via short-lived signed URLs — the API never
 * proxies artifact bytes.
 *
 * The S3 plumbing lives in lib/storage.ts (shared with model uploads and page
 * attachments); this module owns the artifact key layout and, since PLAN_11 R2,
 * the `artifacts` record: name, size and **sha256**. §21 asks for the checksum
 * explicitly, and it is the precondition for §42's signing — "the same bytes we
 * tested" is not a question a bare object key can answer.
 */

export { s3Configured }

export type ArtifactRow = typeof artifacts.$inferSelect

export const artifactKey = (runId: string, name: string): string =>
  `pipeline-artifacts/${runId}/${sanitizeSegment(name)}.tar`

export interface UploadedArtifact {
  key: string
  sha256: string
  sizeBytes: number
}

/**
 * Stream a tar from the job container into S3, hashing it on the way past.
 *
 * The hash is computed from the bytes that were actually uploaded, not from a
 * re-read afterwards: re-reading would checksum whatever is in the bucket now,
 * which is exactly the thing the checksum exists to detect.
 */
export async function uploadArtifact(runId: string, name: string, tar: Readable): Promise<UploadedArtifact> {
  const key = artifactKey(runId, name)
  const hash = createHash('sha256')
  let sizeBytes = 0
  const tee = new PassThrough()
  tar.on('data', (chunk: Buffer) => {
    hash.update(chunk)
    sizeBytes += chunk.byteLength
  })
  tar.pipe(tee)
  await putStream(key, tee, 'application/x-tar')
  return { key, sha256: hash.digest('hex'), sizeBytes }
}

/** PLAN_11 R2 §21 — the record of what an uploaded artifact is. */
export async function recordArtifact(input: {
  workspaceId: string
  projectId: string
  runId: string
  name: string
  uploaded: UploadedArtifact
}): Promise<ArtifactRow | null> {
  const [row] = await db
    .insert(artifacts)
    .values({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      runId: input.runId,
      name: input.name,
      storageKey: input.uploaded.key,
      sizeBytes: input.uploaded.sizeBytes,
      sha256: input.uploaded.sha256,
    })
    // a step re-run overwrites the same object; the record follows it rather
    // than accumulating one row per attempt
    .onConflictDoUpdate({
      target: artifacts.storageKey,
      set: { sizeBytes: input.uploaded.sizeBytes, sha256: input.uploaded.sha256, runId: input.runId },
    })
    .returning()
  return row ?? null
}

/**
 * Point this run's artifact records at the release it produced. Only rows that
 * are not already attached are touched — a release is immutable, so an artifact
 * already claimed by one is never re-pointed at another.
 */
export async function attachArtifactsToRelease(runId: string, releaseId: string): Promise<void> {
  await db
    .update(artifacts)
    .set({ releaseId })
    .where(and(eq(artifacts.runId, runId), isNull(artifacts.releaseId)))
}

export async function listArtifactRows(workspaceId: string, runId: string): Promise<ArtifactRow[]> {
  return db.select().from(artifacts).where(and(eq(artifacts.workspaceId, workspaceId), eq(artifacts.runId, runId)))
}

export interface ArtifactEntry {
  name: string
  sizeBytes: number
  url: string
  /** null for an artifact uploaded before R2 — the object predates the record */
  sha256: string | null
}

/**
 * §12.2 GET /runs/:id/artifacts → signed URLs (15 min), with the checksum from
 * the `artifacts` record when there is one. The size still comes from the object
 * store: it is what the bucket holds right now, which is what a download gets.
 */
export async function listArtifacts(refs: string[]): Promise<ArtifactEntry[]> {
  const keys = refs.filter(Boolean)
  if (keys.length === 0) return []
  const rows =
    keys.length > 0 ? await db.select().from(artifacts).where(inArray(artifacts.storageKey, keys)).catch(() => []) : []
  const byKey = new Map(rows.map((row) => [row.storageKey, row]))

  const out: ArtifactEntry[] = []
  for (const key of keys) {
    const head = await headObject(key)
    const url = await signedGetUrl(key, { expiresIn: 15 * 60 })
    const record = byKey.get(key)
    out.push({
      name: record?.name ?? key.split('/').pop() ?? key,
      sizeBytes: head?.contentLength ?? record?.sizeBytes ?? 0,
      url,
      sha256: record?.sha256 ?? null,
    })
  }
  return out
}

export const closeArtifactStore = closeStorage
