import { and, desc, eq } from 'drizzle-orm'
import { MODULES } from '../../lib/modules.js'
import { getAccess } from '../teams/access.js'
import { toolAllowed, toolModule } from './tool-modules.js'
import { db } from '../../db/index.js'
import { assistantActionRequests } from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { actionToolByName, type AssistantActionTool } from './actions.js'
import { recordActionRequest } from './metrics.js'
import type { ToolContext } from './tools.js'

/**
 * PLAN_9 N6 — action requests.
 *
 * The rule this file exists to enforce: **the request is not the authority**.
 * Approving one does not grant anything; it re-runs the owning module's own
 * service function with the *approver's* identity, and that function's role gate,
 * reference checks and dual control decide whether the change is legal. A request
 * that survived a role change, a revoked membership or a deleted data source
 * therefore fails at approval time, which is exactly what should happen.
 */

export type ActionRequestRow = typeof assistantActionRequests.$inferSelect

export interface CreateActionRequestInput {
  workspaceId: string
  sessionId: string
  toolCallId?: string | null
  tool: AssistantActionTool<never>
  input: Record<string, unknown>
  createdBy: string
}

export async function createActionRequest(args: CreateActionRequestInput): Promise<ActionRequestRow> {
  const proposal = args.tool.propose(args.input as never)
  const [row] = await db
    .insert(assistantActionRequests)
    .values({
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      toolCallId: args.toolCallId ?? null,
      tool: args.tool.name,
      title: proposal.title,
      description: proposal.description,
      risk: args.tool.risk,
      // stored already validated, so approval replays exactly what was proposed —
      // an approver who wants something else rejects and asks again
      proposedInput: args.input,
      createdBy: args.createdBy,
    })
    .returning()
  if (!row) throw errors.internal('assistant action request insert failed')
  await writeAudit({
    workspaceId: args.workspaceId,
    actorId: args.createdBy,
    action: 'assistant.action_request.create',
    resourceType: 'assistant_action_request',
    resourceId: row.id,
    metadata: { tool: row.tool, risk: row.risk, title: row.title, sessionId: args.sessionId },
  })
  recordActionRequest({
    workspaceId: args.workspaceId,
    sessionId: args.sessionId,
    tool: row.tool,
    risk: row.risk,
    decision: 'created',
    durationMs: 0,
    status: 200,
  })
  return row
}

