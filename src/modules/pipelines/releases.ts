import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { projects, releases } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT } from '../../lib/pagination.js'
import { attachArtifactsToRelease } from './artifacts.js'
import { listScanRunsForRun, rollUpScans } from './scan.js'
import type { ReleaseSignature } from './signing.js'
import { listTestRunsForRun, rollUp } from './testreport.js'
import type { CommitRef, PipelineRunRow, ProjectRow } from './service.js'

/**
 * PLAN_11 §21/§22 — releases.
 *
 * A Release is created exactly once, by the run that produced it, and never
 * mutated afterwards. Deployments point at it, so promoting staging →
 * production redeploys the same row: the "never rebuild between environments"
 * rule stops being a habit and becomes something the schema can enforce.
 *
 * Every successful run yields one. A run that pushed an image records the image
 * reference and (when the registry reported it) the digest; a run that only
 * produced artifacts records those; a run that produced neither still gets a
 * release naming the commit, because "what is deployed in staging" must have an
 * answer even for a repo that deploys from source.
 */

export type ReleaseRow = typeof releases.$inferSelect

export interface CreateReleaseInput {
  project: ProjectRow
  run: PipelineRunRow
  commit: CommitRef | null
  /** registry reference of the image this build pushed, if any */
  imageRef?: string | null
  imageDigest?: string | null
  artifactRefs?: string[]
  /** PLAN_11 R2 §42 — the cosign record, when the pushed image was signed */
  signature?: ReleaseSignature | null
  /**
   * Overrides the default. Almost nothing should: `deployments.version` is what
   * `{version}` expands to in a deploy config's image reference, and the runner
   * expanded `{version}` to the 12-char sha when it PUSHED the image. A release
   * that names itself anything else would have the deploy pull a tag that was
   * never published. A tag-triggered build records its tag in `branch`.
   */
  version?: string | null
  notes?: string | null
  createdBy?: string | null
}

/** The version string a release gets when nothing named one: the short-ish sha. */
export const defaultVersion = (sha: string): string => sha.slice(0, 12)

/**
 * Create the release for a finished run. Idempotent per run: a retry of the
 * same run (or a double-fire of the runner) returns the existing row rather
 * than minting a second immutable version of the same build.
 */
export async function createReleaseForRun(input: CreateReleaseInput): Promise<ReleaseRow> {
  const existing = await releaseForRun(input.project.workspaceId, input.run.id)
  if (existing) return existing

  const commitSha = input.commit?.sha ?? ''
  const version = (input.version ?? '').trim() || defaultVersion(commitSha || input.run.id)

  const testSummary = rollUp(await listTestRunsForRun(input.project.workspaceId, input.run.id).catch(() => []))
  // PLAN_11 R2 — the same roll-up treatment for scans. `null` when no scan step
  // ran, which is a different fact from "scanned and found nothing".
  const scanSummary = rollUpScans(await listScanRunsForRun(input.project.workspaceId, input.run.id).catch(() => []))

  const [bumped] = await db
    .update(projects)
    .set({ lastReleaseNumber: sql`${projects.lastReleaseNumber} + 1` })
    .where(eq(projects.id, input.project.id))
    .returning({ number: projects.lastReleaseNumber })
  if (!bumped) throw errors.internal('release number bump failed')

  const [row] = await db
    .insert(releases)
    .values({
      workspaceId: input.project.workspaceId,
      projectId: input.project.id,
      runId: input.run.id,
      number: bumped.number,
      version,
      commitSha,
      branch: input.commit?.branch ?? null,
      repo: input.project.repo,
      imageRef: input.imageRef ?? null,
      imageDigest: input.imageDigest ?? null,
      artifactRefs: input.artifactRefs ?? [],
      testSummary: testSummary
        ? {
            total: testSummary.total,
            passed: testSummary.passed,
            failed: testSummary.failed,
            skipped: testSummary.skipped,
            durationMs: testSummary.durationMs,
          }
        : null,
      scanSummary,
      signature: input.signature ?? null,
      notes: input.notes ?? null,
      createdBy: input.createdBy ?? null,
    })
    .returning()
  if (!row) throw errors.internal('release insert failed')
  // the artifact records follow the release the run produced, so
  // "what is in release #12" is answerable with checksums and not object keys
  await attachArtifactsToRelease(input.run.id, row.id).catch(() => {})
  return row
}

export async function releaseForRun(workspaceId: string, runId: string): Promise<ReleaseRow | null> {
  const [row] = await db
    .select()
    .from(releases)
    .where(and(eq(releases.workspaceId, workspaceId), eq(releases.runId, runId)))
    .limit(1)
  return row ?? null
}

export async function loadRelease(workspaceId: string, id: string): Promise<ReleaseRow> {
  const [row] = await db
    .select()
    .from(releases)
    .where(and(eq(releases.id, id), eq(releases.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('release', id)
  return row
}

export interface ListReleasesQuery {
  projectId?: string
  status?: 'available' | 'revoked'
  limit?: number
  /** ISO createdAt of the last row of the previous page */
  before?: string
}

export async function listReleases(workspaceId: string, query: ListReleasesQuery = {}): Promise<ReleaseRow[]> {
  const conds = [eq(releases.workspaceId, workspaceId)]
  if (query.projectId) conds.push(eq(releases.projectId, query.projectId))
  if (query.status) conds.push(eq(releases.status, query.status))
  if (query.before) conds.push(lt(releases.createdAt, query.before))
  return db
    .select()
    .from(releases)
    .where(and(...conds))
    .orderBy(desc(releases.createdAt), desc(releases.id))
    .limit(Math.min(200, query.limit ?? DEFAULT_LIMIT))
}

export async function loadReleasesByIds(workspaceId: string, ids: string[]): Promise<Map<string, ReleaseRow>> {
  const unique = [...new Set(ids.filter(Boolean))]
  if (unique.length === 0) return new Map()
  const rows = await db
    .select()
    .from(releases)
    .where(and(eq(releases.workspaceId, workspaceId), inArray(releases.id, unique)))
  return new Map(rows.map((row) => [row.id, row]))
}

/**
 * Mark a release undeployable. The only mutation this table allows — the
 * artifact itself is untouched, so an already-running deployment keeps running
 * and a rollback to it is what someone has to consciously re-enable.
 */
export async function revokeRelease(workspaceId: string, id: string, notes?: string | null): Promise<ReleaseRow> {
  const row = await loadRelease(workspaceId, id)
  if (row.status === 'revoked') return row
  const [updated] = await db
    .update(releases)
    .set({ status: 'revoked', notes: notes ?? row.notes })
    .where(and(eq(releases.id, id), eq(releases.workspaceId, workspaceId)))
    .returning()
  return updated ?? row
}

export const serializeRelease = (row: ReleaseRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  projectId: row.projectId,
  runId: row.runId,
  number: row.number,
  version: row.version,
  commitSha: row.commitSha,
  shortSha: row.commitSha ? row.commitSha.slice(0, 7) : null,
  branch: row.branch,
  repo: row.repo,
  imageRef: row.imageRef,
  imageDigest: row.imageDigest,
  artifactRefs: row.artifactRefs,
  testSummary: row.testSummary,
  scanSummary: row.scanSummary,
  signature: row.signature,
  status: row.status,
  notes: row.notes,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
})
