import type { FastifyInstance, FastifyRequest } from 'fastify'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { apiTokens, users, workspaceMembers } from '../../db/schema/auth.js'
import { appEnvironments } from '../../db/schema/applications.js'
import { moduleGrants, moduleSettings, resourceGrants, resourceOwners, teamMembers, teams } from '../../db/schema/teams.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { GRANT_LEVELS, MODULE_KEYS, MODULES, atLeast, isModuleKey, type ModuleKey } from '../../lib/modules.js'
import { hashToken, newApiToken } from '../../plugins/auth.js'
import { TOKEN_SCOPES } from '../api-tokens/routes.js'
import { RESOURCE_TYPES, computeAccess, invalidateAccess, isResourceType } from './access.js'
import { loadRequestAccess } from './gate.js'
import { disabledModules, isModuleEnabled } from '../../lib/enabled-modules.js'
import {
  OWNABLE,
  OWNABLE_TYPES,
  importLegacyTeams,
  isOwnableType,
  ownableName,
  ownedCounts,
  ownersFor,
  slugify,
} from './ownership.js'
import { deleteTeam } from './lifecycle.js'
import { ensureServiceAccount, serviceAccountOf } from './service-accounts.js'

/**
 * docs/TEAMS.md — teams (TM1), module access (TM2), per-object grants (TM3) and
 * team service-account tokens (TM4). Everything here is core: no module gate,
 * gated by role and by team maintainership instead (§7).
 */

const slugSchema = z
  .string()
  .min(1)
  .max(60)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'lowercase letters, digits and single dashes')
const teamRoleSchema = z.enum(['maintainer', 'member'])
const levelSchema = z.enum(GRANT_LEVELS)
const subjectKindSchema = z.enum(['team', 'user'])
const expiresSchema = z
  .string()
  .datetime({ offset: true })
  .nullish()
  .refine((v) => !v || Date.parse(v) > Date.now(), 'expiresAt must be in the future')

const createTeamSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: slugSchema.optional(),
  description: z.string().max(2000).optional(),
})
const patchTeamSchema = z
  .object({ name: z.string().trim().min(1).max(120), slug: slugSchema, description: z.string().max(2000) })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'nothing to change')
const addMemberSchema = z.object({ userId: z.string().uuid(), teamRole: teamRoleSchema.default('member') })
const patchMemberSchema = z.object({ teamRole: teamRoleSchema })
const ownerSchema = z.object({ teamId: z.string().uuid() })
const moduleSettingSchema = z.object({ restricted: z.boolean() })
const grantSchema = z.object({
  subjectKind: subjectKindSchema,
  subjectId: z.string().uuid(),
  module: z.enum(MODULE_KEYS),
  level: levelSchema,
  expiresAt: expiresSchema,
})
const objectGrantSchema = z.object({
  subjectKind: subjectKindSchema,
  subjectId: z.string().uuid(),
  // a per-object grant is view or operate — "manage" an object is the module's business
  level: z.enum(['view', 'operate']),
  expiresAt: expiresSchema,
})
const teamTokenSchema = z.object({
  name: z.string().min(1).max(120),
  scopes: z.array(z.enum(TOKEN_SCOPES)).min(1),
  expiresAt: z.string().datetime().optional(),
})

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string } }
  return e?.code === '23505' || e?.cause?.code === '23505'
}

type TeamRow = typeof teams.$inferSelect

const serializeTeam = (t: TeamRow, extra: Record<string, unknown> = {}) => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  description: t.description,
  source: t.source,
  synced: t.source === 'scim',
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
  ...extra,
})

