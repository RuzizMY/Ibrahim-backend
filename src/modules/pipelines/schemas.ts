import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'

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

export const stepSchema = z
  .object({
    name: z.string().max(200).optional(),
    uses: z.enum(BUILTIN_STEPS).optional(),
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

export const jobSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  name: z.string().max(200).optional(),
  runsOn: z.string().max(200).default('node-20'),
  needs: z.array(z.string()).default([]),
  services: z.array(jobServiceSchema).max(8).default([]),
  resources: jobResourcesSchema.optional(),
  steps: z.array(stepSchema).min(1).max(50),
})

export const pipelineDefSchema = z.object({
  triggers: z
    .object({
      push: z.object({ branches: z.array(z.string()).default(['*']) }).optional(),
      pullRequest: z.object({}).passthrough().optional(),
      tags: z.array(z.string()).optional(),
      schedule: z.array(z.object({ cron: z.string() })).optional(),
      manual: z.boolean().default(true),
    })
    .default({ manual: true }),
  jobs: z.array(jobSchema).min(1).max(20),
})

export type PipelineDef = z.infer<typeof pipelineDefSchema>
export type PipelineJob = z.infer<typeof jobSchema>
export type PipelineStep = z.infer<typeof stepSchema>
export type JobService = z.infer<typeof jobServiceSchema>
export type JobResources = z.infer<typeof jobResourcesSchema>

/** Unique ids, resolvable `needs`, and no cycles (Kahn). Throws AppError. */
export function validateDag(def: PipelineDef): void {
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

/** GH-Actions spellings → canonical PipelineDef, validated + DAG-checked. */
export function normalizePipelineDef(raw: unknown): PipelineDef {
  const doc = (raw ?? {}) as Record<string, any>

  const trig = doc.triggers ?? doc.on ?? {}
  const triggers: Record<string, unknown> = {}
  if (trig.push) triggers.push = { branches: trig.push.branches ?? ['*'] }
  if (trig.pullRequest ?? trig.pull_request) triggers.pullRequest = trig.pullRequest ?? trig.pull_request ?? {}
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
    runsOn: j.runsOn ?? j['runs-on'] ?? undefined,
    needs,
    services,
    resources: normalizeResources(j.resources),
    steps: (j.steps ?? []).map((s: Record<string, any>) => ({
      name: s.name,
      uses: s.uses,
      run: s.run,
      env: s.env,
      with: s.with,
      // GH spelling: `if: always()`
      always: s.always ?? /^\s*always\(\s*\)\s*$/.test(String(s.if ?? '')),
      // GH spells the cap in minutes and has no retry of its own
      timeoutSeconds:
        s.timeoutSeconds ??
        (s['timeout-minutes'] === undefined ? undefined : Math.max(1, Math.round(Number(s['timeout-minutes']) * 60))),
      retry: normalizeRetry(s.retry),
      continueOnError: s.continueOnError ?? s['continue-on-error'] ?? false,
    })),
  }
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
