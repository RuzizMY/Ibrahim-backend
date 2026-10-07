import { z } from 'zod'
import { runOneShotJson } from '../assistant/oneshot.js'
import { BUILTIN_STEPS, normalizePipelineDef, SHIPPING_STEPS } from '../pipelines/schemas.js'
import type { AppKind } from './schemas.js'
import {
  diffPipelines,
  generatePipeline,
  PIPELINE_TEMPLATES,
  type GeneratedPipeline,
  type PipelineStepDef,
  type PipelineTemplate,
  type TemplateInput,
} from './templates.js'

/**
 * PLAN_11 R5 §38 — the model proposes a pipeline; the schema decides.
 *
 * Two rules make this safe enough to put in front of a beginner:
 *
 *   1. **The deterministic template is always produced first.** It is the
 *      baseline the proposal is diffed against and the answer when the model is
 *      unavailable, disabled, or wrong — so the wizard completes either way and
 *      says which path it took.
 *   2. **A proposal is normalized before anyone sees it.** It goes through the
 *      shipped `normalizePipelineDef` (zod + `validateDag`) and then through the
 *      invariants below, which re-pin the things a model has no business
 *      choosing: which branches trigger it, which registry reference is pushed,
 *      which environment is deployed to, and which runner image runs it.
 *
 * There is no second model integration and no second governance surface: the
 * call goes through `runOneShotJson`, which re-applies the assistant's kill
 * switch, hosted-provider gate and vaulted credential (PLAN_9).
 */

// ---- which template a kind starts from ----------------------------------------------------

/**
 * §9's picker earns its place by choosing a starting point, not by relabelling
 * the app. A test suite is what makes the difference between Simple and
 * Automatic; production-shaped kinds start with the approval gate on.
 */
export function recommendTemplate(kind: AppKind | undefined, detected: { testCommand?: string | null }): PipelineTemplate {
  const hasTests = Boolean(detected.testCommand)
  switch (kind) {
    case 'static':
      return 'simple'
    case 'k8s':
      return 'enterprise'
    case 'api':
      return hasTests ? 'safe' : 'simple'
    case 'worker':
    case 'docker':
    case 'web':
    default:
      return hasTests ? 'automatic' : 'simple'
  }
}

// ---- the model's answer --------------------------------------------------------------------

const modelStepSchema = z.object({
  name: z.string().max(200).optional(),
  uses: z.string().max(200).optional(),
  run: z.string().max(10_000).optional(),
  with: z.record(z.unknown()).optional(),
  env: z.record(z.string()).optional(),
  always: z.boolean().optional(),
  timeoutSeconds: z.number().optional(),
  retry: z.unknown().optional(),
  continueOnError: z.boolean().optional(),
})

const modelPipelineSchema = z.object({
  jobs: z
    .array(
      z.object({
        id: z.string().max(64),
        name: z.string().max(200).optional(),
        runsOn: z.string().max(200).optional(),
        needs: z.array(z.string().max(64)).optional(),
        steps: z.array(modelStepSchema).min(1).max(50),
      }),
    )
    .min(1)
    .max(20),
  notes: z.array(z.string().max(300)).max(10).default([]),
})

/** GH-Actions spellings a model reaches for, mapped onto what we actually run. */
const USES_ALIASES: Record<string, string> = {
  'actions/checkout': 'checkout',
  'actions/setup-node': 'setup-node',
  'actions/setup-python': 'setup-python',
  'actions/setup-java': 'setup-java',
  'actions/upload-artifact': 'upload-artifact',
  'docker/build-push-action': 'docker-build',
}

const RUNNER_IMAGES = new Set([
  'ubuntu-latest',
  'node-18',
  'node-20',
  'node-22',
  'python-3.11',
  'python-3.12',
  'python-3.13',
  'java-17',
  'java-21',
  'maven-17',
  'maven-21',
  'gradle-17',
  'gradle-21',
  'go-1.22',
  'go-1.23',
  'rust',
  'alpine',
])