export async function teamRoutes(app: FastifyInstance): Promise<void> {
  const read = app.requireRole('viewer')
  const adminOnly = app.requireRole('admin')

  const ws = (req: FastifyRequest) => req.workspaceId!
  const actor = (req: FastifyRequest) => req.auth!.userId
  const isAdmin = (req: FastifyRequest) => req.memberRole === 'admin' || req.memberRole === 'owner'

  const audit = (req: FastifyRequest, action: string, resourceType: string, resourceId: string | null, metadata?: Record<string, unknown>) =>
    writeAudit({ workspaceId: ws(req), actorId: actor(req), action, resourceType, resourceId, metadata, ip: req.ip })

  async function loadTeam(workspaceId: string, teamId: string): Promise<TeamRow> {
    if (!/^[0-9a-f-]{36}$/i.test(teamId)) throw errors.notFound('team')
    const [row] = await db
      .select()
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.workspaceId, workspaceId)))
      .limit(1)
    if (!row) throw errors.notFound('team')
    return row
  }

  async function isMaintainer(teamId: string, userId: string): Promise<boolean> {
    const [row] = await db
      .select({ r: teamMembers.teamRole })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
      .limit(1)
    return row?.r === 'maintainer'
  }

  /** §7 — admins, or a maintainer of THIS team. Maintainership is never a workspace role. */
  async function requireTeamManager(req: FastifyRequest, team: TeamRow): Promise<'admin' | 'maintainer'> {
    if (isAdmin(req)) return 'admin'
    if (req.auth?.kind === 'session' && req.memberRole !== 'viewer' && (await isMaintainer(team.id, actor(req)))) return 'maintainer'
    throw errors.forbidden('Only a workspace admin or a maintainer of this team can do that')
  }

  const refuseSynced = (team: TeamRow) => {
    if (team.source === 'scim') {
      throw errors.conflict('team_synced', 'This team is synced from your identity provider — change its members there')
    }
  }

  async function assertMember(workspaceId: string, userId: string): Promise<{ serviceTeamId: string | null }> {
    const [row] = await db
      .select({ userId: workspaceMembers.userId, serviceTeamId: users.serviceTeamId })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)))
      .limit(1)
    if (!row) throw errors.badRequest('not_a_member', 'That user is not a member of this workspace')
    return { serviceTeamId: row.serviceTeamId }
  }

  async function assertSubject(workspaceId: string, kind: 'team' | 'user', id: string): Promise<string> {
    if (kind === 'team') return (await loadTeam(workspaceId, id)).name
    await assertMember(workspaceId, id)
    const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, id)).limit(1)
    return u?.name ?? id
  }

  // ---- teams (TM1) ------------------------------------------------------------------

  app.get('/teams', { preHandler: read }, async (req) => {
    const rows = await db.select().from(teams).where(eq(teams.workspaceId, ws(req))).orderBy(asc(teams.name))
    const ids = rows.map((r) => r.id)
    const [counts, mine] = await Promise.all([
      ids.length
        ? db
            .select({ teamId: teamMembers.teamId, n: sql<number>`count(*)::int` })
            .from(teamMembers)
            .innerJoin(users, eq(users.id, teamMembers.userId))
            .where(and(inArray(teamMembers.teamId, ids), isNull(users.serviceTeamId)))
            .groupBy(teamMembers.teamId)
        : Promise.resolve([]),
      ids.length
        ? db
            .select({ teamId: teamMembers.teamId, r: teamMembers.teamRole })
            .from(teamMembers)
            .where(and(inArray(teamMembers.teamId, ids), eq(teamMembers.userId, actor(req))))
        : Promise.resolve([]),
    ])
    const countOf = new Map(counts.map((c) => [c.teamId, c.n]))
    const myRole = new Map(mine.map((m) => [m.teamId, m.r]))
    return {
      items: rows.map((t) => serializeTeam(t, { memberCount: countOf.get(t.id) ?? 0, myTeamRole: myRole.get(t.id) ?? null })),
    }
  })

  app.post('/teams', { preHandler: adminOnly }, async (req, reply) => {
    const body = createTeamSchema.parse(req.body)
    const slug = body.slug ?? slugify(body.name)
    try {
      const [row] = await db
        .insert(teams)
        .values({ workspaceId: ws(req), slug, name: body.name, description: body.description ?? '', createdBy: actor(req) })
        .returning()
      await audit(req, 'team.create', 'team', row!.id, { slug, name: body.name })
      return reply.status(201).send(serializeTeam(row!, { memberCount: 0, myTeamRole: null }))
    } catch (err) {
      if (isUniqueViolation(err)) throw errors.conflict('team_slug_taken', `A team called "${slug}" already exists`)
      throw err
    }
  })

  app.post('/teams/import-legacy', { preHandler: adminOnly }, async (req) => {
    const result = await importLegacyTeams(ws(req), actor(req))
    await invalidateAccess(ws(req))
    await audit(req, 'team.import_legacy', 'team', null, result)
    return result
  })

  app.get('/teams/:teamId', { preHandler: read }, async (req) => {
    const { teamId } = req.params as { teamId: string }
    const team = await loadTeam(ws(req), teamId)
    const [members, owned, grants, serviceUser] = await Promise.all([
      db
        .select({
          userId: users.id,
          name: users.name,
          email: users.email,
          serviceTeamId: users.serviceTeamId,
          teamRole: teamMembers.teamRole,
          addedAt: teamMembers.createdAt,
          workspaceRole: workspaceMembers.role,
        })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .leftJoin(
          workspaceMembers,
          and(eq(workspaceMembers.userId, teamMembers.userId), eq(workspaceMembers.workspaceId, ws(req))),
        )
        .where(eq(teamMembers.teamId, team.id))
        .orderBy(asc(users.name)),
      ownedCounts(ws(req), team.id),
      db
        .select({ module: moduleGrants.module, level: moduleGrants.level, expiresAt: moduleGrants.expiresAt, id: moduleGrants.id })
        .from(moduleGrants)
        .where(and(eq(moduleGrants.workspaceId, ws(req)), eq(moduleGrants.subjectKind, 'team'), eq(moduleGrants.subjectId, team.id))),
      serviceAccountOf(team.id),
    ])
    return serializeTeam(team, {
      members: members
        .filter((m) => !m.serviceTeamId)
        .map(({ serviceTeamId: _s, ...m }) => m),
      serviceAccountId: serviceUser,
      owned,
      grants,
      canManage: isAdmin(req) || (await isMaintainer(team.id, actor(req))),
    })
  })

  app.patch('/teams/:teamId', { preHandler: adminOnly }, async (req) => {
    const { teamId } = req.params as { teamId: string }
    const body = patchTeamSchema.parse(req.body)
    const team = await loadTeam(ws(req), teamId)
    if (team.source === 'scim' && (body.name !== undefined || body.slug !== undefined)) {
      throw errors.conflict('team_synced', 'This team is synced from your identity provider — rename it there')
    }
    try {
      const [row] = await db.update(teams).set(body).where(eq(teams.id, team.id)).returning()
      await audit(req, 'team.update', 'team', team.id, body)
      return serializeTeam(row!)
    } catch (err) {
      if (isUniqueViolation(err)) throw errors.conflict('team_slug_taken', `A team called "${body.slug}" already exists`)
      throw err
    }
  })

  app.delete('/teams/:teamId', { preHandler: adminOnly }, async (req, reply) => {
    const { teamId } = req.params as { teamId: string }
    const team = await loadTeam(ws(req), teamId)
    const { revokedTokens } = await deleteTeam(ws(req), team.id)
    await audit(req, 'team.delete', 'team', team.id, { slug: team.slug, revokedTokens })
    return reply.status(204).send()
  })

  // ---- members ------------------------------------------------------------------------

  app.post('/teams/:teamId/members', { preHandler: read }, async (req, reply) => {
    const { teamId } = req.params as { teamId: string }
    const body = addMemberSchema.parse(req.body)
    const team = await loadTeam(ws(req), teamId)
    const by = await requireTeamManager(req, team)
    refuseSynced(team)
    if (body.teamRole === 'maintainer' && by !== 'admin') throw errors.forbidden('Only a workspace admin can make someone a maintainer')
    const member = await assertMember(ws(req), body.userId)
    if (member.serviceTeamId) throw errors.badRequest('service_account', "A team's service account belongs to that team only")
    try {
      await db.insert(teamMembers).values({ teamId: team.id, userId: body.userId, teamRole: body.teamRole, addedBy: actor(req) })
    } catch (err) {
      if (isUniqueViolation(err)) throw errors.conflict('already_in_team', 'That member is already in this team')
      throw err
    }
    await invalidateAccess(ws(req))
    await audit(req, 'team.member_add', 'team', team.id, { userId: body.userId, teamRole: body.teamRole, by })
    return reply.status(201).send({ teamId: team.id, userId: body.userId, teamRole: body.teamRole })
  })

  app.patch('/teams/:teamId/members/:userId', { preHandler: adminOnly }, async (req) => {
    const { teamId, userId } = req.params as { teamId: string; userId: string }
    const body = patchMemberSchema.parse(req.body)
    const team = await loadTeam(ws(req), teamId)
    const rows = await db
      .update(teamMembers)
      .set({ teamRole: body.teamRole })
      .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, userId)))
      .returning({ userId: teamMembers.userId })
    if (rows.length === 0) throw errors.notFound('team member')
    await invalidateAccess(ws(req))
    await audit(req, 'team.member_role', 'team', team.id, { userId, teamRole: body.teamRole })
    return { teamId: team.id, userId, teamRole: body.teamRole }
  })

  app.delete('/teams/:teamId/members/:userId', { preHandler: read }, async (req, reply) => {
    const { teamId, userId } = req.params as { teamId: string; userId: string }
    const team = await loadTeam(ws(req), teamId)
    const selfLeave = userId === actor(req)
    if (!selfLeave) await requireTeamManager(req, team)
    refuseSynced(team)
    // a maintainer cannot remove another maintainer — that is how a team gets taken over
    if (!selfLeave && !isAdmin(req) && (await isMaintainer(team.id, userId))) {
      throw errors.forbidden('Only a workspace admin can remove a maintainer')
    }
    const gone = await db
      .delete(teamMembers)
      .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, userId)))
      .returning({ userId: teamMembers.userId })
    if (gone.length === 0) throw errors.notFound('team member')
    await invalidateAccess(ws(req))
    await audit(req, 'team.member_remove', 'team', team.id, { userId, selfLeave })
    return reply.status(204).send()
  })

  // ---- ownership (TM1, §8) --------------------------------------------------------------

  app.get('/owners', { preHandler: read }, async (req) => {
    const q = z
      .object({
        resourceType: z.string().optional(),
        teamId: z.string().uuid().optional(),
        ids: z.string().max(20000).optional(),
      })
      .parse(req.query ?? {})
    if (q.ids) {
      if (!q.resourceType || !isOwnableType(q.resourceType)) throw errors.badRequest('invalid_resource_type', 'resourceType is required with ids')
      const ids = q.ids.split(',').filter(Boolean).slice(0, 500)
      const map = await ownersFor(ws(req), q.resourceType, ids)
      return { items: ids.filter((id) => map.has(id)).map((id) => ({ resourceType: q.resourceType, resourceId: id, team: map.get(id) })) }
    }
    const conds = [eq(resourceOwners.workspaceId, ws(req))]
    if (q.resourceType) conds.push(eq(resourceOwners.resourceType, q.resourceType))
    if (q.teamId) conds.push(eq(resourceOwners.teamId, q.teamId))
    const rows = await db
      .select({
        resourceType: resourceOwners.resourceType,
        resourceId: resourceOwners.resourceId,
        teamId: teams.id,
        slug: teams.slug,
        name: teams.name,
        createdAt: resourceOwners.createdAt,
      })
      .from(resourceOwners)
      .innerJoin(teams, eq(teams.id, resourceOwners.teamId))
      .where(and(...conds))
      .limit(1000)
    return {
      ownableTypes: OWNABLE_TYPES.map((t) => ({ type: t, module: OWNABLE[t]!.module, label: OWNABLE[t]!.label })),
      items: rows.map((r) => ({
        resourceType: r.resourceType,
        resourceId: r.resourceId,
        team: { teamId: r.teamId, slug: r.slug, name: r.name },
        createdAt: r.createdAt,
      })),
    }
  })

  /** §7 — admin, `manage` on the object's module, or a maintainer of the RECEIVING team. */
  async function assertCanAssign(req: FastifyRequest, type: string, receivingTeam?: TeamRow): Promise<void> {
    if (isAdmin(req)) return
    if (!isOwnableType(type)) return
    const access = await loadRequestAccess(req)
    if (access && atLeast(access.modules[OWNABLE[type]!.module], 'manage')) return
    if (receivingTeam && req.memberRole !== 'viewer' && (await isMaintainer(receivingTeam.id, actor(req)))) return
    throw errors.forbidden(`Assigning an owner needs "manage" on ${MODULES[OWNABLE[type]!.module].name}, or maintaining the receiving team`)
  }

  app.put('/owners/:resourceType/:resourceId', { preHandler: read }, async (req) => {
    const { resourceType, resourceId } = req.params as { resourceType: string; resourceId: string }
    if (!isOwnableType(resourceType)) throw errors.badRequest('invalid_resource_type', `Unknown resource type ${resourceType}`)
    const body = ownerSchema.parse(req.body)
    const team = await loadTeam(ws(req), body.teamId)
    await assertCanAssign(req, resourceType, team)
    const name = await ownableName(ws(req), resourceType, resourceId)
    if (!name) throw errors.notFound(OWNABLE[resourceType]!.label)
    await db
      .insert(resourceOwners)
      .values({ workspaceId: ws(req), resourceType, resourceId, teamId: team.id, createdBy: actor(req) })
      .onConflictDoUpdate({
        target: [resourceOwners.workspaceId, resourceOwners.resourceType, resourceOwners.resourceId],
        set: { teamId: team.id, createdBy: actor(req), createdAt: sql`now()` },
      })
    await audit(req, 'owner.set', resourceType, resourceId, { teamId: team.id, team: team.slug, name })
    return { resourceType, resourceId, team: { teamId: team.id, slug: team.slug, name: team.name } }
  })

  app.delete('/owners/:resourceType/:resourceId', { preHandler: read }, async (req, reply) => {
    const { resourceType, resourceId } = req.params as { resourceType: string; resourceId: string }
    if (!isOwnableType(resourceType)) throw errors.badRequest('invalid_resource_type', `Unknown resource type ${resourceType}`)
    const [current] = await db
      .select({ teamId: resourceOwners.teamId })
      .from(resourceOwners)
      .where(
        and(eq(resourceOwners.workspaceId, ws(req)), eq(resourceOwners.resourceType, resourceType), eq(resourceOwners.resourceId, resourceId)),
      )
      .limit(1)
    if (!current) throw errors.notFound('owner')
    // the current owner's maintainer may let go of it, too
    await assertCanAssign(req, resourceType, await loadTeam(ws(req), current.teamId))
    await db
      .delete(resourceOwners)
      .where(
        and(eq(resourceOwners.workspaceId, ws(req)), eq(resourceOwners.resourceType, resourceType), eq(resourceOwners.resourceId, resourceId)),
      )
    await audit(req, 'owner.clear', resourceType, resourceId, { teamId: current.teamId })
    return reply.status(204).send()
  })

  // ---- module access (TM2) ---------------------------------------------------------------

  app.get('/me/access', { preHandler: read }, async (req) => {
    const access = await loadRequestAccess(req)
    if (!access) throw errors.notFound('workspace')
    return {
      role: access.role,
      privileged: access.privileged,
      modules: access.modules,
      restricted: access.restricted,
      // ENABLED_MODULES — modules this deployment does not run; `modules` already reads `none` for each
      disabledModules: disabledModules(),
      teams: access.teams,
    }
  })

  app.get('/access/modules', { preHandler: read }, async (req) => {
    const [settings, grants] = await Promise.all([
      db.select().from(moduleSettings).where(eq(moduleSettings.workspaceId, ws(req))),
      isAdmin(req)
        ? db.select().from(moduleGrants).where(eq(moduleGrants.workspaceId, ws(req)))
        : Promise.resolve([] as Array<typeof moduleGrants.$inferSelect>),
    ])
    const restricted = new Set(settings.filter((s) => s.restricted).map((s) => s.module))
    const subjectNames = await nameSubjects(ws(req), grants)
    return {
      levels: GRANT_LEVELS,
      items: MODULE_KEYS.map((key) => ({
        key,
        name: MODULES[key].name,
        description: MODULES[key].description,
        restricted: restricted.has(key),
        disabled: !isModuleEnabled(key),
        grants: grants
          .filter((g) => g.module === key)
          .map((g) => ({
            id: g.id,
            subjectKind: g.subjectKind,
            subjectId: g.subjectId,
            subjectName: subjectNames.get(`${g.subjectKind}:${g.subjectId}`) ?? null,
            level: g.level,
            expiresAt: g.expiresAt,
            expired: !!g.expiresAt && Date.parse(g.expiresAt) <= Date.now(),
            createdAt: g.createdAt,
          })),
      })),
    }
  })

  app.put('/access/modules/:module', { preHandler: adminOnly }, async (req) => {
    const { module } = req.params as { module: string }
    if (!isModuleKey(module)) throw errors.badRequest('invalid_module', `Unknown module ${module}`)
    const body = moduleSettingSchema.parse(req.body)
    await db
      .insert(moduleSettings)
      .values({ workspaceId: ws(req), module, restricted: body.restricted, updatedBy: actor(req) })
      .onConflictDoUpdate({
        target: [moduleSettings.workspaceId, moduleSettings.module],
        set: { restricted: body.restricted, updatedBy: actor(req) },
      })
    await invalidateAccess(ws(req))
    await audit(req, body.restricted ? 'access.module_restrict' : 'access.module_open', 'module', module)
    return { module, restricted: body.restricted }
  })

  app.post('/access/grants', { preHandler: adminOnly }, async (req, reply) => {
    const body = grantSchema.parse(req.body)
    const subjectName = await assertSubject(ws(req), body.subjectKind, body.subjectId)
    const [row] = await db
      .insert(moduleGrants)
      .values({ workspaceId: ws(req), ...body, expiresAt: body.expiresAt ?? null, createdBy: actor(req) })
      .onConflictDoUpdate({
        target: [moduleGrants.workspaceId, moduleGrants.subjectKind, moduleGrants.subjectId, moduleGrants.module],
        set: { level: body.level, expiresAt: body.expiresAt ?? null, createdBy: actor(req), createdAt: sql`now()` },
      })
      .returning()
    await invalidateAccess(ws(req))
    await audit(req, 'access.grant', 'module', body.module, { ...body, subjectName })
    return reply.status(201).send({ ...row, subjectName })
  })

  app.delete('/access/grants/:grantId', { preHandler: adminOnly }, async (req, reply) => {
    const { grantId } = req.params as { grantId: string }
    if (!/^[0-9a-f-]{36}$/i.test(grantId)) throw errors.notFound('grant')
    const [gone] = await db
      .delete(moduleGrants)
      .where(and(eq(moduleGrants.id, grantId), eq(moduleGrants.workspaceId, ws(req))))
      .returning()
    if (!gone) throw errors.notFound('grant')
    await invalidateAccess(ws(req))
    await audit(req, 'access.revoke', 'module', gone.module, { subjectKind: gone.subjectKind, subjectId: gone.subjectId, level: gone.level })
    return reply.status(204).send()
  })

  /** "Check access as…" — what a member would get, and through which grant, without signing in as them. */
  app.get('/access/simulate', { preHandler: adminOnly }, async (req) => {
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.query ?? {})
    const result = await computeAccess(ws(req), userId, { explain: true })
    if (!result) throw errors.notFound('member')
    const [u] = await db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).limit(1)
    return {
      user: { id: userId, name: u?.name ?? null, email: u?.email ?? null },
      role: result.role,
      privileged: result.privileged,
      teams: result.teams,
      modules: MODULE_KEYS.map((key) => ({
        key,
        name: MODULES[key].name,
        restricted: result.restricted.includes(key),
        level: result.modules[key],
        via: result.sources?.[key] ?? [],
      })),
      hiddenObjects: Object.fromEntries(
        Object.entries(result.objects.restricted).map(([type, ids]) => [
          type,
          (ids ?? []).filter((id) => !result.objects.granted[`${type}:${id}`]).length,
        ]),
      ),
    }
  })

  // ---- per-object grants (TM3) ------------------------------------------------------------

  async function assertObjectAdmin(req: FastifyRequest, type: string, id: string): Promise<void> {
    if (!isResourceType(type)) throw errors.badRequest('invalid_resource_type', `Objects of type ${type} cannot be restricted`)
    const module = RESOURCE_TYPES[type] as ModuleKey
    if (!isAdmin(req)) {
      const access = await loadRequestAccess(req)
      if (!access || !atLeast(access.modules[module], 'manage')) {
        throw errors.forbidden(`Restricting this needs "manage" on ${MODULES[module].name}`)
      }
    }
    if (!(await objectExists(ws(req), type, id))) throw errors.notFound(type.replace('_', ' '))
  }

  app.get('/access/objects/:resourceType/:resourceId', { preHandler: read }, async (req) => {
    const { resourceType, resourceId } = req.params as { resourceType: string; resourceId: string }
    await assertObjectAdmin(req, resourceType, resourceId)
    const rows = await db
      .select()
      .from(resourceGrants)
      .where(
        and(eq(resourceGrants.workspaceId, ws(req)), eq(resourceGrants.resourceType, resourceType), eq(resourceGrants.resourceId, resourceId)),
      )
    const names = await nameSubjects(ws(req), rows)
    return {
      resourceType,
      resourceId,
      restricted: rows.length > 0,
      grants: rows.map((g) => ({
        id: g.id,
        subjectKind: g.subjectKind,
        subjectId: g.subjectId,
        subjectName: names.get(`${g.subjectKind}:${g.subjectId}`) ?? null,
        level: g.level,
        expiresAt: g.expiresAt,
        expired: !!g.expiresAt && Date.parse(g.expiresAt) <= Date.now(),
      })),
    }
  })

  app.post('/access/objects/:resourceType/:resourceId/grants', { preHandler: read }, async (req, reply) => {
    const { resourceType, resourceId } = req.params as { resourceType: string; resourceId: string }
    await assertObjectAdmin(req, resourceType, resourceId)
    const body = objectGrantSchema.parse(req.body)
    const subjectName = await assertSubject(ws(req), body.subjectKind, body.subjectId)
    // the first grant RESTRICTS the object; make sure the person doing it keeps it
    const [existing] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(resourceGrants)
      .where(
        and(eq(resourceGrants.workspaceId, ws(req)), eq(resourceGrants.resourceType, resourceType), eq(resourceGrants.resourceId, resourceId)),
      )
    const first = (existing?.n ?? 0) === 0
    const [row] = await db
      .insert(resourceGrants)
      .values({
        workspaceId: ws(req),
        resourceType,
        resourceId,
        subjectKind: body.subjectKind,
        subjectId: body.subjectId,
        level: body.level,
        expiresAt: body.expiresAt ?? null,
        createdBy: actor(req),
      })
      .onConflictDoUpdate({
        target: [resourceGrants.workspaceId, resourceGrants.resourceType, resourceGrants.resourceId, resourceGrants.subjectKind, resourceGrants.subjectId],
        set: { level: body.level, expiresAt: body.expiresAt ?? null, createdBy: actor(req), createdAt: sql`now()` },
      })
      .returning()
    await invalidateAccess(ws(req))
    await audit(req, first ? 'access.object_restrict' : 'access.object_grant', resourceType, resourceId, { ...body, subjectName })
    return reply.status(201).send({ ...row, subjectName, restrictedNow: first })
  })

  app.delete('/access/objects/grants/:grantId', { preHandler: read }, async (req, reply) => {
    const { grantId } = req.params as { grantId: string }
    if (!/^[0-9a-f-]{36}$/i.test(grantId)) throw errors.notFound('grant')
    const [row] = await db
      .select()
      .from(resourceGrants)
      .where(and(eq(resourceGrants.id, grantId), eq(resourceGrants.workspaceId, ws(req))))
      .limit(1)
    if (!row) throw errors.notFound('grant')
    await assertObjectAdmin(req, row.resourceType, row.resourceId)
    await db.delete(resourceGrants).where(eq(resourceGrants.id, row.id))
    const [left] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(resourceGrants)
      .where(
        and(eq(resourceGrants.workspaceId, ws(req)), eq(resourceGrants.resourceType, row.resourceType), eq(resourceGrants.resourceId, row.resourceId)),
      )
    await invalidateAccess(ws(req))
    await audit(req, (left?.n ?? 0) === 0 ? 'access.object_open' : 'access.object_revoke', row.resourceType, row.resourceId, {
      subjectKind: row.subjectKind,
      subjectId: row.subjectId,
    })
    return reply.status(204).send()
  })

  // ---- team service-account tokens (TM4) ----------------------------------------------------

  const tokenMeta = {
    id: apiTokens.id,
    name: apiTokens.name,
    scopes: apiTokens.scopes,
    lastUsedAt: apiTokens.lastUsedAt,
    expiresAt: apiTokens.expiresAt,
    createdAt: apiTokens.createdAt,
  }

  const requireSession = (req: FastifyRequest) => {
    if (req.auth?.kind !== 'session') throw errors.forbidden('API tokens must be managed with a session')
  }

  app.get('/teams/:teamId/tokens', { preHandler: read }, async (req) => {
    const { teamId } = req.params as { teamId: string }
    const team = await loadTeam(ws(req), teamId)
    await requireTeamManager(req, team)
    const userId = await serviceAccountOf(team.id)
    if (!userId) return { serviceAccountId: null, items: [] }
    const items = await db
      .select(tokenMeta)
      .from(apiTokens)
      .where(and(eq(apiTokens.userId, userId), eq(apiTokens.workspaceId, ws(req)), isNull(apiTokens.revokedAt)))
    return { serviceAccountId: userId, items }
  })

  app.post('/teams/:teamId/tokens', { preHandler: read }, async (req, reply) => {
    requireSession(req)
    const { teamId } = req.params as { teamId: string }
    const body = teamTokenSchema.parse(req.body)
    const team = await loadTeam(ws(req), teamId)
    const by = await requireTeamManager(req, team)
    const userId = await ensureServiceAccount(ws(req), team)
    await invalidateAccess(ws(req))
    const token = newApiToken()
    const [row] = await db
      .insert(apiTokens)
      .values({
        workspaceId: ws(req),
        userId,
        name: body.name,
        tokenHash: hashToken(token),
        scopes: body.scopes,
        expiresAt: body.expiresAt ?? null,
      })
      .returning(tokenMeta)
    await audit(req, 'team.token_create', 'team', team.id, { tokenId: row!.id, name: body.name, scopes: body.scopes, by })
    return reply.status(201).send({ ...row, token, serviceAccountId: userId })
  })

  app.delete('/teams/:teamId/tokens/:tokenId', { preHandler: read }, async (req, reply) => {
    requireSession(req)
    const { teamId, tokenId } = req.params as { teamId: string; tokenId: string }
    const team = await loadTeam(ws(req), teamId)
    await requireTeamManager(req, team)
    const userId = await serviceAccountOf(team.id)
    if (!userId || !/^[0-9a-f-]{36}$/i.test(tokenId)) throw errors.notFound('token')
    const [row] = await db
      .update(apiTokens)
      .set({ revokedAt: new Date().toISOString() })
      .where(and(eq(apiTokens.id, tokenId), eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
      .returning({ id: apiTokens.id })
    if (!row) throw errors.notFound('token')
    await audit(req, 'team.token_revoke', 'team', team.id, { tokenId })
    return reply.status(204).send()
  })
}

async function nameSubjects(
  workspaceId: string,
  rows: Array<{ subjectKind: string; subjectId: string }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const teamIds = [...new Set(rows.filter((r) => r.subjectKind === 'team').map((r) => r.subjectId))]
  const userIds = [...new Set(rows.filter((r) => r.subjectKind === 'user').map((r) => r.subjectId))]
  const [t, u] = await Promise.all([
    teamIds.length
      ? db.select({ id: teams.id, name: teams.name }).from(teams).where(and(eq(teams.workspaceId, workspaceId), inArray(teams.id, teamIds)))
      : Promise.resolve([]),
    userIds.length ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : Promise.resolve([]),
  ])
  for (const r of t) out.set(`team:${r.id}`, r.name)
  for (const r of u) out.set(`user:${r.id}`, r.name)
  return out
}

async function objectExists(workspaceId: string, type: string, id: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false
  if (type === 'environment') {
    const [row] = await db
      .select({ id: appEnvironments.id })
      .from(appEnvironments)
      .where(and(eq(appEnvironments.id, id), eq(appEnvironments.workspaceId, workspaceId)))
      .limit(1)
    return !!row
  }
  const ownableType = type as keyof typeof OWNABLE
  if (!OWNABLE[ownableType]) return false
  return (await ownableName(workspaceId, ownableType, id)) !== null
}

