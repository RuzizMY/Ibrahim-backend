import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { webUrl } from '../../config.js'
import { db } from '../../db/index.js'
import { appPreviews, applications } from '../../db/schema/applications.js'
import { ciAutoRetries, ciPrComments, ciProjectSettings } from '../../db/schema/ci-insights.js'
import { pipelineRuns } from '../../db/schema/pipelines.js'
import { AppError } from '../../lib/errors.js'
import type { SummaryLine } from './analysis.js'
import type { CommitRef, ProjectRow } from '../pipelines/service.js'
import { driverForProject } from '../pipelines/service.js'
import { buildRunSummary } from './service.js'
import { buildShipVerdict, type ShipVerdict } from './ship-verdict.js'
import { buildCost, type CostLine } from './build-cost.js'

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
  /** docs/CI_GAPS.md B2 — absent when it could not be computed; the summary still posts */
  verdict?: Pick<ShipVerdict, 'verdict' | 'headline' | 'checks'> | null
  /** docs/CI_GAPS.md B6 — this PR's preview environment, when the app has previews on */
  preview?: PreviewLine | null
  /** docs/CI_GAPS.md B4 — build minutes and what the change does to the running cost */
  cost?: CostLine[] | null
}

export interface PreviewLine {
  status: string
  url: string | null
  runNumber: number | null
  error: string | null
  removedReason: string | null
}

/** one line a reviewer can click — or why there is nothing to click */
export function previewText(p: PreviewLine): string {
  const build = p.runNumber ? ` (build #${p.runNumber})` : ''
  switch (p.status) {
    case 'deploying':
      return `🚀 **Preview:** deploying${build}…`
    case 'live':
      return p.url
        ? `🚀 **Preview:** ${p.url}${build}`
        : `🚀 **Preview:** running${build}, but no preview domain is set — add one in the application’s Previews settings to get a URL.`
    case 'removing':
      return '🧹 **Preview:** being removed.'
    case 'removed':
      return `🧹 **Preview:** removed${p.removedReason ? ` (${p.removedReason === 'by hand' ? 'removed by hand' : p.removedReason === 'expired' ? 'it expired' : `pull request ${p.removedReason}`})` : ''}.`
    case 'refused':
      return `➖ **Preview:** not created — ${p.error ?? 'refused'}`
    default:
      return `⚠️ **Preview:** failed${build}${p.error ? ` — ${p.error}` : ''}`
  }
}

const VERDICT_ICON: Record<ShipVerdict['verdict'], string> = { ship: '🟢', caution: '🟡', hold: '🔴', pending: '⏳' }
const CHECK_ICON: Record<ShipVerdict['checks'][number]['state'], string> = { pass: '✅', warn: '⚠️', fail: '❌', running: '⏳', unknown: '➖' }

/** the verdict, then only the checks that are not a plain pass — a reviewer reads what needs them */
function verdictBlock(v: NonNullable<PrCommentBodyInput['verdict']>): string[] {
  const notable = v.checks.filter((c) => c.state !== 'pass')
  return [
    `**Safe to ship?** ${VERDICT_ICON[v.verdict]} ${v.headline}`,
    ...(notable.length
      ? ['', '<details><summary>Checks</summary>', '', ...v.checks.map((c) => `- ${CHECK_ICON[c.state]} **${c.label}** — ${c.detail}`), '', '</details>']
      : []),
    '',
  ]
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
    ...(input.verdict ? verdictBlock(input.verdict) : []),
    ...(input.preview ? [previewText(input.preview), ''] : []),
    ...(input.cost?.length ? ['**Cost**', ...input.cost.map((l) => `- ${l.tone === 'warn' ? '⚠️' : '💰'} ${l.text}`), ''] : []),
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
      // a verdict that cannot be read must not cost the PR its summary
      const ship = await buildShipVerdict(run).catch(() => null)
      // B4 — the same rule: a cost that cannot be read is left out, never a failed post
      const cost = await buildCost(run).then((c) => c.lines, () => null)
      const [preview] = await db
        .select({
          status: appPreviews.status,
          url: appPreviews.url,
          runNumber: appPreviews.runNumber,
          error: appPreviews.error,
          removedReason: appPreviews.removedReason,
        })
        .from(appPreviews)
        .where(and(eq(appPreviews.projectId, project.id), eq(appPreviews.prNumber, pr.number)))
        .limit(1)
        .catch(() => [])
      const body = prCommentBody({
        runNumber: run.number,
        status: run.status,
        shortSha: commit.shortSha ?? null,
        lines: summary.lines,
        verdict: ship,
        preview: preview ?? null,
        cost,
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