const canonicalUses = (uses: string): string | null => {
  const bare = uses.split('@')[0]!.trim()
  const mapped = USES_ALIASES[bare] ?? bare
  return (BUILTIN_STEPS as readonly string[]).includes(mapped) ? mapped : null
}

export interface ProposalContext {
  /** the registry reference this project's images are published under */
  imageRef: string
  /** the environment slot the pipeline is allowed to deploy to */
  environment: string
  /** the staging slot, when the template promotes through one */
  stagingEnvironment?: string | null
  /** branches that trigger the pipeline */
  branches: string[]
  /** the runner image the deterministic template would have used */
  runsOn: string
  /** the only base URL an `http-test` step may probe, when one is known */
  stagingUrl?: string | null
}

/**
 * Re-pin everything a model must not decide, and drop what it invented.
 *
 * This runs on EVERY proposal, including one handed back for `apply` — the
 * definition that reaches `projects.pipelineSource` is the one that came through
 * here, never the one that came off the wire.
 */
export function enforcePipelineInvariants(
  raw: { jobs: z.infer<typeof modelPipelineSchema>['jobs'] },
  ctx: ProposalContext,
): { definition: GeneratedPipeline; warnings: string[] } {
  const warnings: string[] = []
  const environments = new Set([ctx.environment, ...(ctx.stagingEnvironment ? [ctx.stagingEnvironment] : [])])

  const jobs = raw.jobs.map((job) => {
    const runsOn = job.runsOn && RUNNER_IMAGES.has(job.runsOn) ? job.runsOn : ctx.runsOn
    if (job.runsOn && runsOn !== job.runsOn) {
      warnings.push(`Job "${job.id}" asked to run on "${job.runsOn}"; using ${ctx.runsOn} instead.`)
    }

    const steps: PipelineStepDef[] = []
    for (const step of job.steps) {
      if (step.uses) {
        const uses = canonicalUses(step.uses)
        if (!uses) {
          warnings.push(`Dropped step "${step.name ?? step.uses}" — "${step.uses}" is not a step this platform runs.`)
          continue
        }
        const w = { ...(step.with ?? {}) } as Record<string, unknown>

        // the image reference is ours: a model naming a registry would publish
        // this build somewhere the deploy target cannot pull from
        if (uses === 'docker-build' || uses === 'docker-push') w.tags = ctx.imageRef
        if (uses === 'deploy') {
          const asked = typeof w.environment === 'string' ? w.environment : ''
          if (!environments.has(asked)) {
            if (asked) warnings.push(`Deploy step "${step.name ?? uses}" targeted "${asked}"; using ${ctx.environment}.`)
            w.environment = ctx.environment
          }
        }
        // §19's probe reaches the network. It may only be pointed at a URL the
        // SERVER knows this app answers on — never one the model wrote down.
        if (uses === 'http-test') {
          if (!ctx.stagingUrl) {
            warnings.push('Dropped a post-deployment test — no verified domain to probe yet.')
            continue
          }
          w.baseUrl = ctx.stagingUrl
        }
        const shipping = SHIPPING_STEPS.has(uses)
        steps.push({
          name: step.name ?? uses,
          uses,
          with: w,
          ...(step.env ? { env: step.env } : {}),
          ...(step.always && !shipping ? { always: true } : {}),
          ...(step.continueOnError && !shipping ? { continueOnError: true } : {}),
          ...(typeof step.timeoutSeconds === 'number' ? { timeoutSeconds: Math.round(step.timeoutSeconds) } : {}),
          ...(step.retry ? { retry: step.retry as PipelineStepDef['retry'] } : {}),
        })
        continue
      }
      if (!step.run) {
        warnings.push(`Dropped step "${step.name ?? 'unnamed'}" — it has neither a command nor a builtin step.`)
        continue
      }
      steps.push({
        name: step.name ?? 'Run',
        run: step.run,
        ...(step.env ? { env: step.env } : {}),
        ...(step.always ? { always: true } : {}),
        ...(step.continueOnError ? { continueOnError: true } : {}),
        ...(typeof step.timeoutSeconds === 'number' ? { timeoutSeconds: Math.round(step.timeoutSeconds) } : {}),
        ...(step.retry ? { retry: step.retry as PipelineStepDef['retry'] } : {}),
      })
    }

    return {
      id: job.id,
      name: job.name ?? job.id,
      runsOn,
      needs: job.needs ?? [],
      steps,
    }
  })

  const usable = jobs.filter((job) => job.steps.length > 0)
  if (usable.length === 0) throw new Error('every proposed job ended up empty')
  // a job that lost all its steps must also stop being a dependency, or the DAG
  // check rejects the whole proposal for a job nobody can see any more
  const ids = new Set(usable.map((job) => job.id))
  for (const job of usable) job.needs = job.needs.filter((need) => ids.has(need) && need !== job.id)

  // the shipped normalizer is the decider: zod, then validateDag
  const definition = normalizePipelineDef({
    triggers: { push: { branches: ctx.branches }, manual: true },
    jobs: usable,
  }) as unknown as GeneratedPipeline
  return { definition, warnings }
}

