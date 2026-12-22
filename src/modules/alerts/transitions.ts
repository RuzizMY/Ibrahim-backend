import { and, desc, eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { alertTransitions } from '../../db/schema/alerts.js'

/**
 * DATADOG_IMPLT_2 O4 — the stored history of a rule's evaluation status.
 *
 * Recorded in the same code path that changes the status, after the state write and
 * best-effort: a transition row that failed to insert costs history, never the alert.
 */

const log = pino({ name: 'alert-transitions', level: config.LOG_LEVEL })

export type EvalStatus = 'ok' | 'warning' | 'pending' | 'firing'

export interface TransitionInput {
  from: EvalStatus
  to: EvalStatus
  value: number | null
  threshold: number | null
  alertId?: string | null
}

export async function recordTransitions(
  rule: { id: string; workspaceId: string },
  transitions: TransitionInput[],
): Promise<void> {
  if (transitions.length === 0) return
  // one tick can change status twice (pending → firing with a 0s hold); a shared
  // timestamp would make their order unrecoverable, so each gets its own millisecond
  const base = Date.now()
  try {
    await db.insert(alertTransitions).values(
      transitions.map((t, i) => ({
        workspaceId: rule.workspaceId,
        ruleId: rule.id,
        alertId: t.alertId ?? null,
        from: t.from,
        to: t.to,
        value: t.value,
        threshold: t.threshold,
        at: new Date(base + i).toISOString(),
      })),
    )
  } catch (err) {
    log.warn({ err: (err as Error).message, ruleId: rule.id }, 'alert transition not recorded')
  }
}

export async function listTransitions(workspaceId: string, ruleId: string, limit: number) {
  const rows = await db
    .select()
    .from(alertTransitions)
    .where(and(eq(alertTransitions.workspaceId, workspaceId), eq(alertTransitions.ruleId, ruleId)))
    .orderBy(desc(alertTransitions.at))
    .limit(limit)
  return rows.map((r) => ({
    id: r.id,
    from: r.from,
    to: r.to,
    value: r.value,
    threshold: r.threshold,
    alertId: r.alertId,
    at: r.at,
  }))
}
