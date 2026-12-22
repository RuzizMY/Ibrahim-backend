import { and, desc, eq, gte } from 'drizzle-orm'
import { stringify as toYaml } from 'yaml'
import { db } from '../../db/index.js'
import { projects, scanRuns } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { expandLibraryRefs } from '../pipelines/library.js'
import { normalizePipelineDef, type PipelineDef, type PipelineJob } from '../pipelines/schemas.js'
import { driverForProject, loadProject } from '../pipelines/service.js'
import { definitionHash, readPipelineSource } from './pipeline-source.js'
import type { AppConfig, AppDetected } from './schemas.js'
import type { ApplicationRow } from './service.js'
import { reportPathFor, testJobSteps } from './templates.js'

/**
 * Release readiness setup — "Set up" on the overview's Tests and Security gate rows.
 *
 * Each check is a PLAN, then an APPLY of the same plan:
 *   - the plan reads the app's stored pipeline (and, for a test command that only
 *     names a package script, the repository's package.json), decides the smallest
 *     edit that makes the next release carry the evidence, and words it as
 *     sentences for a reader who has never seen YAML, plus the YAML for one who has;
 *   - apply recomputes the plan from the stored pipeline, refuses when it moved
 *     since the preview (`pipeline_changed`, the YAML editor's rule), and writes
 *     through the same normalizer + library expansion every save path uses — so
 *     nothing here can store a pipeline the canvas could not.
 *
 * Honesty rules:
 *   - a test tool that cannot write JUnit XML without a repository change gets the
 *     report step with `allowMissing` and the change NAMED — never a command that
 *     would fail the build, never a claim that tests are now reported;
 *   - an app with no tests is told so; nothing is added that would pass over nothing;
 *   - a pipeline that lives in the repository is never rewritten — the plan carries
 *     the steps to paste instead.
 */

export type SafetyCheck = 'tests' | 'scan'
export type ScanLevel = 'warn' | 'high' | 'critical'
export const SCAN_LEVELS: readonly ScanLevel[] = ['warn', 'high', 'critical']

type Step = PipelineJob['steps'][number]

export interface SafetyPlan {
  check: SafetyCheck
  /**
   * ready — a change is proposed · already — the pipeline already does this ·
   * no_tests — nothing to report on · no_repository — nothing builds this app ·
   * repository_file — the pipeline is a file in the repo; `snippet` is what to paste
   */
  status: 'ready' | 'already' | 'no_tests' | 'no_repository' | 'repository_file'
  /** what will happen, in plain words — the whole explanation for a non-technical reader */
  sentences: string[]
  /** caveats a reader should know before pressing Apply */
  notes: string[]
  /** a change only the repository can make (a dev dependency), when one is needed */
  repoChange: { summary: string; command: string | null } | null
  /** the steps added or changed, as YAML — for a technical reader, and to paste into a repo file */
  snippet: string | null
  /** whole-pipeline YAML before/after, for the diff view (visual pipelines only) */
  before: string | null
  after: string | null
  /** version token apply must send back */
  hash: string
  level?: ScanLevel
  /** scan only — how strict the pipeline is today and what recent builds say about going stricter */
  readiness?: ScanReadiness | null
}

export interface Ctx {
  app: ApplicationRow
  cfg: AppConfig
  detected: AppDetected
  rootDir: string
  readFile: (path: string) => Promise<string | null>
}

// ---- tests ------------------------------------------------------------------------------------

const TEST_RE =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|vitest\b|jest\b|pytest\b|go\s+test\b|mocha\b|mvnw?\b[^\n]*\b(?:test|verify)\b|gradlew?\b[^\n]*\btest\b|python3?\s+-m\s+(?:pytest|unittest)\b)/

const isTestStep = (s: Step) => s.uses === 'test' || (typeof s.run === 'string' && TEST_RE.test(s.run))

type TestTool = 'vitest' | 'jest' | 'mocha' | 'pytest' | 'go' | 'maven' | 'gradle' | 'bun' | 'unknown'

