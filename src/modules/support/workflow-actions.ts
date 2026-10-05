import { and, desc, eq } from 'drizzle-orm'
import { notifyTrackers } from '../trackers/outbound.js'
import { db } from '../../db/index.js'
import { workspaceMembers } from '../../db/schema/auth.js'
import { workflows } from '../../db/schema/workflows.js'
import { supportCaseMessages, supportCases, supportCaseTasks, supportConversations } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import {
  runCaseCorrelation,
  runCaseInvestigation,
  runCaseKnowledgeDraft,
  runCaseSummary,
  runCaseTriage,
} from './ai.js'
import { deliverReply, loadChannel } from './channels.js'
import { CASE_PRIORITIES, CASE_STATUSES, type CasePriority, type CaseStatus } from './schemas.js'
import { loadCase, loadSlaPolicy, recordCaseEvent, slaDueTimes, userName, type CaseRow } from './service.js'
import type { TurnActor } from '../assistant/service.js'

/**
 * PLAN_10 Phase 5 — the `support` workflow action's executor. Each op re-uses
 * the same service-level moves the HTTP routes make (stamps, timeline entries,
 * SLA re-stamp, channel delivery), with the workflow as the recorded actor.
 * Deliberately NOT the HTTP layer: a workflow is workspace-level automation
 * authored by someone who already had the right, same stance as the k8s action.
 */

export interface SupportOpSpec {
  op: 'assign' | 'set_status' | 'set_priority' | 'add_note' | 'create_task' | 'reply' | 'ai_triage' | 'ai_summarize'
  /** rendered — a case uuid or a `SUP-n` key */
  caseId: string
  assigneeId?: string
  status?: string
  priority?: string
  /** rendered note body / reply body / task title */
  text?: string
}

const ACTOR = 'automation'

/** Accept a uuid or a rendered `SUP-n` key — templates naturally produce either. */
export async function resolveCase(workspaceId: string, ref: string): Promise<CaseRow> {
  const key = /^SUP-(\d+)$/i.exec(ref.trim())
  if (key) {
    const [row] = await db
      .select()
      .from(supportCases)
      .where(and(eq(supportCases.workspaceId, workspaceId), eq(supportCases.number, Number(key[1]))))
      .limit(1)
    if (!row) throw errors.notFound('case', ref)
    return row
  }
  return loadCase(workspaceId, ref)
}

