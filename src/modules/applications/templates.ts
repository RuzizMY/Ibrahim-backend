import { errors } from '../../lib/errors.js'
import type { AppConfig, AppDetected } from './schemas.js'
import type { AppRuntime } from './recipes.js'

/**
 * PLAN_6 A7 — the four pipeline templates (§11).
 *
 * Each template is a GENERATOR producing the same `{ type: "visual", definition }`
 * shape A2 already writes and the shipped runner already executes. There is no
 * template engine, no new step type and no runner change: a template is a
 * function from the app's reviewed config to a pipeline definition, plus the
 * environment settings that template implies.
 *
 * The approval gate is deliberately NOT a pipeline step. Approval lives on the
 * environment (`requiresApproval`, A4) and is enforced by the deploy gate, so
 * every deploy path is covered — the visual builder renders it as a node on the
 * canvas because that is where a user looks for it, not because it is stored as
 * one.
 */

export const PIPELINE_TEMPLATES = ['simple', 'automatic', 'safe', 'enterprise'] as const
export type PipelineTemplate = (typeof PIPELINE_TEMPLATES)[number]

export interface PipelineStepDef {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
  /** step-scoped environment — how the build learns where its assets will live (R6) */
  env?: Record<string, string>
  /** PLAN_11 §17 — run even after an earlier step in the job failed */
  always?: boolean
  /** PLAN_11 R1 §43 — wall-clock cap for this step alone */
  timeoutSeconds?: number
  /** PLAN_11 R1 §43 — `attempts` is the total number of tries, 1 = no retry */
  retry?: { attempts?: number; backoffSeconds?: number }
  /** PLAN_11 R1 §43 — the step may fail without failing the job (never on a shipping step) */
  continueOnError?: boolean
}

/** PLAN_11 R1 §16 — what the job container may use; clamped by the runner. */
export interface PipelineResourcesDef {
  cpus?: number
  memoryMb?: number
  diskMb?: number
}

/** PLAN_11 §18 — a sidecar the job's steps reach by `id` as a hostname. */
export interface PipelineServiceDef {
  id: string
  image: string
  env?: Record<string, string>
  ports?: number[]
  command?: string[]
  ready?: { logContains?: string; healthcheck?: boolean; timeoutSeconds?: number }
}

export interface GeneratedPipeline {
  triggers: { push: { branches: string[] }; manual: boolean }
  jobs: {
    id: string
    name: string
    runsOn: string
    needs: string[]
    services?: PipelineServiceDef[]
    resources?: PipelineResourcesDef
    steps: PipelineStepDef[]
  }[]
}

/** What a template implies about the environment it deploys into. */
export interface EnvironmentIntent {
  autoDeploy: boolean
  requiresApproval: boolean
}

export interface TemplateResult {
  template: PipelineTemplate
  definition: GeneratedPipeline
  environment: EnvironmentIntent
  /** plain-language description of what changed, shown in the switch preview */
  notes: string[]
}

export interface TemplateInput {
  imageRef: string
  /**
   * PLAN_13 S0 — what the deploy will actually run. `container` (the default,
   * and what every stored application reads as) ends the build job with an
   * image; `script` and `static` end it with an artifact, because there is no
   * registry in the middle when the host runs the process itself.
   */
  runtime?: AppRuntime
  config: AppConfig
  detected: AppDetected
  /** deploy_environment slot the generated `deploy` step targets */
  environment: string
  branches: string[]
  rootDir: string
  /** enterprise promotes through this slot before production */
  stagingEnvironment?: string | null
  /**
   * PLAN_11 §19 — the URL the staging deploy will be reachable at. Present only
   * when the staging environment already has a verified domain; without one the
   * templates emit no smoke-test job rather than a job pointed at a guess.
   */
  stagingUrl?: string | null
  /**
   * PLAN_11 R6 §30 — the base URL this project's published assets are served
   * from. Present only once the app has a CI project (the id is in the URL), and
   * used for two things: exporting `ASSET_PREFIX` to the build, and knowing that
   * a `publish-static` step has somewhere to publish to.
   */
  assetPrefix?: string | null
}