/** `cd web && npm test` → { prefix: 'cd web && ', cmd: 'npm test' }; null when the command is chained past the test */
function splitCd(run: string): { prefix: string; cmd: string } | null {
  const trimmed = run.trim()
  if (/\n|;|\|\||\|(?!\|)|>|</.test(trimmed)) return null
  const parts = trimmed.split(/\s+&&\s+/)
  const cmd = parts.pop()!
  if (!parts.every((p) => /^cd\s+\S+$/.test(p))) return null
  return { prefix: parts.length ? `${parts.join(' && ')} && ` : '', cmd }
}

/** `npm test` / `pnpm run test` → the manager, when the command is a package script */
const scriptRunner = (cmd: string): 'npm' | 'pnpm' | 'yarn' | null => {
  const m = /^(npm|pnpm|yarn)\s+(?:run\s+)?test\b/.exec(cmd)
  return (m?.[1] as 'npm' | 'pnpm' | 'yarn' | undefined) ?? null
}

function toolOf(cmd: string, script: string | null): TestTool {
  if (/^bun\s+test\b/.test(cmd)) return 'bun'
  const text = `${cmd} ${script ?? ''}`
  if (/\bvitest\b/.test(text)) return 'vitest'
  if (/\bjest\b/.test(text)) return 'jest'
  if (/\bmocha\b/.test(text)) return 'mocha'
  if (/\bpytest\b/.test(text)) return 'pytest'
  if (/^go\s+test\b/.test(cmd)) return 'go'
  if (/\bmvnw?\b/.test(cmd)) return 'maven'
  if (/\bgradlew?\b/.test(cmd)) return 'gradle'
  return 'unknown'
}

/** args forwarded through a package script: npm needs `--`, pnpm and yarn pass them on */
function withArgs(cmd: string, args: string): string {
  const runner = scriptRunner(cmd)
  if (runner === 'npm' && !/\s--(\s|$)/.test(cmd)) return `${cmd} -- ${args}`
  return `${cmd} ${args}`
}

interface ReporterEdit {
  tool: TestTool
  /** the new test command, or null when the command must stay as it is */
  run: string | null
  /** the report will exist only after a repository change */
  repoChange: SafetyPlan['repoChange']
  /** true when we are confident the command writes JUnit XML */
  writesReport: boolean
}

async function reporterEdit(ctx: Ctx, run: string): Promise<ReporterEdit> {
  const split = splitCd(run)
  if (!split) return { tool: 'unknown', run: null, repoChange: null, writesReport: false }
  const { prefix, cmd } = split
  let pkg: { scripts?: Record<string, string>; devDependencies?: Record<string, string>; dependencies?: Record<string, string> } | null = null
  if (scriptRunner(cmd)) {
    const text = await ctx.readFile(`${ctx.rootDir ? `${ctx.rootDir.replace(/\/+$/, '')}/` : ''}package.json`)
    try {
      pkg = text ? JSON.parse(text) : null
    } catch {
      pkg = null
    }
  }
  const script = pkg?.scripts?.test ?? null
  const tool = toolOf(cmd, script)
  const has = (dep: string) => !!(pkg?.devDependencies?.[dep] ?? pkg?.dependencies?.[dep])
  if (/junit/i.test(`${cmd} ${script ?? ''}`)) return { tool, run: null, repoChange: null, writesReport: true }

  switch (tool) {
    case 'vitest':
      return {
        tool,
        run: prefix + withArgs(cmd, '--reporter=default --reporter=junit --outputFile.junit=junit.xml'),
        repoChange: null,
        writesReport: true,
      }
    case 'bun':
      return { tool, run: `${prefix}${cmd} --reporter=junit --reporter-outfile=junit.xml`, repoChange: null, writesReport: true }
    case 'pytest':
      return { tool, run: prefix + (scriptRunner(cmd) ? withArgs(cmd, '--junitxml=junit.xml') : `${cmd} --junitxml=junit.xml`), repoChange: null, writesReport: true }
    case 'go': {
      const args = cmd.replace(/^go\s+test\s*/, '') || './...'
      return { tool, run: `${prefix}go run gotest.tools/gotestsum@v1.12.0 --junitfile junit.xml -- ${args}`, repoChange: null, writesReport: true }
    }
    case 'maven':
    case 'gradle':
      // both write JUnit XML on every run already
      return { tool, run: null, repoChange: null, writesReport: true }
    case 'jest':
      return has('jest-junit')
        ? { tool, run: prefix + withArgs(cmd, '--reporters=default --reporters=jest-junit'), repoChange: null, writesReport: true }
        : {
            tool,
            run: null,
            repoChange: {
              summary: 'Jest needs the jest-junit package to write a test report. Add it once to the repository, then press Set up again.',
              command: `${scriptRunner(cmd) === 'yarn' ? 'yarn add --dev' : scriptRunner(cmd) === 'pnpm' ? 'pnpm add -D' : 'npm install --save-dev'} jest-junit`,
            },
            writesReport: false,
          }
    case 'mocha':
      return has('mocha-junit-reporter')
        ? { tool, run: prefix + withArgs(cmd, '--reporter mocha-junit-reporter --reporter-options mochaFile=junit.xml'), repoChange: null, writesReport: true }
        : {
            tool,
            run: null,
            repoChange: {
              summary: 'Mocha needs the mocha-junit-reporter package to write a test report. Add it once to the repository, then press Set up again.',
              command: `${scriptRunner(cmd) === 'yarn' ? 'yarn add --dev' : scriptRunner(cmd) === 'pnpm' ? 'pnpm add -D' : 'npm install --save-dev'} mocha-junit-reporter`,
            },
            writesReport: false,
          }
    default:
      return { tool, run: null, repoChange: null, writesReport: false }
  }
}

