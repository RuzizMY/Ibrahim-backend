import type { Readable } from 'node:stream'
import type Docker from 'dockerode'
import * as tarStream from 'tar-stream'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { testRuns } from '../../db/schema/pipelines.js'
import {
  emptySummary,
  matchesGlob,
  mergeSummaries,
  parseJUnitXml,
  reportGlob,
  type TestSummary,
} from './junit.js'

/**
 * PLAN_11 §17 — the `test-report` step.
 *
 * Tests run as an ordinary shell step; this reads what they left on disk. The
 * two are separate on purpose: a `run: mvn test` that exits non-zero already
 * fails the pipeline, and a report step that only ran on success would never see
 * the failures it exists to explain. So `test-report` is placed right after the
 * test command and marked `always`, which is the step-level flag that survives
 * an earlier failure — the generated templates do exactly that.
 */

export type TestRunRow = typeof testRuns.$inferSelect

/** Report files are small; these caps stop a repo from tarring its node_modules back. */
const MAX_FILES = 500
const MAX_TOTAL_BYTES = 32 * 1024 * 1024
const MAX_FILE_BYTES = 8 * 1024 * 1024

export interface TestReportConfig {
  /** glob relative to the workspace */
  path: string
  format: 'junit'
  /** fail the step when any test failed (default true) */
  failOnError: boolean
  /** tolerate "no files matched" instead of failing (default false) */
  allowMissing: boolean
}

const KNOWN_DEFAULT_PATHS = [
  'target/surefire-reports/*.xml', // maven
  'build/test-results/**/*.xml', // gradle
  'test-results/**/*.xml',
  'reports/junit/*.xml',
  'junit.xml',
]

export function parseTestReportConfig(raw: Record<string, unknown> | undefined): TestReportConfig {
  const w = raw ?? {}
  const path = typeof w.path === 'string' && w.path.trim() ? w.path.trim() : KNOWN_DEFAULT_PATHS.join(',')
  return {
    path,
    format: 'junit',
    failOnError: w.failOnError !== false && w.failOnError !== 'false',
    allowMissing: w.allowMissing === true || w.allowMissing === 'true',
  }
}

export const hasWildcard = (glob: string): boolean => glob.includes('*') || glob.includes('?')

/** The leading path segments before the first wildcard — what we ask Docker for. */
export function staticPrefixOf(glob: string): string {
  const segments = glob.split('/')
  const out: string[] = []
  for (const segment of segments) {
    if (segment.includes('*') || segment.includes('?')) break
    out.push(segment)
  }
  // a concrete file path: the directory holding it
  if (out.length === segments.length && out.length > 0) out.pop()
  return out.filter(Boolean).join('/')
}

const joinRel = (prefix: string, rest: string): string => (prefix ? `${prefix}/${rest}` : rest)

/**
 * Read every file under one glob out of the job container.
 * Returns [] when the directory does not exist — a missing report directory is
 * a normal outcome (the tests never ran), not a transport failure.
 */
async function readMatchingFiles(
  container: Docker.Container,
  glob: string,
  budget: { files: number; bytes: number },
): Promise<Array<{ path: string; text: string }>> {
  // A glob with no wildcard names one file: ask Docker for THAT file. Falling
  // back to the static prefix would ask for `/workspace` and stream the entire
  // repository — node_modules included — to find one junit.xml.
  const concrete = !hasWildcard(glob)
  const prefix = concrete ? glob : staticPrefixOf(glob)
  const absolute = `/workspace/${concrete ? glob : prefix}`.replace(/\/+$/, '') || '/workspace'
  let archive: Readable
  try {
    archive = (await container.getArchive({ path: absolute })) as unknown as Readable
  } catch {
    return []
  }

  const out: Array<{ path: string; text: string }> = []
  const extract = tarStream.extract()
  await new Promise<void>((resolve, reject) => {
    extract.on('entry', (header, stream, next) => {
      // entries are rooted at basename(absolute); re-root them onto the glob's
      // frame. A concrete request yields exactly the one file we named.
      const relative = concrete ? glob : joinRel(prefix, header.name.split('/').slice(1).join('/'))
      const oversize = (header.size ?? 0) > MAX_FILE_BYTES
      const wanted =
        header.type === 'file' && !oversize && budget.files > 0 && budget.bytes > 0 && matchesGlob(glob, relative)
      if (!wanted) {
        stream.resume()
        stream.on('end', next)
        return
      }
      const chunks: Buffer[] = []
      stream.on('data', (chunk: Buffer) => chunks.push(chunk))
      stream.on('end', () => {
        const buf = Buffer.concat(chunks)
        budget.files -= 1
        budget.bytes -= buf.byteLength
        out.push({ path: relative, text: buf.toString('utf8') })
        next()
      })
      stream.on('error', () => next())
    })
    extract.on('finish', resolve)
    extract.on('error', reject)
    archive.pipe(extract)
  })
  return out
}

