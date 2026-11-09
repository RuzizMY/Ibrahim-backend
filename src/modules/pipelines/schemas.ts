import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import { checkCondition, isAlwaysOnly } from './conditions.js'
import { expandJobs } from './fanout.js'

/**
 * Pipeline definition (§12.1): GitHub-Actions-compatible subset. YAML files
 * (`.ibrahim/pipeline.yml`) may use GH-Actions spellings (`on:`, `runs-on:`,
 * jobs as a map); both normalize into the canonical PipelineDef below, zod
 * validated + DAG-checked on `needs`.
 */

export const BUILTIN_STEPS = [
  'checkout',
  'setup-node',
  'setup-python',
  'setup-java',
  'install',
  'test',
  'build',
  'docker-build',
  'docker-push',
  'upload-artifact',
  'deploy',
  // PLAN_11 §17 — read the JUnit XML the test command left behind
  'test-report',
  // PLAN_11 §19 — probe a deployed environment (health, smoke, API tests)
  'http-test',
  // PLAN_11 R2 §12/§42 — vulnerability / secret / dependency scanning
  'scan',
  // PLAN_11 R6 §30 — keep this release's static assets served after the next one
  'publish-static',
  // K6_TESTING L3 — run a saved performance test and fail the job on its verdict
  'load-test',
  // BURPSUITE Phase 7 — scan an approved security target and fail the job on the gate's verdict
  'security-gate',
  // docs/CI_GAPS.md G6 — this node's share of the test files, balanced by last-known duration
  'test-split',
] as const

/**
 * PLAN_11 R2: a `scan` step exists to stop a build. Excusing it — `always` into
 * a position after the failure it was meant to prevent, or `continueOnError` —
 * leaves a security control that reports and gates nothing, which is worse than
 * no control at all because the pipeline still LOOKS like it has one. A scan
 * that is genuinely advisory says so with `failOn: 'none'`, and that spelling
 * is allowed to be tolerated.
 */
const isGatingScan = (s: { uses?: string; with?: Record<string, unknown> }): boolean =>
  s.uses === 'scan' && (s.with?.failOn ?? 'high') !== 'none'

/**
 * PLAN_11 §20/§43: a step that SHIPS something can never be excused from the
 * job's failure. `always` and `continueOnError` are both about tolerating a
 * failure; tolerating one on a `deploy` would let a red build reach production.
 */
export const SHIPPING_STEPS: ReadonlySet<string> = new Set(['deploy', 'docker-push'])

/**
 * PLAN_11 R1 §43 — per-step retry. `attempts` is the TOTAL number of tries, so
 * `1` (the default everywhere) is exactly today's behavior.
 */
export const stepRetrySchema = z.object({
  attempts: z.number().int().min(1).max(10).default(1),
  backoffSeconds: z.number().int().min(0).max(3600).default(0),
})

/**
 * docs/CI_GAPS.md G8 — a workspace library reference, always pinned:
 * `ws/lint-node@2`. Expanded before a run (`library.ts`); the runner never sees one.
 */
export const LIBRARY_REF_RE = /^ws\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)@([1-9][0-9]{0,5})$/
export const isLibraryRef = (uses: unknown): boolean => typeof uses === 'string' && LIBRARY_REF_RE.test(uses)

/**
 * GitHub Actions' own actions that do what one of our built-ins does, so a
 * pasted workflow reads instead of failing on line 1. Only the ones that are the
 * SAME act: `docker/build-push-action` both builds and pushes, which is two of
 * ours, so it is not here (the generator maps it for its own narrower purpose).
 */
export const GH_ACTION_BUILTINS: Readonly<Record<string, (typeof BUILTIN_STEPS)[number]>> = {
  'actions/checkout': 'checkout',
  'actions/setup-node': 'setup-node',
  'actions/setup-python': 'setup-python',
  'actions/setup-java': 'setup-java',
  'actions/upload-artifact': 'upload-artifact',
}