const TOOL_WORDS: Record<TestTool, string> = {
  vitest: 'Vitest',
  jest: 'Jest',
  mocha: 'Mocha',
  pytest: 'pytest',
  go: 'go test',
  maven: 'Maven',
  gradle: 'Gradle',
  bun: 'Bun',
  unknown: 'your test tool',
}

const findReportStep = (def: PipelineDef) => def.jobs.some((j) => j.steps.some((s) => s.uses === 'test-report'))

interface Edit {
  def: PipelineDef
  added: Step[]
  sentences: string[]
  notes: string[]
  repoChange: SafetyPlan['repoChange']
}

export async function planTests(ctx: Ctx, def: PipelineDef): Promise<Edit | 'already' | 'no_tests'> {
  if (findReportStep(def)) return 'already'
  const reportPath = reportPathFor({ rootDir: ctx.rootDir, detected: ctx.detected })
  const jobs = structuredClone(def.jobs)

  // 1. a step already runs the tests: keep the results after it
  for (const job of jobs) {
    const i = job.steps.findIndex(isTestStep)
    if (i < 0) continue
    const step = job.steps[i]!
    const edit = typeof step.run === 'string' ? await reporterEdit(ctx, step.run) : { tool: 'unknown' as TestTool, run: null, repoChange: null, writesReport: false }
    const changed: Step[] = []
    if (edit.run && edit.run !== step.run) {
      job.steps[i] = { ...step, run: edit.run }
      changed.push(job.steps[i]!)
    }
    const report: Step = {
      uses: 'test-report',
      name: 'Test results',
      always: true,
      continueOnError: false,
      with: edit.writesReport ? { path: edit.run ? 'junit.xml' : reportPath } : { path: reportPath, allowMissing: true },
    }
    job.steps.splice(i + 1, 0, report)
    const sentences = [
      `Your tests already run in the "${job.name ?? job.id}" stage${edit.tool !== 'unknown' ? ` with ${TOOL_WORDS[edit.tool]}` : ''}.`,
      edit.run && edit.run !== step.run
        ? `Ibrahim will ask ${TOOL_WORDS[edit.tool]} to also write its results to a report file.`
        : null,
      'After the tests run — pass or fail — Ibrahim keeps the results, so each release shows how many tests passed.',
      'A failing test still stops the release, exactly as it does today.',
    ].filter((x): x is string => !!x)
    const notes: string[] = []
    if (!edit.writesReport && !edit.repoChange) {
      notes.push(`We could not tell which test tool this is. Make it write JUnit XML to one of: ${reportPath.split(',').join(', ')} — until then releases show no test counts.`)
    }
    return { def: { ...def, jobs }, added: [...changed, report], sentences, notes, repoChange: edit.repoChange }
  }

  // 2. nothing runs tests yet — add them, if the app has a test command
  const testCommand = ctx.detected.testCommand ?? null
  if (!testCommand) return 'no_tests'
  const fakeInput = { rootDir: ctx.rootDir, config: ctx.cfg, detected: ctx.detected }
  const buildJob = jobs.find((j) => j.steps.some((s) => s.uses === 'docker-build' || s.uses === 'upload-artifact')) ?? jobs[0]!
  const installAt = buildJob.steps.findIndex((s) => typeof s.run === 'string' && /\b(install|ci)\b/.test(s.run) && !TEST_RE.test(s.run))
  const sentences: string[] = []
  const added: Step[] = []
  let notes: string[] = []
  let repoChange: SafetyPlan['repoChange'] = null

  const testStep = async (): Promise<Step[]> => {
    const cd = ctx.rootDir ? `cd ${ctx.rootDir} && ` : ''
    const run = `${cd}${testCommand}`
    const edit = await reporterEdit(ctx, run)
    repoChange = edit.repoChange
    if (!edit.writesReport && !edit.repoChange) {
      notes = [`We could not tell which test tool "${testCommand}" uses. Make it write JUnit XML to junit.xml — until then releases show no test counts.`]
    }
    return [
      { name: 'Run tests', run: edit.run ?? run, always: false, continueOnError: false },
      {
        uses: 'test-report',
        name: 'Test results',
        always: true,
        continueOnError: false,
        with: edit.writesReport ? { path: edit.run ? 'junit.xml' : reportPathFor(fakeInput) } : { path: reportPathFor(fakeInput), allowMissing: true },
      },
    ]
  }

  if (installAt >= 0) {
    const steps = await testStep()
    buildJob.steps.splice(installAt + 1, 0, ...steps)
    added.push(...steps)
    sentences.push(
      `Ibrahim will run your tests ("${testCommand}") in the "${buildJob.name ?? buildJob.id}" stage, right after dependencies are installed.`,
    )
  } else {
    // a Dockerfile owns the build, so tests get a stage of their own that the build waits for
    const id = jobs.some((j) => j.id === 'test') ? 'tests' : 'test'
    const generated = testJobSteps(fakeInput) as Step[]
    const [checkout, ...rest] = generated
    const steps = await testStep()
    const job: PipelineJob = {
      ...structuredClone(buildJob),
      id,
      name: 'Test',
      needs: [],
      services: [],
      persist: [],
      attach: false,
      matrix: undefined,
      parallelism: undefined,
      if: undefined,
      uses: undefined,
      with: undefined,
      steps: [
        checkout!,
        ...rest.filter((s) => !(typeof s.run === 'string' && TEST_RE.test(s.run)) && s.uses !== 'test-report'),
        ...steps,
      ].map((s) => Object.assign({ always: false, continueOnError: false }, s) as Step),
    }
    delete (job as Partial<PipelineJob>).placement
    delete (job as Partial<PipelineJob>).oidc
    jobs.unshift(job)
    buildJob.needs = [...new Set([...(buildJob.needs ?? []), id])]
    added.push(...job.steps)
    sentences.push(
      `Ibrahim will add a "Test" stage that runs your tests ("${testCommand}") before the image is built.`,
      `The "${buildJob.name ?? buildJob.id}" stage will wait for it, so a failing test stops the release.`,
    )
  }
  sentences.push('After the tests run — pass or fail — Ibrahim keeps the results, so each release shows how many tests passed.')
  return { def: { ...def, jobs }, added, sentences, notes, repoChange }
}