export interface TestReportResult {
  summary: TestSummary
  files: string[]
}

/** Collect + parse every report matching the config's comma-separated globs. */
export async function collectTestReport(
  container: Docker.Container,
  cfg: TestReportConfig,
  onLog: (line: string) => void,
): Promise<TestReportResult> {
  const budget = { files: MAX_FILES, bytes: MAX_TOTAL_BYTES }
  const globs = cfg.path
    .split(',')
    .map((g) => reportGlob(g))
    .filter(Boolean)

  const seen = new Set<string>()
  const parts: TestSummary[] = []
  const files: string[] = []
  for (const glob of globs) {
    const matched = await readMatchingFiles(container, glob, budget)
    for (const file of matched) {
      if (seen.has(file.path)) continue
      seen.add(file.path)
      files.push(file.path)
      parts.push(parseJUnitXml(file.text))
    }
  }
  if (budget.files <= 0 || budget.bytes <= 0) {
    onLog(`report scan hit its cap (${MAX_FILES} files / ${MAX_TOTAL_BYTES / 1024 / 1024}MB) — narrow \`with.path\``)
  }
  return { summary: parts.length > 0 ? mergeSummaries(parts) : emptySummary(), files }
}

// ---- persistence -------------------------------------------------------------------

export async function recordTestRun(input: {
  workspaceId: string
  projectId: string
  runId: string
  jobId: string
  stepName: string
  reportPath: string
  summary: TestSummary
}): Promise<void> {
  await db.insert(testRuns).values({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    runId: input.runId,
    jobId: input.jobId,
    stepName: input.stepName,
    format: 'junit',
    reportPath: input.reportPath,
    suites: input.summary.suites,
    total: input.summary.total,
    passed: input.summary.passed,
    failed: input.summary.failed,
    skipped: input.summary.skipped,
    durationMs: input.summary.durationMs,
    failures: input.summary.failures,
    fileTimings: input.summary.fileTimings,
    skippedCases: input.summary.skippedCases,
  })
}

export async function listTestRunsForRun(workspaceId: string, runId: string): Promise<TestRunRow[]> {
  return db
    .select()
    .from(testRuns)
    .where(and(eq(testRuns.workspaceId, workspaceId), eq(testRuns.runId, runId)))
    .orderBy(desc(testRuns.createdAt))
}

/** Roll every report of one run into the single figure a release records. */
export function rollUp(rows: TestRunRow[]): TestSummary | null {
  if (rows.length === 0) return null
  const out = emptySummary()
  for (const row of rows) {
    out.suites += row.suites
    out.total += row.total
    out.passed += row.passed
    out.failed += row.failed
    out.skipped += row.skipped
    out.durationMs += row.durationMs
  }
  return out
}

export const serializeTestRun = (row: TestRunRow) => ({
  id: row.id,
  runId: row.runId,
  jobId: row.jobId,
  stepName: row.stepName,
  format: row.format,
  reportPath: row.reportPath,
  suites: row.suites,
  total: row.total,
  passed: row.passed,
  failed: row.failed,
  skipped: row.skipped,
  durationMs: row.durationMs,
  failures: row.failures,
  createdAt: row.createdAt,
})
