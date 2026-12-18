import { createHash } from 'node:crypto'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { syncEnvironmentBranches } from './branch-sync.js'
import { db } from '../../db/index.js'
import { appEnvironments } from '../../db/schema/applications.js'
import { deployments } from '../../db/schema/deployments.js'
import { pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { expandLibraryRefs } from '../pipelines/library.js'
import { pipelineDefSchema, validateDag, type PipelineDef } from '../pipelines/schemas.js'
import { definitionHash, readPipelineSource, shownSource, type SourceIssue } from './pipeline-source.js'
import type { CommitDiff } from '../pipelines/providers.js'
import { driverForProject, loadProject } from '../pipelines/service.js'
import { staticAssetBaseUrl } from '../pipelines/staticassets.js'
import { listDomains } from './domains.js'
import { imageBaseForWorkspace, registryConfiguredFor } from './registry.js'
import { runtimeOf } from './recipes.js'
import type { AppConfig, AppDetected } from './schemas.js'
import type { ApplicationRow, AppEnvironmentRow } from './service.js'
import {
  BUILD_STEP_NAME,
  buildStepRunFor,
  diffPipelines,
  generatePipeline,
  IMAGE_STEP_NAME,
  imageStepInput,
  imageStepRunFor,
  rewriteImageStep,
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
  /** docs/CI_GAPS.md B1 — a `test-split` step's impact order on the last run (changedFiles null = not known) */
  impact: { changedFiles: number | null; impacted: number; files: number } | null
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
  /**
   * docs/CI_GAPS.md G5/G6 — a job written once and run as several copies (matrix
   * cells, parallel nodes): each copy's last-run status. The card's own `status`
   * and steps are the worst copy's, so a red cell is never hidden by a green one.
   */
  copies?: { id: string; name: string; status: string | null }[]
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
  impact?: { changedFiles: number | null; impacted: number; files: number }
  scan?: { kind: string; critical: number; high: number; medium: number; low: number; unknown: number }
}

interface RunJob {
  id?: string
  name?: string
  status?: string
  /** G5/G6 — set on a matrix cell or parallel node: the job id as written */
  group?: { of?: string }
  steps?: RunStep[]
}

/** Worst first: what a card made of several copies shows. */
const COPY_STATUS_RANK = ['error', 'canceled', 'running', 'queued', 'skipped', 'success']
const worstCopy = (copies: RunJob[]): RunJob | null =>
  [...copies].sort((a, b) => {
    const rank = (s?: string) => {
      const i = COPY_STATUS_RANK.indexOf(s ?? '')
      return i === -1 ? COPY_STATUS_RANK.length : i
    }
    return rank(a.status) - rank(b.status)
  })[0] ?? null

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
    const copies = runJobs.filter((r) => r.group?.of === job.id)
    const executed = copies.length > 0 ? worstCopy(copies) : (byId.get(job.id) ?? byId.get(job.name) ?? null)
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
      ...(copies.length > 0
        ? { copies: copies.map((c) => ({ id: c.id ?? '', name: c.name ?? c.id ?? '', status: c.status ?? null })) }
        : {}),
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
          impact: ran?.impact ? { changedFiles: ran.impact.changedFiles, impacted: ran.impact.impacted, files: ran.impact.files } : null,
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
  // G8 — every `ws/…@N` must exist, and what it expands into must be a valid pipeline
  await expandLibraryRefs(app.workspaceId, parsed)
  // keep the YAML tier's text and take-over record: the text is only shown
  // while it still matches (see `shownSource`), and the record is what lets a
  // taken-over pipeline go back to its repository file
  await db
    .update(projects)
    .set({ pipelineSource: { ...(source as Record<string, unknown>), type: 'visual', definition: parsed } })
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, app.workspaceId)))
  return parsed as GeneratedPipeline
}

// ---- YAML tier (pipeline-source.ts) ------------------------------------------------------------

interface StoredSource {
  type?: string
  path?: string
  definition?: unknown
  /** the YAML the user last saved, comments and all */
  source?: string
  /** set when a repository file was taken over — the way back */
  adoptedFrom?: { path: string; branch: string; at: string }
}

const DEFAULT_YAML_PATH = '.ibrahim/pipeline.yml'