// ---- security scan ----------------------------------------------------------------------------

const FAIL_ON: Record<ScanLevel, 'none' | 'high' | 'critical'> = { warn: 'none', high: 'high', critical: 'critical' }

const LEVEL_WORDS: Record<ScanLevel, string> = {
  warn: 'The scan only reports what it finds — it never stops a release.',
  high: 'If it finds a high or critical problem, the build stops before anything is published.',
  critical: 'If it finds a critical problem, the build stops before anything is published. Lower ones are reported only.',
}

export function planScan(def: PipelineDef, level: ScanLevel): Edit | 'already' {
  const failOn = FAIL_ON[level]
  const jobs = structuredClone(def.jobs)
  const added: Step[] = []
  const sentences: string[] = []
  const scan = (kind: string, name: string): Step => ({
    uses: 'scan',
    name,
    always: false,
    // an advisory scan that could not run costs the report, never the release
    continueOnError: level === 'warn',
    with: { kind, severity: 'medium', failOn },
  })

  const imageJob = jobs.find((j) => j.steps.some((s) => s.uses === 'docker-build'))
  const fileJob = imageJob ? null : (jobs.find((j) => j.steps.some((s) => s.uses === 'upload-artifact')) ?? jobs.find((j) => j.steps.some((s) => s.uses === 'checkout')) ?? null)
  const job = imageJob ?? fileJob
  if (!job) return 'already'
  const mainKind = imageJob ? 'container' : 'filesystem'

  // the main scan: the image right after it is built (before it is pushed), or the code before it is published
  const existing = job.steps.find((s) => s.uses === 'scan' && (s.with?.kind ?? 'filesystem') === mainKind)
  let changed = false
  if (existing) {
    if ((existing.with?.failOn ?? 'high') !== failOn) {
      existing.with = { ...(existing.with ?? {}), failOn }
      existing.always = false
      existing.continueOnError = level === 'warn'
      delete existing.if
      added.push(existing)
      changed = true
      sentences.push(`Your pipeline already scans ${imageJob ? 'the image' : 'the code'}; Ibrahim will change how strict it is.`)
    }
  } else {
    const step = scan(mainKind, imageJob ? 'Scan the image' : 'Scan the code')
    const at = imageJob
      ? job.steps.findIndex((s) => s.uses === 'docker-build') + 1
      : (() => {
          const up = job.steps.findIndex((s) => s.uses === 'upload-artifact')
          return up >= 0 ? up : job.steps.length
        })()
    job.steps.splice(at, 0, step)
    added.push(step)
    changed = true
    sentences.push(
      imageJob
        ? `After the image is built and before it is published, Ibrahim will check it for known security problems.`
        : `Before the release is published, Ibrahim will check the code for known security problems.`,
    )
  }

  // dependencies + leaked secrets, read from the checkout
  const checkoutAt = job.steps.findIndex((s) => s.uses === 'checkout')
  const extras: Array<[string, string, string]> = [
    ['dependencies', 'Scan dependencies', 'the libraries it depends on'],
    ['secrets', 'Scan for secrets', 'passwords or keys committed by mistake'],
  ]
  const words: string[] = []
  let insertAt = checkoutAt >= 0 ? checkoutAt + 1 : 0
  for (const [kind, name, word] of extras) {
    const have = jobs.flatMap((j) => j.steps).find((s) => s.uses === 'scan' && s.with?.kind === kind)
    if (have) {
      if ((have.with?.failOn ?? 'high') !== failOn) {
        have.with = { ...(have.with ?? {}), failOn }
        have.always = false
        have.continueOnError = level === 'warn'
        delete have.if
        added.push(have)
        changed = true
      }
      continue
    }
    if (checkoutAt < 0) continue
    const step = scan(kind, name)
    job.steps.splice(insertAt++, 0, step)
    added.push(step)
    words.push(word)
    changed = true
  }
  if (words.length) sentences.push(`It will also check ${words.join(' and ')}.`)
  if (!changed) return 'already'
  sentences.push(LEVEL_WORDS[level])
  const notes =
    level === 'warn'
      ? ['If the scanner itself cannot run, the build carries on without a report rather than stopping.']
      : ['The first build after this may stop if the current code already has serious problems. Pick "Only warn me" to see the findings first.']
  return { def: { ...def, jobs }, added, sentences, notes, repoChange: null }
}