/** `actions/checkout@v4` → `checkout`; anything else as written. */
export function ghActionBuiltin(uses: unknown): unknown {
  if (typeof uses !== 'string') return uses
  const bare = uses.split('@')[0]!.trim()
  return GH_ACTION_BUILTINS[bare] ?? uses
}

export const stepSchema = z
  .object({
    name: z.string().max(200).optional(),
    uses: z
      .union([
        z.enum(BUILTIN_STEPS),
        z.string().regex(LIBRARY_REF_RE, 'a library step is `ws/<name>@<version>` — the version is required'),
      ])
      .optional(),
    run: z.string().max(10_000).optional(),
    env: z.record(z.string()).optional(),
    with: z.record(z.unknown()).optional(),
    /**
     * PLAN_11 §17: run even when an earlier step in this job failed. The job
     * still fails — this exists so `test-report` can explain WHY the test
     * command exited non-zero instead of being skipped exactly when it matters.
     */
    always: z.boolean().default(false),
    /**
     * PLAN_11 R1 §43 — wall-clock cap for THIS step. Without one a hung step
     * burns the whole job timeout and reports itself as the job dying, which is
     * the wrong thing to go and look at.
     */
    timeoutSeconds: z.number().int().min(1).max(86_400).optional(),
    retry: stepRetrySchema.optional(),
    /**
     * PLAN_11 R1 §43 — the step is allowed to fail without failing the job. It
     * is still recorded `error`; the difference is only that the job keeps going.
     */
    continueOnError: z.boolean().default(false),
    /**
     * docs/CI_GAPS.md G9 — run only when this holds (`conditions.ts`). Without a
     * status function it is ANDed with success(); `if: always()` alone is stored
     * as `always: true`, which is what it always meant.
     */
    if: z.string().min(1).max(500).optional(),
  })
  .refine((s) => Boolean(s.uses) !== Boolean(s.run), {
    message: 'step must have exactly one of `uses` or `run`',
  })
  .refine((s) => !(s.continueOnError && s.uses !== undefined && SHIPPING_STEPS.has(s.uses)), {
    message: '`continueOnError` is not allowed on a step that ships (`deploy`, `docker-push`)',
  })
  // K6_TESTING: a retried load test is a second burst of traffic nobody asked
  // for — the rule a run's own queue job follows, held here too
  .refine((s) => !(s.uses === 'load-test' && (s.retry?.attempts ?? 1) > 1), {
    message: 'a `load-test` step cannot be retried — every attempt would generate the load again',
  })
  .refine((s) => !(s.uses === 'security-gate' && (s.retry?.attempts ?? 1) > 1), {
    message: 'a `security-gate` step cannot be retried — an active gate would send its requests again, and a verdict does not change by asking twice',
  })
  .refine((s) => !((s.continueOnError || s.always) && isGatingScan(s)), {
    message: 'a `scan` step that gates cannot be marked `always` or `continueOnError` — set `with.failOn: "none"` for an advisory scan',
  })
  // G9 — a gate that a condition can switch off is a gate in name only
  .refine((s) => !(s.if && isGatingScan(s)), {
    message: 'a `scan` step that gates cannot carry an `if` — set `with.failOn: "none"` for an advisory scan',
  })
  .superRefine((s, ctx) => {
    if (!s.if) return
    const problem = checkCondition(s.if, s.uses !== undefined && SHIPPING_STEPS.has(s.uses) ? 'shipping' : false)
    if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['if'] })
  })

/**
 * PLAN_11 R1 §16 — what the job container is allowed to use. Optional, and
 * clamped by the runner against a workspace ceiling: this is a request, not a
 * grant, and the clamp is written into the run log rather than applied silently.
 */
export const jobResourcesSchema = z.object({
  cpus: z.number().min(0.1).max(256).optional(),
  memoryMb: z.number().int().min(64).max(1024 * 1024).optional(),
  diskMb: z.number().int().min(256).max(4 * 1024 * 1024).optional(),
})

/**
 * PLAN_11 §18 — a sidecar container the job can talk to (Postgres, Redis,
 * Kafka…). The id doubles as the hostname inside the job's network, so it is
 * constrained to something DNS accepts.
 */
