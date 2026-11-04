import { and, desc, eq } from 'drizzle-orm'
import { syncEnvironmentBranches } from './branch-sync.js'
import { db } from '../../db/index.js'
import { appEnvironments } from '../../db/schema/applications.js'
import { pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { pipelineDefSchema, validateDag } from '../pipelines/schemas.js'
import type { CommitDiff } from '../pipelines/providers.js'
import { driverForProject, loadProject } from '../pipelines/service.js'
import { staticAssetBaseUrl } from '../pipelines/staticassets.js'
import { listDomains } from './domains.js'
import { imageBaseForWorkspace, registryConfiguredFor } from './registry.js'
import { runtimeOf } from './recipes.js'
import type { AppConfig, AppDetected } from './schemas.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'
import {
  diffPipelines,
  generatePipeline,
  IMAGE_STEP_NAME,
  imageStepRunFor,
  PIPELINE_TEMPLATES,
  TEMPLATE_COPY,
  type GeneratedPipeline,
  type PipelineTemplate,
  type TemplateInput,
} from './templates.js'

/**
 * PLAN_6 A7 — the application's view of its pipeline (§10, §11, §12).
 *
 * The definition IS the shipped `projects.pipelineSource` — the builder reads
 * and writes that column and nothing else, so the visual canvas, `/pipelines`
 * and the runner can never disagree about what will execute. YAML projects are
 * readable here and refuse to be overwritten: round-tripping YAML ↔ visual is
 * explicitly out of scope (§9), and silently converting someone's committed file
 * into a database row would be the worst possible way to learn that.
 */

export type ProjectRow = typeof projects.$inferSelect

export interface PipelineStepView {
  name: string
  /** builtin step id, or null for a shell step */
  uses: string | null
  run: string | null
  with: Record<string, unknown>
  /** PLAN_11 §17 — runs even when an earlier step in the job failed */
  always: boolean
  /** PLAN_11 R1 §43 — the step's own controls, so the inspector can show them */
  timeoutSeconds: number | null
  retry: { attempts: number; backoffSeconds: number } | null
  continueOnError: boolean
  /** last run's outcome for this step, when the run reached it */
  status: string | null
  durationMs: number | null
  image: string | null
  /** PLAN_11 §17 — the counts a `test-report` step recorded on the last run */
  tests: { total: number; passed: number; failed: number; skipped: number; durationMs: number } | null
  /** PLAN_11 §19 — what a `http-test` step checked on the last run */
  checks: { total: number; passed: number; failed: number } | null
  /** PLAN_11 R2 §12 — what a `scan` step found on the last run */
  scan: { kind: string; critical: number; high: number; medium: number; low: number; unknown: number } | null
  /** PLAN_11 R1 §43 — tries the last run spent on this step (null when it ran once) */
  attempts: number | null
  /** PLAN_11 R1 §43 — the last run's failure here was tolerated by `continueOnError` */
  tolerated: boolean
}

export interface PipelineJobView {
  id: string
  name: string
  runsOn: string
  needs: string[]
  /** PLAN_11 §18 — sidecar containers this job's steps can reach by id */
  services: { id: string; image: string; ports: number[] }[]
  /** PLAN_11 R1 §16 — what this job asks the runner for (a request, not a grant) */
  resources: { cpus?: number; memoryMb?: number; diskMb?: number } | null
  steps: PipelineStepView[]
  status: string | null
}

export interface PipelineView {
  projectId: string | null
  /** `visual` is editable here; `yaml` is read-only and says where it lives */
  sourceType: 'visual' | 'yaml' | 'none'
  yamlPath: string | null
  template: PipelineTemplate | null
  definition: GeneratedPipeline | null
  jobs: PipelineJobView[]
  /** the approval node the canvas draws — derived from the environment, not stored */
  approval: { environmentId: string; environmentName: string; required: boolean } | null
  lastRun: {
    id: string
    number: number
    status: string
    branch: string | null
    sha: string | null
    createdAt: string
    durationMs: number | null
  } | null
  templates: { id: PipelineTemplate; title: string; summary: string; audience: string; current: boolean }[]
}

interface RunStep {
  name?: string
  status?: string
  durationMs?: number
  image?: string
  tests?: { total: number; passed: number; failed: number; skipped: number; durationMs: number }
  checks?: { total: number; passed: number; failed: number }
  attempts?: number
  tolerated?: boolean
  scan?: { kind: string; critical: number; high: number; medium: number; low: number; unknown: number }
}

interface RunJob {
  id?: string
  name?: string
  status?: string
  steps?: RunStep[]
}

const templateOf = (app: ApplicationRow): PipelineTemplate | null => {
  const configured = (app.config as AppConfig | null)?.template
  return PIPELINE_TEMPLATES.includes(configured as PipelineTemplate) ? (configured as PipelineTemplate) : null
}

async function latestRun(project: ProjectRow) {
  const [row] = await db
    .select()
    .from(pipelineRuns)
    .where(eq(pipelineRuns.projectId, project.id))
    .orderBy(desc(pipelineRuns.createdAt))
    .limit(1)
  return row ?? null
}

/**
 * §10 — each step card shows the LAST RUN's status, command, image and duration.
 * Read off `pipeline_runs.jobs`, which the runner already writes; no new storage,
 * and a definition edited since that run simply shows unmatched steps as blank.
 */
function overlayRun(definition: GeneratedPipeline, runJobs: RunJob[]): PipelineJobView[] {
  const byId = new Map(runJobs.map((job) => [job.id ?? job.name ?? '', job]))
  return definition.jobs.map((job) => {
    const executed = byId.get(job.id) ?? byId.get(job.name) ?? null
    const steps = new Map((executed?.steps ?? []).map((s) => [s.name ?? '', s]))
    return {
      id: job.id,
      name: job.name,
      runsOn: job.runsOn,
      needs: job.needs,
      services: (job.services ?? []).map((service) => ({
        id: service.id,
        image: service.image,
        ports: service.ports ?? [],
      })),
      resources: job.resources ?? null,
      status: executed?.status ?? null,
      steps: job.steps.map((step) => {
        const label = step.name ?? step.uses ?? 'step'
        const ran = steps.get(label)
        return {
          name: label,
          uses: step.uses ?? null,
          run: step.run ?? null,
          with: (step.with ?? {}) as Record<string, unknown>,
          always: step.always ?? false,
          timeoutSeconds: step.timeoutSeconds ?? null,
          retry: step.retry
            ? { attempts: step.retry.attempts ?? 1, backoffSeconds: step.retry.backoffSeconds ?? 0 }
            : null,
          continueOnError: step.continueOnError ?? false,
          status: ran?.status ?? null,
          durationMs: ran?.durationMs ?? null,
          image: ran?.image ?? null,
          tests: ran?.tests ?? null,
          checks: ran?.checks ?? null,
          scan: ran?.scan ?? null,
          attempts: ran?.attempts ?? null,
          tolerated: ran?.tolerated ?? false,
        }
      }),
    }
  })
}

export async function pipelineView(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<PipelineView> {
  const template = templateOf(app)
  const templates = PIPELINE_TEMPLATES.map((id) => ({
    id,
    ...TEMPLATE_COPY[id],
    current: id === (template ?? 'simple'),
  }))
  const approval = {
    environmentId: environment.id,
    environmentName: environment.name,
    required: environment.requiresApproval,
  }

  if (!app.projectId) {
    return {
      projectId: null,
      sourceType: 'none',
      yamlPath: null,
      template,
      definition: null,
      jobs: [],
      approval,
      lastRun: null,
      templates,
    }
  }

  const project = await loadProject(app.workspaceId, app.projectId)
  const source = (project.pipelineSource ?? {}) as { type?: string; path?: string; definition?: unknown }
  const definition = source.type === 'visual' ? ((source.definition ?? null) as GeneratedPipeline | null) : null
  const run = await latestRun(project)

  return {
    projectId: project.id,
    sourceType: source.type === 'visual' ? 'visual' : 'yaml',
    yamlPath: source.type === 'yaml' ? (source.path ?? '.ibrahim/pipeline.yml') : null,
    template,
    definition,
    jobs: definition ? overlayRun(definition, (run?.jobs as RunJob[] | null) ?? []) : [],
    approval,
    lastRun: run
      ? {
          id: run.id,
          number: run.number,
          status: run.status,
          branch: (run.commit as { branch?: string } | null)?.branch ?? null,
          sha: (run.commit as { sha?: string } | null)?.sha ?? null,
          createdAt: run.createdAt,
          durationMs: run.durationMs,
        }
      : null,
    templates,
  }
}

/** The input every generator needs, derived from the app the user already reviewed. */
export async function templateInputFor(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  stagingSlot?: string | null,
  stagingUrl?: string | null,
): Promise<TemplateInput> {
  const cfg = (app.config ?? {}) as AppConfig
  // §28 CS4: the workspace's own registry first, the deployment's as the default
  const imageRef = (await registryConfiguredFor(app.workspaceId))
    ? `${await imageBaseForWorkspace(app.workspaceId, app.slug)}:{version}`
    : `${app.slug}:{version}`
  return {
    imageRef,
    config: cfg,
    detected: (app.detected ?? {}) as AppDetected,
    environment: environment.slot,
    branches: [environment.branchPattern],
    rootDir: cfg.rootDir ?? '',
    stagingEnvironment: stagingSlot ?? null,
    stagingUrl: stagingUrl ?? null,
    // PLAN_11 R6 — no CI project means no asset store to publish into
    assetPrefix: app.projectId ? staticAssetBaseUrl(app.projectId) : null,
  }
}

/**
 * PLAN_11 §19: the https URL a smoke test can reach a slot at, or null.
 *
 * Only an ACTIVE domain counts. A pending one is a DNS record someone has not
 * published yet, and generating a pipeline that will spend three minutes
 * failing to resolve it is worse than generating no smoke test at all.
 */
export async function environmentUrl(app: ApplicationRow, slot: string | null | undefined): Promise<string | null> {
  if (!slot) return null
  const environments = await db
    .select()
    .from(appEnvironments)
    .where(and(eq(appEnvironments.appId, app.id), eq(appEnvironments.slot, slot as AppEnvironmentRow['slot'])))
    .limit(1)
  const environment = environments[0]
  if (!environment) return null
  const hosts = await listDomains(app)
  const match = hosts.find((d) => d.environmentId === environment.id && d.status === 'active')
  return match ? `https://${match.domain}${match.pathPrefix}` : null
}

export interface TemplateSwitch {
  template: PipelineTemplate
  definition: GeneratedPipeline
  diff: ReturnType<typeof diffPipelines>
  notes: string[]
  environment: { autoDeploy: boolean; requiresApproval: boolean }
  applied: boolean
}

/**
 * Preview or apply a template switch. Preview is the default on purpose:
 * regenerating a definition someone hand-edited on the canvas is destructive,
 * and §11 asks for the diff before it happens.
 */
export async function switchTemplate(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  template: PipelineTemplate,
  opts: { apply: boolean; stagingSlot?: string | null },
): Promise<TemplateSwitch> {
  const stagingUrl = await environmentUrl(app, opts.stagingSlot).catch(() => null)
  const generated = generatePipeline(template, await templateInputFor(app, environment, opts.stagingSlot, stagingUrl))
  const current = await pipelineView(app, environment)
  const diff = diffPipelines(current.definition, generated.definition)

  if (!opts.apply) {
    return { template, definition: generated.definition, diff, notes: generated.notes, environment: generated.environment, applied: false }
  }

  // An image-only application has no pipeline to write — but a template is more
  // than its jobs: Safe's real change is the approval gate on the environment,
  // and refusing the switch would deny that to every docker-image app.
  if (!app.projectId) {
    return {
      template,
      definition: generated.definition,
      diff,
      notes: [
        ...generated.notes,
        'This application has no repository, so no pipeline was generated — the deploy rules still apply.',
      ],
      environment: generated.environment,
      applied: true,
    }
  }
  await db
    .update(projects)
    .set({
      pipelineSource: { type: 'visual', definition: generated.definition },
      branchRules: [
        {
          pattern: environment.branchPattern,
          environment: environment.slot,
          autoDeploy: generated.environment.autoDeploy,
        },
      ],
    })
    .where(and(eq(projects.id, app.projectId), eq(projects.workspaceId, app.workspaceId)))

  return { template, definition: generated.definition, diff, notes: generated.notes, environment: generated.environment, applied: true }
}

/**
 * Save a hand-edited definition. Validated with the SHIPPED pipeline schema and
 * DAG check, so the builder cannot store something the runner would choke on.
 */
export async function saveDefinition(app: ApplicationRow, definition: unknown): Promise<GeneratedPipeline> {
  if (!app.projectId) {
    throw errors.conflict('no_repository', 'This application has no repository to store a pipeline for')
  }
  const project = await loadProject(app.workspaceId, app.projectId)
  const source = (project.pipelineSource ?? {}) as { type?: string; path?: string }
  if (source.type === 'yaml') {
    throw errors.conflict(
      'yaml_pipeline',
      `This pipeline is defined in ${source.path ?? '.ibrahim/pipeline.yml'}. Edit the file in the repository, or switch to a template to manage it here.`,
    )
  }
  const parsed = pipelineDefSchema.parse(definition)
  validateDag(parsed)
  await db
    .update(projects)
    .set({ pipelineSource: { type: 'visual', definition: parsed } })
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, app.workspaceId)))
  return parsed as GeneratedPipeline
}

