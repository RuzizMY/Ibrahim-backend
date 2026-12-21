import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { gitConnections } from '../../db/schema/pipelines.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError } from '../../lib/errors.js'
import { getGitDriver } from '../pipelines/providers.js'
import { storeTokens, type ConnectRegistration, type OAuthTokens } from './oauth.js'
import type { ConnectProvider } from './providers.js'

/**
 * `target: 'git'` — turns a finished connect into the SAME git connection row the
 * token form creates (authType `oauth`, token in the vault under the row's id), so
 * every driver call, clone and webhook works unchanged. Connecting the same
 * account again on the same host refreshes that row's tokens instead of adding a
 * second connection: that is how "Reconnect" works after a revoked refresh token.
 */
export async function completeGitConnect(input: {
  provider: ConnectProvider
  reg: ConnectRegistration
  tokens: OAuthTokens
  workspaceId: string
  userId: string
  ip: string
}): Promise<{ connectionId: string; created: boolean }> {
  const { provider: p, reg, tokens, workspaceId, userId } = input
  if (p.id !== 'gitlab' && p.id !== 'bitbucket') throw new AppError('connect_target_mismatch', `${p.label} is not a git provider`, 500)
  const gitProvider = p.id
  const baseUrl = p.apiBase?.(reg.host) ?? null
  let login: string
  try {
    login = (await getGitDriver(gitProvider, tokens.accessToken, baseUrl).whoami()).login
  } catch (err) {
    throw new AppError('connect_whoami_failed', `${p.label} accepted the sign-in but would not name the account: ${(err as Error).message}`, 424)
  }

  const [existing] = await db
    .select({ id: gitConnections.id })
    .from(gitConnections)
    .where(
      and(
        eq(gitConnections.workspaceId, workspaceId),
        eq(gitConnections.provider, gitProvider),
        eq(gitConnections.authType, 'oauth'),
        eq(gitConnections.accountLogin, login),
        baseUrl === null ? isNull(gitConnections.baseUrl) : eq(gitConnections.baseUrl, baseUrl),
      ),
    )
    .limit(1)

  let connectionId: string
  if (existing) {
    connectionId = existing.id
    await db.update(gitConnections).set({ scopes: tokens.scopes }).where(eq(gitConnections.id, connectionId))
  } else {
    const [row] = await db
      .insert(gitConnections)
      .values({ workspaceId, provider: gitProvider, authType: 'oauth', accountLogin: login, scopes: tokens.scopes, baseUrl, createdBy: userId })
      .returning({ id: gitConnections.id })
    connectionId = row!.id
  }
  await storeTokens({ workspaceId, ownerType: 'pipeline', ownerId: connectionId }, p, reg.host, tokens)
  await writeAudit({
    workspaceId,
    actorId: userId,
    action: existing ? 'git_connection.reconnect' : 'git_connection.create',
    resourceType: 'git_connection',
    resourceId: connectionId,
    metadata: { provider: p.id, authType: 'oauth', via: 'connect', accountLogin: login, host: reg.host },
    ip: input.ip,
  })
  return { connectionId, created: !existing }
}