export const jobServiceSchema = z.object({
  id: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/, 'service id must be a lowercase DNS label'),
  image: z.string().min(1).max(500),
  /** fixture credentials and image config — pipeline secrets are NOT injected here */
  env: z.record(z.string().max(4096)).default({}),
  /** documentation + `<ID>_PORT` for the job; nothing is published to the host */
  ports: z.array(z.number().int().min(1).max(65535)).max(10).default([]),
  command: z.array(z.string().max(1000)).max(50).default([]),
  ready: z
    .object({
      /** wait until the container prints this */
      logContains: z.string().min(1).max(500).optional(),
      /** wait on the image's own HEALTHCHECK — defaults to true when it has one */
      healthcheck: z.boolean().optional(),
      timeoutSeconds: z.number().int().min(1).max(600).optional(),
    })
    .optional(),
})

/**
 * docs/CI_GAPS.md G12 — a path inside the checkout that a job hands to the jobs
 * after it. Relative, no `..`, and a conservative alphabet: it is written into
 * the copy script, and a path that needs quoting is a path nobody meant.
 */
export const workspacePathSchema = z
  .string()
  .min(1)
  .max(300)
  .regex(/^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*\/?$/, 'a workspace path is relative and uses letters, digits and . _ @ + -')
  .refine((p) => !p.split('/').some((seg) => seg === '..' || seg === '.'), 'a workspace path must stay inside the checkout')

/**
 * docs/CI_GAPS.md G5 — one job × N values. GitHub's shape: each key is an axis
 * with its values, and `exclude` lists combinations to drop. Expanded into
 * ordinary jobs when the run starts (`fanout.ts`), never in the stored definition,
 * so the YAML a person wrote is the YAML they get back.
 */
const matrixScalar = z.union([z.string().max(100), z.number(), z.boolean()])
export const MATRIX_AXIS_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/
export const jobMatrixSchema = z
  .record(z.array(z.union([matrixScalar, z.record(matrixScalar)])).min(1).max(16))
  .superRefine((m, ctx) => {
    const axes = Object.keys(m).filter((k) => k !== 'exclude')
    if (axes.length === 0) ctx.addIssue({ code: 'custom', message: 'a matrix needs at least one axis' })
    if (axes.length > 4) ctx.addIssue({ code: 'custom', message: 'a matrix has at most 4 axes' })
    for (const axis of axes) {
      if (!MATRIX_AXIS_RE.test(axis)) ctx.addIssue({ code: 'custom', message: `matrix axis "${axis}" must be an identifier` })
      if (m[axis]!.some((v) => typeof v === 'object')) ctx.addIssue({ code: 'custom', message: `matrix axis "${axis}" takes plain values` })
    }
    for (const ex of m.exclude ?? []) {
      if (typeof ex !== 'object' || ex === null) {
        ctx.addIssue({ code: 'custom', message: 'each matrix `exclude` entry is a map of axis → value' })
        continue
      }
      for (const key of Object.keys(ex)) {
        if (!axes.includes(key)) ctx.addIssue({ code: 'custom', message: `matrix \`exclude\` names unknown axis "${key}"` })
      }
    }
  })
export type JobMatrix = z.infer<typeof jobMatrixSchema>

/**
 * docs/CI_GAPS.md G11 — ask for a short-lived OIDC token (`IBRAHIM_OIDC_TOKEN`).
 * `awsRoleArn` also sets the variables the AWS SDKs read, so `aws sts …` needs
 * no script at all. Off unless asked: a job that never calls a cloud holds no
 * cloud identity.
 */
export const jobOidcSchema = z.union([
  z.boolean(),
  z.object({
    audience: z.union([z.string().min(1).max(300), z.array(z.string().min(1).max(300)).min(1).max(10)]).optional(),
    awsRoleArn: z
      .string()
      .regex(/^arn:aws(-[a-z]+)*:iam::\d{12}:role\/[\w+=,.@\/-]{1,512}$/, 'an IAM role ARN looks like arn:aws:iam::123456789012:role/name')
      .optional(),
  }),
])
export type JobOidc = z.infer<typeof jobOidcSchema>

