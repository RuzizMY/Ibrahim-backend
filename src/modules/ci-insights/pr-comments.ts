import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { webUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { ciAutoRetries, ciPrComments, ciProjectSettings } from '../../db/schema/ci-insights.js'
import { pipelineRuns } from '../../db/schema/pipelines.js'
import { AppError } from '../../lib/errors.js'
import type { SummaryLine } from './analysis.js'
import type { CommitRef, ProjectRow } from '../pipelines/service.js'
import { driverForProject } from '../pipelines/service.js'
import { buildRunSummary } from './service.js'

/**
 * docs/CI.md — the build summary, posted on the pull request it was built for.
 *
 * - **On by default.** A project with no `ci_project_settings` row posts; the
 *   switch lives on the project's CI settings, because the comment is public on
 *   somebody's repository and turning it off is per repository.
 * - **One comment per PR.** The comment id is kept in `ci_pr_comments` and every
 *   later build of the PR EDITS it. A person deleting it just means the next
 *   build writes a fresh one.
 * - **Newest build wins.** A build that finishes after a newer one of the same
 *   PR is not allowed to overwrite the newer summary.
 * - **Never fails a build.** Posting runs after the run is recorded; a refusal
 *   is stored on the row with the provider's reason, and a 401/403/404 is called
 *   what it almost always is — a token that can read the repository but not
 *   write to it.
 */

export const PR_COMMENT_MARKER = '<!-- ibrahim-ci-summary -->'

const ICON: Record<SummaryLine['tone'], string> = { ok: '✅', info: 'ℹ️', warn: '⚠️', error: '❌' }

export const PERMISSION_HINT: Record<string, string> = {
  github: 'a classic token needs the `repo` scope (or `public_repo`); a fine-grained token needs Pull requests: write',
  gitlab: 'the token needs the `api` scope (`read_api` cannot write)',
  bitbucket: 'the token needs Pull requests: write (`pullrequest:write`)',
}

export interface PrCommentBodyInput {
  runNumber: number
  status: string
  shortSha: string | null
  lines: SummaryLine[]
  buildUrl: string
}

/** Pure — the markdown we post. The marker makes our comment findable by a human and by a later version of us. */
export function prCommentBody(input: PrCommentBodyInput): string {
  const verdict =
    input.status === 'ready' ? '✅ passed' : input.status === 'error' ? '❌ failed' : input.status === 'canceled' ? '⏹️ canceled' : `⏳ ${input.status}`
  const lines = input.lines.length ? input.lines : [{ tone: 'info' as const, text: 'No summary is available for this build.' }]
  return [
    PR_COMMENT_MARKER,
    `### Ibrahim CI — build #${input.runNumber} ${verdict}`,
    '',
    ...lines.map((l) => `- ${ICON[l.tone]} ${l.text}`),
    '',
    `${input.shortSha ? `Commit \`${input.shortSha}\` · ` : ''}[Open build #${input.runNumber} in Ibrahim](${input.buildUrl})`,
    '',
    '<sub>This comment is updated on every build of this pull request. Turn it off per pipeline in Ibrahim → CI health → Settings.</sub>',
  ].join('\n')
}

/** 401/403/404 on a write to a repository we could read is a token that cannot write. */
export function classifyPostError(err: unknown): { kind: 'permission' | 'provider'; message: string } {
  const status = err instanceof AppError ? Number((err.details as { status?: number } | undefined)?.status) : NaN
  const message = err instanceof Error ? err.message : String(err)
  if (status === 401 || status === 403 || status === 404) return { kind: 'permission', message }
  return { kind: 'provider', message }
}

export async function prCommentsEnabled(projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ prComments: ciProjectSettings.prComments })
    .from(ciProjectSettings)
    .where(eq(ciProjectSettings.projectId, projectId))
    .limit(1)
  return row?.prComments ?? true
}

/** whether the runner queued an automatic retry of this failed run */
export async function autoRetriedFrom(runId: string): Promise<boolean> {
  const [row] = await db.select({ id: ciAutoRetries.id }).from(ciAutoRetries).where(eq(ciAutoRetries.fromRunId, runId)).limit(1)
  return !!row
}