/**
 * PLAN_11 R5 — install a GENERATED definition (a template, or a model proposal
 * the user accepted).
 *
 * Deliberately not `saveDefinition`: that one refuses to overwrite a `yaml`
 * source, which protects a hand-edited canvas from silently replacing a file
 * someone committed. This path is the same act as switching a template — the
 * user was shown the diff and pressed the button — and a freshly created
 * application still carries the shipped `yaml` default it has never used, so
 * refusing here would make the wizard's own last step impossible.
 *
 * Branch rules are written in the same update, because a definition without
 * them builds on a push and then deploys nowhere.
 */
export async function applyGeneratedDefinition(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  definition: unknown,
  opts: { autoDeploy: boolean },
): Promise<GeneratedPipeline> {
  if (!app.projectId) {
    throw errors.conflict('no_repository', 'This application has no repository to store a pipeline for')
  }
  const project = await loadProject(app.workspaceId, app.projectId)
  const parsed = pipelineDefSchema.parse(definition)
  validateDag(parsed)
  await db
    .update(projects)
    .set({
      pipelineSource: { type: 'visual', definition: parsed },
      branchRules: [
        { pattern: environment.branchPattern, environment: environment.slot, autoDeploy: opts.autoDeploy },
      ],
    })
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, app.workspaceId)))
  // the generator knows one environment; the app may have several
  await syncEnvironmentBranches(app)
  return parsed as GeneratedPipeline
}

