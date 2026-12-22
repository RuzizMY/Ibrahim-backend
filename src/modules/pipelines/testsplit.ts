import type { Readable } from 'node:stream'
import * as tarStream from 'tar-stream'
import { and, desc, eq, lt, ne } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { testRuns } from '../../db/schema/pipelines.js'
import { matchesGlob } from './junit.js'

/**
 * docs/CI_GAPS.md G6 — the `test-split` step: this node's share of the test
 * files, balanced by how long each took last time.
 *
 * Every node of a `parallelism: N` job runs this independently and must arrive
 * at the SAME partition, or a file is run twice or not at all. So the inputs are
 * only things every node sees identically — the commit's files (one checkout)
 * and timings recorded BEFORE this run started (never a sibling's report from
 * this run, which may or may not have landed yet) — and every tie is broken by
 * name.
 */

/** Where the slice is written; `IBRAHIM_TEST_FILES` points at it. */
export const TEST_FILES_PATH = '/workspace/.ibrahim/test-files'

export interface TestSplitConfig {
  /** globs over checkout paths, comma-separated or a list */
  globs: string[]
  /** docs/CI_GAPS.md B1 — order the slice impacted-first (default on; `impact: false` keeps path order) */
  impact: boolean
}

export function parseTestSplitConfig(raw: Record<string, unknown> | undefined): TestSplitConfig | { error: string } {
  const w = raw ?? {}
  const value = w.glob ?? w.globs ?? w.files
  const globs = (Array.isArray(value) ? value.map(String) : typeof value === 'string' ? value.split(',') : [])
    .map((g) => g.trim().replace(/^\.?\//, ''))
    .filter(Boolean)
  if (globs.length === 0) return { error: 'test-split: `with.glob` is required (e.g. "src/**/*.test.ts")' }
  if (globs.some((g) => g.split('/').includes('..'))) return { error: 'test-split: a glob must stay inside the checkout' }
  return { globs: globs.slice(0, 20), impact: w.impact !== false && w.impact !== 'false' }
}

/**
 * Lists every file under the checkout with its size, skipping dependency and VCS
 * folders. `find` + `stat -c` exist in GNU coreutils and in busybox alike.
 */
export const LIST_FILES_SCRIPT =
  "find . \\( -name node_modules -o -name .git -o -name .venv -o -name vendor -o -name target -o -name .ibrahim \\) -prune -o -type f -exec stat -c '%s %n' {} + 2>/dev/null"

export interface CandidateFile {
  path: string
  sizeBytes: number
}

/** `stat` output → files matching any glob, sorted by path. */
export function parseFileListing(output: string, globs: string[]): CandidateFile[] {
  const out: CandidateFile[] = []
  for (const line of output.split('\n')) {
    const m = /^(\d+) (.+)$/.exec(line.trim())
    if (!m) continue
    const path = m[2]!.replace(/^\.\//, '')
    if (globs.some((g) => matchesGlob(g, path))) out.push({ path, sizeBytes: Number(m[1]) })
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** `src/a/b.test.ts` → `src.a.b.test`, the shape a JUnit classname is written in. */
const dotted = (path: string): string => path.replace(/\.[^./]+$/, '').replace(/\//g, '.')

/**
 * Last-known milliseconds for one file. A report names a case by its file when
 * the tool writes one (jest-junit, vitest, pytest `file=`) and by classname
 * otherwise (surefire `com.acme.CartTest`, pytest `tests.test_cart.TestCart`), so
 * a file matches a key that IS its path, or whose dotted form it ends with
 * (Java: `src/test/java/com/acme/CartTest.java` ↔ `com.acme.CartTest`), or that
 * starts with its dotted form (Python: `tests/test_cart.py` ↔ `tests.test_cart.TestCart`).
 */
export function knownDuration(path: string, timings: Record<string, number>): number | null {
  if (timings[path] !== undefined) return timings[path]!
  const d = dotted(path)
  let total = 0
  let found = false
  for (const [key, ms] of Object.entries(timings)) {
    if (key.includes('/')) continue
    if (key === d || d.endsWith(`.${key}`) || key.startsWith(`${d}.`)) {
      total += ms
      found = true
    }
  }
  return found ? total : null
}

export interface SplitPlan {
  nodes: Array<{ files: string[]; expectedMs: number; estimated: number }>
  /** how weights were decided, for the log */
  basis: 'timings' | 'timings+size' | 'size'
}

/**
 * Greedy longest-first bin packing. A file with no recorded time is weighed by
 * its size, scaled by the median ms-per-byte of the files that do have one, so
 * one new test file does not land as "free"; with no timings at all, size alone.
 * Ties go to the node with fewer files, then the lower index — which also makes
 * a split of equal weights a round-robin rather than everything on node 0.
 */
export function planSplit(files: CandidateFile[], timings: Record<string, number>, total: number): SplitPlan {
  const known = files.map((f) => knownDuration(f.path, timings))
  const rates = files
    .map((f, i) => (known[i] !== null && f.sizeBytes > 0 ? known[i]! / f.sizeBytes : null))
    .filter((r): r is number => r !== null)
    .sort((a, b) => a - b)
  const rate = rates.length > 0 ? rates[Math.floor(rates.length / 2)]! : null
  const weighted = files.map((f, i) => ({
    path: f.path,
    weight: known[i] ?? (rate !== null ? f.sizeBytes * rate : Math.max(1, f.sizeBytes)),
    estimated: known[i] === null,
  }))
  weighted.sort((a, b) => b.weight - a.weight || (a.path < b.path ? -1 : 1))

  const nodes = Array.from({ length: Math.max(1, total) }, () => ({ files: [] as string[], load: 0, estimated: 0 }))
  for (const file of weighted) {
    let best = 0
    for (let i = 1; i < nodes.length; i++) {
      const a = nodes[i]!
      const b = nodes[best]!
      if (a.load < b.load || (a.load === b.load && a.files.length < b.files.length)) best = i
    }
    nodes[best]!.files.push(file.path)
    nodes[best]!.load += file.weight
    if (file.estimated) nodes[best]!.estimated++
  }
  const anyKnown = known.some((k) => k !== null)
  const allKnown = known.every((k) => k !== null)
  return {
    nodes: nodes.map((n) => ({
      files: [...n.files].sort(),
      // a size-only plan has no clock to report
      expectedMs: anyKnown ? Math.round(n.load) : 0,
      estimated: n.estimated,
    })),
    basis: allKnown && files.length > 0 ? 'timings' : anyKnown ? 'timings+size' : 'size',
  }
}

/** Rows read for timings — newest first; one run's nodes each wrote a part. */
const TIMING_ROWS = 40

/**
 * Per-file durations this project recorded before `before`, newest value per
 * file winning. Recorded by `test-report` from the JUnit reports
 * (`test_runs.file_timings`).
 */
export async function loadFileTimings(projectId: string, runId: string, before: string): Promise<Record<string, number>> {
  const rows = await db
    .select({ fileTimings: testRuns.fileTimings })
    .from(testRuns)
    .where(and(eq(testRuns.projectId, projectId), ne(testRuns.runId, runId), lt(testRuns.createdAt, before)))
    .orderBy(desc(testRuns.createdAt))
    .limit(TIMING_ROWS)
  const out: Record<string, number> = {}
  for (const row of rows) {
    for (const [file, ms] of Object.entries((row.fileTimings ?? {}) as Record<string, number>)) {
      if (out[file] === undefined && typeof ms === 'number' && Number.isFinite(ms)) out[file] = ms
    }
  }
  return out
}

/**
 * The slice as a one-file tar for `putArchive` at `/workspace` — not a shell
 * `printf`, because a `sh -c` script is ONE argument and Linux caps that at
 * 128 KB, which a few thousand test paths pass.
 */
export function sliceArchive(files: string[], impacted: string[] = []): Readable {
  const pack = tarStream.pack()
  const lines = (list: string[]) => (list.length > 0 ? `${list.join('\n')}\n` : '')
  pack.entry({ name: '.ibrahim/', type: 'directory', mode: 0o755 })
  pack.entry({ name: '.ibrahim/test-files', mode: 0o644 }, lines(files))
  // B1 — always written, empty when nothing is impacted, so `$(cat …)` never fails on a missing file
  pack.entry({ name: '.ibrahim/impacted-test-files', mode: 0o644 }, lines(impacted))
  pack.finalize()
  return pack
}

export const describeMs = (ms: number): string =>
  ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : `${(ms / 1000).toFixed(1)}s`
