import { and, asc, eq, gt, isNotNull, notLike, type SQL } from 'drizzle-orm'
import { closeDb, db } from '../src/db/index.js'
import { deployments } from '../src/db/schema/deployments.js'
import { pipelineRuns } from '../src/db/schema/pipelines.js'
import { workflowRuns } from '../src/db/schema/workflows.js'
import { s3Configured } from '../src/lib/storage.js'
import { ARCHIVE_COLUMNS, copyLegacyArchives, parseLegacyRef, type ArchiveColumn, type ArchiveCopyDeps } from '../src/telemetry-store/archive-copy.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { putArchiveAt, runArchive } from '../src/telemetry-store/run-archive.js'

/**
 * docs/CLICKHOUSE.md C8 — copy every legacy run archive a Postgres row still points at
 * (`ibrahim-workflow-runs/<id>`, `ibrahim-pipeline-runs/<id>`, `ibrahim-deployments/<id>`) to
 * object storage and rewrite the pointer to `s3:…`. Must finish before C9 removes the platform ES.
 *
 *   npm run telemetry:archive-runs-to-s3 -- --dry-run            # count, read ES, write nothing
 *   npm run telemetry:archive-runs-to-s3                         # copy every column
 *   npm run telemetry:archive-runs-to-s3 -- --column deployments.log_ref --limit 1000 --rate 50
 *   … --json
 *
 * Idempotent and resumable: run it again until it reports nothing new. Pointers it cannot copy are
 * listed (missing in ES · unrecognized · failed · raced with a runner) and left as they were.
 * Exit code: 0 every scanned pointer copied · 2 something reported · 1 error.
 */

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`)
function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

const COLUMNS = Object.keys(ARCHIVE_COLUMNS) as ArchiveColumn[]
const only = arg('column')
if (only && !COLUMNS.includes(only as ArchiveColumn)) fail(`--column must be one of ${COLUMNS.join(', ')}`)
const limit = arg('limit') ? Number(arg('limit')) : undefined
if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) fail('--limit must be a positive integer')
const rate = arg('rate') ? Number(arg('rate')) : undefined
if (rate !== undefined && (!(rate > 0) || rate > 10_000)) fail('--rate must be 1..10000 rows/s')
const dryRun = flag('dry-run')
if (!s3Configured()) fail('object storage is not configured (S3_*): there is nowhere to copy the archives to')

const TABLES = {
  'workflow_runs.output_ref': { table: workflowRuns, id: workflowRuns.id, col: workflowRuns.outputRef, field: 'outputRef' },
  'pipeline_runs.log_ref': { table: pipelineRuns, id: pipelineRuns.id, col: pipelineRuns.logRef, field: 'logRef' },
  'deployments.log_ref': { table: deployments, id: deployments.id, col: deployments.logRef, field: 'logRef' },
} as const

const deps: ArchiveCopyDeps = {
  async list(column, after, n) {
    const t = TABLES[column]
    const where: SQL[] = [isNotNull(t.col), notLike(t.col, 's3:%')]
    if (after) where.push(gt(t.id, after))
    const rows = await db
      .select({ id: t.id, ref: t.col })
      .from(t.table)
      .where(and(...where))
      .orderBy(asc(t.id))
      .limit(n)
    return rows.map((r) => ({ id: r.id, ref: r.ref! }))
  },
  async read(ref) {
    const p = parseLegacyRef(ref)!
    try {
      const res = await esClient.get<Record<string, unknown>>({ index: p.index, id: p.id })
      return res._source ?? null
    } catch (err) {
      // the document, or its whole index, is gone — ILM got there first
      if ((err as { meta?: { statusCode?: number } }).meta?.statusCode === 404) return null
      throw err
    }
  },
  put: (key, doc) => putArchiveAt(key, doc),
  readBack: (pointer) => runArchive.get(pointer),
  async swap(column, id, prev, next) {
    const t = TABLES[column]
    const res = await db
      .update(t.table)
      .set({ [t.field]: next })
      .where(and(eq(t.id, id), eq(t.col, prev)))
      .returning({ id: t.id })
    return res.length > 0
  },
  ...(rate ? { pause: () => new Promise<void>((r) => setTimeout(r, 1_000 / rate)) } : {}),
}

async function main(): Promise<number> {
  let n = 0
  const report = await copyLegacyArchives(deps, {
    columns: only ? [only as ArchiveColumn] : COLUMNS,
    dryRun,
    limit,
    onRow: () => {
      if (++n % 500 === 0) console.error(`… ${n} pointers`)
    },
  })
  const issues = [...report.missing.map((i) => ({ ...i, why: 'missing in ES' })), ...report.unrecognized.map((i) => ({ ...i, why: 'unrecognized pointer' })), ...report.failed.map((i) => ({ ...i, why: i.error ?? 'failed' })), ...report.raced.map((i) => ({ ...i, why: 'pointer changed while copying — run again' }))]
  if (flag('json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`${dryRun ? 'DRY RUN — nothing written. ' : ''}scanned ${report.scanned} legacy pointers`)
    console.log(dryRun ? `  would copy ${report.copyable}` : `  copied and repointed ${report.copied}`)
    if (report.truncated) console.log('  stopped at --limit; run again for the rest')
    if (issues.length) {
      console.log(`  ${issues.length} left as they were:`)
      for (const i of issues.slice(0, 200)) console.log(`    ${i.column} ${i.id}  ${i.ref}  — ${i.why}`)
      if (issues.length > 200) console.log(`    … ${issues.length - 200} more (--json for all)`)
    }
  }
  return issues.length ? 2 : 0
}

main()
  .then((code) => (process.exitCode = code))
  .catch((err) => {
    console.error((err as Error).message)
    process.exitCode = 1
  })
  .finally(async () => {
    await Promise.all([esClient.close(), closeDb()])
  })