export async function runSupportOp(
  workspaceId: string,
  spec: SupportOpSpec,
  workflowName: string,
): Promise<Record<string, unknown>> {
  const row = await resolveCase(workspaceId, spec.caseId)
  const via = `workflow "${workflowName}"`

  switch (spec.op) {
    case 'assign': {
      if (!spec.assigneeId) throw errors.badRequest('missing_field', 'support assign action needs an assigneeId')
      if (row.assigneeId === spec.assigneeId) return { caseId: row.id, unchanged: true }
      const patch: Record<string, unknown> = { assigneeId: spec.assigneeId }
      if (row.status === 'new') patch.status = 'assigned'
      await db.update(supportCases).set(patch).where(eq(supportCases.id, row.id))
      const toName = await userName(spec.assigneeId)
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'case.assigned',
        actorName: ACTOR,
        message: `Assigned to ${toName || spec.assigneeId} by ${via}`,
        data: { from: row.assigneeId, to: spec.assigneeId },
      })
      return { caseId: row.id, assigneeId: spec.assigneeId }
    }
    case 'set_status': {
      const status = spec.status as CaseStatus | undefined
      if (!status || !CASE_STATUSES.includes(status)) {
        throw errors.badRequest('missing_field', 'support set_status action needs a valid status')
      }
      if (row.status === status) return { caseId: row.id, unchanged: true }
      const patch: Record<string, unknown> = { status }
      // same stamp-once side effects as the case PATCH route
      if (status === 'resolved' && !row.resolvedAt) patch.resolvedAt = new Date().toISOString()
      if (status === 'closed' && !row.closedAt) patch.closedAt = new Date().toISOString()
      await db.update(supportCases).set(patch).where(eq(supportCases.id, row.id))
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'case.status_changed',
        actorName: ACTOR,
        message: `Status ${row.status} → ${status} by ${via}`,
        data: { from: row.status, to: status },
      })
      await notifyTrackers(workspaceId, row.id, { type: 'status', status })
      return { caseId: row.id, status }
    }
    case 'set_priority': {
      const priority = spec.priority as CasePriority | undefined
      if (!priority || !CASE_PRIORITIES.includes(priority)) {
        throw errors.badRequest('missing_field', 'support set_priority action needs a valid priority')
      }
      if (row.priority === priority) return { caseId: row.id, unchanged: true }
      // priority change re-stamps SLA due times, anchored at creation — route parity
      const policy = row.slaPolicyId ? await loadSlaPolicy(workspaceId, row.slaPolicyId) : null
      const dues = slaDueTimes(policy, priority, row.createdAt)
      await db.update(supportCases).set({ priority, ...dues }).where(eq(supportCases.id, row.id))
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'case.priority_changed',
        actorName: ACTOR,
        message: `Priority ${row.priority} → ${priority} by ${via}`,
        data: { from: row.priority, to: priority },
      })
      await notifyTrackers(workspaceId, row.id, { type: 'priority', priority })
      return { caseId: row.id, priority }
    }
    case 'add_note': {
      if (!spec.text) throw errors.badRequest('missing_field', 'support add_note action needs a template')
      const [message] = await db
        .insert(supportCaseMessages)
        .values({
          workspaceId,
          caseId: row.id,
          direction: 'internal',
          authorType: 'system',
          authorName: ACTOR,
          body: spec.text,
          metadata: { workflow: workflowName },
        })
        .returning()
      if (!message) throw errors.internal('message insert failed')
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'message.added',
        actorName: ACTOR,
        message: `Internal note added by ${via}`,
        data: { direction: 'internal', messageId: message.id },
      })
      await notifyTrackers(workspaceId, row.id, { type: 'note', messageId: message.id })
      return { caseId: row.id, messageId: message.id }
    }
    case 'create_task': {
      if (!spec.text) throw errors.badRequest('missing_field', 'support create_task action needs a template (task title)')
      const [task] = await db
        .insert(supportCaseTasks)
        .values({
          workspaceId,
          caseId: row.id,
          title: spec.text.slice(0, 300),
          priority: (spec.priority as CasePriority | undefined) ?? 'P3',
          assigneeId: spec.assigneeId ?? null,
        })
        .returning()
      if (!task) throw errors.internal('task insert failed')
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'task.created',
        actorName: ACTOR,
        message: `Task created by ${via}: ${task.title}`,
        data: { taskId: task.id },
      })
      return { caseId: row.id, taskId: task.id }
    }
    case 'reply': {
      if (!spec.text) throw errors.badRequest('missing_field', 'support reply action needs a template')
      // reply through the case's most recent channel conversation — the same
      // door the customer used; without one there is nowhere to deliver
      const [conversation] = await db
        .select()
        .from(supportConversations)
        .where(and(eq(supportConversations.workspaceId, workspaceId), eq(supportConversations.caseId, row.id)))
        .orderBy(desc(supportConversations.lastInboundAt), desc(supportConversations.createdAt))
        .limit(1)
      if (!conversation) {
        throw errors.badRequest('no_conversation', 'case has no channel conversation to reply through')
      }
      const channel = await loadChannel(workspaceId, conversation.channelId)
      const { result } = await deliverReply(workspaceId, channel, row, spec.text)
      const [message] = await db
        .insert(supportCaseMessages)
        .values({
          workspaceId,
          caseId: row.id,
          direction: 'outbound',
          authorType: 'system',
          authorName: ACTOR,
          body: spec.text,
          channel: channel.kind,
          channelId: channel.id,
          externalId: result.providerMessageId,
          metadata: { workflow: workflowName, delivery: result.detail },
        })
        .returning()
      if (!message) throw errors.internal('message insert failed')
      // the first outbound reply satisfies the first-response SLA clock
      if (!row.firstResponseAt) {
        await db.update(supportCases).set({ firstResponseAt: message.createdAt }).where(eq(supportCases.id, row.id))
      }
      await recordCaseEvent({
        workspaceId,
        caseId: row.id,
        type: 'message.added',
        actorName: ACTOR,
        message: `Reply sent via ${channel.kind} by ${via}`,
        data: { direction: 'outbound', messageId: message.id, channelId: channel.id },
      })
      return { caseId: row.id, messageId: message.id, channel: channel.kind }
    }
    case 'ai_triage': {
      const triage = await runCaseTriage(workspaceId, row)
      return { caseId: row.id, triage }
    }
    case 'ai_summarize': {
      const summary = await runCaseSummary(workspaceId, row)
      return { caseId: row.id, summary }
    }
  }
}

