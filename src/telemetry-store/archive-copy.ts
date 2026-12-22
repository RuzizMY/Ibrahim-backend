import type { RunArchiveKind } from './types.js'
import { legacyCopyKey } from './run-archive.js'

/**
 * docs/CLICKHOUSE.md C8 (and §11's "legacy run-archive pointers at C9") — before the platform ES
 * goes away, every archived run a Postgres row still points at as `<index>/<_id>` is copied to
 * object storage and the pointer rewritten to `s3:<key>`. One-off, idempotent, resumable:
 *
 *   - the object key is derived from the ROW (`legacyCopyKey`), so re-running after a crash
 *     between the write and the swap rewrites the same key rather than orphaning a second one;
 *   - the swap is conditional on the pointer still being the one that was read, so a row a runner
 *     re-archived meanwhile is left alone (`raced`) instead of being pointed at a stale copy;
 *   - a copy is read back from storage and compared before the pointer moves, because the ES
 *     document is the only other copy and is about to be deleted;
 *   - a pointer that cannot be copied is REPORTED — `missing` (ES has no such document, usually
 *     because ILM already deleted it), `unrecognized` (not `<index>/<id>`), `failed` — and never
 *     nulled: a dangling pointer still says "this run had a log", a null says it never did.
 *
 * Rows are walked by id; a row that is copied drops out of the filter, one that is reported stays
 * and is passed again on the next run (and reported again), which is what a report is for.
 */

export type ArchiveColumn = 'workflow_runs.output_ref' | 'pipeline_runs.log_ref' | 'deployments.log_ref'

export const ARCHIVE_COLUMNS: Record<ArchiveColumn, RunArchiveKind> = {
  'workflow_runs.output_ref': 'workflow',
  'pipeline_runs.log_ref': 'pipeline',
  'deployments.log_ref': 'deployment',
}

export interface LegacyRow {
  id: string
  ref: string
}

export interface ArchiveCopyDeps {
  /** rows of `column` whose pointer is set and NOT `s3:`, id > `after`, ascending */
  list(column: ArchiveColumn, after: string | null, limit: number): Promise<LegacyRow[]>
  /** the legacy document, or null when ES has none (a 404) */
  read(ref: string): Promise<Record<string, unknown> | null>
  /** write the object; returns the new pointer */
  put(key: string, doc: Record<string, unknown>): Promise<string>
  /** read the object back (null = absent) */
  readBack(pointer: string): Promise<Record<string, unknown> | null>
  /** UPDATE … SET col = next WHERE id = row.id AND col = prev; true when a row changed */
  swap(column: ArchiveColumn, id: string, prev: string, next: string): Promise<boolean>
  /** optional pacing between rows */
  pause?(): Promise<void>
}

export interface ArchiveIssue {
  column: ArchiveColumn
  id: string
  ref: string
  error?: string
}

export interface ArchiveCopyReport {
  dryRun: boolean
  scanned: number
  copied: number
  /** dry run: rows that WOULD be copied (their ES document exists) */
  copyable: number
  raced: ArchiveIssue[]
  missing: ArchiveIssue[]
  unrecognized: ArchiveIssue[]
  failed: ArchiveIssue[]
  /** stopped early because `limit` was reached */
  truncated: boolean
}

/** `<index>/<_id>` where the index is one of ours — anything else is not a pointer we wrote */
export function parseLegacyRef(ref: string): { index: string; id: string } | null {
  const m = /^(ibrahim-[a-z0-9-]+)\/([^/\s]+)$/.exec(ref)
  return m ? { index: m[1]!, id: m[2]! } : null
}

/** Key-order-insensitive equality: what went in is what comes back. */
export function sameDoc(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v as Record<string, unknown>)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b))
}

export async function copyLegacyArchives(
  deps: ArchiveCopyDeps,
  opts: { columns?: ArchiveColumn[]; dryRun?: boolean; limit?: number; batch?: number; onRow?: (r: { column: ArchiveColumn; id: string; outcome: string }) => void } = {},
): Promise<ArchiveCopyReport> {
  const columns = opts.columns ?? (Object.keys(ARCHIVE_COLUMNS) as ArchiveColumn[])
  const batch = opts.batch ?? 200
  const limit = opts.limit ?? Number.POSITIVE_INFINITY
  const report: ArchiveCopyReport = { dryRun: !!opts.dryRun, scanned: 0, copied: 0, copyable: 0, raced: [], missing: [], unrecognized: [], failed: [], truncated: false }

  for (const column of columns) {
    const kind = ARCHIVE_COLUMNS[column]
    let after: string | null = null
    for (;;) {
      const rows = await deps.list(column, after, batch)
      if (rows.length === 0) break
      for (const row of rows) {
        if (report.scanned >= limit) {
          report.truncated = true
          return report
        }
        after = row.id
        report.scanned++
        const issue: ArchiveIssue = { column, id: row.id, ref: row.ref }
        const outcome = await copyOne(deps, kind, column, row, !!opts.dryRun).catch((err: Error) => ({ failed: err.message.split('\n')[0] }))
        if (outcome === 'copied') report.copied++
        else if (outcome === 'copyable') report.copyable++
        else if (outcome === 'raced') report.raced.push(issue)
        else if (outcome === 'missing') report.missing.push(issue)
        else if (outcome === 'unrecognized') report.unrecognized.push(issue)
        else report.failed.push({ ...issue, error: outcome.failed })
        opts.onRow?.({ column, id: row.id, outcome: typeof outcome === 'string' ? outcome : 'failed' })
        await deps.pause?.()
      }
      if (rows.length < batch) break
    }
  }
  return report
}

type Outcome = 'copied' | 'copyable' | 'raced' | 'missing' | 'unrecognized' | { failed: string }

async function copyOne(deps: ArchiveCopyDeps, kind: RunArchiveKind, column: ArchiveColumn, row: LegacyRow, dryRun: boolean): Promise<Outcome> {
  if (!parseLegacyRef(row.ref)) return 'unrecognized'
  const doc = await deps.read(row.ref)
  if (!doc) return 'missing'
  if (dryRun) return 'copyable'
  const pointer = await deps.put(legacyCopyKey(kind, row.id, doc), doc)
  const back = await deps.readBack(pointer)
  if (!back || !sameDoc(doc, back)) return { failed: 'the copy read back from object storage differs from the ES document — pointer left as it was' }
  return (await deps.swap(column, row.id, row.ref, pointer)) ? 'copied' : 'raced'
}