export const TEMPLATE_COPY: Record<PipelineTemplate, { title: string; summary: string; audience: string }> = {
  simple: {
    title: 'Simple',
    summary: 'Build, package and deploy on one job. The shortest path from a push to a running app.',
    audience: 'A first application, or anything where a broken deploy costs nothing but a redeploy.',
  },
  automatic: {
    title: 'Automatic',
    summary: 'Tests run in their own job and must pass before the deploy job starts.',
    audience: 'An application with a test suite, deploying on every push to its branch.',
  },
  safe: {
    title: 'Safe',
    summary: 'Everything Automatic does, and a human approves the release before it reaches users.',
    audience: 'Production people depend on. The deploy waits at the approval, not after it.',
  },
  enterprise: {
    title: 'Enterprise',
    summary: 'Lint, test and a security scan in parallel, a staging deploy, then an approved production release.',
    audience: 'Regulated or multi-team work where the audit trail matters as much as the deploy.',
  },
}

// ---- generated Dockerfile ------------------------------------------------------------

/**
 * A repo with no Dockerfile still has to become an image. The build job installs
 * and builds inside the job container first, so the generated Dockerfile copies a
 * workspace that is already built — which is why node needs no second install and
 * python (whose deps live in the container, not the workspace) does.
 *
 * Written into the workspace by a `run` step, so the shipped `docker-build` step
 * needs no change. Users who outgrow it commit a real Dockerfile: detection finds
 * it, and this generator stops being used.
 */
/**
 * A Node major out of whatever a repository wrote down. `engines.node` is a
 * semver RANGE (`>=18`, `^20.1`, `18.x`, `20 || 22`) and `.nvmrc` can be an alias
 * (`lts/iron`), so the text is not a version and must never be pasted into an
 * image tag — `node:>=18-slim` is not a reference docker can parse.
 *
 * An open lower bound (`>=18`, `>18`) is satisfied by the current default, so it
 * takes that rather than pinning a build to the oldest release the author still
 * tolerated. Anything with no number in it reads as the default.
 */
const DEFAULT_NODE_MAJOR = 20
export function nodeMajor(version?: string | null): string {
  const text = (version ?? '').trim()
  const match = /(\d+)/.exec(text)
  if (!match) return String(DEFAULT_NODE_MAJOR)
  const n = Number(match[1])
  const lowerBound = /^>=?\s*v?\d/.exec(text)
  if (lowerBound && !text.includes('<') && !text.includes('||')) {
    const floor = text.startsWith('>=') ? n : n + 1
    return String(Math.max(floor, DEFAULT_NODE_MAJOR))
  }
  return String(n)
}

/**
 * Repair a generated Dockerfile heredoc whose base image carries a range instead
 * of a version. Only the `FROM node:<tag>-slim` line this file writes is touched,
 * and only when its tag is not already a plain major.
 */
export function repairNodeBaseImage(run: string): string {
  if (!run.includes('IBRAHIM_EOF')) return run
  return run.replace(/^FROM node:(.+)-slim$/m, (line, tag: string) =>
    /^\d+$/.test(tag) ? line : `FROM node:${nodeMajor(tag)}-slim`,
  )
}