/**
 * docs/CI_GAPS.md G10 — run this job on one of the workspace's own Fleet Agent
 * hosts instead of the platform's Docker daemon: an ARM box, a GPU machine,
 * somebody's Mac. `label` matches a node's role tags, `node` names one.
 * `container: true` runs the steps in `runsOn`'s image on that host's Docker
 * (`gpus` passes `--gpus`); false runs them on the host itself, which is what
 * GitHub's `runs-on: [self-hosted, gpu]` means.
 */
export const jobPlacementSchema = z
  .object({
    label: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,62}$/, 'a label is a node role tag').optional(),
    node: z.string().min(1).max(200).optional(),
    container: z.boolean().default(true),
    gpus: z.union([z.literal('all'), z.number().int().min(1).max(16)]).optional(),
  })
  .refine((p) => Boolean(p.label) !== Boolean(p.node), { message: 'place a job by `label` or by `node`, not both' })
  .refine((p) => p.container || p.gpus === undefined, { message: '`gpus` needs `container: true` — on the bare host every GPU is already visible' })
export type JobPlacement = z.infer<typeof jobPlacementSchema>

/** What a placed job may contain in this version — everything else acts from the platform side. */
export const PLACED_JOB_STEPS: ReadonlySet<string> = new Set(['checkout', 'setup-node', 'setup-python', 'setup-java', 'install', 'test', 'build'])

export const jobSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  name: z.string().max(200).optional(),
  runsOn: z.string().max(200).default('node-20'),
  needs: z.array(z.string()).default([]),
  services: z.array(jobServiceSchema).max(8).default([]),
  resources: jobResourcesSchema.optional(),
  /** G12 — paths (from the checkout root) kept for the jobs that need this one */
  persist: z.array(workspacePathSchema).max(20).default([]),
  /** G12 — start with everything the jobs before this one persisted */
  attach: z.boolean().default(false),
  /** G5 — run this job once per combination of values */
  matrix: jobMatrixSchema.optional(),
  /** G6 — run N copies; each gets `IBRAHIM_NODE_INDEX` / `IBRAHIM_NODE_TOTAL` and a `test-split` slice */
  parallelism: z.number().int().min(1).max(16).optional(),
  /**
   * G9 — run this job only when this holds. failure() reads "a job it needs
   * failed"; without a status function a failed or skipped dependency skips it.
   */
  if: z.string().min(1).max(500).optional(),
  /** G10 — run on a Fleet Agent host (by role tag or name) rather than the platform's runner */
  placement: jobPlacementSchema.optional(),
  /** G11 — a short-lived OIDC token for this job */
  oidc: jobOidcSchema.optional(),
  /** G8 — a job template from the workspace library (`ws/node-ci@1`); the template supplies the steps */
  uses: z.string().regex(LIBRARY_REF_RE, 'a job template is `ws/<name>@<version>` — the version is required').optional(),
  /** G8 — the template's inputs */
  with: z.record(z.unknown()).optional(),
  steps: z.array(stepSchema).max(50).default([]),
})

/**
 * docs/CI_GAPS.md G4 — which changed files make a push or pull request worth a
 * build. Globs over repository paths: `*` inside one segment, `**` across any
 * number, `?` one character. `paths` and `pathsIgnore` are exclusive, as they
 * are in GitHub Actions: combined, nobody can say which one wins.
 */
const pathFilterFields = {
  paths: z.array(z.string().min(1).max(300)).max(50).optional(),
  pathsIgnore: z.array(z.string().min(1).max(300)).max(50).optional(),
}
const exclusivePaths = (f: { paths?: string[]; pathsIgnore?: string[] }) => !(f.paths && f.pathsIgnore)
const exclusivePathsMessage = { message: 'use `paths` or `pathsIgnore`, not both', path: ['pathsIgnore'] }