/**
 * The stored image step with the generator's change applied, or null when it
 * cannot be applied without touching something we did not write. `was` is what
 * the generator wrote for the previous settings, `want` what it writes now.
 */
export function rewriteImageStep(run: string, was: string | null, want: string): string | null {
  if (run === want) return run
  if (run === was) return want
  const wasLines = (was ?? '').split('\n')
  const wantLines = want.split('\n')
  // line-for-line only when the generator's change is a substitution
  if (was === null || wasLines.length !== wantLines.length) return null
  const lines = run.split('\n')
  for (let i = 0; i < wasLines.length; i++) {
    if (wasLines[i] === wantLines[i]) continue
    const at = lines.flatMap((line, idx) => (line === wasLines[i] ? [idx] : []))
    if (at.length !== 1) return null
    lines[at[0]!] = wantLines[i]!
  }
  return lines.join('\n')
}

export type ImageStepSync =
  /** the stored step now writes the image the new settings describe */
  | { status: 'updated' }
  /** nothing the image step reads changed */
  | { status: 'unchanged' }
  /** no pipeline is stored yet; the first deploy generates one from these settings */
  | { status: 'deferred' }
  | { status: 'skipped'; reason: 'no_repository' | 'no_image_step' | 'hand_edited' }

/**
 * Carry a changed start command or port into the stored "Prepare container
 * image" step. The pipeline is written once, so without this the setting saves
 * and the next build still bakes the old `CMD` into the image.
 *
 * Only lines we generated are rewritten: each line the generator would change
 * must appear in the stored step exactly as we wrote it. Anything else means
 * somebody edited the Dockerfile on the canvas, and their edit is the answer —
 * the step is left alone and the caller is told so. Line-level rather than
 * whole-step, so a pipeline generated by an older generator (a guard line added
 * since) still follows a new start command.
 */