export function generateDockerfile(
  language: string | null,
  cfg: AppConfig,
  nodeVersion?: string | null,
  rootDir = '',
): string {
  const port = cfg.port ?? 3000
  const start = cfg.startCommand?.trim() || 'npm start'
  // The build context is the whole checkout, so an application in a subfolder
  // copies everything and then steps into its own folder. Copying the folder
  // alone would drop what a workspace package links to: pnpm's node_modules are
  // symlinks into the repository root.
  const sub = rootDir.replace(/^\/+|\/+$/g, '')
  const copy = sub ? ['COPY . .', `WORKDIR /app/${sub}`] : ['COPY . .']
  switch (language) {
    case 'python':
      return [
        'FROM python:3.12-slim',
        'WORKDIR /app',
        ...copy,
        'RUN pip install --no-cache-dir -r requirements.txt || true',
        `EXPOSE ${port}`,
        `CMD ${start}`,
      ].join('\n')
    case 'go':
      return ['FROM debian:bookworm-slim', 'WORKDIR /app', ...copy, `EXPOSE ${port}`, `CMD ${start}`].join('\n')
    case 'java':
      return ['FROM eclipse-temurin:21-jre', 'WORKDIR /app', ...copy, `EXPOSE ${port}`, `CMD ${start}`].join('\n')
    case 'static':
      return ['FROM nginx:alpine', `COPY ${sub || '.'} /usr/share/nginx/html`, 'EXPOSE 80'].join('\n')
    default: {
      const major = nodeMajor(nodeVersion)
      return [`FROM node:${major}-slim`, 'WORKDIR /app', ...copy, `EXPOSE ${port}`, `CMD ${start}`].join('\n')
    }
  }
}

/** `runsOn` for the build job — only affects shell steps, never the produced image. */
export function runnerImageFor(language: string | null, nodeVersion?: string | null): string {
  if (language === 'python') return 'python-3.12'
  if (language === 'node' || language === null) {
    const major = nodeMajor(nodeVersion)
    return ['18', '20', '22'].includes(major) ? `node-${major}` : 'node-20'
  }
  return 'ubuntu-latest'
}

// ---- shared step fragments -------------------------------------------------------------

const cdPrefix = (rootDir: string): string => (rootDir ? `cd ${rootDir} && ` : '')

const trimSlashes = (path: string): string => path.replace(/^\/+|\/+$/g, '')

/**
 * The repository's own Dockerfile, when one is in use. The reviewed config wins
 * over detection, and an empty string there is the reader saying "not that one".
 */
const dockerfileFor = (input: TemplateInput): string | null => {
  const chosen = input.config.dockerfilePath
  if (chosen === '') return null
  return chosen || input.detected.dockerfilePath || null
}

const hasDockerfile = (input: TemplateInput): boolean => dockerfileFor(input) !== null

/** `with` for `docker-build`: the Dockerfile is named relative to its context. */
function dockerBuildWith(input: TemplateInput): Record<string, string> {
  const file = dockerfileFor(input)
  if (!file) return {}
  const path = trimSlashes(file)
  const stored = input.config.dockerContext ?? (input.detected as { dockerContext?: string }).dockerContext ?? ''
  const context = trimSlashes(stored)
  // a context the Dockerfile is not inside cannot name it — build from the root
  if (!context || !path.startsWith(`${context}/`)) return { dockerfile: path }
  return { context, dockerfile: path.slice(context.length + 1) }
}

/**
 * PLAN_11 R6 §30 — which stacks leave a directory of content-hashed assets that
 * outlives the deployment which built them, and where it is.
 *
 * Only frameworks whose asset filenames are content-addressed belong here: the
 * store keeps one copy per path per bundle, and a stack that rewrites
 * `main.js` every build would make the fallback serve the WRONG file rather than
 * a missing one.
 */
const STATIC_ASSET_DIRS: Record<string, { path: string; urlPath: string }> = {
  nextjs: { path: '.next/static', urlPath: '_next/static' },
  nuxt: { path: '.output/public/_nuxt', urlPath: '_nuxt' },
}

const staticAssetsFor = (input: TemplateInput): { path: string; urlPath: string } | null => {
  const framework = input.detected.framework ?? ''
  const dirs = STATIC_ASSET_DIRS[framework]
  // a committed Dockerfile owns the build, so the job workspace never holds the
  // built assets — there would be nothing to copy
  if (!dirs || hasDockerfile(input) || !input.config.buildCommand || !input.assetPrefix) return null
  const root = input.rootDir ? `${input.rootDir.replace(/\/+$/, '')}/` : ''
  return { path: `${root}${dirs.path}`, urlPath: dirs.urlPath }
}

