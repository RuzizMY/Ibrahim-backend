import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { loadTestRuns, loadTests } from '../../db/schema/loadtests.js'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { assertPublicTarget } from '../../lib/ssrf.js'
import { vault } from '../../lib/vault.js'
import { getQueue } from '../../queue/index.js'
import { loadUpload } from '../datasets/uploads.js'
import { k6Engine } from './k6.js'
import { sharesOf, splitProblem, type GeneratorRecord } from './merge.js'
import { PLATFORM_RUNNER_LABEL, loadRunner, pickRunner } from './runners.js'
import { assertApprovedTarget } from './targets.js'
import {
  builderRequirements,
  declaredHosts,
  definitionProblems,
  definitionSchema,
  limitsFor,
  loadRequirements,
  tokenUrlOf,
  usesBrowser,
  type GeneratorChoice,
  type RunLimits,
  type TestDefinition,
  type TestMode,
} from './schemas.js'

export type LoadTestRow = typeof loadTests.$inferSelect
export type LoadTestRunRow = typeof loadTestRuns.$inferSelect

/** A run that still holds (or is about to hold) a load generator. */
export const ACTIVE_STATUSES = ['queued', 'validating', 'starting', 'running', 'stopping'] as const
export const isActive = (status: string): boolean => (ACTIVE_STATUSES as readonly string[]).includes(status)

/** Cooperative cancel flag — the worker checks it on every poll and removes the container. */
export const loadTestCancelKey = (runId: string): string => `lt:cancel:${runId}`
export const loadTestChannel = (runId: string): string => `loadtest-run:${runId}`