export const pipelineDefSchema = z.object({
  triggers: z
    .object({
      push: z
        .object({ branches: z.array(z.string()).default(['*']), ...pathFilterFields })
        .refine(exclusivePaths, exclusivePathsMessage)
        .optional(),
      pullRequest: z.object(pathFilterFields).passthrough().refine(exclusivePaths, exclusivePathsMessage).optional(),
      tags: z.array(z.string()).optional(),
      schedule: z.array(z.object({ cron: z.string() })).optional(),
      manual: z.boolean().default(true),
    })
    .default({ manual: true }),
  jobs: z
    .array(jobSchema)
    .min(1)
    .max(20)
    .superRefine((jobs, ctx) => {
      jobs.forEach((job, i) => {
        if (job.uses && job.steps.length > 0) {
          ctx.addIssue({ code: 'custom', message: `job "${job.id}" uses a template, so it cannot also list steps`, path: [i, 'steps'] })
        }
        if (!job.uses && job.steps.length === 0) {
          ctx.addIssue({ code: 'custom', message: `job "${job.id}" needs at least one step`, path: [i, 'steps'] })
        }
      })
    }),
})

export type PipelineDef = z.infer<typeof pipelineDefSchema>
export type PipelineJob = z.infer<typeof jobSchema>
export type PipelineStep = z.infer<typeof stepSchema>
export type JobService = z.infer<typeof jobServiceSchema>
export type JobResources = z.infer<typeof jobResourcesSchema>

/**
 * Unique ids, resolvable `needs`, and no cycles (Kahn). Throws AppError.
 * G5/G6: checked over the EXPANDED graph — a matrix cell is a job like any other,
 * and `needs: test` has to resolve to every one of them.
 */
export function validateDag(stored: PipelineDef): void {
  const def = expandJobs(stored)
  const ids = new Set<string>()
  for (const job of def.jobs) {
    if (ids.has(job.id)) throw errors.badRequest('duplicate_job', `Duplicate job id "${job.id}"`)
    ids.add(job.id)
  }
  for (const job of def.jobs) {
    for (const need of job.needs) {
      if (!ids.has(need)) throw errors.badRequest('unknown_need', `Job "${job.id}" needs unknown job "${need}"`)
      if (need === job.id) throw errors.badRequest('needs_cycle', `Job "${job.id}" needs itself`)
    }
    // service ids are hostnames inside the job network — a duplicate would make
    // one of the two unreachable, silently, at test time
    const serviceIds = new Set<string>()
    for (const service of job.services) {
      if (serviceIds.has(service.id)) {
        throw errors.badRequest('duplicate_service', `Job "${job.id}" declares service "${service.id}" twice`)
      }
      serviceIds.add(service.id)
    }
  }
  // G10 — a placed job runs as one script on somebody's host: only steps that
  // live inside the checkout, no sidecars, no files handed between jobs
  for (const job of def.jobs) {
    if (!job.placement) continue
    const outside = job.steps.find((s) => s.uses !== undefined && !PLACED_JOB_STEPS.has(s.uses))
    if (outside) {
      throw errors.badRequest(
        'placement_unsupported_step',
        `Job "${job.id}" runs on a Fleet Agent host and has a \`${outside.uses}\` step — on a host a job runs shell and ${[...PLACED_JOB_STEPS].join(', ')} only`,
      )
    }
    if (job.services.length > 0) throw errors.badRequest('placement_services', `Job "${job.id}" runs on a Fleet Agent host, which does not start sidecar services`)
    if (job.persist.length > 0 || job.attach) {
      throw errors.badRequest('placement_workspace', `Job "${job.id}" runs on a Fleet Agent host, so it cannot persist or attach a workspace`)
    }
  }
  // G9 — a job that ships (or gates) may only be narrowed by branch, tag or trigger
  for (const job of stored.jobs) {
    if (!job.if) continue
    const restricted = job.steps.some((s) => (s.uses !== undefined && SHIPPING_STEPS.has(s.uses)) || isGatingScan(s))
    const problem = checkCondition(job.if, restricted ? 'shipping' : false)
    if (problem) throw errors.badRequest('invalid_condition', `Job "${job.id}": ${problem}`)
  }
  // G12 — `attach` with nothing upstream to attach is a pipeline that LOOKS like
  // it hands files along and does not
  for (const job of def.jobs) {
    if (job.attach && upstreamJobs(def, job.id).every((id) => def.jobs.find((j) => j.id === id)!.persist.length === 0)) {
      throw errors.badRequest(
        'attach_nothing',
        `Job "${job.id}" attaches a workspace, but no job it needs persists anything`,
      )
    }
  }
  const indegree = new Map(def.jobs.map((j) => [j.id, j.needs.length]))
  const dependents = new Map<string, string[]>()
  for (const job of def.jobs) {
    for (const need of job.needs) dependents.set(need, [...(dependents.get(need) ?? []), job.id])
  }
  const ready = def.jobs.filter((j) => j.needs.length === 0).map((j) => j.id)
  let visited = 0
  while (ready.length > 0) {
    const id = ready.pop()!
    visited++
    for (const dep of dependents.get(id) ?? []) {
      const left = indegree.get(dep)! - 1
      indegree.set(dep, left)
      if (left === 0) ready.push(dep)
    }
  }
  if (visited !== def.jobs.length) {
    throw errors.badRequest('needs_cycle', 'Pipeline `needs` graph contains a cycle')
  }
}