/**
 * What a non-container build publishes.
 *
 * `script` ships the whole checkout — the process runs from it, and guessing a
 * subset would drop the one file somebody's start command needs. `static` ships
 * only what the build wrote, because copying a repo into a web root would serve
 * the source.
 */
const STATIC_OUTPUT_DIRS: Record<string, string> = {
  nextjs: 'out',
  nuxt: '.output/public',
  vite: 'dist',
  react: 'build',
  astro: 'dist',
  svelte: 'build',
  angular: 'dist',
}

function artifactPathFor(input: TemplateInput): string {
  const root = input.rootDir ? `/workspace/${input.rootDir.replace(/^\/+|\/+$/g, '')}` : '/workspace'
  if ((input.runtime ?? 'container') !== 'static') return root
  const dir =
    input.config.outputDir?.trim() || STATIC_OUTPUT_DIRS[input.detected.framework ?? ''] || 'dist'
  return `${root}/${dir.replace(/^\/+|\/+$/g, '')}`
}

/** checkout → (install → build) → write a Dockerfile when the repo has none. */
function buildSteps(input: TemplateInput, opts: { withTests: boolean; scanImage?: boolean }): PipelineStepDef[] {
  const { config: cfg, detected } = input
  const cd = cdPrefix(input.rootDir)
  const usesImage = (input.runtime ?? 'container') === 'container' || (input.runtime ?? 'container') === 'managed'
  const steps: PipelineStepDef[] = [{ uses: 'checkout', name: 'Get the code' }]

  // a committed Dockerfile owns the build — install/test/build inside the job
  // container would just be a slower duplicate of what it already does
  const assets = staticAssetsFor(input)
  // a committed Dockerfile only owns the build when an image is what we are
  // making: a `script` runtime still needs install/build to run in the job,
  // because the FILES are what ships
  if (!hasDockerfile(input) || !usesImage) {
    if (cfg.installCommand) steps.push({ name: 'Install dependencies', run: `${cd}${cfg.installCommand}` })
    if (opts.withTests && detected.testCommand) steps.push({ name: 'Run tests', run: `${cd}${detected.testCommand}` })
    if (cfg.buildCommand) {
      steps.push({
        name: 'Build',
        run: `${cd}${cfg.buildCommand}`,
        // PLAN_11 R6 §30 — where the assets this build produces will be served
        // from. It has to be here, at BUILD time, because that is when the
        // framework bakes asset URLs into the pages; a repo whose config never
        // reads it is simply unaffected.
        ...(assets ? { env: { ASSET_PREFIX: input.assetPrefix!, NEXT_PUBLIC_ASSET_PREFIX: input.assetPrefix! } } : {}),
      })
    }
    // published BEFORE the image is built, so the bundle exists no later than the
    // deployment that starts referencing it
    if (assets) {
      steps.push({
        uses: 'publish-static',
        name: 'Keep this release’s files',
        with: { path: assets.path, urlPath: assets.urlPath },
      })
    }
    if (usesImage) {
      steps.push({
        name: 'Prepare container image',
        // written at the checkout root whatever the root directory: that is
        // where `docker-build` reads it, and the context it builds from
        run: `cat > Dockerfile <<'IBRAHIM_EOF'\n${generateDockerfile(
          detected.language ?? null,
          cfg,
          cfg.nodeVersion ?? detected.nodeVersion,
          input.rootDir,
        )}\nIBRAHIM_EOF`,
      })
    }
  }

  // PLAN_13 S0 — a host-run process or a folder of files needs no registry in
  // the middle. The build ends by publishing what it made, which the deploy
  // script downloads from `$IBRAHIM_ARTIFACT_URL` — an env the deploy runner has
  // exported since PLAN_11 R2 §21 and nothing generated a pipeline to fill.
  if (!usesImage) {
    if (opts.scanImage) {
      steps.push({
        uses: 'scan',
        name: 'Scan the code',
        with: { kind: 'filesystem', severity: 'medium', failOn: 'critical' },
      })
    }
    steps.push({
      uses: 'upload-artifact',
      name: 'Publish the release',
      with: { name: 'release', path: artifactPathFor(input) },
    })
    return steps
  }

  steps.push({
    uses: 'docker-build',
    name: 'Package',
    with: {
      tags: input.imageRef,
      ...dockerBuildWith(input),
    },
  })
  // PLAN_11 R2 §12 — scan the image BEFORE it is published. A scan after the
  // push would find the same vulnerabilities on something the world can already
  // pull, which is a report and not a gate.
  if (opts.scanImage) {
    steps.push({
      uses: 'scan',
      name: 'Scan the image',
      with: { kind: 'container', severity: 'medium', failOn: 'critical' },
    })
  }
  steps.push({ uses: 'docker-push', name: 'Publish', with: { tags: input.imageRef } })
  return steps
}

