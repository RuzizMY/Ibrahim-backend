import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../db/index.js'
import { apiTokens, workspaceMembers } from '../db/schema/auth.js'
import { errors } from '../lib/errors.js'
import { getSession } from '../modules/auth/sessions.js'

export type Role = 'owner' | 'admin' | 'editor' | 'viewer'
export const ROLE_ORDER: Record<Role, number> = { owner: 4, admin: 3, editor: 2, viewer: 1 }

export interface AuthContext {
  kind: 'session' | 'token'
  userId: string
  /** token auth only — token is bound to one workspace + scope set (§4.3) */
  tokenId?: string
  tokenWorkspaceId?: string
  scopes?: string[]
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null
    memberRole: Role | null
  }
  interface FastifyInstance {
    requireAuth: preHandlerHookHandler
    requireRole: (min: Role) => preHandlerHookHandler
    requireScope: (scope: string) => preHandlerHookHandler
  }
}

export const SESSION_COOKIE = 'ibrahim_sid'
export const TOKEN_PREFIX = 'ibr_'

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')
export const newApiToken = (): string => TOKEN_PREFIX + randomBytes(32).toString('base64url')

async function resolveAuth(app: FastifyInstance, req: FastifyRequest): Promise<AuthContext | null> {
  const bearer = req.headers.authorization
  if (bearer?.startsWith('Bearer ' + TOKEN_PREFIX)) {
    const token = bearer.slice('Bearer '.length)
    const [row] = await db
      .select()
      .from(apiTokens)
      .where(and(eq(apiTokens.tokenHash, hashToken(token)), isNull(apiTokens.revokedAt)))
      .limit(1)
    if (!row) return null
    if (row.expiresAt && new Date(row.expiresAt) < new Date()) return null
    // last_used_at is best-effort telemetry — don't block the request on it
    void db
      .update(apiTokens)
      .set({ lastUsedAt: new Date().toISOString() })
      .where(eq(apiTokens.id, row.id))
      .catch(() => {})
    return { kind: 'token', userId: row.userId, tokenId: row.id, tokenWorkspaceId: row.workspaceId, scopes: row.scopes }
  }

  const sid = req.cookies?.[SESSION_COOKIE]
  if (sid) {
    const session = await getSession(app.redis, sid)
    if (session) return { kind: 'session', userId: session.userId }
  }
  return null
}

export async function getMemberRole(workspaceId: string, userId: string): Promise<Role | null> {
  const [row] = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
    .limit(1)
  return (row?.role as Role) ?? null
}

/**
 * The role gate, callable outside the request lifecycle (PLAN_9 N6).
 *
 * `requireRole` below is a preHandler and therefore only guards HTTP. A service
 * function that a non-HTTP caller can reach — the assistant executing an approved
 * action — has to re-run the same check itself, against the database rather than
 * against a role handed to it, or the guard is only as good as its caller.
 */
export async function requireMemberRole(workspaceId: string, userId: string, min: Role): Promise<Role> {
  const role = await getMemberRole(workspaceId, userId)
  if (!role) throw errors.notFound('workspace') // don't leak existence (§22.9)
  if (ROLE_ORDER[role] < ROLE_ORDER[min]) throw errors.forbidden()
  return role
}

export function registerAuth(app: FastifyInstance): void {
  app.decorateRequest('auth', null)
  app.decorateRequest('memberRole', null)

  app.addHook('onRequest', async (req) => {
    req.auth = await resolveAuth(app, req)
  })

  const requireAuth: preHandlerHookHandler = async (req) => {
    if (!req.auth) throw errors.unauthorized()
  }

  const requireRole = (min: Role): preHandlerHookHandler => {
    return async (req: FastifyRequest, _reply: FastifyReply) => {
      if (!req.auth) throw errors.unauthorized()
      if (!req.workspaceId) throw errors.badRequest('workspace_required', 'X-Workspace-Id header is required')
      // token is bound to exactly one workspace (§4.1)
      if (req.auth.kind === 'token' && req.auth.tokenWorkspaceId !== req.workspaceId) {
        throw errors.forbidden('Token is not valid for this workspace')
      }
      const role = await getMemberRole(req.workspaceId, req.auth.userId)
      if (!role) throw errors.notFound('workspace') // don't leak existence (§22.9)
      if (ROLE_ORDER[role] < ROLE_ORDER[min]) throw errors.forbidden()
      req.memberRole = role
    }
  }

  const requireScope = (scope: string): preHandlerHookHandler => {
    return async (req: FastifyRequest) => {
      if (!req.auth) throw errors.unauthorized()
      if (!hasScope(req, scope)) throw errors.forbidden(`Token missing scope ${scope}`)
    }
  }

  app.decorate('requireAuth', requireAuth)
  app.decorate('requireRole', requireRole)
  app.decorate('requireScope', requireScope)
}

/**
 * Whether the caller may use `scope`, without refusing — for routes that read
 * across several domains and leave out the ones a token was not granted
 * (`/calendar`). Session auth always passes: the role governs (§4.3).
 */
export function hasScope(req: FastifyRequest, scope: string): boolean {
  if (!req.auth || req.auth.kind !== 'token') return true
  const scopes = req.auth.scopes ?? []
  const [domain] = scope.split(':')
  return (
    scopes.includes(scope) ||
    scopes.includes(`${domain}:*`) ||
    (scope.startsWith('read:') && scopes.includes('read:*'))
  )
}