export async function loadTest(workspaceId: string, id: string): Promise<LoadTestRow> {
  const [row] = await db
    .select()
    .from(loadTests)
    .where(and(eq(loadTests.id, id), eq(loadTests.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('performance test', id)
  return row
}

export async function loadRun(workspaceId: string, id: string): Promise<LoadTestRunRow> {
  const [row] = await db
    .select()
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.id, id), eq(loadTestRuns.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('performance test run', id)
  return row
}

/** Postgres unique-violation → a named 409, not a 500. */
export const isUniqueViolation = (e: unknown): boolean =>
  !!e && typeof e === 'object' && (e as { code?: string }).code === '23505'

/** A stored definition, read through the schema so a row written before a field existed still has it. */
export const definitionOf = (row: { definition: unknown }): TestDefinition => definitionSchema.parse(row.definition)

export interface ValidationReport {
  ok: boolean
  problems: Array<{ path: string; message: string }>
  /** the program that would run — the generated scenario, or the script as typed */
  script: string
  /** builder mode: what the profile asks for. Script mode: null, the engine reports it at run time */
  requirements: { maxVus: number; durationSeconds: number; browserVus?: number } | null
  limits: RunLimits
  /** L5: a run of this test starts a browser */
  browser: boolean
}

/**
 * Everything that can be said about a test without a Docker host. A script's own
 * load profile is NOT knowable here — it is whatever the program computes — so
 * for script mode the caps are enforced by the worker, from the engine's own
 * inspection, before any load is generated.
 */
export function validateTest(mode: TestMode, definition: TestDefinition, script: string): ValidationReport {
  const limits = limitsFor(definition.environment)
  const problems = definitionProblems(mode, definition, script)
  let requirements: ValidationReport['requirements'] = null
  if (mode === 'builder') {
    requirements = builderRequirements(definition)
    if ((requirements.browserVus ?? 0) > (limits.maxBrowserVus ?? 0)) {
      problems.push({
        path: 'browser.vus',
        message: `${requirements.browserVus} browsers is past the ${limits.maxBrowserVus} allowed for ${definition.environment} — one browser user is a whole browser`,
      })
    }
    if (requirements.maxVus > limits.maxVus) {
      problems.push({
        path: 'load',
        message: `${requirements.maxVus} virtual users is past the ${limits.maxVus} allowed for ${definition.environment}`,
      })
    }
    if (requirements.durationSeconds > limits.maxDurationSeconds) {
      problems.push({
        path: 'load',
        message: `${requirements.durationSeconds}s is past the ${limits.maxDurationSeconds}s allowed for ${definition.environment}`,
      })
    }
  }
  const compiled = problems.length === 0 || mode === 'script' ? k6Engine.compile({ mode, definition, script }) : null
  return { ok: problems.length === 0, problems, script: compiled?.source ?? '', requirements, limits, browser: usesBrowser(mode, definition, script) }
}

/**
 * L4 — a list of generators as it may be stored on a test or sent with a run.
 * One entry is not "distributed", it is a runner choice, and belongs in
 * `runnerId`; the same runner twice is one host doing the work of one.
 */
export async function assertGenerators(workspaceId: string, generators: GeneratorChoice[]): Promise<void> {
  if (generators.length === 0) return
  if (generators.length === 1) {
    throw errors.badRequest('one_generator', 'A single load generator is chosen as the runner, not as a list of one')
  }
  if (generators.length > config.LOADTEST_MAX_GENERATORS) {
    throw errors.badRequest(
      'too_many_generators',
      `A run can be spread across at most ${config.LOADTEST_MAX_GENERATORS} load generators (${generators.length} chosen)`,
    )
  }
  const seen = new Set<string>()
  for (const g of generators) {
    const key = g.runnerId ?? 'platform'
    if (seen.has(key)) throw errors.badRequest('generator_repeated', 'The same load generator is listed twice — give it a larger weight instead')
    seen.add(key)
    if (g.runnerId) await loadRunner(workspaceId, g.runnerId)
  }
}

export interface StartRunInput {
  test: LoadTestRow
  userId: string | null
  runnerId?: string | null
  /** this run only; absent follows the test's own list */
  generators?: GeneratorChoice[]
  confirmProduction?: boolean
  trigger?: string
}

/** Validate, snapshot, number and enqueue one run. */
export async function startRun(input: StartRunInput): Promise<LoadTestRunRow> {
  const { test } = input
  const definition = definitionOf(test)
  const mode = test.mode as TestMode

  const report = validateTest(mode, definition, test.script)
  if (!report.ok) {
    throw errors.badRequest('test_invalid', report.problems[0]!.message, { problems: report.problems })
  }
  // Production is the one environment where "I pressed Run" is not enough. The
  // confirmation is a field on the request, so a script calling the API has to
  // say it too — a checkbox only the browser enforces would be decorative.
  if (definition.environment === 'production' && input.confirmProduction !== true) {
    throw errors.badRequest(
      'production_confirmation_required',
      'This test targets production. Confirm that it will generate real traffic to run it.',
    )
  }
  // Early and readable: the engine would refuse the same address at dial time,
  // but as a thousand failed requests rather than one sentence.
  if (definition.target.baseUrl) {
    // L3: before asking whether the address is reachable, ask whether it is this
    // workspace's to load. Every way a run starts — the button, a pipeline step,
    // a workflow, the API — comes through here, so there is one place to refuse.
    await assertApprovedTarget(test.workspaceId, definition.target.baseUrl)
    await assertPublicTarget(new URL(definition.target.baseUrl), test.workspaceId)
  }
  if (mode === 'builder') {
    // the token endpoint is the one other address a builder test calls
    const tokenUrl = tokenUrlOf(definition)
    if (tokenUrl) await assertPublicTarget(new URL(tokenUrl), test.workspaceId)
    // a missing file is one sentence now, not a failed run a minute from now
    if (definition.data) await loadUpload(test.workspaceId, definition.data.uploadRef)
  }
  if (report.browser || (mode === 'script' && config.LOADTEST_SCRIPT_HOST_ALLOWLIST)) {
    // L4: a script reaches the hosts it declares and no others, so every one of
    // them is a place this run puts load — and is held to the same two questions
    // the target is. (The target's own host was asked above.) L5: a browser is
    // held to the same list in either mode.
    for (const host of declaredHosts(definition).slice(definition.target.baseUrl ? 1 : 0)) {
      await assertApprovedTarget(test.workspaceId, `https://${host}`)
      await assertPublicTarget(new URL(`https://${host}`), test.workspaceId)
    }
  }

  const [{ active } = { active: 0 }] = await db
    .select({ active: sql<number>`count(*)::int` })
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.workspaceId, test.workspaceId), inArray(loadTestRuns.status, [...ACTIVE_STATUSES])))
  if (active >= config.LOADTEST_MAX_CONCURRENT_RUNS) {
    throw errors.conflict(
      'too_many_runs',
      `${active} performance test${active === 1 ? ' is' : 's are'} already running in this workspace (limit ${config.LOADTEST_MAX_CONCURRENT_RUNS}). Wait for one to finish, or cancel it.`,
    )
  }

  // Who carries it. A list on the request wins, then a runner on the request
  // (one generator, whatever the test says), then the test's own list, then its
  // runner. Checked again here, not only on save: a runner may have been deleted.
  const chosen = input.generators ?? (input.runnerId !== undefined ? [] : ((test.generators ?? []) as GeneratorChoice[]))
  await assertGenerators(test.workspaceId, chosen)
  // L5: what a browser measured cannot be merged, and its guard is proved per
  // host — one place to watch the page from
  if (report.browser && chosen.length > 1) {
    throw errors.badRequest('browser_one_generator', 'A test that drives a browser runs on one load generator. Choose one, or remove the browser steps.')
  }
  let generators: GeneratorRecord[] = []
  if (chosen.length > 1) {
    const weights = chosen.map((g) => g.weight)
    // knowable now for a builder profile; a script's is whatever it computes, and the worker asks
    const split = report.requirements ? splitProblem(report.requirements.maxVus, weights) : null
    if (split) throw errors.badRequest('load_too_small_to_split', split)
    const shares = sharesOf(weights)
    generators = await Promise.all(
      chosen.map(async (g, i) => {
        const row = g.runnerId ? await loadRunner(test.workspaceId, g.runnerId) : null
        return {
          runnerId: g.runnerId,
          label: row?.name ?? PLATFORM_RUNNER_LABEL,
          kind: row?.kind ?? 'platform',
          weight: g.weight,
          share: shares[i]!,
          status: 'pending',
          error: null,
          result: null,
        }
      }),
    )
  }
  const runner =
    generators.length > 0 ? null : await pickRunner(test.workspaceId, input.runnerId === undefined ? test.runnerId : input.runnerId)

  // per-test sequence; the unique index is the arbiter when two runs start at once
  for (let attempt = 0; attempt < 5; attempt++) {
    const [{ next } = { next: 1 }] = await db
      .select({ next: sql<number>`coalesce(max(${loadTestRuns.number}), 0)::int + 1` })
      .from(loadTestRuns)
      .where(eq(loadTestRuns.testId, test.id))
    try {
      const [run] = await db
        .insert(loadTestRuns)
        .values({
          workspaceId: test.workspaceId,
          testId: test.id,
          number: next,
          status: 'queued',
          trigger: input.trigger ?? 'manual',
          testVersion: test.version,
          testName: test.name,
          mode: test.mode,
          definition,
          script: report.script,
          engine: k6Engine.id,
          engineImage: k6Engine.image(report.browser),
          runnerId: runner?.id ?? null,
          // several generators read as one line wherever a run names where it ran
          runnerLabel: generators.length > 0 ? generators.map((g) => g.label).join(' + ') : (runner?.name ?? PLATFORM_RUNNER_LABEL),
          generators,
          limits: report.limits,
          createdBy: input.userId,
        })
        .returning()
      if (!run) throw errors.internal('run insert failed')
      await getQueue('loadtest-runs').add(
        'loadtest-run',
        { meta: { workspaceId: test.workspaceId, enqueuedAt: new Date().toISOString() }, runId: run.id },
        // one attempt: a retried load test is a second burst of traffic nobody asked for
        { attempts: 1, removeOnComplete: 200, removeOnFail: 200 },
      )
      return run
    } catch (e) {
      if (!isUniqueViolation(e)) throw e
    }
  }
  throw errors.conflict('run_number_conflict', 'Could not number the run — try again')
}

