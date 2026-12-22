import { and, eq, gt, inArray, lt, or } from 'drizzle-orm'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import {
  supportCaseEvents,
  supportCaseEvidence,
  supportCaseLinks,
  supportCaseMessages,
  supportCaseTasks,
  supportCases,
  supportConversations,
  supportSettings,
} from '../../db/schema/support.js'
import { writeAudit } from '../../lib/audit.js'
import { predictionDrivers } from '../models/drivers.js'
import { providerMeta } from '../models/providers.js'
import { loadModel } from '../models/service.js'
import type { ModelSource } from '../models/schemas.js'
import { deleteObject } from '../../lib/storage.js'
import { errors } from '../../lib/errors.js'

/**
 * PLAN_10 Phase 8 — workspace support policy and data retention.
 *
 * Retention here is opt-in and defaults to keep-forever. A support history is
 * evidence in disputes, in incident reviews and sometimes in law; a sweep that
 * deleted it because a default said so would be indefensible. Nothing is visited
 * unless the workspace set a window itself, and every deletion that actually
 * removed something writes an audit row — a purge nobody can see afterwards is
 * indistinguishable from data loss.
 */

const log = pino({ name: 'support-retention', level: config.LOG_LEVEL })

export type SupportSettingsRow = typeof supportSettings.$inferSelect

/** The workspace's support policy, materialised on first read. */
export async function loadSupportSettings(workspaceId: string): Promise<SupportSettingsRow> {
  const [existing] = await db
    .select()
    .from(supportSettings)
    .where(eq(supportSettings.workspaceId, workspaceId))
    .limit(1)
  if (existing) return existing
  const [created] = await db
    .insert(supportSettings)
    .values({ workspaceId })
    .onConflictDoNothing({ target: supportSettings.workspaceId })
    .returning()
  if (created) return created
  const [row] = await db
    .select()
    .from(supportSettings)
    .where(eq(supportSettings.workspaceId, workspaceId))
    .limit(1)
  if (!row) throw errors.internal('support settings load failed')
  return row
}

export const serializeSupportSettings = (row: SupportSettingsRow) => ({
  workspaceId: row.workspaceId,
  evidenceRetentionDays: row.evidenceRetentionDays,
  closedCaseRetentionDays: row.closedCaseRetentionDays,
  requireWebhookSignature: row.requireWebhookSignature,
  supportModelId: row.supportModelId,
  updatedBy: row.updatedBy,
  updatedAt: row.updatedAt,
})

/**
 * Validate a support model override at SAVE time rather than at the first
 * triage. `resolveAssistantModel` re-checks the same things when the call runs,
 * but it also enforces the kill switch and the cloud-model gate — conditions
 * that may be temporary and must not stop someone from recording which model
 * support should use. So this checks only what is permanent about the model
 * itself: it exists in this workspace, is provider-backed, and can chat.
 */
export async function assertSupportModel(workspaceId: string, modelId: string): Promise<void> {
  const model = await loadModel(workspaceId, modelId)
  const source = model.source as ModelSource
  if (source.kind !== 'provider') {
    throw errors.badRequest(
      'not_a_provider_model',
      `Model "${model.slug}" is a ${source.kind} source — support analysis needs a provider-backed model`,
    )
  }
  const meta = providerMeta(source.provider)
  if (!meta.supportsChat || !predictionDrivers[source.provider].chat) {
    throw errors.badRequest(
      'model_not_chat_capable',
      `${meta.label} has no chat API — pick an Ollama, OpenAI-compatible or other chat-capable model`,
      { provider: source.provider },
    )
  }
}

export interface SupportRetentionReport {
  workspaces: number
  evidence: number
  objects: number
  cases: number
  messages: number
  events: number
  tasks: number
}

const emptyReport = (): SupportRetentionReport => ({
  workspaces: 0,
  evidence: 0,
  objects: 0,
  cases: 0,
  messages: 0,
  events: 0,
  tasks: 0,
})

/**
 * Evidence past the window, with its stored objects. The row is deleted after the
 * objects, not before: an orphaned object costs storage, while an orphaned row
 * points the evidence viewer at bytes that are already gone.
 */
async function purgeEvidence(workspaceId: string, retentionDays: number, report: SupportRetentionReport) {
  if (retentionDays <= 0) return
  const cutoff = new Date(Date.now() - retentionDays * 24 * 3600 * 1000).toISOString()
  const rows = await db
    .select({
      id: supportCaseEvidence.id,
      screenshotKey: supportCaseEvidence.screenshotKey,
      payloadKey: supportCaseEvidence.payloadKey,
    })
    .from(supportCaseEvidence)
    .where(and(eq(supportCaseEvidence.workspaceId, workspaceId), lt(supportCaseEvidence.createdAt, cutoff)))
    .limit(1_000)
  if (rows.length === 0) return

  for (const row of rows) {
    for (const key of [row.screenshotKey, row.payloadKey]) {
      if (!key) continue
      try {
        await deleteObject(key)
        report.objects += 1
      } catch (err) {
        // storage being unavailable must not strand the row deletion below in a
        // half-applied state on every subsequent sweep
        log.warn({ err: (err as Error).message, key }, 'evidence object delete failed')
      }
    }
  }
  const deleted = await db
    .delete(supportCaseEvidence)
    .where(
      inArray(
        supportCaseEvidence.id,
        rows.map((r) => r.id),
      ),
    )
    .returning({ id: supportCaseEvidence.id })
  report.evidence += deleted.length
}

