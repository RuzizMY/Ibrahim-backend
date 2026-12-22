import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { applications, pipelineRuns, projects } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { listScanRunsForRun } from '../pipelines/scan.js'
import { loadProject, loadRun, type PipelineRunRow, type ProjectRow } from '../pipelines/service.js'
import { listTestRunsForRun } from '../pipelines/testreport.js'
import { pipelineSuggestions } from '../ci-insights/suggestions.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * PLAN_11 × PLAN_9 — the build read tools (`docs/AI_ASSISTANT_TOOLS.md` Tier 1).
 *
 * "Why did my build fail" was only answerable through `listAppFailures`, which is
 * PLAN_6's *classification* of a failure — excellent when the classifier
 * recognizes it, silent when it does not. These two read the run itself: which
 * job stopped, at which step, with what exit code, how many attempts a retried
 * step took, and — the part no other tool could reach — the JUnit failures
 * (§17) and the scan findings (R2 §12) recorded beside it.
 *
 * The projection is deliberately step-level and not log-level: `getAppLogs`
 * already returns the log tail, and a run's whole log would spend the turn's
 * byte budget before the model saw the step list that says which part of it to
 * ask for.
 *
 * A build belongs to a `project`; an Application points at one. Both are
 * accepted, because a user in an app drawer says "my build" and a user on
 * `/pipelines` says the project name, and neither should have to know that the
 * two are different rows.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const RUN_STATUSES = ['queued', 'building', 'ready', 'error', 'canceled'] as const

/**
 * An application slug, a project slug, or either id — resolved to the project
 * that owns the runs. An Application without a pipeline is a real state and says
 * so rather than answering with an empty list that reads as "no builds failed".
 */
export async function resolveProject(ctx: ToolContext, ref: string): Promise<ProjectRow> {
  const [byProjectSlug] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.slug, ref), eq(projects.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (byProjectSlug) return byProjectSlug

  const [app] = await db
    .select()
    .from(applications)
    .where(and(eq(applications.slug, ref), eq(applications.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (app) {
    if (!app.projectId) {
      throw errors.badRequest('no_pipeline', `application "${app.name}" has no pipeline, so it has no builds`)
    }
    return loadProject(ctx.workspaceId, app.projectId)
  }

  if (UUID_RE.test(ref)) {
    const [byAppId] = await db
      .select()
      .from(applications)
      .where(and(eq(applications.id, ref), eq(applications.workspaceId, ctx.workspaceId)))
      .limit(1)
    if (byAppId?.projectId) return loadProject(ctx.workspaceId, byAppId.projectId)
    return loadProject(ctx.workspaceId, ref)
  }
  throw errors.notFound('project', ref)
}

/** The build links into the app that owns it when there is one; the project page otherwise. */
async function buildHref(ctx: ToolContext, projectId: string): Promise<string> {
  const [app] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.projectId, projectId), eq(applications.workspaceId, ctx.workspaceId)))
    .limit(1)
  return app ? `/apps/${app.id}/pipeline` : `/pipelines`
}

interface StepState {
  name: string
  status: string
  exitCode?: number
  attempts?: number
  tolerated?: boolean
  startedAt?: string
  finishedAt?: string
  tests?: { total: number; passed: number; failed: number; skipped: number }
  checks?: { total: number; passed: number; failed: number }
  scan?: { kind: string; critical: number; high: number; medium: number; low: number; unknown: number }
}
interface JobState {
  id: string
  name: string
  status: string
  startedAt?: string
  finishedAt?: string
  steps: StepState[]
}

const jobsOf = (run: PipelineRunRow): JobState[] => ((run.jobs as JobState[]) ?? [])

const commitOf = (run: PipelineRunRow) => {
  const commit = (run.commit as { shortSha?: string; message?: string; author?: string; branch?: string } | null) ?? null
  return commit
    ? { sha: commit.shortSha ?? null, branch: commit.branch ?? null, author: commit.author ?? null, message: commit.message ?? null }
    : null
}

