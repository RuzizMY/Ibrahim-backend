import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ZodTypeProvider } from 'fastify-type-provider-zod'
import { publishTokenRevocation } from '../telemetry/token-cache.js'
import { z } from 'zod'
import argon2 from 'argon2'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { users, workspaces, workspaceMembers } from '../../db/schema/auth.js'
import { AppError, errors } from '../../lib/errors.js'
import { idParams } from '../../lib/route-schemas.js'
import { writeAudit } from '../../lib/audit.js'
import { ROLE_ORDER, getMemberRole, type Role } from '../../plugins/auth.js'
import { createWorkspaceWithOwner } from '../auth/routes.js'
import { revokeUserSessions } from '../auth/sessions.js'
import { invalidateAccess } from '../teams/access.js'
import { forgetWorkspaceMember } from '../teams/lifecycle.js'

const roleSchema = z.enum(['owner', 'admin', 'editor', 'viewer'])
const createSchema = z.object({ name: z.string().min(1).max(120) })
const passwordSchema = z.string().min(8).max(200)
/**
 * `name` + `password` create the account when nobody has one under that email —
 * an admin-issued starting password. Both or neither: half an account is refused.
 * They are never applied to an account that already exists (see the route).
 */
const addMemberSchema = z
  .object({
    email: z.string().email(),
    role: roleSchema,
    name: z.string().min(1).max(120).optional(),
    password: passwordSchema.optional(),
  })
  .refine((b) => (b.name === undefined) === (b.password === undefined), {
    message: 'name and password are sent together to create an account',
    path: ['password'],
  })
const resetPasswordSchema = z.object({ password: passwordSchema })
const patchMemberSchema = z.object({ role: roleSchema })
const memberParams = z.object({ id: z.string(), userId: z.string() })

/**
 * Workspace routes take the workspace id from the path (not X-Workspace-Id),
 * so membership is checked here instead of via app.requireRole.
 * Non-members get 404 — never leak workspace existence (§22.9).
 */
async function requireMembership(req: FastifyRequest, workspaceId: string, min: Role): Promise<Role> {
  if (!req.auth) throw errors.unauthorized()
  if (req.auth.kind === 'token' && req.auth.tokenWorkspaceId !== workspaceId) throw errors.notFound('workspace')
  const role = await getMemberRole(workspaceId, req.auth.userId)
  if (!role) throw errors.notFound('workspace')
  if (ROLE_ORDER[role] < ROLE_ORDER[min]) throw errors.forbidden()
  return role
}

async function countOwners(workspaceId: string): Promise<number> {
  const rows = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.role, 'owner')))
  return rows.length
}

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string } }
  return e?.code === '23505' || e?.cause?.code === '23505'
}

/**
 * Why an admin may NOT reset each target's password (null = allowed).
 *
 * An account is not scoped to one workspace: the same login opens every
 * workspace its owner belongs to. So a reset is only allowed when the actor
 * administers EVERY workspace the target is in — and owns each one the target
 * owns. Otherwise an admin of workspace A could set the password of someone who
 * also belongs to B and sign in to B as them.
 *
 * One implementation for the member list (so the UI can say why a button is
 * disabled) and for the reset route (which enforces it).
 */
