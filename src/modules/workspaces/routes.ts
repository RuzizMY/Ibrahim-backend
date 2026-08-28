import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { users, workspaces, workspaceMembers } from '../../db/schema/auth.js'
import { errors } from '../../lib/errors.js'
import { writeAudit } from '../../lib/audit.js'
import { ROLE_ORDER, getMemberRole, type Role } from '../../plugins/auth.js'
import { createWorkspaceWithOwner } from '../auth/routes.js'

const roleSchema = z.enum(['owner', 'admin', 'editor', 'viewer'])
const createSchema = z.object({ name: z.string().min(1).max(120) })
const addMemberSchema = z.object({ email: z.string().email(), role: roleSchema })
const patchMemberSchema = z.object({ role: roleSchema })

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

export async function workspaceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/workspaces', { preHandler: app.requireAuth }, async (req) => {
    const items = await db
      .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(eq(workspaceMembers.userId, req.auth!.userId))
    return { items }
  })

  app.post('/workspaces', { preHandler: app.requireAuth }, async (req, reply) => {
    const body = createSchema.parse(req.body)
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
  app.delete('/workspaces/:id', async (req, reply) => {
    const { id } = req.params as { id: string }
    await requireMembership(req, id, 'owner')
    await db.delete(workspaces).where(eq(workspaces.id, id))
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

  app.get('/workspaces/:id/members', async (req) => {
    const { id } = req.params as { id: string }
    await requireMembership(req, id, 'viewer')
    const items = await db
      .select({
        userId: users.id,
        email: users.email,
        name: users.name,
        role: workspaceMembers.role,
        createdAt: workspaceMembers.createdAt,
      })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, id))
    return { items }
  })

  app.post('/workspaces/:id/members', async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = addMemberSchema.parse(req.body)
    const actorRole = await requireMembership(req, id, 'admin')
    // only an owner grants the owner role (§4.2)
    if (body.role === 'owner' && actorRole !== 'owner') throw errors.forbidden('Only an owner can grant the owner role')

    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, body.email)).limit(1)
    if (!user) throw errors.notFound('user')
    const existing = await getMemberRole(id, user.id)
    if (existing) throw errors.conflict('already_member', 'User is already a member of this workspace')

    await db.insert(workspaceMembers).values({ workspaceId: id, userId: user.id, role: body.role })
    await writeAudit({
      workspaceId: id,
      actorId: req.auth!.userId,
      action: 'member.add',
      resourceType: 'workspace_member',
      resourceId: user.id,
      metadata: { role: body.role },
      ip: req.ip,
    })
    return reply.status(201).send({ userId: user.id, role: body.role })
  })

  app.patch('/workspaces/:id/members/:userId', async (req) => {
    const { id, userId } = req.params as { id: string; userId: string }
    const body = patchMemberSchema.parse(req.body)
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

    await db
      .update(workspaceMembers)
      .set({ role: body.role })
      .where(and(eq(workspaceMembers.workspaceId, id), eq(workspaceMembers.userId, userId)))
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

  app.delete('/workspaces/:id/members/:userId', async (req, reply) => {
    const { id, userId } = req.params as { id: string; userId: string }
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
