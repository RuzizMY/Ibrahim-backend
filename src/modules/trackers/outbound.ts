import { and, eq } from 'drizzle-orm'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { supportCaseLinks } from '../../db/schema/support.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'

/**
 * TRACKER_SYNC.md §2.5 — the one door a case change leaves through.
 *
 * Called AFTER the case write, best-effort, and it never throws: a tracker (or a
 * Redis) failure must not cost an Ibrahim write. It only enqueues — the push
 * itself runs on the worker, where a slow or rate-limited tracker cannot hold a
 * request open. A case with no tracker link costs one indexed lookup and nothing else.
 *
 * Deliberately NOT called by the inbound handler: a case write that came FROM a
 * tracker never goes back out, which is half of what stops a ping-pong.
 */

const log = pino({ name: 'tracker-outbound', level: config.LOG_LEVEL })

export type TrackerChange = Extract<QueuePayloads['tracker-sync'], { kind: 'push' }>['change']

/** pushes outrank inbound/reconcile work on the shared queue (BullMQ: lower runs first) */
export const PUSH_PRIORITY = 1
export const INBOUND_PRIORITY = 5

export const JOB_OPTS = {
  attempts: 4,
  backoff: { type: 'exponential' as const, delay: 15_000 },
  removeOnComplete: 500,
  removeOnFail: 500,
}

export async function notifyTrackers(workspaceId: string, caseId: string, change: TrackerChange): Promise<void> {
  try {
    const [linked] = await db
      .select({ id: supportCaseLinks.id })
      .from(supportCaseLinks)
      .where(and(eq(supportCaseLinks.caseId, caseId), eq(supportCaseLinks.workspaceId, workspaceId), eq(supportCaseLinks.targetType, 'tracker')))
      .limit(1)
    if (!linked) return
    await getQueue('tracker-sync').add(
      'push',
      { meta: { workspaceId, enqueuedAt: new Date().toISOString() }, kind: 'push', caseId, change },
      { ...JOB_OPTS, priority: PUSH_PRIORITY },
    )
  } catch (err) {
    log.warn({ err: (err as Error).message, caseId, change: change.type }, 'tracker push could not be enqueued')
  }
}
