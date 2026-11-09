import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { k8sRoleBindings } from '../../db/schema/k8s.js'
import { moduleGrants, resourceGrants, teamMembers, teams } from '../../db/schema/teams.js'
import { invalidateAccess } from './access.js'
import { removeServiceAccount } from './service-accounts.js'

/**
 * Team lifecycle shared by the routes and SCIM. Grants and k8s bindings name a
 * team through a polymorphic `subject_id` with no FK, so they are cleared here;
 * owned objects become UNOWNED via the `resource_owners` cascade (§7).
 */
export async function deleteTeam(workspaceId: string, teamId: string): Promise<{ revokedTokens: number }> {
  const revokedTokens = await removeServiceAccount(workspaceId, teamId)
  await db.transaction(async (tx) => {
    await tx
      .delete(moduleGrants)
      .where(and(eq(moduleGrants.workspaceId, workspaceId), eq(moduleGrants.subjectKind, 'team'), eq(moduleGrants.subjectId, teamId)))
    await tx
      .delete(resourceGrants)
      .where(and(eq(resourceGrants.workspaceId, workspaceId), eq(resourceGrants.subjectKind, 'team'), eq(resourceGrants.subjectId, teamId)))
    await tx
      .delete(k8sRoleBindings)
      .where(and(eq(k8sRoleBindings.workspaceId, workspaceId), eq(k8sRoleBindings.subjectType, 'team'), eq(k8sRoleBindings.subjectId, teamId)))
    await tx.delete(teams).where(and(eq(teams.id, teamId), eq(teams.workspaceId, workspaceId)))
  })
  await invalidateAccess(workspaceId)
  return { revokedTokens }
}

/**
 * §7 — a user leaving a workspace leaves every team in it, and their direct grants
 * go too. FK cascade cannot do this: a user row is shared across workspaces.
 */
export async function forgetWorkspaceMember(workspaceId: string, userId: string): Promise<void> {
  const ids = (await db.select({ id: teams.id }).from(teams).where(eq(teams.workspaceId, workspaceId))).map((t) => t.id)
  await db.transaction(async (tx) => {
    if (ids.length) await tx.delete(teamMembers).where(and(inArray(teamMembers.teamId, ids), eq(teamMembers.userId, userId)))
    await tx
      .delete(moduleGrants)
      .where(and(eq(moduleGrants.workspaceId, workspaceId), eq(moduleGrants.subjectKind, 'user'), eq(moduleGrants.subjectId, userId)))
    await tx
      .delete(resourceGrants)
      .where(and(eq(resourceGrants.workspaceId, workspaceId), eq(resourceGrants.subjectKind, 'user'), eq(resourceGrants.subjectId, userId)))
  })
  await invalidateAccess(workspaceId)
}