// ---- plan / apply -------------------------------------------------------------------------------

interface Loaded {
  project: Awaited<ReturnType<typeof loadProject>>
  stored: Record<string, unknown> & { type?: string; path?: string; definition?: unknown }
  def: PipelineDef | null
  repoText: string | null
}

async function loadPipeline(app: ApplicationRow): Promise<Loaded | null> {
  if (!app.projectId) return null
  const project = await loadProject(app.workspaceId, app.projectId)
  const stored = (project.pipelineSource ?? {}) as Loaded['stored']
  if (stored.type === 'visual') {
    return { project, stored, def: normalizePipelineDef(stored.definition), repoText: null }
  }
  // a repository file — read it to plan the paste, never to write it
  const path = stored.path ?? '.ibrahim/pipeline.yml'
  let text: string | null = null
  try {
    text = await (await driverForProject(project)).fetchFile(project.repo, project.defaultBranch, path)
  } catch {
    text = null
  }
  let def: PipelineDef | null = null
  try {
    def = text ? readPipelineSource(text).definition : null
  } catch {
    def = null
  }
  return { project, stored, def, repoText: text }
}

const stepsYaml = (steps: Step[]): string | null =>
  steps.length
    ? toYaml(
        steps.map((s) => Object.fromEntries(Object.entries(s).filter(([k, v]) => v !== undefined && !(k === 'always' && v === false) && !(k === 'continueOnError' && v === false)))),
        { lineWidth: 0 },
      )
    : null