export interface PipelineSourceView {
  /** false for a repository file (read it here, edit it there) and for an app with no repository */
  editable: boolean
  source: string | null
  /** `yours` = the text last saved here · `generated` = rendered from the definition · `repository` = the file */
  origin: 'yours' | 'generated' | 'repository' | null
  /** the user's own text exists but the definition was changed elsewhere since */
  setAside: boolean
  /** version token a save must send back — moves on every definition change, canvas included */
  hash: string
  /** a repository-file pipeline: where it lives, and why it could not be read */
  repository: { path: string; branch: string; error: string | null } | null
  adoptedFrom: { path: string; branch: string; at: string } | null
  /** GitHub Actions spellings in the text shown, and what they are read as */
  spellings: SourceIssue[]
}

/** The text's GH spellings; a file that does not parse has none to report (its errors are elsewhere). */
function spellingsOf(text: string | null): SourceIssue[] {
  if (!text) return []
  try {
    return readPipelineSource(text).spellings
  } catch {
    return []
  }
}

async function readRepositoryFile(project: ProjectRow, path: string): Promise<{ text: string | null; error: string | null }> {
  try {
    const driver = await driverForProject(project)
    const text = await driver.fetchFile(project.repo, project.defaultBranch, path)
    return text === null
      ? { text: null, error: `${path} was not found on ${project.defaultBranch}` }
      : { text, error: null }
  } catch (err) {
    return { text: null, error: `Could not read ${path} from ${project.repo}: ${(err as Error).message}` }
  }
}

export async function pipelineSourceView(app: ApplicationRow): Promise<PipelineSourceView> {
  if (!app.projectId) {
    return { editable: false, source: null, origin: null, setAside: false, hash: definitionHash(null), repository: null, adoptedFrom: null, spellings: [] }
  }
  const project = await loadProject(app.workspaceId, app.projectId)
  const stored = (project.pipelineSource ?? {}) as StoredSource
  if (stored.type === 'visual') {
    const shown = shownSource(stored)
    return {
      editable: true,
      ...shown,
      hash: definitionHash(stored.definition),
      repository: null,
      adoptedFrom: stored.adoptedFrom ?? null,
      spellings: shown.origin === 'yours' ? spellingsOf(shown.source) : [],
    }
  }
  const path = stored.path ?? DEFAULT_YAML_PATH
  const file = await readRepositoryFile(project, path)
  return {
    editable: false,
    source: file.text,
    origin: file.text === null ? null : 'repository',
    setAside: false,
    hash: definitionHash(null),
    repository: { path, branch: project.defaultBranch, error: file.error },
    adoptedFrom: null,
    spellings: spellingsOf(file.text),
  }
}

/**
 * Save (or, with `dryRun`, only check) the YAML editor's text. The same
 * refusals as the canvas apply — a repository file is never overwritten from
 * here — plus a version check, because the canvas and the YAML pane edit one
 * definition and a stale pane must not undo a canvas save it never saw.
 */
export async function savePipelineSource(
  app: ApplicationRow,
  body: { source: string; hash?: string; dryRun: boolean },
): Promise<{ definition: PipelineDef; warnings: SourceIssue[]; spellings: SourceIssue[]; saved: boolean; hash: string }> {
  if (!app.projectId) {
    throw errors.conflict('no_repository', 'This application has no repository to store a pipeline for')
  }
  const project = await loadProject(app.workspaceId, app.projectId)
  const stored = (project.pipelineSource ?? {}) as StoredSource
  if (stored.type !== 'visual') {
    throw errors.conflict(
      'yaml_pipeline',
      `This pipeline is defined in ${stored.path ?? DEFAULT_YAML_PATH}. Edit the file in the repository, or use "Manage in Ibrahim" to edit it here.`,
    )
  }
  const { definition, warnings, spellings } = readPipelineSource(body.source)
  await expandLibraryRefs(app.workspaceId, definition)
  const current = definitionHash(stored.definition)
  if (body.dryRun) return { definition, warnings, spellings, saved: false, hash: current }
  if (body.hash !== current) {
    throw errors.conflict('pipeline_changed', 'The pipeline was changed since this YAML was loaded — reload it before saving')
  }
  await db
    .update(projects)
    .set({ pipelineSource: { ...stored, type: 'visual', definition, source: body.source } })
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, app.workspaceId)))
  return { definition, warnings, spellings, saved: true, hash: definitionHash(definition) }
}

export interface TakeOver {
  path: string
  branch: string
  source: string
  /** of the file text read — `apply` may name it so a file pushed after the preview is not taken silently */
  sourceHash: string
  definition: PipelineDef
  warnings: SourceIssue[]
  /** GitHub Actions spellings understood in the file — most taken-over files are workflows */
  spellings: SourceIssue[]
  applied: boolean
}