function testJobSteps(input: TemplateInput): PipelineStepDef[] {
  const cd = cdPrefix(input.rootDir)
  const steps: PipelineStepDef[] = [{ uses: 'checkout', name: 'Get the code' }]
  if (input.config.installCommand) steps.push({ name: 'Install dependencies', run: `${cd}${input.config.installCommand}` })
  steps.push({
    name: 'Run tests',
    // an app with no test command still gets a job that passes honestly rather
    // than a green check over nothing that ran
    run: input.detected.testCommand ? `${cd}${input.detected.testCommand}` : 'echo "no test command configured"',
  })
  // PLAN_11 §17 — turn whatever the suite wrote into counts. `always` so a red
  // suite still explains itself; `allowMissing` because plenty of test runners
  // produce no JUnit XML and a missing report must not invent a second failure.
  if (input.detected.testCommand) {
    steps.push({
      uses: 'test-report',
      name: 'Test results',
      always: true,
      with: { path: reportPathFor(input), allowMissing: true },
    })
  }
  return steps
}

/**
 * Where this stack leaves its JUnit XML. A comma-separated list: guessing one
 * path per language is how you end up with "no reports found" on a monorepo,
 * and reading four directories that do not exist costs nothing.
 */
function reportPathFor(input: TemplateInput): string {
  const root = input.rootDir ? `${input.rootDir.replace(/\/+$/, '')}/` : ''
  const language = (input.detected.language ?? '').toLowerCase()
  const candidates =
    language === 'java'
      ? ['target/surefire-reports/*.xml', 'target/failsafe-reports/*.xml', 'build/test-results/**/*.xml']
      : language === 'python'
        ? ['junit.xml', 'test-results/**/*.xml', 'reports/junit/*.xml']
        : ['junit.xml', 'test-results/**/*.xml', 'reports/junit/*.xml', 'target/surefire-reports/*.xml']
  return candidates.map((c) => `${root}${c}`).join(',')
}

/** PLAN_11 §19 — probe the environment that was just deployed. */
function smokeTestSteps(baseUrl: string, label: string): PipelineStepDef[] {
  return [
    {
      uses: 'http-test',
      name: `Smoke test ${label}`,
      with: {
        baseUrl,
        waitFor: { path: '/health', timeoutSeconds: 180, intervalSeconds: 5 },
        requests: [{ name: 'Home page responds', method: 'GET', path: '/', expectStatus: [200, 301, 302] }],
        retries: 2,
        retryDelaySeconds: 5,
      },
    },
  ]
}

const deployStep = (environment: string): PipelineStepDef => ({
  uses: 'deploy',
  name: `Deploy to ${environment}`,
  with: { environment },
})

// ---- the four templates ------------------------------------------------------------------

/** checkout → install → test → build → package → publish → deploy, one job. */
export function buildSimplePipeline(input: TemplateInput): GeneratedPipeline {
  const steps = [...buildSteps(input, { withTests: true }), deployStep(input.environment)]
  return {
    triggers: { push: { branches: input.branches }, manual: true },
    jobs: [
      {
        id: 'build',
        name: 'Build and deploy',
        runsOn: runnerImageFor(input.detected.language ?? null, input.config.nodeVersion ?? input.detected.nodeVersion),
        needs: [],
        steps,
      },
    ],
  }
}

