import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'

/**
 * PLAN_9 N5 — the retention schedule.
 *
 * One repeatable job for the whole fleet: the sweep reads which workspaces opted
 * into a retention window from the settings table itself, so a per-workspace
 * scheduler would only be a second copy of that list, kept less well.
 */

const SCHEDULER_ID = 'assistant-retention'

export async function reconcileAssistantSchedulers(): Promise<void> {
  await getQueue('assistant-jobs').upsertJobScheduler(
    SCHEDULER_ID,
    { every: config.ASSISTANT_RETENTION_INTERVAL_MS },
    {
      name: SCHEDULER_ID,
      data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() }, task: 'retention' as const },
    },
  )
}