const defYaml = (def: PipelineDef): string => toYaml(def, { lineWidth: 0 })

async function computePlan(
  app: ApplicationRow,
  check: SafetyCheck,
  level: ScanLevel,
): Promise<{ plan: SafetyPlan; next: PipelineDef | null; loaded: Loaded | null }> {
  const loaded = await loadPipeline(app)
  const base: Omit<SafetyPlan, 'status' | 'sentences'> = {
    check,
    notes: [],
    repoChange: null,
    snippet: null,
    before: null,
    after: null,
    hash: definitionHash(loaded?.stored.type === 'visual' ? loaded.stored.definition : null),
    ...(check === 'scan' ? { level } : {}),
  }
  if (!loaded) {
    return {
      plan: { ...base, status: 'no_repository', sentences: ['This application has no repository, so nothing builds it — there is no pipeline to add checks to.'] },
      next: null,
      loaded,
    }
  }
  if (!loaded.def) {
    return {
      plan: {
        ...base,
        status: 'repository_file',
        sentences: [`This pipeline is the file ${(loaded.stored.path as string | undefined) ?? '.ibrahim/pipeline.yml'} in your repository, and Ibrahim could not read it. Fix the file, or use "Manage in Ibrahim" on the Pipeline page.`],
      },
      next: null,
      loaded,
    }
  }
  const cfg = (app.config ?? {}) as AppConfig
  const ctx: Ctx = {
    app,
    cfg,
    detected: (app.detected ?? {}) as AppDetected,
    rootDir: cfg.rootDir ?? '',
    readFile: async (path) => {
      try {
        return await (await driverForProject(loaded.project)).fetchFile(loaded.project.repo, loaded.project.defaultBranch, path)
      } catch {
        return null
      }
    },
  }
  const result = check === 'tests' ? await planTests(ctx, loaded.def) : planScan(loaded.def, level)
  if (result === 'already') {
    return {
      plan: {
        ...base,
        status: 'already',
        sentences: [
          check === 'tests'
            ? 'Your pipeline already keeps test results. They appear on the next release that is built and deployed.'
            : 'Your pipeline already scans at this level. Findings appear on the next release that is built and deployed.',
        ],
      },
      next: null,
      loaded,
    }
  }
  if (result === 'no_tests') {
    return {
      plan: {
        ...base,
        status: 'no_tests',
        sentences: [
          "We couldn't find tests in this repository — no step runs them and no test command was detected.",
          'Once the repository has tests and a test command (for example "npm test"), press Set up again.',
        ],
      },
      next: null,
      loaded,
    }
  }
  const snippet = stepsYaml(result.added)
  if (loaded.stored.type !== 'visual') {
    return {
      plan: {
        ...base,
        status: 'repository_file',
        sentences: [
          `This pipeline is the file ${(loaded.stored.path as string | undefined) ?? '.ibrahim/pipeline.yml'} in your repository, so Ibrahim will not change it for you.`,
          ...result.sentences,
          'Copy the steps below into that file, in the same place.',
        ],
        notes: result.notes,
        repoChange: result.repoChange,
        snippet,
      },
      next: null,
      loaded,
    }
  }
  return {
    plan: {
      ...base,
      status: 'ready',
      sentences: result.sentences,
      notes: result.notes,
      repoChange: result.repoChange,
      snippet,
      before: defYaml(loaded.def),
      after: defYaml(result.def),
    },
    next: result.def,
    loaded,
  }
}

