import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { apiTokens, users, workspaceMembers } from '../../db/schema/auth.js'
import { teamMembers } from '../../db/schema/teams.js'
import { publishTokenRevocation } from '../telemetry/token-cache.js'

/**
 * docs/TEAMS.md TM4 — a team's service account.
 *
 * A team-owned API token needs an owner that outlives any one person, and every
 * auth path in the platform assumes a token has a user (actor ids, membership,
 * role). So the owner IS a user row — one per team — that cannot sign in: no
 * password, and an address under `.invalid`, a TLD that RFC 2606 reserves and no
 * identity provider will ever issue, so SSO cannot match it either.
 *
 * It is a workspace EDITOR (never admin: D1 makes the role the ceiling, and a
 * token minted by a maintainer must not reach admin-only routes) and a member of
 * its team, so its module access is exactly the team's grants — the same
 * resolution every person goes through, with no second rule for machines.
 */

export const serviceAccountEmail = (teamId: string) => `svc-${teamId}@service.ibrahim.invalid`

export async function ensureServiceAccount(
  workspaceId: string,
  team: { id: string; name: string },
): Promise<string> {
  const email = serviceAccountEmail(team.id)
  return db.transaction(async (tx) => {
    const [found] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1)
    let userId = found?.id
    if (!userId) {
      const [created] = await tx
        .insert(users)
        .values({ email, name: `${team.name} (service account)`, passwordHash: null, serviceTeamId: team.id })
        .returning({ id: users.id })
      if (!created) throw new Error('service account insert failed')
      userId = created.id
    }
    await tx.insert(workspaceMembers).values({ workspaceId, userId, role: 'editor' }).onConflictDoNothing()
    await tx.insert(teamMembers).values({ teamId: team.id, userId, teamRole: 'member' }).onConflictDoNothing()
    return userId
  })
}

export async function serviceAccountOf(teamId: string): Promise<string | null> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.serviceTeamId, teamId)).limit(1)
  return row?.id ?? null
}

/** Deleting a team removes its service account — and with it, by cascade, every token it held. */
export async function removeServiceAccount(workspaceId: string, teamId: string): Promise<number> {
  const userId = await serviceAccountOf(teamId)
  if (!userId) return 0
  const live = await db
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .where(and(eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
  await db.delete(users).where(and(eq(users.id, userId), eq(users.serviceTeamId, teamId)))
  if (live.length) await publishTokenRevocation({ workspaceId })
  return live.length
}