/**
 * "Manage in Ibrahim": copy a repository pipeline file into the stored
 * definition, comments included, so both editors can change it. Previews by
 * default, like a template switch. From then on the runner reads the stored
 * copy for EVERY branch — the file in the repository is no longer read, which
 * is the one thing the preview has to say out loud.
 */
export async function takeOverRepositoryPipeline(
  app: ApplicationRow,
  opts: { apply: boolean; expectedSourceHash?: string },
): Promise<TakeOver> {
  if (!app.projectId) {
    throw errors.conflict('no_repository', 'This application has no repository to store a pipeline for')
  }
  const project = await loadProject(app.workspaceId, app.projectId)
  const stored = (project.pipelineSource ?? {}) as StoredSource
  if (stored.type === 'visual') {
    throw errors.conflict('already_managed', 'This pipeline is already managed in Ibrahim')
  }
  const path = stored.path ?? DEFAULT_YAML_PATH
  const file = await readRepositoryFile(project, path)
  if (file.text === null) throw errors.badRequest('pipeline_file_missing', file.error ?? `${path} not found`)
  const { definition, warnings, spellings } = readPipelineSource(file.text)
  const sourceHash = createHash('sha256').update(file.text).digest('hex').slice(0, 16)
  const result = { path, branch: project.defaultBranch, source: file.text, sourceHash, definition, warnings, spellings, applied: false }
  if (!opts.apply) return result
  if (opts.expectedSourceHash && opts.expectedSourceHash !== sourceHash) {
    throw errors.conflict('pipeline_file_changed', `${path} changed on ${project.defaultBranch} since the preview — review it again`)
  }
  await db
    .update(projects)
    .set({
      pipelineSource: {
        type: 'visual',
        definition,
        source: file.text,
        adoptedFrom: { path, branch: project.defaultBranch, at: new Date().toISOString() },
      },
    })
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, app.workspaceId)))
  return { ...result, applied: true }
}

/**
 * Undo a take-over: the runner reads the repository file again. Whatever was
 * edited here since is dropped — the caller confirms that — and only a pipeline
 * that came FROM a file can go back to one; pointing a template-made pipeline at
 * a file nobody wrote would make every build fail on `pipeline_file_missing`.
 */
export async function returnToRepositoryPipeline(app: ApplicationRow): Promise<{ path: string }> {
  if (!app.projectId) {
    throw errors.conflict('no_repository', 'This application has no repository to store a pipeline for')
  }
  const project = await loadProject(app.workspaceId, app.projectId)
  const stored = (project.pipelineSource ?? {}) as StoredSource
  if (stored.type !== 'visual' || !stored.adoptedFrom) {
    throw errors.conflict('not_adopted', 'This pipeline did not come from a repository file, so there is no file to return to')
  }
  await db
    .update(projects)
    // `chosen`: provisioning replaces the never-used `yaml` default on Deploy — this one is deliberate
    .set({ pipelineSource: { type: 'yaml', path: stored.adoptedFrom.path, chosen: true } })
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, app.workspaceId)))
  return { path: stored.adoptedFrom.path }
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
    return imageStepInput(cfg, (app.detected ?? {}) as AppDetected, runtimeOf(cfg))
  }
  const want = imageStepRunFor(inputOf(after))
  if (want === null) return { status: 'skipped', reason: 'no_image_step' }
  // what we may have written for the previous settings: today's generator, and
  // the one before `reachableViteStart` — a stored step can be either
  const was = [...new Set([imageStepRunFor(inputOf(before)), imageStepRunFor(inputOf(before), { viteReachable: false })])]
  if (was.length === 1 && was[0] === want) return { status: 'unchanged' }

  const project = await loadProject(after.workspaceId, after.projectId)
  const source = (project.pipelineSource ?? {}) as { type?: string; definition?: GeneratedPipeline }
  // provisioning generates a non-visual source afresh, from the config just saved
  if (source.type !== 'visual' || !Array.isArray(source.definition?.jobs)) return { status: 'deferred' }

  // a candidate equal to `want` "applies" by changing nothing, so one that moves
  // the step wins over one that merely accepts it
  const rewrite = (run: string): string | null => {
    let accepted: string | null = null
    for (const candidate of was) {
      const next = rewriteImageStep(run, candidate, want)
      if (next !== null && next !== run) return next
      accepted ??= next
    }
    return accepted
  }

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