export async function loadActionRequest(workspaceId: string, id: string): Promise<ActionRequestRow> {
  const [row] = await db
    .select()
    .from(assistantActionRequests)
    .where(and(eq(assistantActionRequests.id, id), eq(assistantActionRequests.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('assistant action request', id)
  return row
}

export async function listActionRequests(
  workspaceId: string,
  args: { status?: string; sessionId?: string; limit: number },
): Promise<ActionRequestRow[]> {
  const conds = [eq(assistantActionRequests.workspaceId, workspaceId)]
  if (args.status) conds.push(eq(assistantActionRequests.status, args.status))
  if (args.sessionId) conds.push(eq(assistantActionRequests.sessionId, args.sessionId))
  return db
    .select()
    .from(assistantActionRequests)
    .where(and(...conds))
    .orderBy(desc(assistantActionRequests.createdAt), desc(assistantActionRequests.id))
    .limit(args.limit)
}

export interface Approver {
  userId: string
  ip?: string
}

/** A `dangerous` action needs an admin to approve it, not merely an editor. */
const minRoleFor = (risk: string) => (risk === 'dangerous' ? 'admin' : 'editor')

/**
 * Approve and execute, in that order but as one operation.
 *
 * The status flips to `approved` only if the module accepted the change; a module
 * error leaves the row `failed` with the message, because a request marked approved
 * that produced nothing is the worst of both records.
 */
export async function approveActionRequest(
  workspaceId: string,
  id: string,
  approver: Approver,
): Promise<ActionRequestRow> {
  const request = await loadActionRequest(workspaceId, id)
  if (request.status !== 'pending') {
    throw errors.conflict('action_request_decided', `This request was already ${request.status}`)
  }
  const tool = actionToolByName(request.tool)
  if (!tool) {
    throw errors.conflict('unknown_action_tool', `No action tool named "${request.tool}" exists any more`)
  }
  // the approver's own role, re-read now — not the requester's, and not whatever
  // it was when the assistant proposed this
  await requireMemberRole(workspaceId, approver.userId, minRoleFor(request.risk))
  // docs/TEAMS.md §6.3 — and the approver's module access, re-read now too
  if (!toolAllowed(tool, await getAccess(workspaceId, approver.userId))) {
    const module = toolModule(tool.name)
    throw errors.forbidden(`Approving this needs "operate" access to ${module ? MODULES[module].name : 'its module'}`)
  }

  const started = Date.now()
  const ctx: ToolContext = {
    workspaceId,
    userId: approver.userId,
    // the module functions re-read the role themselves; this is for tools that
    // want to report it, never for a gate
    role: minRoleFor(request.risk) === 'admin' ? 'admin' : 'editor',
  }
  // the input is re-validated: a proposal stored before a schema change must not
  // reach a module function in a shape it no longer accepts
  const parsed = tool.input.safeParse(request.proposedInput)
  if (!parsed.success) {
    return fail(workspaceId, request, approver, `The proposed input is no longer valid: ${parsed.error.message}`, started)
  }

  try {
    const outcome = await tool.execute(ctx, parsed.data as never)
    const [row] = await db
      .update(assistantActionRequests)
      .set({
        status: 'approved',
        result: { summary: outcome.summary, ...outcome.result },
        decidedBy: approver.userId,
        decidedAt: new Date().toISOString(),
        error: null,
      })
      .where(eq(assistantActionRequests.id, id))
      .returning()
    await writeAudit({
      workspaceId,
      actorId: approver.userId,
      action: 'assistant.action_request.approve',
      resourceType: 'assistant_action_request',
      resourceId: id,
      metadata: { tool: request.tool, risk: request.risk, summary: outcome.summary, result: outcome.result },
      ip: approver.ip,
    })
    recordActionRequest({
      workspaceId,
      sessionId: request.sessionId,
      tool: request.tool,
      risk: request.risk,
      decision: 'approved',
      durationMs: Date.now() - started,
      status: 200,
    })
    return row!
  } catch (err) {
    const message = err instanceof AppError ? err.message : 'The action failed'
    return fail(workspaceId, request, approver, message, started)
  }
}

/** An approved-but-failed request: decided, recorded, and explicitly not done. */
async function fail(
  workspaceId: string,
  request: ActionRequestRow,
  approver: Approver,
  message: string,
  started: number,
): Promise<ActionRequestRow> {
  const [row] = await db
    .update(assistantActionRequests)
    .set({
      status: 'failed',
      error: message,
      decidedBy: approver.userId,
      decidedAt: new Date().toISOString(),
    })
    .where(eq(assistantActionRequests.id, request.id))
    .returning()
  await writeAudit({
    workspaceId,
    actorId: approver.userId,
    action: 'assistant.action_request.fail',
    resourceType: 'assistant_action_request',
    resourceId: request.id,
    metadata: { tool: request.tool, risk: request.risk, error: message },
    ip: approver.ip,
  })
  recordActionRequest({
    workspaceId,
    sessionId: request.sessionId,
    tool: request.tool,
    risk: request.risk,
    decision: 'failed',
    durationMs: Date.now() - started,
    status: 500,
    error: message,
  })
  return row!
}

/** Rejecting leaves nothing behind but the record that it was asked for and refused. */
export async function rejectActionRequest(
  workspaceId: string,
  id: string,
  approver: Approver,
  reason?: string,
): Promise<ActionRequestRow> {
  const request = await loadActionRequest(workspaceId, id)
  if (request.status !== 'pending') {
    throw errors.conflict('action_request_decided', `This request was already ${request.status}`)
  }
  await requireMemberRole(workspaceId, approver.userId, minRoleFor(request.risk))
  const [row] = await db
    .update(assistantActionRequests)
    .set({
      status: 'rejected',
      reason: reason ?? null,
      decidedBy: approver.userId,
      decidedAt: new Date().toISOString(),
    })
    .where(eq(assistantActionRequests.id, id))
    .returning()
  await writeAudit({
    workspaceId,
    actorId: approver.userId,
    action: 'assistant.action_request.reject',
    resourceType: 'assistant_action_request',
    resourceId: id,
    metadata: { tool: request.tool, risk: request.risk, reason: reason ?? null },
    ip: approver.ip,
  })
  recordActionRequest({
    workspaceId,
    sessionId: request.sessionId,
    tool: request.tool,
    risk: request.risk,
    decision: 'rejected',
    durationMs: 0,
    status: 200,
  })
  return row!
}

export const serializeActionRequest = (row: ActionRequestRow) => ({
  id: row.id,
  sessionId: row.sessionId,
  toolCallId: row.toolCallId,
  tool: row.tool,
  title: row.title,
  description: row.description,
  risk: row.risk,
  proposedInput: row.proposedInput,
  status: row.status,
  result: row.result,
  error: row.error,
  reason: row.reason,
  createdBy: row.createdBy,
  decidedBy: row.decidedBy,
  decidedAt: row.decidedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})
