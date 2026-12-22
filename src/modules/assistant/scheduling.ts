import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'

/**
 * PLAN_9 N5 — the retention schedule, and the knowledge re-index sweep beside it.
 *
 * One repeatable job for the whole fleet: the sweep reads which workspaces opted
 * into a retention window from the settings table itself, so a per-workspace
 * scheduler would only be a second copy of that list, kept less well.
 */

const SCHEDULER_ID = 'assistant-retention'
const REINDEX_SCHEDULER_ID = 'assistant-reindex'
/** `reindexEveryHours` is whole hours, so an hourly tick is the finest cadence a source can ask for. */
const REINDEX_INTERVAL_MS = 3_600_000

export async function reconcileAssistantSchedulers(): Promise<void> {
  await getQueue('assistant-jobs').upsertJobScheduler(
    SCHEDULER_ID,
    { every: config.ASSISTANT_RETENTION_INTERVAL_MS },
    {
      name: SCHEDULER_ID,
      data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() }, task: 'retention' as const },
    },
  )
  // the knowledge re-index sweep: which sources are due is read from the table at tick time
  await getQueue('assistant-jobs').upsertJobScheduler(
    REINDEX_SCHEDULER_ID,
    { every: REINDEX_INTERVAL_MS },
    {
      name: REINDEX_SCHEDULER_ID,
      data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() }, task: 'reindex' as const },
    },
  )
}