const buildSummary = (run: PipelineRunRow) => ({
  runId: run.id,
  number: run.number,
  status: run.status,
  trigger: run.trigger,
  commit: commitOf(run),
  startedAt: run.startedAt,
  finishedAt: run.finishedAt,
  durationMs: run.durationMs,
  error: run.error,
})

// ---- list -------------------------------------------------------------------------------------

const listBuildsInput = z.object({
  app: z.string().min(1).max(200).optional(),
  status: z.enum(RUN_STATUSES).optional(),
  branch: z.string().max(255).optional(),
  limit: limitSchema,
})

const listBuilds: AssistantTool<z.infer<typeof listBuildsInput>> = {
  name: 'listBuilds',
  description:
    'List CI builds (pipeline runs), newest first — for one application or project when you name it, otherwise across the workspace. ' +
    'Use status "error" to find what has been failing. Each row carries the run id getBuild takes.',
  risk: 'read',
  input: listBuildsInput,
  parameters: objectSchema({
    app: { type: 'string', description: 'application or project slug or id; omit for the whole workspace' },
    status: { type: 'string', enum: [...RUN_STATUSES], description: 'only builds in this state' },
    branch: { type: 'string', description: 'only builds of this branch' },
    limit: limitField('how many builds to return (default 20)'),
  }),
  async run(ctx, input) {
    const project = input.app ? await resolveProject(ctx, input.app) : null
    const conds = [eq(pipelineRuns.workspaceId, ctx.workspaceId)]
    if (project) conds.push(eq(pipelineRuns.projectId, project.id))
    if (input.status) conds.push(eq(pipelineRuns.status, input.status))
    const rows = await db
      .select({ run: pipelineRuns, projectName: projects.name })
      .from(pipelineRuns)
      .leftJoin(projects, eq(projects.id, pipelineRuns.projectId))
      .where(and(...conds))
      .orderBy(desc(pipelineRuns.createdAt), desc(pipelineRuns.id))
      .limit(clampLimit(input.limit))
    // the branch lives inside the commit jsonb; filtering it in SQL means a
    // second shape of this query for one optional field, and the page is small
    const items = rows
      .map((row) => ({ ...buildSummary(row.run), project: row.projectName ?? null }))
      .filter((row) => !input.branch || row.commit?.branch === input.branch)
    return { items }
  },
  cite: () => [],
}

// ---- one build --------------------------------------------------------------------------------

const getBuildInput = z.object({
  runId: z.string().min(1).max(64).optional(),
  app: z.string().min(1).max(200).optional(),
  number: z.coerce.number().int().min(1).optional(),
})

