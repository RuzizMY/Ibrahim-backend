import type { Redis } from 'ioredis'
import { and, eq, inArray, isNull, lt, or } from 'drizzle-orm'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { supportCases } from '../../db/schema/support.js'
import { getQueue } from '../../queue/index.js'
import { createRedis } from '../../redis.js'
import { OPEN_STATUSES } from './schemas.js'
import { recordCaseEvent } from './service.js'
import { caseEventPayload, fireSupportWorkflows } from './workflow-triggers.js'

/**
 * PLAN_10 Phase 5 — SLA breach detection. Until now `breached` existed only as
 * a serialize-time read model; nothing *happened* at the moment a clock ran
 * out. The sweep walks open cases whose due time passed, stamps the breach
 * column once (the idempotency marker), writes the timeline entry, and fans
 * out to workflows subscribed to `sla.breached` — one firing per clock per
 * case, ever.
 */

const log = pino({ name: 'support-sla-sweep', level: config.LOG_LEVEL })

const SCHEDULER_ID = 'support-sla-sweep'
const SWEEP_EVERY_MS = 60_000
const RETENTION_SCHEDULER_ID = 'support-retention'

export async function reconcileSupportSchedulers(): Promise<void> {
  await getQueue('support-sla-sweep').upsertJobScheduler(
    SCHEDULER_ID,
    { every: SWEEP_EVERY_MS },
    { name: 'support-sla-sweep', data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() } } },
  )
  // PLAN_10 Phase 8 — one fleet retention pass. The sweep reads which workspaces
  // opted into a window from the settings table, so a per-workspace scheduler
  // would only be a second copy of that list, kept less well.
  await getQueue('support-jobs').upsertJobScheduler(
    RETENTION_SCHEDULER_ID,
    { every: config.SUPPORT_RETENTION_INTERVAL_MS },
    {
      name: RETENTION_SCHEDULER_ID,
      data: { meta: { workspaceId: 'system', enqueuedAt: new Date().toISOString() }, task: 'retention' as const },
    },
  )
}

/** worker-side redis for the workflow fan-out — same lazy-singleton pattern as the alert evaluator */
let sweepRedis: Redis | null = null
function redis(): Redis {
  if (!sweepRedis) sweepRedis = createRedis('support-sla-sweep')
  return sweepRedis
}

export function closeSupportSweepRedis(): void {
  sweepRedis?.disconnect()
  sweepRedis = null
}

export async function sweepSlaBreaches(): Promise<{ breached: number }> {
  const nowIso = new Date().toISOString()
  const rows = await db
    .select()
    .from(supportCases)
    .where(
      and(
        inArray(supportCases.status, OPEN_STATUSES),
        or(
          and(
            lt(supportCases.firstResponseDueAt, nowIso),
            isNull(supportCases.firstResponseAt),
            isNull(supportCases.firstResponseBreachedAt),
          ),
          and(
            lt(supportCases.resolutionDueAt, nowIso),
            isNull(supportCases.resolvedAt),
            isNull(supportCases.resolutionBreachedAt),
          ),
        )!,
      ),
    )
    .limit(200)

  // driver timestamps are PG text, nowIso is ISO — compare epochs, never strings
  const now = Date.now()
  const due = (value: string | null): boolean => value !== null && new Date(value).getTime() < now

  let breached = 0
  for (const row of rows) {
    const clocks: Array<'first_response' | 'resolution'> = []
    const stamp: Record<string, string> = {}
    if (due(row.firstResponseDueAt) && !row.firstResponseAt && !row.firstResponseBreachedAt) {
      clocks.push('first_response')
      stamp.firstResponseBreachedAt = nowIso
    }
    if (due(row.resolutionDueAt) && !row.resolvedAt && !row.resolutionBreachedAt) {
      clocks.push('resolution')
      stamp.resolutionBreachedAt = nowIso
    }
    if (clocks.length === 0) continue

    try {
      await db
        .update(supportCases)
        .set(stamp)
        .where(and(eq(supportCases.id, row.id), eq(supportCases.workspaceId, row.workspaceId)))
      for (const clock of clocks) {
        breached += 1
        const dueAt = clock === 'first_response' ? row.firstResponseDueAt : row.resolutionDueAt
        await recordCaseEvent({
          workspaceId: row.workspaceId,
          caseId: row.id,
          type: 'sla.breached',
          actorName: 'system',
          message: `SLA breached: ${clock === 'first_response' ? 'first response' : 'resolution'} was due ${dueAt}`,
          data: { clock, dueAt },
        })
        await fireSupportWorkflows(
          redis(),
          row.workspaceId,
          caseEventPayload('sla.breached', row, { clock, dueAt }),
        )
      }
    } catch (err) {
      log.warn({ err: (err as Error).message, caseId: row.id }, 'sla breach handling failed')
    }
  }
  return { breached }
}