/**
 * Every job `jobId` transitively needs, nearest first, each once. Assumes the
 * graph's ids resolve (`validateDag` checks that before it asks); a cycle
 * terminates because each id is visited once.
 */
export function upstreamJobs(def: Pick<PipelineDef, 'jobs'>, jobId: string): string[] {
  const byId = new Map(def.jobs.map((j) => [j.id, j]))
  const out: string[] = []
  const seen = new Set<string>([jobId])
  let frontier = [...(byId.get(jobId)?.needs ?? [])]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const id of frontier) {
      if (seen.has(id)) continue
      seen.add(id)
      out.push(id)
      next.push(...(byId.get(id)?.needs ?? []))
    }
    frontier = next
  }
  return out
}

/** GH-Actions spellings → canonical PipelineDef, validated + DAG-checked. */
export function normalizePipelineDef(raw: unknown): PipelineDef {
  const doc = (raw ?? {}) as Record<string, any>

  const trig = doc.triggers ?? doc.on ?? {}
  const triggers: Record<string, unknown> = {}
  if (trig.push) triggers.push = { branches: trig.push.branches ?? ['*'], ...normalizePathFilter(trig.push) }
  const pr = trig.pullRequest ?? trig.pull_request
  if (pr) {
    const { 'paths-ignore': _ignored, ...rest } = pr as Record<string, unknown>
    triggers.pullRequest = { ...rest, ...normalizePathFilter(pr) }
  }
  if (trig.tags) triggers.tags = trig.tags
  // GH spelling: on.push.tags
  if (trig.push?.tags) triggers.tags = trig.push.tags
  if (trig.schedule) triggers.schedule = trig.schedule
  // manual defaults true; explicit `manual: false` disables it
  triggers.manual = trig.manual ?? true

  const jobsRaw = doc.jobs ?? []
  const jobs = Array.isArray(jobsRaw)
    ? jobsRaw.map((j: Record<string, any>) => normalizeJob(j.id, j))
    : Object.entries(jobsRaw as Record<string, Record<string, any>>).map(([id, j]) => normalizeJob(id, j))

  const def = pipelineDefSchema.parse({ triggers, jobs })
  validateDag(def)
  return def
}

/** GH spells it `paths-ignore`; absent stays absent so a stored definition round-trips unchanged. */
function normalizePathFilter(t: unknown): Record<string, unknown> {
  if (!t || typeof t !== 'object') return {}
  const f = t as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (f.paths !== undefined) out.paths = f.paths
  const ignore = f.pathsIgnore ?? f['paths-ignore']
  if (ignore !== undefined) out.pathsIgnore = ignore
  return out
}