export async function planSafetySetup(app: ApplicationRow, check: SafetyCheck, level: ScanLevel = 'warn'): Promise<SafetyPlan> {
  const plan = (await computePlan(app, check, level)).plan
  if (check !== 'scan') return plan
  const readiness = await scanReadiness(app).catch(() => null)
  return { ...plan, readiness }
}

/** Recompute the plan the reader saw and write it — or refuse, naming why. */
export async function applySafetySetup(
  app: ApplicationRow,
  check: SafetyCheck,
  body: { hash: string; level?: ScanLevel },
): Promise<{ plan: SafetyPlan; applied: boolean; hash: string }> {
  const { plan, next, loaded } = await computePlan(app, check, body.level ?? 'warn')
  if (plan.status !== 'ready' || !next || !loaded) {
    return { plan, applied: false, hash: plan.hash }
  }
  if (body.hash !== plan.hash) {
    throw errors.conflict('pipeline_changed', 'The pipeline was changed since this was previewed — review the change again')
  }
  // the same checks every save path runs
  const normalized = normalizePipelineDef(next)
  await expandLibraryRefs(app.workspaceId, normalized)
  await db
    .update(projects)
    .set({ pipelineSource: { ...loaded.stored, type: 'visual', definition: normalized } })
    .where(and(eq(projects.id, loaded.project.id), eq(projects.workspaceId, app.workspaceId)))
  return { plan, applied: true, hash: definitionHash(normalized) }
}

/** For the overview: does the stored pipeline already produce this evidence? null = cannot tell. */
export function pipelineCarries(definition: unknown): { tests: boolean; scan: boolean; scanGate: ScanGate | null } | null {
  let def: PipelineDef
  try {
    def = normalizePipelineDef(definition)
  } catch {
    return null
  }
  const steps = def.jobs.flatMap((j) => j.steps)
  return { tests: steps.some((s) => s.uses === 'test-report'), scan: steps.some((s) => s.uses === 'scan'), scanGate: strictestGate(def) }
}

// ---- phase 3: from "only warn me" to blocking -----------------------------------------------

/** none = reports only · critical = stops on critical · high = stops on high or critical */
export type ScanGate = 'none' | 'critical' | 'high'
const GATE_RANK: Record<ScanGate, number> = { none: 0, critical: 1, high: 2 }

/** The strictest `failOn` any scan step in the pipeline carries; null when nothing scans. */
export function strictestGate(def: PipelineDef): ScanGate | null {
  let gate: ScanGate | null = null
  for (const s of def.jobs.flatMap((j) => j.steps)) {
    if (s.uses !== 'scan') continue
    const raw = String((s.with as Record<string, unknown> | undefined)?.failOn ?? 'high')
    const g: ScanGate = raw === 'none' ? 'none' : raw === 'critical' ? 'critical' : 'high'
    if (!gate || GATE_RANK[g] > GATE_RANK[gate]) gate = g
  }
  return gate
}

/** How many recent scanned builds the suggestion reads, and the fewest it will speak on. */
export const READINESS_BUILDS = 5
export const READINESS_MIN_BUILDS = 3
const READINESS_DAYS = 30