/** Tests get their own job so a failure is a failed TEST, not a failed build. */
function buildAutomaticPipeline(input: TemplateInput): GeneratedPipeline {
  const runsOn = runnerImageFor(
    input.detected.language ?? null,
    input.config.nodeVersion ?? input.detected.nodeVersion,
  )
  return {
    triggers: { push: { branches: input.branches }, manual: true },
    jobs: [
      { id: 'test', name: 'Test', runsOn, needs: [], steps: testJobSteps(input) },
      {
        id: 'build',
        name: 'Build and deploy',
        runsOn,
        needs: ['test'],
        steps: [...buildSteps(input, { withTests: false }), deployStep(input.environment)],
      },
    ],
  }
}

/**
 * Safe = Automatic + the approval gate. The pipeline shape is the same; what
 * changes is the ENVIRONMENT, which the deploy gate reads. A build still runs and
 * still pushes the image — it is the release that waits, so approving is one
 * click and not a fifteen-minute rebuild.
 */
function buildSafePipeline(input: TemplateInput): GeneratedPipeline {
  return buildAutomaticPipeline(input)
}

/** Parallel quality jobs, a staging release, then the approved production one. */
function buildEnterprisePipeline(input: TemplateInput): GeneratedPipeline {
  const runsOn = runnerImageFor(
    input.detected.language ?? null,
    input.config.nodeVersion ?? input.detected.nodeVersion,
  )
  const cd = cdPrefix(input.rootDir)
  const staging = input.stagingEnvironment

  const jobs: GeneratedPipeline['jobs'] = [
    { id: 'test', name: 'Test', runsOn, needs: [], steps: testJobSteps(input) },
    {
      id: 'lint',
      name: 'Lint',
      runsOn,
      needs: [],
      steps: [
        { uses: 'checkout', name: 'Get the code' },
        ...(input.config.installCommand
          ? [{ name: 'Install dependencies', run: `${cd}${input.config.installCommand}` }]
          : []),
        { name: 'Lint', run: `${cd}npm run lint --if-present || echo "no lint script"` },
      ],
    },
    {
      id: 'audit',
      name: 'Security scan',
      runsOn,
      needs: [],
      // PLAN_11 R2 §12 — a real gate. The `npm audit … || true` this replaced
      // reported findings into a log nobody read and failed nothing, which is
      // the failure mode a security step must not have.
      steps: [
        { uses: 'checkout', name: 'Get the code' },
        { uses: 'scan', name: 'Scan dependencies', with: { kind: 'dependencies', severity: 'medium', failOn: 'critical' } },
        { uses: 'scan', name: 'Scan for secrets', with: { kind: 'secrets', severity: 'medium', failOn: 'critical' } },
      ],
    },
    {
      id: 'build',
      name: 'Build image',
      runsOn,
      needs: ['test', 'lint', 'audit'],
      steps: buildSteps(input, { withTests: false, scanImage: true }),
    },
  ]

  const usesStaging = Boolean(staging && staging !== input.environment)
  if (usesStaging) {
    jobs.push({
      id: 'release-staging',
      name: `Release to ${staging}`,
      runsOn,
      needs: ['build'],
      // PLAN_11 §19: the staging deploy and the tests against it belong to the
      // same job, so production's `needs` is "staging deployed AND verified"
      // rather than "staging deployed, and something else was also happening"
      steps: [deployStep(staging!), ...(input.stagingUrl ? smokeTestSteps(input.stagingUrl, staging!) : [])],
    })
  }
  jobs.push({
    id: 'release',
    name: `Release to ${input.environment}`,
    runsOn,
    needs: [usesStaging ? 'release-staging' : 'build'],
    steps: [deployStep(input.environment)],
  })

  return { triggers: { push: { branches: input.branches }, manual: true }, jobs }
}