function normalizeJob(id: string | undefined, j: Record<string, any>): Record<string, unknown> {
  const needs = j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]
  // GH Actions spells services as a map keyed by id; a list is also accepted
  const servicesRaw = j.services ?? []
  const services = Array.isArray(servicesRaw)
    ? servicesRaw.map((sv: Record<string, any>) => normalizeService(sv.id, sv))
    : Object.entries(servicesRaw as Record<string, Record<string, any>>).map(([sid, sv]) => normalizeService(sid, sv))
  return {
    id,
    name: j.name,
    ...normalizeRunsOn(j.runsOn ?? j['runs-on'], j.placement),
    needs,
    services,
    resources: normalizeResources(j.resources),
    persist: j.persist,
    attach: j.attach,
    // GH spelling: `strategy.matrix`
    matrix: j.matrix ?? j.strategy?.matrix,
    parallelism: j.parallelism,
    if: j.if === undefined || j.if === null ? undefined : String(j.if),
    uses: j.uses,
    with: j.with,
    // GH spelling: `permissions: { id-token: write }` is how a workflow asks for a token
    oidc: j.oidc ?? (j.permissions?.['id-token'] === 'write' ? true : undefined),
    steps: (j.steps ?? []).map((s: Record<string, any>) => ({
      name: s.name,
      uses: ghActionBuiltin(s.uses),
      run: s.run,
      env: s.env,
      with: s.with,
      // GH spelling: `if: always()` — the shipped flag; any other `if` is G9's condition
      always: s.always ?? isAlwaysOnly(s.if),
      if: s.if === undefined || s.if === null || isAlwaysOnly(s.if) ? undefined : String(s.if),
      // GH spells the cap in minutes and has no retry of its own
      timeoutSeconds:
        s.timeoutSeconds ??
        (s['timeout-minutes'] === undefined ? undefined : Math.max(1, Math.round(Number(s['timeout-minutes']) * 60))),
      retry: normalizeRetry(s.retry),
      continueOnError: s.continueOnError ?? s['continue-on-error'] ?? false,
    })),
  }
}

/**
 * G10 spellings of "where":
 *   runs-on: node-20                         the platform runner (as before)
 *   runs-on: { image: cuda-12, on: { label: gpu }, gpus: all }
 *   runs-on: [self-hosted, gpu]              GitHub's: the bare host with that label
 */
function normalizeRunsOn(raw: unknown, placement: unknown): Record<string, unknown> {
  if (placement !== undefined) return { runsOn: typeof raw === 'string' ? raw : undefined, placement }
  if (Array.isArray(raw)) {
    const labels = raw.map(String).filter((l) => l !== 'self-hosted')
    if (raw.map(String).includes('self-hosted')) {
      return { placement: { label: labels[labels.length - 1] ?? 'self-hosted', container: false } }
    }
    return { runsOn: labels[0] }
  }
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, any>
    const on = r.on ?? {}
    return {
      runsOn: r.image,
      placement: { label: on.label, node: on.node, container: r.image !== undefined, gpus: r.gpus },
    }
  }
  return { runsOn: raw }
}

function normalizeRetry(retry: unknown): Record<string, unknown> | undefined {
  if (retry === undefined || retry === null) return undefined
  // `retry: 3` is the spelling people reach for first
  if (typeof retry === 'number') return { attempts: retry }
  const r = retry as Record<string, any>
  return {
    attempts: r.attempts ?? r.maxAttempts ?? r['max-attempts'],
    backoffSeconds: r.backoffSeconds ?? r['backoff-seconds'] ?? r.backoff,
  }
}

function normalizeResources(resources: unknown): Record<string, unknown> | undefined {
  if (resources === undefined || resources === null) return undefined
  const r = resources as Record<string, any>
  return {
    cpus: r.cpus ?? r.cpu,
    memoryMb: r.memoryMb ?? r['memory-mb'] ?? r.memory,
    diskMb: r.diskMb ?? r['disk-mb'] ?? r.disk,
  }
}

function normalizeService(id: string | undefined, sv: Record<string, any>): Record<string, unknown> {
  const command = sv.command ?? sv.cmd
  const ready = sv.ready ?? (sv.options?.healthcheck ? { healthcheck: true } : undefined)
  return {
    id,
    image: sv.image,
    env: sv.env ?? {},
    // GH spells ports as "5432:5432"; only the container port matters to us
    ports: (sv.ports ?? []).map((p: unknown) => Number.parseInt(String(p).split(':').pop() ?? '', 10)).filter(Number.isFinite),
    command: command === undefined ? [] : Array.isArray(command) ? command : [String(command)],
    ready,
  }
}