export interface ScanReadiness {
  /** the stored pipeline's strictest scan; null = it does not scan (or cannot be read) */
  current: ScanGate | null
  /** scanned builds read (most recent first, ≤ READINESS_BUILDS, last 30 days) */
  builds: number
  /** of those, builds whose scans found a critical problem / a high (or worse) one */
  withCritical: number
  withHigh: number
  /** the stricter level those builds would ALL have passed, when stricter than today */
  suggest: Exclude<ScanLevel, 'warn'> | null
  /** one sentence for the overview and the sheet */
  sentence: string | null
}

/**
 * Per-build roll-up of the scans the recent builds ran, and the strictest level every
 * one of them would have passed. Pure, so the rule is tested without a database.
 *
 * Rules, in order:
 *   - fewer than READINESS_MIN_BUILDS scanned builds: no suggestion — two clean builds
 *     are an anecdote, and a suggestion that stops the third is how trust in it dies;
 *   - already at `high`: nothing stricter to suggest;
 *   - every build clean of high AND critical → `high`; clean of critical only → `critical`
 *     (unless the pipeline already gates there);
 *   - otherwise no suggestion, and the sentence says what is in the way.
 */
export function suggestScanLevel(
  current: ScanGate | null,
  perBuild: Array<{ critical: number; high: number }>,
): Omit<ScanReadiness, 'current'> {
  const builds = perBuild.length
  const withCritical = perBuild.filter((b) => b.critical > 0).length
  const withHigh = perBuild.filter((b) => b.critical + b.high > 0).length
  const base = { builds, withCritical, withHigh }
  if (current === null || current === 'high') return { ...base, suggest: null, sentence: null }
  if (builds < READINESS_MIN_BUILDS) {
    return {
      ...base,
      suggest: null,
      sentence:
        current === 'none'
          ? `Scans only report for now. After ${READINESS_MIN_BUILDS} scanned builds Ibrahim will say whether blocking is safe${builds ? ` (${builds} so far)` : ''}.`
          : null,
    }
  }
  const lastN = `Your last ${builds} builds`
  if (withHigh === 0) {
    return { ...base, suggest: 'high', sentence: `${lastN} found nothing high or critical — it is safe to stop a release on a serious problem.` }
  }
  if (withCritical === 0 && current === 'none') {
    return {
      ...base,
      suggest: 'critical',
      sentence: `${lastN} found no critical problems (${withHigh} had high ones) — it is safe to stop a release on a critical problem.`,
    }
  }
  return {
    ...base,
    suggest: null,
    sentence:
      current === 'none'
        ? `${withCritical || withHigh} of your last ${builds} builds found ${withCritical ? 'critical' : 'high'} problems — fix those before turning blocking on, or the next build stops.`
        : null,
  }
}

/** Read the stored pipeline and the recent scan rows; answer whether to go stricter. */
export async function scanReadiness(app: ApplicationRow): Promise<ScanReadiness | null> {
  if (!app.projectId) return null
  const [row] = await db
    .select({ source: projects.pipelineSource })
    .from(projects)
    .where(and(eq(projects.id, app.projectId), eq(projects.workspaceId, app.workspaceId)))
    .limit(1)
  const src = (row?.source ?? null) as { type?: string; definition?: unknown } | null
  const carries = src?.type === 'visual' ? pipelineCarries(src.definition) : null
  const current = carries ? carries.scanGate : null
  const since = new Date(Date.now() - READINESS_DAYS * 86_400_000).toISOString()
  const rows = await db
    .select({ runId: scanRuns.runId, critical: scanRuns.critical, high: scanRuns.high })
    .from(scanRuns)
    .where(and(eq(scanRuns.projectId, app.projectId), eq(scanRuns.workspaceId, app.workspaceId), gte(scanRuns.createdAt, since)))
    .orderBy(desc(scanRuns.createdAt))
    .limit(READINESS_BUILDS * 8)
  const byRun = new Map<string, { critical: number; high: number }>()
  for (const r of rows) {
    const b = byRun.get(r.runId)
    if (b) {
      b.critical += r.critical
      b.high += r.high
    } else if (byRun.size < READINESS_BUILDS) {
      byRun.set(r.runId, { critical: r.critical, high: r.high })
    }
  }
  return { current, ...suggestScanLevel(current, [...byRun.values()]) }
}