export async function syncImageStep(before: ApplicationRow, after: ApplicationRow): Promise<ImageStepSync> {
  if (!after.projectId) return { status: 'skipped', reason: 'no_repository' }
  const inputOf = (app: ApplicationRow): TemplateInput => {
    const cfg = (app.config ?? {}) as AppConfig
    return {
      imageRef: '',
      runtime: runtimeOf(cfg),
      config: cfg,
      detected: (app.detected ?? {}) as AppDetected,
      environment: '',
      branches: [],
      rootDir: cfg.rootDir ?? '',
    }
  }
  const was = imageStepRunFor(inputOf(before))
  const want = imageStepRunFor(inputOf(after))
  if (want === null) return { status: 'skipped', reason: 'no_image_step' }
  if (was === want) return { status: 'unchanged' }

  const project = await loadProject(after.workspaceId, after.projectId)
  const source = (project.pipelineSource ?? {}) as { type?: string; definition?: GeneratedPipeline }
  // provisioning generates a non-visual source afresh, from the config just saved
  if (source.type !== 'visual' || !Array.isArray(source.definition?.jobs)) return { status: 'deferred' }

  const rewrite = (run: string) => rewriteImageStep(run, was, want)

  let found = false
  let changed = false
  const jobs = []
  for (const job of source.definition.jobs) {
    const steps = []
    for (const step of job.steps ?? []) {
      if (step.name !== IMAGE_STEP_NAME || typeof step.run !== 'string') {
        steps.push(step)
        continue
      }
      found = true
      const run = rewrite(step.run)
      // all or nothing: half a pipeline following the new command is worse than none
      if (run === null) return { status: 'skipped', reason: 'hand_edited' }
      if (run !== step.run) changed = true
      steps.push({ ...step, run })
    }
    jobs.push({ ...job, steps })
  }
  if (!found) return { status: 'skipped', reason: 'no_image_step' }
  if (!changed) return { status: 'unchanged' }
  await db
    .update(projects)
    .set({ pipelineSource: { ...source, definition: { ...source.definition, jobs } } })
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, after.workspaceId)))
  return { status: 'updated' }
}

