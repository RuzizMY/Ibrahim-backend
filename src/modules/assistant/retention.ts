import { and, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm'
import { db, withStatementTimeout } from '../../db/index.js'
import {
  assistantActionRequests,
  assistantMessages,
  assistantSessions,
  assistantSettings,
  assistantToolCalls,
} from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'

/**
 * PLAN_9 N5 — conversation retention (§17 "prompt and response logs must support
 * retention controls").
 *
 * One fleet sweep, not one job per workspace: the whole thing is three deletes per
 * workspace with a retention window set, and a per-workspace job would cost more in
 * scheduling than in work. Workspaces that never set `retentionDays` are not
 * visited at all — the default is keep-forever, and a sweep that quietly deleted
 * history nobody asked it to delete would be the worst possible bug here.
 */

export interface RetentionReport {
  workspaces: number
  messages: number
  toolCalls: number
  sessions: number
  /** N6: decided proposals age out; a pending one is never swept away unanswered */
  actionRequests: number
}

const RETENTION_STATEMENT_TIMEOUT_MS = 5 * 60_000

/** Sessions whose *every* message aged out are removed too — an empty thread is litter. */
export async function purgeWorkspace(workspaceId: string, retentionDays: number): Promise<RetentionReport> {
  const report: RetentionReport = { workspaces: 1, messages: 0, toolCalls: 0, sessions: 0, actionRequests: 0 }
  if (retentionDays <= 0) return { ...report, workspaces: 0 }
  const cutoff = new Date(Date.now() - retentionDays * 24 * 3600 * 1000).toISOString()

  // a first sweep over a long-unswept workspace can delete a lot — give it longer than
  // the global DB_STATEMENT_TIMEOUT_MS, in its own transaction (pooler-safe SET LOCAL)
  await withStatementTimeout(RETENTION_STATEMENT_TIMEOUT_MS, async (tx) => {
    const toolCalls = await tx
      .delete(assistantToolCalls)
      .where(and(eq(assistantToolCalls.workspaceId, workspaceId), lt(assistantToolCalls.startedAt, cutoff)))
      .returning({ id: assistantToolCalls.id })
    report.toolCalls = toolCalls.length

    // a *decided* request past the window goes; a pending one stays however old it
    // is, because deleting an unanswered proposal silently answers it
    const requests = await tx
      .delete(assistantActionRequests)
      .where(
        and(
          eq(assistantActionRequests.workspaceId, workspaceId),
          lt(assistantActionRequests.createdAt, cutoff),
          ne(assistantActionRequests.status, 'pending'),
        ),
      )
      .returning({ id: assistantActionRequests.id })
    report.actionRequests = requests.length

    const messages = await tx
      .delete(assistantMessages)
      .where(and(eq(assistantMessages.workspaceId, workspaceId), lt(assistantMessages.createdAt, cutoff)))
      .returning({ id: assistantMessages.id })
    report.messages = messages.length

    // a session is only dropped once it holds nothing: a thread with one surviving
    // message is still a conversation, and its title is still how someone finds it
    const empty = await tx
      .select({ id: assistantSessions.id })
      .from(assistantSessions)
      .where(
        and(
          eq(assistantSessions.workspaceId, workspaceId),
          lt(assistantSessions.updatedAt, cutoff),
          sql`not exists (select 1 from ibrahim.assistant_messages m where m.session_id = ${assistantSessions.id})`,
        ),
      )
    if (empty.length > 0) {
      await tx.delete(assistantSessions).where(
        inArray(
          assistantSessions.id,
          empty.map((row) => row.id),
        ),
      )
      report.sessions = empty.length
    }
  })
  return report
}

/** One tick: every workspace that opted into a retention window. */
export async function runRetentionSweep(): Promise<RetentionReport> {
  const rows = await db
    .select({ workspaceId: assistantSettings.workspaceId, retentionDays: assistantSettings.retentionDays })
    .from(assistantSettings)
    .where(gt(assistantSettings.retentionDays, 0))

  const total: RetentionReport = { workspaces: 0, messages: 0, toolCalls: 0, sessions: 0, actionRequests: 0 }
  for (const row of rows) {
    const report = await purgeWorkspace(row.workspaceId, row.retentionDays)
    total.workspaces += report.workspaces
    total.messages += report.messages
    total.toolCalls += report.toolCalls
    total.sessions += report.sessions
    total.actionRequests += report.actionRequests
    // a deletion nobody can see is indistinguishable from data loss; the sweep is
    // silent when it removed nothing, and audited when it removed something
    if (report.messages + report.toolCalls + report.sessions + report.actionRequests > 0) {
      await writeAudit({
        workspaceId: row.workspaceId,
        action: 'assistant.retention.purge',
        resourceType: 'assistant_settings',
        resourceId: row.workspaceId,
        metadata: { retentionDays: row.retentionDays, ...report },
      })
    }
  }
  return total
}
