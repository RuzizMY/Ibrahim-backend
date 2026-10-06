import { and, eq, isNotNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { assistantContextSources } from '../../db/schema/assistant.js'
import { getQueue } from '../../queue/index.js'
import { claimIndexRun } from './indexer.js'

/**
 * `reindexEveryHours`, made to mean something.
 *
 * The column shipped as "the source's desired index cadence for scheduler use" and no
 * scheduler read it: a source set to re-index every six hours was indexed when somebody
 * pressed the button and never again. This is that scheduler.
 *
 * One tick for the whole fleet, the retention sweep's shape and for the same reason — the
 * list of who opted in IS the table, so a per-source scheduler would only be a second copy
 * of it, kept less well.
 *
 * A due source enqueues its WORKSPACE's index job rather than indexing itself: `runIndex`
 * is one workspace's full pass (chunks are hashed, so a pass re-embeds only what moved),
 * and going through the queue keeps the concurrency-1 rule that stops two passes racing
 * the same (workspace, path, chunk) upserts.
 */

export interface ReindexSweepReport {
  /** sources whose cadence had elapsed */
  due: number
  /** workspaces an index job was queued for */
  enqueued: number
  /** due workspaces skipped because a run is already in flight */
  busy: number
}

/** Never indexed is due; otherwise due once the cadence has elapsed since the last successful pass. */
export const sourceIsDue = (
  source: { reindexEveryHours: number | null; lastIndexedAt: string | null },
  now: number,
): boolean => {
  if (!source.reindexEveryHours || source.reindexEveryHours <= 0) return false
  if (!source.lastIndexedAt) return true
  const last = new Date(source.lastIndexedAt).getTime()
  return !Number.isFinite(last) || now - last >= source.reindexEveryHours * 3_600_000
}

export async function runReindexSweep(now = Date.now()): Promise<ReindexSweepReport> {
  const rows = await db
    .select({
      workspaceId: assistantContextSources.workspaceId,
      reindexEveryHours: assistantContextSources.reindexEveryHours,
      lastIndexedAt: assistantContextSources.lastIndexedAt,
    })
    .from(assistantContextSources)
    .where(and(eq(assistantContextSources.enabled, true), isNotNull(assistantContextSources.reindexEveryHours)))

  const due = rows.filter((row) => sourceIsDue(row, now))
  const report: ReindexSweepReport = { due: due.length, enqueued: 0, busy: 0 }
  for (const workspaceId of new Set(due.map((row) => row.workspaceId))) {
    // the same claim the manual button makes, so a scheduled pass never lands on top of
    // one somebody started by hand
    if (!(await claimIndexRun(workspaceId))) {
      report.busy += 1
      continue
    }
    await getQueue('assistant-jobs').add('assistant-index', {
      meta: { workspaceId, enqueuedAt: new Date(now).toISOString() },
      task: 'index',
    })
    report.enqueued += 1
  }
  return report
}