// ---- support_ai action ------------------------------------------------------------

export interface SupportAiOpSpec {
  op: 'triage' | 'summarize' | 'correlate' | 'investigate' | 'propose_knowledge'
  /** rendered — a case uuid or a `SUP-n` key */
  caseId: string
  /** per-workflow model override; absent → the workspace support model → assistant default */
  modelId?: string
}

/**
 * The workflow author, with the role they hold now. `investigate` executes tools
 * as this person, so a workflow can never read past what its author may read,
 * and it fails the moment they lose membership rather than quietly running on a
 * stale grant. The four one-shot analyses need no identity — they read the case
 * the trigger already handed them and write only onto `metadata.ai`.
 */
async function workflowAuthor(workspaceId: string, workflowId: string): Promise<TurnActor> {
  const [wf] = await db
    .select({ createdBy: workflows.createdBy })
    .from(workflows)
    .where(and(eq(workflows.workspaceId, workspaceId), eq(workflows.id, workflowId)))
    .limit(1)
  if (!wf?.createdBy) {
    throw errors.badRequest(
      'no_workflow_author',
      'This workflow has no author on record, so an AI investigation has no identity to run its reads as',
    )
  }
  const [member] = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, wf.createdBy)))
    .limit(1)
  if (!member) {
    throw errors.badRequest(
      'workflow_author_not_member',
      'The workflow author is no longer a member of this workspace — an AI investigation would have no role to run as',
    )
  }
  return { userId: wf.createdBy, role: member.role }
}

export async function runSupportAiOp(
  workspaceId: string,
  spec: SupportAiOpSpec,
  workflow: { id: string; name: string },
): Promise<Record<string, unknown>> {
  const row = await resolveCase(workspaceId, spec.caseId)
  const modelId = spec.modelId ?? null

  switch (spec.op) {
    // each core already writes its own timeline entry — a second one here would
    // double every workflow-run triage on the case's history
    case 'triage': {
      const triage = await runCaseTriage(workspaceId, row, modelId)
      return { caseId: row.id, triage }
    }
    case 'summarize': {
      const summary = await runCaseSummary(workspaceId, row, modelId)
      return { caseId: row.id, summary }
    }
    case 'correlate': {
      const correlation = await runCaseCorrelation(workspaceId, row, modelId)
      return { caseId: row.id, candidates: correlation.candidates, related: correlation.related.length }
    }
    case 'propose_knowledge': {
      const draft = await runCaseKnowledgeDraft(workspaceId, row, modelId)
      return { caseId: row.id, title: draft.title, model: draft.model }
    }
    case 'investigate': {
      const actor = await workflowAuthor(workspaceId, workflow.id)
      const result = await runCaseInvestigation({ workspaceId, row, actor, modelId })
      return {
        caseId: row.id,
        sessionId: result.sessionId,
        messageId: result.messageId,
        toolCalls: result.toolCalls.length,
        model: result.model,
      }
    }
  }
}