// ---- §12 latest changes ----------------------------------------------------------------------

export interface AppChange {
  sha: string
  shortSha: string
  message: string
  author: string
  authorAvatar: string | null
  at: string | null
  /** the provider's page for the commit, '' when it did not say */
  url: string
  /** the run for this commit, when one exists — the per-stage checkmarks */
  run: {
    id: string
    number: number
    status: string
    stages: { name: string; status: string }[]
  } | null
  /** the deployment this commit produced, if it reached one */
  deployed: boolean
}

/**
 * §12 — "Latest changes": the commits on the environment's branch, each with the
 * pipeline stages it went through. Branches, diffs and PRs stay under Advanced;
 * this is the one list a non-DevOps user reads.
 */
export async function latestChanges(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  limit = 10,
  /** a branch somebody picked to deploy — overrides the environment's own */
  branchOverride?: string,
): Promise<{ branch: string | null; items: AppChange[] }> {
  if (!app.projectId) return { branch: null, items: [] }
  const project = await loadProject(app.workspaceId, app.projectId)
  // a glob (`release/*`) names no single branch to list — the default stands in
  const branch =
    branchOverride ||
    (/[*?[\]{}]/.test(environment.branchPattern) || !environment.branchPattern
      ? project.defaultBranch
      : environment.branchPattern)

  const [commits, runs] = await Promise.all([
    driverForProject(project)
      .then((driver) => driver.listCommits(project.repo, branch, limit))
      .catch(() => []),
    db
      .select()
      .from(pipelineRuns)
      .where(eq(pipelineRuns.projectId, project.id))
      .orderBy(desc(pipelineRuns.createdAt))
      .limit(50),
  ])

  const runBySha = new Map<string, (typeof runs)[number]>()
  for (const run of runs) {
    const sha = (run.commit as { sha?: string } | null)?.sha
    if (sha && !runBySha.has(sha)) runBySha.set(sha, run)
  }

  const items = commits.map((commit) => {
    const run = runBySha.get(commit.sha) ?? null
    return {
      sha: commit.sha,
      shortSha: commit.shortSha,
      message: commit.message,
      author: commit.author,
      authorAvatar: commit.authorAvatar ?? null,
      at: (commit as { date?: string }).date ?? null,
      url: commit.url ?? '',
      run: run
        ? {
            id: run.id,
            number: run.number,
            status: run.status,
            stages: ((run.jobs as RunJob[] | null) ?? []).map((job) => ({
              name: job.name ?? job.id ?? 'job',
              status: job.status ?? 'unknown',
            })),
          }
        : null,
      deployed: run?.status === 'ready',
    }
  })
  return { branch, items }
}

/**
 * The files a commit changed — or, with `base`, everything between two commits
 * (merge-base semantics, so "compare with live" shows what a deploy would add).
 * Read through the application's own git connection: the token never leaves the
 * server, and the shas are validated hex before they reach a provider URL.
 */
export async function commitDiff(app: ApplicationRow, sha: string, base?: string): Promise<CommitDiff> {
  if (!app.projectId) throw errors.badRequest('no_repository', 'This application has no repository connected')
  const project = await loadProject(app.workspaceId, app.projectId)
  const driver = await driverForProject(project)
  if (!driver.getCommitDiff) {
    throw errors.badRequest('diff_unsupported', "This repository's git connection cannot read diffs")
  }
  return driver.getCommitDiff(project.repo, sha, base)
}