export function parsePipelineYaml(text: string): PipelineDef {
  let doc: unknown
  try {
    doc = parseYaml(text)
  } catch (err) {
    throw errors.badRequest('invalid_pipeline_yaml', `Pipeline YAML parse error: ${(err as Error).message}`)
  }
  try {
    return normalizePipelineDef(doc)
  } catch (err) {
    if (err instanceof z.ZodError) {
      throw errors.badRequest('invalid_pipeline_def', `Invalid pipeline definition: ${err.errors[0]?.message ?? 'shape mismatch'}`, {
        issues: err.errors.slice(0, 5),
      })
    }
    throw err
  }
}

// ---- project / connection API shapes (§12.1–12.2) ----------------------------

export const createGitConnectionSchema = z.object({
  provider: z.enum(['github', 'gitlab', 'bitbucket']),
  authType: z.enum(['oauth', 'pat']),
  /** OAuth access token or PAT — write-only, stored in the vault */
  token: z.string().min(1).max(4096),
  /**
   * Bitbucket only: the Atlassian account email an API token is paired with.
   * Present → Basic auth; absent → the token is sent as Bearer (access tokens).
   */
  username: z.string().trim().min(1).max(320).optional(),
  baseUrl: z.string().url().optional(),
})

export const branchRuleSchema = z.object({
  pattern: z.string().min(1).max(200),
  environment: z.string().min(1).max(100),
  autoDeploy: z.boolean().default(false),
})

export const pipelineSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('yaml'), path: z.string().min(1).max(500).default('.ibrahim/pipeline.yml') }),
  z.object({ type: z.literal('visual'), definition: z.unknown() }),
])

export const createProjectSchema = z.object({
  name: z.string().min(1).max(200),
  gitConnectionId: z.string().uuid(),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'repo must be "org/name"'),
  defaultBranch: z.string().min(1).max(200).default('main'),
  pipelineSource: pipelineSourceSchema.default({ type: 'yaml', path: '.ibrahim/pipeline.yml' }),
  branchRules: z.array(branchRuleSchema).max(50).default([]),
  team: z.string().max(200).optional(),
  concurrencyLimit: z.number().int().min(1).max(20).default(1),
  autoCancelSuperseded: z.boolean().default(true),
})

export const patchProjectSchema = createProjectSchema.partial().extend({
  framework: z.string().max(100).nullable().optional(),
})

export type BranchRule = z.infer<typeof branchRuleSchema>
export type PipelineSource = z.infer<typeof pipelineSourceSchema>

/** Glob-ish branch pattern: `*` matches any run of chars (`main`, `feature/*`, `release-*`). */
export function matchesPattern(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`)
  return re.test(value)
}

export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ---- domains / firewall / analytics ------------------------------------------

export const createDomainSchema = z.object({
  domain: z
    .string()
    .min(3)
    .max(253)
    .regex(/^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i, 'invalid domain'),
  branch: z.string().min(1).max(200).default('main'),
})

export const createFirewallRuleSchema = z.object({
  name: z.string().min(1).max(200),
  matchType: z.enum(['ip', 'country', 'path', 'ua']),
  matchValue: z.string().min(1).max(500),
  action: z.enum(['block', 'allow', 'challenge']),
  active: z.boolean().default(true),
})

export const patchFirewallRuleSchema = createFirewallRuleSchema.partial()

export const beaconSchema = z.object({
  path: z.string().min(1).max(2000),
  referrer: z.string().max(2000).optional(),
  visitorId: z.string().max(128).optional(),
  device: z.string().max(50).optional(),
  browser: z.string().max(50).optional(),
  country: z.string().max(2).optional(),
})

export const analyticsRangeSchema = z.object({ range: z.enum(['7d', '30d', '90d']).default('7d') })