const ENVIRONMENT_INTENT: Record<PipelineTemplate, EnvironmentIntent> = {
  simple: { autoDeploy: true, requiresApproval: false },
  automatic: { autoDeploy: true, requiresApproval: false },
  safe: { autoDeploy: true, requiresApproval: true },
  enterprise: { autoDeploy: true, requiresApproval: true },
}

const NOTES: Record<PipelineTemplate, string[]> = {
  simple: ['One job builds, packages and deploys.', 'Tests run inline when the repository has a test script.'],
  automatic: [
    'Tests move into their own job and must pass before anything is built.',
    'A failed test now reads as a failed test, not a failed build.',
    'Test results are collected and counted, whether the suite passed or failed.',
  ],
  safe: [
    'Tests run in their own job, as in Automatic.',
    'The image is built and published before the wait, so approving is one click.',
    'Deploys to this environment wait for a human approval.',
  ],
  enterprise: [
    'Lint, tests and a security scan run in parallel.',
    'Dependencies and the built image are scanned; a critical finding stops the release.',
    'The release goes to staging first, then to production.',
    'Staging is smoke-tested before production is offered, when it has a domain.',
    'Deploys to this environment wait for a human approval.',
  ],
}

export function generatePipeline(template: PipelineTemplate, input: TemplateInput): TemplateResult {
  switch (template) {
    case 'simple':
      return {
        template,
        definition: buildSimplePipeline(input),
        environment: ENVIRONMENT_INTENT.simple,
        notes: NOTES.simple,
      }
    case 'automatic':
      return {
        template,
        definition: buildAutomaticPipeline(input),
        environment: ENVIRONMENT_INTENT.automatic,
        notes: NOTES.automatic,
      }
    case 'safe':
      return {
        template,
        definition: buildSafePipeline(input),
        environment: ENVIRONMENT_INTENT.safe,
        notes: NOTES.safe,
      }
    case 'enterprise':
      return {
        template,
        definition: buildEnterprisePipeline(input),
        environment: ENVIRONMENT_INTENT.enterprise,
        notes: NOTES.enterprise,
      }
    default:
      throw errors.badRequest('unknown_template', `Unknown pipeline template "${String(template)}"`)
  }
}

// ---- diffing (the §11 switch preview) -----------------------------------------------------

export interface PipelineDiff {
  addedJobs: string[]
  removedJobs: string[]
  changedJobs: string[]
  addedSteps: { job: string; step: string }[]
  removedSteps: { job: string; step: string }[]
}

const stepLabel = (step: PipelineStepDef): string => step.name ?? step.uses ?? step.run?.slice(0, 40) ?? 'step'

/**
 * What switching a template actually does to the pipeline. Shown before it is
 * applied: regenerating silently would throw away a definition the user edited
 * by hand on the canvas.
 */
export function diffPipelines(before: GeneratedPipeline | null, after: GeneratedPipeline): PipelineDiff {
  const beforeJobs = new Map((before?.jobs ?? []).map((j) => [j.id, j]))
  const afterJobs = new Map(after.jobs.map((j) => [j.id, j]))

  const diff: PipelineDiff = { addedJobs: [], removedJobs: [], changedJobs: [], addedSteps: [], removedSteps: [] }

  for (const [id, job] of afterJobs) {
    const previous = beforeJobs.get(id)
    if (!previous) {
      diff.addedJobs.push(job.name || id)
      for (const step of job.steps) diff.addedSteps.push({ job: job.name || id, step: stepLabel(step) })
      continue
    }
    const before_ = new Set(previous.steps.map(stepLabel))
    const after_ = new Set(job.steps.map(stepLabel))
    for (const label of after_) if (!before_.has(label)) diff.addedSteps.push({ job: job.name || id, step: label })
    for (const label of before_) if (!after_.has(label)) diff.removedSteps.push({ job: job.name || id, step: label })
    if (JSON.stringify(previous) !== JSON.stringify(job)) diff.changedJobs.push(job.name || id)
  }
  for (const [id, job] of beforeJobs) {
    if (!afterJobs.has(id)) diff.removedJobs.push(job.name || id)
  }
  return diff
}