export type BuildStepSync =
  /** the stored "Build" step now runs the new command */
  | { status: 'updated' }
  /** the build command did not change */
  | { status: 'unchanged' }
  /** no pipeline is stored yet; the first deploy generates one from these settings */
  | { status: 'deferred' }
  | {
      status: 'skipped'
      /**
       * no_repository — nothing is built from a repo
       * no_build_step — the app's own Dockerfile builds it, or the stored pipeline has no "Build" step
       * hand_edited — the stored "Build" step is not the one we wrote
       * shape_change — adding or removing a build command adds or removes steps (and, for
       *   Next.js, the standalone + image steps follow it); that is a regeneration, not an edit
       */
      reason: 'no_repository' | 'no_build_step' | 'hand_edited' | 'shape_change'
    }

/**
 * Carry a changed build command into the stored "Build" step — `syncImageStep`'s
 * rule applied to the build: the pipeline is written once, so without this the
 * setting saves and the next build still runs the old command.
 *
 * Only a step we wrote is rewritten: its `run` must equal what the generator wrote
 * for the previous settings (or already equal the new one). Anything else is
 * somebody's edit on the canvas and is left alone, all or nothing across jobs.
 * Changing from or to NO build command is refused as `shape_change`, because it
 * adds or removes steps around the image rather than editing one.
 */
export async function syncBuildStep(before: ApplicationRow, after: ApplicationRow): Promise<BuildStepSync> {
  const inputOf = (app: ApplicationRow): TemplateInput => {
    const cfg = (app.config ?? {}) as AppConfig
    return imageStepInput(cfg, (app.detected ?? {}) as AppDetected, runtimeOf(cfg))
  }
  const was = buildStepRunFor(inputOf(before))
  const want = buildStepRunFor(inputOf(after))
  if (was === want) return { status: 'unchanged' }
  if (!after.projectId) return { status: 'skipped', reason: 'no_repository' }
  const hadCmd = Boolean(((before.config ?? {}) as AppConfig).buildCommand?.trim())
  const hasCmd = Boolean(((after.config ?? {}) as AppConfig).buildCommand?.trim())
  if (was === null && want === null) return { status: 'skipped', reason: 'no_build_step' }
  if (hadCmd !== hasCmd) {
    // a Dockerfile-built image never had the step either way
    if ((hadCmd ? was : want) === null) return { status: 'skipped', reason: 'no_build_step' }
    return { status: 'skipped', reason: 'shape_change' }
  }

  const project = await loadProject(after.workspaceId, after.projectId)
  const source = (project.pipelineSource ?? {}) as { type?: string; definition?: GeneratedPipeline }
  // provisioning generates a non-visual source afresh, from the config just saved
  if (source.type !== 'visual' || !Array.isArray(source.definition?.jobs)) return { status: 'deferred' }

  let found = false
  let changed = false
  const jobs = []
  for (const job of source.definition.jobs) {
    const steps = []
    for (const step of job.steps ?? []) {
      if (step.name !== BUILD_STEP_NAME || typeof step.run !== 'string') {
        steps.push(step)
        continue
      }
      found = true
      if (step.run === want) {
        steps.push(step)
        continue
      }
      // all or nothing: half a pipeline following the new command is worse than none
      if (step.run !== was) return { status: 'skipped', reason: 'hand_edited' }
      changed = true
      steps.push({ ...step, run: want! })
    }
    jobs.push({ ...job, steps })
  }
  if (!found) return { status: 'skipped', reason: 'no_build_step' }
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
  /** the commit's newest build finished (`ready`) — NOT that it deployed anywhere */
  deployed: boolean
  /**
   * THIS environment has served the commit: a healthy deployment of it, at any
   * age. "Was live" reads this; `deployed` above cannot say it.
   */
  servedHere: boolean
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

  // which listed commits this environment ever ran healthy — one query, any age
  const shas = commits.map((c) => c.sha).filter(Boolean)
  const served = new Set<string>()
  if (app.serviceId && shas.length > 0) {
    const rows = await db
      .selectDistinct({ sha: deployments.commitSha })
      .from(deployments)
      .where(
        and(
          eq(deployments.workspaceId, app.workspaceId),
          eq(deployments.serviceId, app.serviceId),
          eq(deployments.environment, environment.slot),
          eq(deployments.status, 'healthy'),
          inArray(deployments.commitSha, shas),
        ),
      )
    for (const row of rows) if (row.sha) served.add(row.sha)
  }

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
      servedHere: served.has(commit.sha),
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