// ---- the prompt ------------------------------------------------------------------------------

const SYSTEM = [
  'You design CI/CD pipelines for the Ibrahim platform. Answer with ONE JSON object and nothing else.',
  '',
  'Shape: {"jobs":[{"id","name","runsOn","needs":[],"steps":[...]}],"notes":["..."]}',
  'A step is either {"uses": "<builtin>", "with": {...}} or {"run": "<shell command>"} — never both.',
  `Builtin steps: ${BUILTIN_STEPS.join(', ')}.`,
  'Jobs form a DAG through `needs`; independent jobs run in parallel on separate containers,',
  'so every job that touches the code starts with a `checkout` step.',
  '',
  'Rules you must follow:',
  '- `deploy` ships. It is never marked always/continueOnError, and it belongs in a job that needs the build job.',
  '- `docker-build` then `docker-push`; the platform fills in the image reference, so do not invent one.',
  '- `test-report` reads JUnit XML left by the test command; mark it always so a red suite still explains itself.',
  '- `scan` stops a build when it finds something; give it `with.kind` of container, filesystem, secrets or dependencies.',
  '- Put tests in their own job when the project has a test command, so a failed test reads as a failed test.',
  '- Prefer fewer, clearer steps over an exhaustive one. Every step you add runs on every push.',
  '',
  '`notes` holds one short plain-language sentence per decision you made that the template did not.',
].join('\n')

const promptFor = (input: TemplateInput, template: PipelineTemplate, kind: AppKind | undefined): string =>
  [
    'Design the pipeline for this application.',
    '',
    `Kind: ${kind ?? 'unspecified'}`,
    `Template the user picked as a starting point: ${template}`,
    `Detected stack: ${JSON.stringify({
      framework: input.detected.framework,
      language: input.detected.language,
      packageManager: input.detected.packageManager,
      nodeVersion: input.detected.nodeVersion,
      javaVersion: input.detected.javaVersion,
      dockerfile: input.config.dockerfilePath === '' ? false : Boolean(input.detected.dockerfilePath || input.config.dockerfilePath),
      monorepo: input.detected.monorepo ?? false,
      evidence: (input.detected.evidence ?? []).slice(0, 12),
    })}`,
    `Commands: ${JSON.stringify({
      install: input.config.installCommand ?? input.detected.installCommand ?? null,
      build: input.config.buildCommand ?? input.detected.buildCommand ?? null,
      test: input.detected.testCommand ?? null,
      start: input.config.startCommand ?? input.detected.startCommand ?? null,
    })}`,
    input.rootDir ? `The application lives in the "${input.rootDir}" subdirectory — commands must cd into it.` : '',
    `Deploy to the environment "${input.environment}"${
      input.stagingEnvironment && input.stagingEnvironment !== input.environment
        ? ` after "${input.stagingEnvironment}"`
        : ''
    }.`,
    '',
    'For reference, the deterministic template produces this. Improve on it where the detected stack',
    'justifies it, and keep it where it does not:',
    JSON.stringify(generatePipeline(template, input).definition),
  ]
    .filter(Boolean)
    .join('\n')

