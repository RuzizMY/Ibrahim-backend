import { and, desc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { loadTestRuns, loadTests } from '../../db/schema/loadtests.js'
import { errors } from '../../lib/errors.js'
import { regressions } from '../loadtests/compare.js'
import type { RunSummary, ThresholdResult } from '../loadtests/engine.js'
import type { GeneratorRecord } from '../loadtests/merge.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * K6_TESTING L3 × PLAN_9 — the performance test read tools.
 *
 * "Why did the load test fail" has three honest answers and the run row holds
 * all of them: a threshold was crossed (which one), a check failed (which
 * assertion, how often), or the run never produced a result (the error
 * sentence, the tail of the engine's output). `getLoadTestRun` returns those,
 * and — when the test has a baseline — what got slower against it, computed by
 * the same rules a pipeline gate applies.
 *
 * Reads only. Starting a run generates traffic at somebody's system; that stays
 * a button a person presses, a pipeline step somebody reviewed, or a workflow
 * somebody wrote — never something a model decides mid-conversation.
 *
 * Withheld on purpose: the test's variables and the request bodies (they are
 * where credentials get pasted), the compiled program, and the live series
 * (900 points would spend the turn's budget to say what the summary says).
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

type RunRow = typeof loadTestRuns.$inferSelect
type TestRow = typeof loadTests.$inferSelect

async function resolveTest(ctx: ToolContext, ref: string): Promise<TestRow> {
  const key = ref.trim()
  const [row] = await db
    .select()
    .from(loadTests)
    .where(and(eq(loadTests.workspaceId, ctx.workspaceId), UUID_RE.test(key) ? eq(loadTests.id, key) : eq(loadTests.name, key)))
    .limit(1)
  if (!row) throw errors.notFound('performance test', key)
  return row
}

const runBrief = (run: RunRow) => {
  const summary = run.summary as RunSummary | null
  return {
    runId: run.id,
    test: run.testName,
    number: run.number,
    status: run.status,
    trigger: run.trigger,
    environment: (run.definition as { environment?: string } | null)?.environment ?? null,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    requests: summary?.requests ?? null,
    p95Ms: summary?.latency.p95 ?? null,
    errorRatePercent: summary ? summary.failedRate * 100 : null,
    peakUsers: summary?.vusMax ?? null,
    error: run.error,
  }
}

// ---- tests ------------------------------------------------------------------------------------

const listLoadTestsInput = z.object({ limit: limitSchema })

const listLoadTests: AssistantTool<z.infer<typeof listLoadTestsInput>> = {
  name: 'listLoadTests',
  description:
    'List the performance (load) tests in this workspace: name, what each one targets, how much load it applies, whether it has a baseline, and how its latest run went. ' +
    'Each row carries the name listLoadTestRuns takes.',
  risk: 'read',
  input: listLoadTestsInput,
  parameters: objectSchema({ limit: limitField('how many tests to return (default 20)') }),
  async run(ctx, input) {
    const tests = await db
      .select()
      .from(loadTests)
      .where(eq(loadTests.workspaceId, ctx.workspaceId))
      .orderBy(desc(loadTests.updatedAt))
      .limit(clampLimit(input.limit))
    const ids = tests.map((t) => t.id)
    const latest = new Map<string, RunRow>()
    if (ids.length > 0) {
      const runs = await db
        .selectDistinctOn([loadTestRuns.testId])
        .from(loadTestRuns)
        .where(and(eq(loadTestRuns.workspaceId, ctx.workspaceId), inArray(loadTestRuns.testId, ids)))
        .orderBy(loadTestRuns.testId, desc(loadTestRuns.number))
      for (const run of runs) latest.set(run.testId, run)
    }
    return {
      items: tests.map((test) => {
        const def = (test.definition ?? {}) as {
          environment?: string
          target?: { baseUrl?: string }
          steps?: unknown[]
          load?: { startVus?: number; stages?: Array<{ seconds: number; target: number }> }
        }
        const stages = def.load?.stages ?? []
        const last = latest.get(test.id)
        return {
          testId: test.id,
          name: test.name,
          mode: test.mode,
          environment: def.environment ?? null,
          target: def.target?.baseUrl ?? null,
          steps: test.mode === 'builder' ? (def.steps?.length ?? 0) : null,
          // a script decides its own load; saying 0 users would be wrong
          peakUsers: test.mode === 'builder' ? Math.max(def.load?.startVus ?? 0, ...stages.map((s) => s.target)) : null,
          durationSeconds: test.mode === 'builder' ? stages.reduce((sum, s) => sum + s.seconds, 0) : null,
          hasBaseline: test.baselineRunId !== null,
          lastRun: last ? runBrief(last) : null,
        }
      }),
    }
  },
  cite: () => [],
}

// ---- runs -------------------------------------------------------------------------------------

const RUN_FILTERS = ['active', 'passed', 'failed'] as const

const listLoadTestRunsInput = z.object({
  test: z.string().min(1).max(200).optional(),
  status: z.enum(RUN_FILTERS).optional(),
  limit: limitSchema,
})

const listLoadTestRuns: AssistantTool<z.infer<typeof listLoadTestRunsInput>> = {
  name: 'listLoadTestRuns',
  description:
    'List performance test runs, newest first — for one test when you name it, otherwise across the workspace. ' +
    'Use status "failed" for runs that failed, crossed a threshold, timed out or were cancelled. Each row carries the run id getLoadTestRun takes.',
  risk: 'read',
  input: listLoadTestRunsInput,
  parameters: objectSchema({
    test: { type: 'string', description: 'test name or id; omit for every test' },
    status: { type: 'string', enum: [...RUN_FILTERS], description: 'only runs in this state' },
    limit: limitField('how many runs to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(loadTestRuns.workspaceId, ctx.workspaceId)]
    if (input.test) conds.push(eq(loadTestRuns.testId, (await resolveTest(ctx, input.test)).id))
    if (input.status === 'active') conds.push(inArray(loadTestRuns.status, ['queued', 'validating', 'starting', 'running', 'stopping']))
    if (input.status === 'passed') conds.push(eq(loadTestRuns.status, 'completed'))
    if (input.status === 'failed') conds.push(inArray(loadTestRuns.status, ['failed', 'threshold_failed', 'timeout', 'cancelled']))
    const rows = await db
      .select()
      .from(loadTestRuns)
      .where(and(...conds))
      .orderBy(desc(loadTestRuns.createdAt), desc(loadTestRuns.id))
      .limit(clampLimit(input.limit))
    return { items: rows.map(runBrief) }
  },
  cite: () => [],
}

// ---- one run ----------------------------------------------------------------------------------

const getLoadTestRunInput = z.object({ runId: z.string().uuid() })

const getLoadTestRun: AssistantTool<z.infer<typeof getLoadTestRunInput>> = {
  name: 'getLoadTestRun',
  description:
    'One performance test run in full: its result (requests, latency percentiles, error rate), every threshold and whether it held, the checks that failed and how often, ' +
    'the slowest steps, response status codes, what it was watching, what got slower against the baseline, and — when it did not finish — the error and the end of the engine output.',
  risk: 'read',
  input: getLoadTestRunInput,
  parameters: objectSchema({ runId: { type: 'string', description: 'run id from listLoadTestRuns' } }, ['runId']),
  async run(ctx, input) {
    const [run] = await db
      .select()
      .from(loadTestRuns)
      .where(and(eq(loadTestRuns.id, input.runId), eq(loadTestRuns.workspaceId, ctx.workspaceId)))
      .limit(1)
    if (!run) throw errors.notFound('performance test run', input.runId)
    const summary = run.summary as RunSummary | null
    const thresholds = (run.thresholds as ThresholdResult[] | null) ?? []
    const def = (run.definition ?? {}) as { target?: { baseUrl?: string }; watch?: Record<string, unknown> }

    // null = not compared (no baseline, or this run is it) — distinct from [] = compared, nothing worse
    let againstBaseline: { baselineRun: number; worse: string[] } | null = null
    const [test] = await db
      .select({ baselineRunId: loadTests.baselineRunId })
      .from(loadTests)
      .where(and(eq(loadTests.id, run.testId), eq(loadTests.workspaceId, ctx.workspaceId)))
      .limit(1)
    if (summary && test?.baselineRunId && test.baselineRunId !== run.id) {
      const [base] = await db
        .select({ number: loadTestRuns.number, summary: loadTestRuns.summary })
        .from(loadTestRuns)
        .where(and(eq(loadTestRuns.id, test.baselineRunId), eq(loadTestRuns.workspaceId, ctx.workspaceId)))
        .limit(1)
      if (base?.summary) {
        againstBaseline = { baselineRun: base.number, worse: regressions(base.summary as RunSummary, summary).map((r) => r.text) }
      }
    }

    const finished = summary !== null
    const generators = ((run.generators ?? []) as GeneratorRecord[]) ?? []
    const logs = (run.logs as Array<{ stream: string; line: string }> | null) ?? []
    return {
      ...runBrief(run),
      href: `/performance/runs/${run.id}`,
      target: def.target?.baseUrl ?? null,
      loadGenerator: run.runnerLabel,
      // L4: a distributed run — who carried what share, and how each ended. A
      // merged percentile is an estimate or an upper bound, and the answer says which.
      ...(generators.length > 1
        ? {
            loadGenerators: generators.map((g) => ({ name: g.label, share: g.share, ended: g.status, error: g.error, own: g.result })),
            mergedPercentiles: summary?.merged?.percentiles ?? null,
          }
        : {}),
      watching: def.watch ?? null,
      latencyMs: summary?.latency ?? null,
      requestsPerSecond: summary?.rps ?? null,
      thresholds: thresholds.map((t) => ({ rule: t.label, held: t.ok })),
      failedChecks: (summary?.checks.items ?? [])
        .filter((c) => c.fails > 0)
        .sort((a, b) => b.fails - a.fails)
        .slice(0, 20)
        .map((c) => ({ check: c.name, failed: c.fails, of: c.passes + c.fails })),
      slowestSteps: [...(summary?.steps ?? [])]
        .sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0))
        .slice(0, 10)
        .map((s) => ({ step: s.name, requests: s.requests, p95Ms: s.p95, errorRatePercent: s.failedRate == null ? null : s.failedRate * 100 })),
      statusCodes: summary?.statusCodes ?? null,
      againstBaseline,
      // the output is only evidence when there is no result; with one it is noise
      outputTail: finished ? null : logs.slice(-25).map((l) => l.line),
    }
  },
  cite: (_input, output) => {
    const run = output as { runId: string; number: number; test: string; href: string }
    return [{ kind: 'document' as const, label: `${run.test} #${run.number}`, href: run.href, resourceId: run.runId }]
  },
}

export const ASSISTANT_LOADTEST_TOOLS: AssistantTool<never>[] = [
  listLoadTests,
  listLoadTestRuns,
  getLoadTestRun,
] as unknown as AssistantTool<never>[]