async function buildLink(project: ProjectRow, runId: string): Promise<string> {
  const [app] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.projectId, project.id), eq(applications.workspaceId, project.workspaceId)))
    .limit(1)
  return app ? `${webUrl()}/apps/${app.id}/pipeline?run=${runId}` : `${webUrl()}/ci?projectId=${project.id}`
}

const LOCK_TTL_S = 60

/**
 * Post (or edit) the summary of `runId` on its pull request. Resolves to what
 * happened; never throws — the caller is the pipeline runner, after the run is
 * already recorded.
 */
export async function publishPrSummary(
  redis: Redis,
  project: ProjectRow,
  runId: string,
): Promise<{ outcome: 'posted' | 'failed' | 'skipped'; reason?: string }> {
  try {
    const [run] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, runId)).limit(1)
    const commit = run?.commit as CommitRef | null
    if (!run || !commit?.pr) return { outcome: 'skipped', reason: 'not a pull request build' }
    if (!(await prCommentsEnabled(project.id))) return { outcome: 'skipped', reason: 'PR comments are off for this pipeline' }

    const pr = commit.pr
    // two builds of one PR finishing together must not both create a comment
    const lockKey = `ci:pr-comment:${project.id}:${pr.number}`
    let locked = false
    for (let i = 0; i < 20 && !locked; i++) {
      locked = (await redis.set(lockKey, runId, 'EX', LOCK_TTL_S, 'NX')) === 'OK'
      if (!locked) await new Promise((r) => setTimeout(r, 500))
    }
    if (!locked) return { outcome: 'skipped', reason: 'another build of this pull request is posting' }
    try {
      const [existing] = await db
        .select()
        .from(ciPrComments)
        .where(and(eq(ciPrComments.projectId, project.id), eq(ciPrComments.prNumber, pr.number)))
        .limit(1)
      if (existing && existing.lastRunNumber > run.number) {
        return { outcome: 'skipped', reason: `build #${existing.lastRunNumber} is newer` }
      }

      const summary = await buildRunSummary(run)
      const body = prCommentBody({
        runNumber: run.number,
        status: run.status,
        shortSha: commit.shortSha ?? null,
        lines: summary.lines,
        buildUrl: await buildLink(project, run.id),
      })

      const base = {
        workspaceId: project.workspaceId,
        projectId: project.id,
        prNumber: pr.number,
        prUrl: pr.url,
        lastRunId: run.id,
        lastRunNumber: run.number,
        lastSha: commit.sha ?? null,
        updatedAt: new Date().toISOString(),
      }
      let result: { id: string; url: string } | null = null
      let failure: ReturnType<typeof classifyPostError> | null = null
      try {
        const driver = await driverForProject(project)
        if (!driver.upsertPullRequestComment) throw new AppError('unsupported', 'This git provider cannot post comments', 400)
        result = await driver.upsertPullRequestComment(project.repo, pr.number, body, existing?.commentId ?? null)
      } catch (err) {
        failure = classifyPostError(err)
      }
      const values = result
        ? { ...base, commentId: result.id, commentUrl: result.url || existing?.commentUrl || null, status: 'posted', errorKind: null, error: null }
        : { ...base, commentId: existing?.commentId ?? null, commentUrl: existing?.commentUrl ?? null, status: 'failed', errorKind: failure!.kind, error: failure!.message.slice(0, 500) }
      await db.insert(ciPrComments).values(values).onConflictDoUpdate({ target: [ciPrComments.projectId, ciPrComments.prNumber], set: values })
      return result ? { outcome: 'posted' } : { outcome: 'failed', reason: failure!.message }
    } finally {
      // only release our own lock — a slow post may have outlived the TTL
      if ((await redis.get(lockKey)) === runId) await redis.del(lockKey)
    }
  } catch (err) {
    return { outcome: 'failed', reason: err instanceof Error ? err.message : String(err) }
  }
}