// ---- the proposal ------------------------------------------------------------------------------

export type ProposalSource = 'model' | 'template' | 'reviewed'

export interface PipelineProposal {
  template: PipelineTemplate
  source: ProposalSource
  definition: GeneratedPipeline
  /** what the template alone would have produced — the thing the diff is against */
  baseline: GeneratedPipeline
  diff: ReturnType<typeof diffPipelines>
  notes: string[]
  warnings: string[]
  model: { id: string; name: string } | null
  /** why the model was not used, when it was not */
  fallbackReason: string | null
  /** what the template implies about the environment it deploys into */
  environment: { autoDeploy: boolean; requiresApproval: boolean }
}

export interface ProposeOptions {
  workspaceId: string
  template: PipelineTemplate
  kind?: AppKind
  input: TemplateInput
  /** ask the model; false produces the template proposal without a model call */
  useModel: boolean
  /**
   * A definition the caller has already been shown. Skips the model entirely and
   * re-runs the invariants against THIS project's image reference and
   * environment, so what gets applied is what was reviewed — retargeted, never
   * re-generated.
   */
  definition?: unknown
}

export async function proposePipeline(opts: ProposeOptions): Promise<PipelineProposal> {
  const template = PIPELINE_TEMPLATES.includes(opts.template) ? opts.template : 'simple'
  const generated = generatePipeline(template, opts.input)
  const baseline = generated.definition
  const ctx: ProposalContext = {
    imageRef: opts.input.imageRef,
    environment: opts.input.environment,
    stagingEnvironment: opts.input.stagingEnvironment ?? null,
    branches: opts.input.branches,
    runsOn: baseline.jobs[0]?.runsOn ?? 'node-20',
    stagingUrl: opts.input.stagingUrl ?? null,
  }

  const asTemplate = (source: ProposalSource, fallbackReason: string | null, extra: string[] = []): PipelineProposal => ({
    template,
    source,
    definition: baseline,
    baseline,
    diff: diffPipelines(baseline, baseline),
    notes: [...generated.notes, ...extra],
    warnings: [],
    model: null,
    fallbackReason,
    environment: generated.environment,
  })

  // a definition the caller already reviewed — validate and re-pin, never re-ask
  if (opts.definition !== undefined) {
    const parsed = modelPipelineSchema.parse(
      typeof opts.definition === 'object' && opts.definition !== null && 'jobs' in opts.definition
        ? opts.definition
        : { jobs: [] },
    )
    const { definition, warnings } = enforcePipelineInvariants(parsed, ctx)
    return {
      template,
      source: 'reviewed',
      definition,
      baseline,
      diff: diffPipelines(baseline, definition),
      notes: generated.notes,
      warnings,
      model: null,
      fallbackReason: null,
      environment: generated.environment,
    }
  }

  if (!opts.useModel) return asTemplate('template', null)

  let answer
  try {
    answer = await runOneShotJson({
      workspaceId: opts.workspaceId,
      system: SYSTEM,
      user: promptFor(opts.input, template, opts.kind),
      schema: modelPipelineSchema,
    })
  } catch (err) {
    // the assistant being off, unconfigured or unreachable is a NORMAL outcome
    // here: the wizard finishes on the template and says so (§R5 acceptance)
    return asTemplate('template', (err as Error).message)
  }

  try {
    const { definition, warnings } = enforcePipelineInvariants(answer.data, ctx)
    return {
      template,
      source: 'model',
      definition,
      baseline,
      diff: diffPipelines(baseline, definition),
      notes: answer.data.notes ?? [],
      warnings,
      model: { id: answer.modelId, name: answer.modelName },
      fallbackReason: null,
      environment: generated.environment,
    }
  } catch (err) {
    // a proposal that fails validation is rejected whole — never half-applied
    return asTemplate('template', `the proposed pipeline was rejected: ${(err as Error).message}`)
  }
}