// ---- serialization ------------------------------------------------------------------

export async function serializeTest(row: LoadTestRow) {
  const keys = await vault.listKeys('load_test', row.id)
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description,
    mode: row.mode,
    definition: definitionOf(row),
    script: row.script,
    runnerId: row.runnerId,
    generators: (row.generators ?? []) as GeneratorChoice[],
    version: row.version,
    baselineRunId: row.baselineRunId,
    /** names only — a secret's value is never returned */
    secretKeys: keys.map((k) => k.key).sort(),
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** The list shape: everything a row in a table needs, none of the heavy columns. */
export const serializeRunBrief = (row: LoadTestRunRow) => ({
  id: row.id,
  testId: row.testId,
  number: row.number,
  status: row.status,
  trigger: row.trigger,
  testName: row.testName,
  testVersion: row.testVersion,
  mode: row.mode,
  environment: (row.definition as { environment?: string } | null)?.environment ?? 'custom',
  engine: row.engine,
  runnerId: row.runnerId,
  runnerLabel: row.runnerLabel,
  summary: row.summary,
  thresholds: row.thresholds,
  error: row.error,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
})

export const serializeRun = (row: LoadTestRunRow) => ({
  ...serializeRunBrief(row),
  definition: row.definition,
  script: row.script,
  engineImage: row.engineImage,
  limits: row.limits,
  /** L4: one entry per load generator of a distributed run; empty for a run with one */
  generators: (row.generators ?? []) as GeneratorRecord[],
  series: row.series,
  logs: row.logs,
})

/**
 * L2 — the run this one is compared against: the test's chosen baseline, as the
 * brief shape (its summary, not its series). Null when none is chosen, when it
 * was deleted, or when the run IS the baseline — a run is not its own regression.
 */
export async function baselineFor(run: LoadTestRunRow): Promise<ReturnType<typeof serializeRunBrief> | null> {
  const [test] = await db
    .select({ baselineRunId: loadTests.baselineRunId })
    .from(loadTests)
    .where(and(eq(loadTests.id, run.testId), eq(loadTests.workspaceId, run.workspaceId)))
    .limit(1)
  if (!test?.baselineRunId || test.baselineRunId === run.id) return null
  const [row] = await db
    .select()
    .from(loadTestRuns)
    .where(and(eq(loadTestRuns.id, test.baselineRunId), eq(loadTestRuns.workspaceId, run.workspaceId)))
    .limit(1)
  return row ? serializeRunBrief(row) : null
}