/**
 * Closed and cancelled cases past the window, with everything hanging off them.
 * Only terminal cases are ever eligible: an open case is live work, however old.
 */
async function purgeClosedCases(workspaceId: string, retentionDays: number, report: SupportRetentionReport) {
  if (retentionDays <= 0) return
  const cutoff = new Date(Date.now() - retentionDays * 24 * 3600 * 1000).toISOString()
  const rows = await db
    .select({ id: supportCases.id })
    .from(supportCases)
    .where(
      and(
        eq(supportCases.workspaceId, workspaceId),
        inArray(supportCases.status, ['closed', 'cancelled']),
        // the terminal stamp, not createdAt: a case closed yesterday is one day
        // old for retention purposes however long it was open
        or(lt(supportCases.closedAt, cutoff), and(lt(supportCases.updatedAt, cutoff), eq(supportCases.status, 'cancelled')))!,
      ),
    )
    .limit(500)
  if (rows.length === 0) return
  const ids = rows.map((r) => r.id)

  const evidence = await db
    .select({
      id: supportCaseEvidence.id,
      screenshotKey: supportCaseEvidence.screenshotKey,
      payloadKey: supportCaseEvidence.payloadKey,
    })
    .from(supportCaseEvidence)
    .where(inArray(supportCaseEvidence.caseId, ids))
  for (const row of evidence) {
    for (const key of [row.screenshotKey, row.payloadKey]) {
      if (!key) continue
      try {
        await deleteObject(key)
        report.objects += 1
      } catch (err) {
        log.warn({ err: (err as Error).message, key }, 'evidence object delete failed')
      }
    }
  }

  const messages = await db.delete(supportCaseMessages).where(inArray(supportCaseMessages.caseId, ids)).returning({ id: supportCaseMessages.id })
  const events = await db.delete(supportCaseEvents).where(inArray(supportCaseEvents.caseId, ids)).returning({ id: supportCaseEvents.id })
  const tasks = await db.delete(supportCaseTasks).where(inArray(supportCaseTasks.caseId, ids)).returning({ id: supportCaseTasks.id })
  await db.delete(supportCaseLinks).where(inArray(supportCaseLinks.caseId, ids))
  await db.delete(supportCaseEvidence).where(inArray(supportCaseEvidence.caseId, ids))
  await db.delete(supportConversations).where(inArray(supportConversations.caseId, ids))
  const cases = await db.delete(supportCases).where(inArray(supportCases.id, ids)).returning({ id: supportCases.id })

  report.messages += messages.length
  report.events += events.length
  report.tasks += tasks.length
  report.evidence += evidence.length
  report.cases += cases.length
}

/** One workspace's purge. Exported so a test can drive it without the scheduler. */
export async function purgeSupportWorkspace(
  workspaceId: string,
  windows: { evidenceRetentionDays: number; closedCaseRetentionDays: number },
): Promise<SupportRetentionReport> {
  const report = emptyReport()
  report.workspaces = 1
  await purgeClosedCases(workspaceId, windows.closedCaseRetentionDays, report)
  await purgeEvidence(workspaceId, windows.evidenceRetentionDays, report)
  return report
}

/** One tick: every workspace that opted into a retention window. */
export async function runSupportRetentionSweep(): Promise<SupportRetentionReport> {
  const rows = await db
    .select({
      workspaceId: supportSettings.workspaceId,
      evidenceRetentionDays: supportSettings.evidenceRetentionDays,
      closedCaseRetentionDays: supportSettings.closedCaseRetentionDays,
    })
    .from(supportSettings)
    .where(or(gt(supportSettings.evidenceRetentionDays, 0), gt(supportSettings.closedCaseRetentionDays, 0))!)

  const total = emptyReport()
  for (const row of rows) {
    try {
      const report = await purgeSupportWorkspace(row.workspaceId, row)
      total.workspaces += report.workspaces
      total.evidence += report.evidence
      total.objects += report.objects
      total.cases += report.cases
      total.messages += report.messages
      total.events += report.events
      total.tasks += report.tasks
      if (report.evidence + report.cases > 0) {
        await writeAudit({
          workspaceId: row.workspaceId,
          action: 'support.retention.purge',
          resourceType: 'support_settings',
          resourceId: row.workspaceId,
          metadata: {
            evidenceRetentionDays: row.evidenceRetentionDays,
            closedCaseRetentionDays: row.closedCaseRetentionDays,
            ...report,
          },
        })
      }
    } catch (err) {
      log.warn({ err: (err as Error).message, workspaceId: row.workspaceId }, 'support retention sweep failed')
    }
  }
  return total
}
