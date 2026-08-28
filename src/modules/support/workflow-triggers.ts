import type { Redis } from 'ioredis'
import { eq } from 'drizzle-orm'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflows } from '../../db/schema/workflows.js'
import type { StoredTrigger } from '../workflows/schemas.js'
import { enqueueWorkflowRun } from '../workflows/scheduling.js'
import type { SupportTriggerEvent } from './schemas.js'
import { recordCaseEvent, type CaseRow } from './service.js'

/**
 * PLAN_10 Phase 5 — support domain events → subscribed workflows.
 *
 * Same shape as the alert trigger's `triggerAlertWorkflows`: a table-scan
 * fan-out that calls the one admission function. Fire-and-forget everywhere —
 * a workflow that fails to enqueue must never fail the case operation that
 * caused it. Each started run is stamped on the case timeline, which is what
 * `GET /support/cases/:id/workflow-runs` reads back.
 */

const log = pino({ name: 'support-workflow-triggers', level: config.LOG_LEVEL })

export interface SupportEventPayload extends Record<string, unknown> {
  /** `manual` = a person ran a workflow on the case from the case page */
  event: SupportTriggerEvent | 'manual'
  caseId: string
  caseKey: string
  title: string
  status: string
  priority: string
  severity: string
  channel: string
  type: string
}

/** The run ctx for a case event — `{{ctx.caseId}}`, `when: ctx.priority == "P1"`, etc. */
export function caseEventPayload(
  event: SupportTriggerEvent | 'manual',
  row: CaseRow,
  extra: Record<string, unknown> = {},
): SupportEventPayload {
  return {
    event,
    caseId: row.id,
    caseKey: `SUP-${row.number}`,
    title: row.title,
    status: row.status,
    priority: row.priority,
    severity: row.severity,
    channel: row.channel,
    type: row.type,
    customerId: row.customerId,
    assigneeId: row.assigneeId,
    applicationId: row.applicationId,
    serviceId: row.serviceId,
    tags: row.tags,
    createdAt: row.createdAt,
    ...extra,
  }
}

/**
 * Fire every active workflow subscribed to `event` in this workspace. The
 * trigger's own `priority`/`channel` filters narrow server-side; finer
 * conditions live in task `when` guards over the ctx.
 */
export async function fireSupportWorkflows(
  redis: Redis,
  workspaceId: string,
  payload: SupportEventPayload,
): Promise<void> {
  try {
    const rows = await db.select().from(workflows).where(eq(workflows.workspaceId, workspaceId))
    for (const wf of rows) {
      const trigger = wf.trigger as StoredTrigger
      if (wf.status !== 'active' || trigger.type !== 'support') continue
      if (trigger.event !== payload.event) continue
      if (trigger.priority && trigger.priority !== payload.priority) continue
      if (trigger.channel && trigger.channel !== payload.channel) continue
      try {
        const { runId, status } = await enqueueWorkflowRun(redis, wf, { trigger: 'support', ctx: payload })
        if (status === 'skipped') continue
        await recordCaseEvent({
          workspaceId,
          caseId: payload.caseId,
          type: 'workflow.started',
          actorName: 'automation',
          message: `Workflow "${wf.name}" started (${payload.event})`,
          data: { workflowId: wf.id, workflowName: wf.name, runId, event: payload.event },
        })
      } catch (err) {
        log.warn({ err: (err as Error).message, workflowId: wf.id }, 'support-triggered workflow enqueue failed')
      }
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, workspaceId, event: payload.event }, 'support workflow fan-out failed')
  }
}