const getBuild: AssistantTool<z.infer<typeof getBuildInput>> = {
  name: 'getBuild',
  description:
    'One CI build in full: every job, every step with its status, exit code and how many attempts it took, plus the test results (including the names of the failing tests) and any security-scan findings recorded by that build. ' +
    'Address it by run id, or by application plus build number. This is where "why did the build fail" is answered at the step level; getAppLogs has the raw output.',
  risk: 'read',
  input: getBuildInput,
  parameters: objectSchema({
    runId: { type: 'string', description: 'run id from listBuilds' },
    app: { type: 'string', description: 'application or project slug or id — with number, instead of runId' },
    number: { type: 'integer', minimum: 1, description: 'the build number within that application' },
  }),
  async run(ctx, input) {
    let run: PipelineRunRow
    if (input.runId) {
      run = await loadRun(ctx.workspaceId, input.runId)
    } else if (input.app && input.number !== undefined) {
      const project = await resolveProject(ctx, input.app)
      const [row] = await db
        .select()
        .from(pipelineRuns)
        .where(
          and(
            eq(pipelineRuns.workspaceId, ctx.workspaceId),
            eq(pipelineRuns.projectId, project.id),
            eq(pipelineRuns.number, input.number),
          ),
        )
        .limit(1)
      if (!row) throw errors.notFound('build', `${input.app} #${input.number}`)
      run = row
    } else {
      throw errors.badRequest('missing_reference', 'call getBuild with runId, or with both app and number')
    }

    const [tests, scans, href] = await Promise.all([
      listTestRunsForRun(ctx.workspaceId, run.id),
      listScanRunsForRun(ctx.workspaceId, run.id),
      buildHref(ctx, run.projectId),
    ])

    return {
      ...buildSummary(run),
      href,
      jobs: jobsOf(run).map((job) => ({
        id: job.id,
        name: job.name,
        status: job.status,
        steps: (job.steps ?? []).map((step) => ({
          name: step.name,
          status: step.status,
          exitCode: step.exitCode ?? null,
          // R1 §43 — present only when the step was retried, which is what turns
          // "it failed" into "it is flaky"
          ...(step.attempts !== undefined ? { attempts: step.attempts } : {}),
          ...(step.tolerated ? { toleratedByContinueOnError: true } : {}),
          ...(step.tests ? { tests: step.tests } : {}),
          ...(step.checks ? { httpChecks: step.checks } : {}),
          ...(step.scan ? { scan: step.scan } : {}),
        })),
      })),
      // §17 — only the failing cases are stored, which is also all a model needs
      tests: tests.map((row) => ({
        step: row.stepName,
        total: row.total,
        passed: row.passed,
        failed: row.failed,
        skipped: row.skipped,
        durationMs: row.durationMs,
        failures: (row.failures as Array<{ suite?: string; name?: string; message?: string }>) ?? [],
      })),
      // R2 §12 — `failOn: 'none'` means the scan reported and did not gate
      scans: scans.map((row) => ({
        step: row.stepName,
        kind: row.kind,
        scanner: row.scanner,
        target: row.target,
        failOn: row.failOn,
        critical: row.critical,
        high: row.high,
        medium: row.medium,
        low: row.low,
        unknown: row.unknown,
        findings: (row.findings as Array<Record<string, unknown>>) ?? [],
      })),
    }
  },
  cite: (_input, output) => {
    const build = output as { runId: string; number: number; href: string }
    return [{ kind: 'document' as const, label: `build #${build.number}`, href: build.href, resourceId: build.runId }]
  },
}

// ---- docs/CI_GAPS.md B5 — what the pipeline's own history says to change ----------------------

const getPipelineSuggestionsInput = z.object({ app: z.string().min(1).max(200) })

const getPipelineSuggestions: AssistantTool<z.infer<typeof getPipelineSuggestionsInput>> = {
  name: 'getPipelineSuggestions',
  description:
    "Changes the last 30 days of builds say this pipeline should make — retry a step that fails and then passes on the same commit, skip builds for documentation-only pushes, put a timeout on a step that hangs, split a slow test job. " +
    'Each comes with the evidence sentence, the runner minutes it would have saved, and the YAML diff. They are computed from the build rows, not guessed: quote the evidence, and propose one with proposePipelineChange (a person approves it). ' +
    'A suggestion with no diff is advice to act on by hand.',
  risk: 'read',
  input: getPipelineSuggestionsInput,
  parameters: objectSchema({ app: { type: 'string', description: 'application or project slug or id' } }, ['app']),
  async run(ctx, input) {
    const project = await resolveProject(ctx, input.app)
    const report = await pipelineSuggestions(project)
    return {
      projectId: project.id,
      applicable: report.applicable,
      reason: report.reason,
      runsRead: report.runsRead,
      windowDays: report.windowDays,
      href: await buildHref(ctx, project.id),
      suggestions: report.items.map((s) => ({
        suggestionId: s.id,
        kind: s.kind,
        title: s.title,
        evidence: s.why,
        savesRunnerMinutes: s.savesMinutes,
        canApply: report.applicable && s.patch !== null,
        diff: s.diff ? s.diff.map((l) => `${l.op}${l.text}`).join('\n') : null,
      })),
    }
  },
  cite: (_input, output) => {
    const out = output as { projectId: string; href: string }
    return [{ kind: 'document' as const, label: 'pipeline suggestions', href: out.href, resourceId: out.projectId }]
  },
}

export const ASSISTANT_PIPELINE_TOOLS: AssistantTool<never>[] = [
  listBuilds,
  getBuild,
  getPipelineSuggestions,
] as unknown as AssistantTool<never>[]
