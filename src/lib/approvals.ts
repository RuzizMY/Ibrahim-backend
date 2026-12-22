import { sql } from 'drizzle-orm'
import { forWorkspace } from '../db/scoped.js'
import { workspaceMembers } from '../db/schema/auth.js'
import { errors } from './errors.js'

/**
 * docs/PLAN.md §3.4 — dual control for a workspace of one.
 *
 * `run-script` on a customer's server needs a second approver, and a solo founder has
 * none: the rule would be a dead end rather than a safeguard. So in a workspace with
 * exactly ONE member, the author's own explicit approval of the script counts — still
 * pinned to the script's hash, still revoked when the script changes. Such an approval
 * is stored with `solo: true`, and it is VOID the moment a second member joins
 * (`assertSoloApprovalValid`): from then on there is somebody else who can look.
 */

export async function memberCount(workspaceId: string): Promise<number> {
  const [row] = await forWorkspace(workspaceId).pick({ n: sql<number>`count(*)::int` }, workspaceMembers)
  return row?.n ?? 0
}

/**
 * The approver check every script/program approval route shares. Someone other than
 * the author always passes; the author passes only alone in the workspace, and the
 * caller stores the returned `solo` on the approval so it can be re-armed later.
 */
export async function assertApprover(args: {
  workspaceId: string
  approverId: string
  creatorId: string | null | undefined
  /** what is being approved, for the refusal: "this service", "this project" */
  what: string
}): Promise<{ solo: boolean }> {
  if (!args.creatorId || args.creatorId !== args.approverId) return { solo: false }
  if ((await memberCount(args.workspaceId)) === 1) return { solo: true }
  throw errors.conflict('approval_self', `The approver must be someone other than whoever created ${args.what}`)
}

export const APPROVAL_REARMED_MESSAGE =
  'A second member joined this workspace, so the script needs approval from someone other than its author'

/** True when a stored approval was a solo one and the workspace is no longer solo. */
export async function soloApprovalVoid(workspaceId: string, approval: { solo?: unknown } | null | undefined): Promise<boolean> {
  if (!approval || approval.solo !== true) return false
  return (await memberCount(workspaceId)) > 1
}

/** Refuse a solo approval in a workspace that has since gained a member. */
export async function assertSoloApprovalValid(workspaceId: string, approval: { solo?: unknown } | null | undefined): Promise<void> {
  if (await soloApprovalVoid(workspaceId, approval)) throw errors.conflict('approval_rearmed', APPROVAL_REARMED_MESSAGE)
}
