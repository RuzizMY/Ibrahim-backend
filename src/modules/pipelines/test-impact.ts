import { and, desc, eq, inArray, lt, ne, sql } from 'drizzle-orm'
import type { estypes } from '@elastic/elasticsearch'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { pipelineRuns, testRuns } from '../../db/schema/pipelines.js'
import { esClient } from '../../events/index.js'
import { TRACE_READ_INDEX } from '../telemetry/store.js'

/**
 * docs/CI_GAPS.md B1 — run the tests the change touches FIRST.
 *
 * A red build is worth most in its first minute. Nothing here decides which
 * tests run: every test still runs, and a file that scores zero keeps its place
 * after the ones that scored. What changes is the order, plus a second list of
 * only the impacted files, so a pipeline can run those as their own step and
 * fail fast before the full suite starts.
 *
 * A test file is impacted by evidence, never by a guess about the code:
 *
 *  1. **it changed** — a test somebody just edited is the test most likely to fail;
 *  2. **its name covers a changed file** — `cart.ts` ↔ `cart.test.ts`,
 *     `test_cart.py`, `cart_test.go`, `CartTest.java`;
 *  3. **it failed before when that file changed** — co-failure history over
 *     this project's builds, from the changed-file lists the runner records on
 *     each run (`commit.changedFiles`) and the failing cases `test-report` stores;
 *  4. **production runs that file** — spans in `ibrahim-traces` carrying
 *     `code.filepath`, for the application this pipeline builds. That only
 *     ORDERS impacted files among themselves: production traffic says a change
 *     matters, not which test covers it.
 *
 * Every node of a `parallelism: N` job computes this independently, but the
 * partition is decided by `planSplit` before ordering, so nodes cannot disagree
 * about which files they own — only about the order inside their own slice.
 */

export const IMPACTED_FILES_PATH = '/workspace/.ibrahim/impacted-test-files'

/** runs read for co-failure history */
const HISTORY_RUNS = 200
/** changed-file lists are clamped when they are recorded */
export const MAX_RECORDED_CHANGED_FILES = 500
const TRACE_WINDOW_DAYS = 7
const TRACE_TIMEOUT_MS = 3000

export type ImpactReason =
  | { kind: 'changed' }
  | { kind: 'covers'; file: string }
  | { kind: 'failed_with'; file: string; times: number }

export interface ImpactedFile {
  path: string
  score: number
  reasons: ImpactReason[]
  /** spans/7d production recorded in the changed files this test covers — ordering only */
  productionSpans: number
}

export interface ImpactPlan {
  /** every candidate, impacted first (by score, then production traffic, then path) */
  ordered: string[]
  impacted: ImpactedFile[]
  basis: {
    changedFiles: number | null
    historyRuns: number
    productionFiles: number | null
  }
}

// ---- name matching -------------------------------------------------------------------

const TEST_MARKERS = [/\.(test|spec)$/i, /_(test|spec)$/i, /^test_/i, /^(.+?)Tests?$/, /^(.+?)Spec$/, /^(.+?)IT$/]

/** `src/cart/cart.test.ts` → `cart`; `CartTest.java` → `cart`; a non-test file → its own stem */
export function subjectStem(path: string): string {
  const base = path.split('/').pop() ?? path
  let stem = base.replace(/\.[^.]+$/, '')
  for (const re of TEST_MARKERS) {
    const m = re.exec(stem)
    if (!m) continue
    stem = m[1] && re.source.startsWith('^(') ? m[1] : stem.replace(re, '')
    break
  }
  return stem.replace(/[-_.]/g, '').toLowerCase()
}

export const isTestPath = (path: string): boolean => {
  const base = (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '')
  return TEST_MARKERS.some((re) => re.test(base)) || /(^|\/)(__tests__|tests?|spec)\//i.test(path)
}

/** ignore what can never be "covered" by a test: docs, lockfiles, images, the pipeline itself */
const NOT_CODE = /\.(md|mdx|txt|rst|png|jpe?g|gif|svg|ico|lock|ya?ml|json|toml|ini|cfg|env|csv)$/i

/**
 * A failure is recorded by `file` when the tool wrote one and by classname
 * otherwise — the same two shapes `knownDuration` reads timings by.
 */