async function passwordResetBlocks(
  workspaceId: string,
  actor: { userId: string; kind: 'session' | 'token'; role: Role },
  targetIds: string[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>()
  if (targetIds.length === 0) return out

  const blanket =
    actor.kind === 'token'
      ? 'Password resets need a signed-in session, not an API token'
      : ROLE_ORDER[actor.role] < ROLE_ORDER.admin
        ? 'Only an admin or owner can reset passwords'
        : null
  if (blanket) {
    for (const id of targetIds) out.set(id, blanket)
    return out
  }

  const [accounts, targetMemberships, actorMemberships] = await Promise.all([
    db.select({ id: users.id, passwordHash: users.passwordHash }).from(users).where(inArray(users.id, targetIds)),
    db
      .select({ userId: workspaceMembers.userId, workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(inArray(workspaceMembers.userId, targetIds)),
    db
      .select({ workspaceId: workspaceMembers.workspaceId, role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, actor.userId)),
  ])
  const hasPassword = new Map(accounts.map((a) => [a.id, a.passwordHash !== null]))
  const actorRoleIn = new Map(actorMemberships.map((m) => [m.workspaceId, m.role as Role]))

  for (const id of targetIds) {
    if (id === actor.userId) {
      out.set(id, "You can't reset your own password here")
      continue
    }
    if (!hasPassword.get(id)) {
      out.set(id, 'This account signs in with SSO and has no password')
      continue
    }
    let reason: string | null = null
    for (const m of targetMemberships) {
      if (m.userId !== id) continue
      const here = m.workspaceId === workspaceId
      const mine = actorRoleIn.get(m.workspaceId)
      if (!mine || ROLE_ORDER[mine] < ROLE_ORDER.admin) {
        reason = "They also belong to a workspace you don't administer"
        break
      }
      if (m.role === 'owner' && mine !== 'owner') {
        reason = here ? "Only an owner can reset an owner's password" : "They own a workspace you don't own"
        break
      }
    }
    out.set(id, reason)
  }
  return out
}

const tags = ['workspaces']

export async function workspaceRoutes(base: FastifyInstance): Promise<void> {
  const app = base.withTypeProvider<ZodTypeProvider>()
  // preValidation, not preHandler: a signed-out caller hears 401 before the schema answers 400.
  // The /:id routes check membership in the handler, AFTER the body is validated — as they
  // did when the handler parsed it — so their order is unchanged by the route schema.
  app.get('/workspaces', { preValidation: app.requireAuth, schema: { tags } }, async (req) => {
    const items = await db
      .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(eq(workspaceMembers.userId, req.auth!.userId))
    return { items }
  })

  app.post('/workspaces', { preValidation: app.requireAuth, schema: { tags, body: createSchema } }, async (req, reply) => {
    const body = req.body
    const ws = await createWorkspaceWithOwner(body.name, req.auth!.userId)
    await writeAudit({
      workspaceId: ws.id,
      actorId: req.auth!.userId,
      action: 'workspace.create',
      resourceType: 'workspace',
      resourceId: ws.id,
      ip: req.ip,
    })
    return reply.status(201).send({ id: ws.id, name: ws.name, slug: ws.slug, role: 'owner' })
  })

  // workspace deletion is owner-only (§4.2)
  app.delete('/workspaces/:id', { schema: { tags, params: idParams } }, async (req, reply) => {
    const { id } = req.params
    await requireMembership(req, id, 'owner')
    await db.delete(workspaces).where(eq(workspaces.id, id))
    // P1: every ingest credential of the workspace went with it (cascade)
    await publishTokenRevocation({ workspaceId: id })
    await writeAudit({
      workspaceId: id,
      actorId: req.auth!.userId,
      action: 'workspace.delete',
      resourceType: 'workspace',
      resourceId: id,
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  app.get('/workspaces/:id/members', { schema: { tags, params: idParams } }, async (req) => {
    const { id } = req.params
    const actorRole = await requireMembership(req, id, 'viewer')
    const rows = await db
      .select({
        userId: users.id,
        email: users.email,
        name: users.name,
        role: workspaceMembers.role,
        serviceTeamId: users.serviceTeamId,
        createdAt: workspaceMembers.createdAt,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, id))
    const blocks = await passwordResetBlocks(
      id,
      { userId: req.auth!.userId, kind: req.auth!.kind, role: actorRole },
      rows.map((r) => r.userId),
    )
    const items = rows.map((r) => {
      const reason = blocks.get(r.userId) ?? null
      return { ...r, passwordReset: { allowed: reason === null, reason } }
    })
    return { items }
  })

  app.post('/workspaces/:id/members', { schema: { tags, params: idParams, body: addMemberSchema } }, async (req, reply) => {
    const { id } = req.params
    const body = req.body
    const actorRole = await requireMembership(req, id, 'admin')
    // only an owner grants the owner role (§4.2)
    if (body.role === 'owner' && actorRole !== 'owner') throw errors.forbidden('Only an owner can grant the owner role')

    // case-insensitive, the way SSO sign-in matches: Keycloak lowercases addresses,
    // so an exact match would miss an SSO account and offer to create a duplicate
    const [found] = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${body.email.toLowerCase()}`)
      .limit(1)
    let userId: string
    let accountCreated = false
    if (found) {
      // an existing account's password belongs to its owner — setting it here
      // would be a takeover path, so it is refused rather than silently ignored
      if (body.password !== undefined) {
        throw errors.conflict(
          'account_exists',
          'An account with this email already exists. Add them without a starting password.',
        )
      }
      if (await getMemberRole(id, found.id)) {
        throw errors.conflict('already_member', 'User is already a member of this workspace')
      }
      await db.insert(workspaceMembers).values({ workspaceId: id, userId: found.id, role: body.role })
      userId = found.id
    } else {
      if (body.password === undefined || body.name === undefined) {
        throw new AppError('user_not_found', 'No account uses this email yet', 404)
      }
      const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id })
      const { name } = body
      try {
        userId = await db.transaction(async (tx) => {
          const [user] = await tx.insert(users).values({ email: body.email, passwordHash, name }).returning({ id: users.id })
          if (!user) throw errors.internal('user insert failed')
          await tx.insert(workspaceMembers).values({ workspaceId: id, userId: user.id, role: body.role })
          return user.id
        })
      } catch (err) {
        if (isUniqueViolation(err)) throw errors.conflict('email_taken', 'An account with this email was just created')
        throw err
      }
      accountCreated = true
    }
    await writeAudit({
      workspaceId: id,
      actorId: req.auth!.userId,
      action: 'member.add',
      resourceType: 'workspace_member',
      resourceId: userId,
      metadata: { role: body.role, accountCreated },
      ip: req.ip,
    })
    return reply.status(201).send({ userId, role: body.role, accountCreated })
  })

  app.patch('/workspaces/:id/members/:userId', { schema: { tags, params: memberParams, body: patchMemberSchema } }, async (req) => {
    const { id, userId } = req.params
    const body = req.body
    const actorRole = await requireMembership(req, id, 'admin')

    const currentRole = await getMemberRole(id, userId)
    if (!currentRole) throw errors.notFound('member')
    // role changes to/from owner are owner-only (§4.2)
    if ((body.role === 'owner' || currentRole === 'owner') && actorRole !== 'owner') {
      throw errors.forbidden('Only an owner can change owner roles')
    }
    // last owner cannot be demoted
    if (currentRole === 'owner' && body.role !== 'owner' && (await countOwners(id)) <= 1) {
      throw errors.conflict('last_owner', 'Workspace must keep at least one owner')
    }

    // docs/TEAMS.md TM4 — a team service account is an editor and stays one: its tokens are
    // minted by maintainers, so letting it become admin would hand them the admin routes
    if (body.role === 'admin' || body.role === 'owner') {
      const [target] = await db.select({ serviceTeamId: users.serviceTeamId }).from(users).where(eq(users.id, userId)).limit(1)
      if (target?.serviceTeamId) throw errors.badRequest('service_account', 'A team service account cannot be an admin or owner')
    }

    await db
      .update(workspaceMembers)
      .set({ role: body.role })
      .where(and(eq(workspaceMembers.workspaceId, id), eq(workspaceMembers.userId, userId)))
    await invalidateAccess(id)
    await writeAudit({
      workspaceId: id,
      actorId: req.auth!.userId,
      action: 'member.role_change',
      resourceType: 'workspace_member',
      resourceId: userId,
      metadata: { from: currentRole, to: body.role },
      ip: req.ip,
    })
    return { userId, role: body.role }
  })

  const passwordRoute = { tags, params: memberParams, body: resetPasswordSchema }
  app.post('/workspaces/:id/members/:userId/password', { schema: passwordRoute }, async (req) => {
    const { id, userId } = req.params
    const body = req.body
    const actorRole = await requireMembership(req, id, 'admin')
    if (!(await getMemberRole(id, userId))) throw errors.notFound('member')

    const blocks = await passwordResetBlocks(id, { userId: req.auth!.userId, kind: req.auth!.kind, role: actorRole }, [userId])
    const reason = blocks.get(userId)
    if (reason) throw errors.forbidden(reason)

    const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id })
    await db.update(users).set({ passwordHash }).where(eq(users.id, userId))
    // whoever was signed in as them — possibly the reason for the reset — is signed out
    await revokeUserSessions(app.redis, userId)
    await writeAudit({
      workspaceId: id,
      actorId: req.auth!.userId,
      action: 'member.password_reset',
      resourceType: 'workspace_member',
      resourceId: userId,
      ip: req.ip,
    })
    return { userId, signedOut: true }
  })

  app.delete('/workspaces/:id/members/:userId', { schema: { tags, params: memberParams } }, async (req, reply) => {
    const { id, userId } = req.params
    if (!req.auth) throw errors.unauthorized()
    const selfLeave = req.auth.userId === userId
    const actorRole = selfLeave ? await requireMembership(req, id, 'viewer') : await requireMembership(req, id, 'admin')

    const targetRole = await getMemberRole(id, userId)
    if (!targetRole) throw errors.notFound('member')
    if (targetRole === 'owner' && !selfLeave && actorRole !== 'owner') {
      throw errors.forbidden('Only an owner can remove an owner')
    }
    // last owner cannot leave or be removed
    if (targetRole === 'owner' && (await countOwners(id)) <= 1) {
      throw errors.conflict('last_owner', 'Workspace must keep at least one owner')
    }

    await db
      .delete(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, id), eq(workspaceMembers.userId, userId)))
    await forgetWorkspaceMember(id, userId)
    await writeAudit({
      workspaceId: id,
      actorId: req.auth.userId,
      action: 'member.remove',
      resourceType: 'workspace_member',
      resourceId: userId,
      metadata: { role: targetRole, selfLeave },
      ip: req.ip,
    })
    return reply.status(204).send()
  })
}