export function failureMatchesFile(failure: { file?: string; classname?: string | null }, path: string): boolean {
  if (failure.file) return failure.file === path
  const key = failure.classname
  if (!key) return false
  const dotted = path.replace(/\.[^./]+$/, '').replace(/\//g, '.')
  return key === dotted || dotted.endsWith(`.${key}`) || key.startsWith(`${dotted}.`)
}

// ---- the pure decision ---------------------------------------------------------------

export interface HistoryRun {
  changedFiles: string[]
  failures: Array<{ file?: string; classname?: string | null }>
}

/**
 * Score every candidate test file. Pure: the runner hands it the checkout's test
 * files, this change's files, the history and the production map.
 */
export function planImpact(
  candidates: string[],
  changed: string[] | null,
  history: HistoryRun[],
  production: Map<string, number> | null,
): ImpactPlan {
  const basis = { changedFiles: changed?.length ?? null, historyRuns: history.length, productionFiles: production?.size ?? null }
  if (!changed?.length) return { ordered: [...candidates], impacted: [], basis }

  const changedSet = new Set(changed)
  const code = changed.filter((f) => !NOT_CODE.test(f) && !isTestPath(f))
  const byStem = new Map<string, string[]>()
  for (const f of code) {
    const stem = subjectStem(f)
    if (!stem) continue
    byStem.set(stem, [...(byStem.get(stem) ?? []), f])
  }

  // co-failure: for each changed code file, which test files failed in runs that also changed it
  const coFail = new Map<string, Map<string, number>>()
  for (const run of history) {
    const touched = run.changedFiles.filter((f) => changedSet.has(f) && !isTestPath(f))
    if (!touched.length || !run.failures.length) continue
    for (const test of candidates) {
      if (!run.failures.some((f) => failureMatchesFile(f, test))) continue
      const per = coFail.get(test) ?? new Map<string, number>()
      for (const f of touched) per.set(f, (per.get(f) ?? 0) + 1)
      coFail.set(test, per)
    }
  }

  const hot = (file: string): number => {
    if (!production) return 0
    let n = 0
    for (const [path, spans] of production) if (path === file || path.endsWith(`/${file}`)) n += spans
    return n
  }

  const impacted: ImpactedFile[] = []
  for (const test of candidates) {
    const reasons: ImpactReason[] = []
    let score = 0
    let productionSpans = 0
    if (changedSet.has(test)) {
      reasons.push({ kind: 'changed' })
      score += 100
    }
    for (const f of byStem.get(subjectStem(test)) ?? []) {
      reasons.push({ kind: 'covers', file: f })
      score += 50
      productionSpans += hot(f)
    }
    for (const [f, times] of coFail.get(test) ?? []) {
      reasons.push({ kind: 'failed_with', file: f, times })
      score += Math.min(40, times * 10)
      productionSpans += hot(f)
    }
    if (score > 0) impacted.push({ path: test, score, reasons, productionSpans })
  }
  impacted.sort((a, b) => b.score - a.score || b.productionSpans - a.productionSpans || (a.path < b.path ? -1 : 1))
  const first = new Set(impacted.map((i) => i.path))
  return { ordered: [...impacted.map((i) => i.path), ...candidates.filter((c) => !first.has(c))], impacted, basis }
}

export function describeReason(r: ImpactReason): string {
  if (r.kind === 'changed') return 'changed in this commit'
  if (r.kind === 'covers') return `covers ${r.file}`
  return `failed ${r.times}× before when ${r.file} changed`
}

// ---- reads ---------------------------------------------------------------------------

/**
 * Record the complete changed-file list on the run's `commit` jsonb — what
 * co-failure history (B1) and "what shipped" (B3) read later. Only a COMPLETE
 * list is recorded: a truncated one would teach the history that the files it
 * left out were not part of the change.
 */
export async function recordChangedFiles(runId: string, files: string[]): Promise<void> {
  if (files.length > MAX_RECORDED_CHANGED_FILES) return
  await db
    .update(pipelineRuns)
    .set({ commit: sql`coalesce(${pipelineRuns.commit}, '{}'::jsonb) || jsonb_build_object('changedFiles', ${JSON.stringify(files)}::jsonb)` })
    .where(eq(pipelineRuns.id, runId))
}

/** builds before this one that recorded a changed-file list, with the cases that failed in them */
export async function loadImpactHistory(projectId: string, runId: string, before: string): Promise<HistoryRun[]> {
  const runs = await db
    .select({ id: pipelineRuns.id, commit: pipelineRuns.commit })
    .from(pipelineRuns)
    .where(
      and(
        eq(pipelineRuns.projectId, projectId),
        ne(pipelineRuns.id, runId),
        lt(pipelineRuns.createdAt, before),
        sql`${pipelineRuns.commit} ? 'changedFiles'`,
      ),
    )
    .orderBy(desc(pipelineRuns.createdAt))
    .limit(HISTORY_RUNS)
  if (!runs.length) return []
  const failures = await db
    .select({ runId: testRuns.runId, failures: testRuns.failures })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, projectId), inArray(testRuns.runId, runs.map((r) => r.id)), sql`${testRuns.failed} > 0`))
  const byRun = new Map<string, HistoryRun['failures']>()
  for (const row of failures) {
    byRun.set(row.runId, [...(byRun.get(row.runId) ?? []), ...((Array.isArray(row.failures) ? row.failures : []) as HistoryRun['failures'])])
  }
  return runs.map((r) => ({
    changedFiles: ((r.commit as { changedFiles?: string[] } | null)?.changedFiles ?? []).filter((f) => typeof f === 'string'),
    failures: byRun.get(r.id) ?? [],
  }))
}

/**
 * Files production exercised over the last week, by span count, for the
 * application this project builds. Null when there is no application or the
 * trace store did not answer in time — "unknown", which only means no tie-break.
 */
export async function productionFiles(workspaceId: string, projectId: string): Promise<Map<string, number> | null> {
  const [app] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.projectId, projectId), eq(applications.workspaceId, workspaceId)))
    .limit(1)
  if (!app) return null
  const from = new Date(Date.now() - TRACE_WINDOW_DAYS * 86_400_000).toISOString()
  try {
    const res = await esClient.search(
      {
        index: TRACE_READ_INDEX,
        size: 0,
        timeout: '3s',
        query: { bool: { filter: [{ term: { workspaceId } }, { term: { appId: app.id } }, { range: { '@timestamp': { gte: from } } }] } },
        aggregations: {
          legacy: { terms: { field: 'attributes.code.filepath', size: 500 } },
          current: { terms: { field: 'attributes.code.file.path', size: 500 } },
        },
      },
      { requestTimeout: TRACE_TIMEOUT_MS },
    )
    const out = new Map<string, number>()
    const aggs = res.aggregations as Record<string, estypes.AggregationsStringTermsAggregate> | undefined
    for (const agg of [aggs?.legacy, aggs?.current]) {
      const buckets = Array.isArray(agg?.buckets) ? agg.buckets : []
      for (const b of buckets) {
        const key = String(b.key).replace(/\\/g, '/')
        out.set(key, (out.get(key) ?? 0) + b.doc_count)
      }
    }
    return out
  } catch {
    return null
  }
}
