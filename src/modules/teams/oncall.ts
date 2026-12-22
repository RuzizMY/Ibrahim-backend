import type { FastifyInstance, FastifyRequest } from 'fastify'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { users } from '../../db/schema/auth.js'
import { resourceOwners, teamMembers, teamOncallSchedules, teams } from '../../db/schema/teams.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'

/**
 * docs/TEAMS.md TM4 — one on-call rotation per team.
 *
 * Who is on call is COMPUTED, never stored per shift: slot = floor((t − startsAt)
 * / handoff) mod rotation length, then an override covering `t` replaces it (the
 * latest-starting one wins, so a cover arranged on top of a cover reads the way
 * people expect). Nothing to sweep, nothing to drift.
 *
 * The one consumer outside this file is incident opening: an alert on a service a
 * team OWNS assigns the incident to whoever is on call for that team right then.
 */

const overrideSchema = z
  .object({ userId: z.string().uuid(), from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) })
  .refine((o) => Date.parse(o.to) > Date.parse(o.from), 'an override must end after it starts')

const scheduleSchema = z.object({
  rotation: z.array(z.string().uuid()).min(1).max(100),
  handoffHours: z.number().int().min(1).max(24 * 28).default(168),
  startsAt: z.string().datetime({ offset: true }),
  overrides: z.array(overrideSchema).max(200).default([]),
})

export interface Override {
  userId: string
  from: string
  to: string
}

export interface ScheduleShape {
  rotation: string[]
  handoffHours: number
  startsAt: string
  overrides: Override[]
}

export interface Shift {
  userId: string
  from: string
  to: string
  override: boolean
}

/** Who is on call at `at`, from the rotation alone (pure). null before the schedule starts. */
export function rotationSlot(s: ScheduleShape, at: number): Shift | null {
  const start = Date.parse(s.startsAt)
  if (at < start || s.rotation.length === 0) return null
  const len = s.handoffHours * 3_600_000
  const n = Math.floor((at - start) / len)
  const from = start + n * len
  return {
    userId: s.rotation[n % s.rotation.length]!,
    from: new Date(from).toISOString(),
    to: new Date(from + len).toISOString(),
    override: false,
  }
}

/** Who is on call at `at`, overrides applied (pure). */
export function onCallAt(s: ScheduleShape, at: number): Shift | null {
  const covering = s.overrides
    .filter((o) => Date.parse(o.from) <= at && at < Date.parse(o.to))
    .sort((a, b) => Date.parse(b.from) - Date.parse(a.from))[0]
  if (covering) return { userId: covering.userId, from: covering.from, to: covering.to, override: true }
  return rotationSlot(s, at)
}

/** The next `count` rotation shifts from `at`, overrides marked where they cover the shift's start (pure). */
export function upcomingShifts(s: ScheduleShape, at: number, count: number): Shift[] {
  const out: Shift[] = []
  let cursor = Math.max(at, Date.parse(s.startsAt))
  for (let i = 0; i < count; i++) {
    const slot = rotationSlot(s, cursor)
    if (!slot) break
    const covered = onCallAt(s, Date.parse(slot.from) < at ? at : Date.parse(slot.from))
    out.push(covered && covered.override ? { ...covered, to: slot.to } : slot)
    cursor = Date.parse(slot.to)
  }
  return out
}

const toShape = (row: typeof teamOncallSchedules.$inferSelect): ScheduleShape => ({
  rotation: row.rotation,
  handoffHours: row.handoffHours,
  startsAt: row.startsAt,
  overrides: (row.overrides as Override[]) ?? [],
})

export async function onCallForTeam(workspaceId: string, teamId: string, at = Date.now()): Promise<Shift | null> {
  const [row] = await db
    .select()
    .from(teamOncallSchedules)
    .where(and(eq(teamOncallSchedules.teamId, teamId), eq(teamOncallSchedules.workspaceId, workspaceId)))
    .limit(1)
  return row ? onCallAt(toShape(row), at) : null
}

/**
 * The owning team of a monitored service, and who is on call for it now. Used by
 * incident opening; null when the service has no owner or the team no schedule.
 * Never throws — an incident must open whether or not anyone is on call.
 */
export async function onCallForService(
  workspaceId: string,
  serviceId: string,
): Promise<{ teamId: string; teamName: string; userId: string; userName: string } | null> {
  try {
    const [owner] = await db
      .select({ teamId: teams.id, teamName: teams.name })
      .from(resourceOwners)
      .innerJoin(teams, eq(teams.id, resourceOwners.teamId))
      .where(
        and(
          eq(resourceOwners.workspaceId, workspaceId),
          eq(resourceOwners.resourceType, 'monitored_service'),
          eq(resourceOwners.resourceId, serviceId),
        ),
      )
      .limit(1)
    if (!owner) return null
    const shift = await onCallForTeam(workspaceId, owner.teamId)
    if (!shift) return null
    const [u] = await db.select({ name: users.name }).from(users).where(eq(users.id, shift.userId)).limit(1)
    return { ...owner, userId: shift.userId, userName: u?.name ?? shift.userId }
  } catch {
    return null
  }
}

export async function oncallRoutes(app: FastifyInstance): Promise<void> {
  const read = app.requireRole('viewer')

  async function loadTeam(req: FastifyRequest, teamId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(teamId)) throw errors.notFound('team')
    const [row] = await db
      .select()
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('team')
    return row
  }

  async function names(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map()
    const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, [...new Set(ids)]))
    return new Map(rows.map((r) => [r.id, r.name]))
  }

  app.get('/teams/:teamId/oncall', { preHandler: read }, async (req) => {
    const { teamId } = req.params as { teamId: string }
    const team = await loadTeam(req, teamId)
    const [row] = await db.select().from(teamOncallSchedules).where(eq(teamOncallSchedules.teamId, team.id)).limit(1)
    if (!row) return { teamId: team.id, schedule: null, now: null, upcoming: [] }
    const shape = toShape(row)
    const now = onCallAt(shape, Date.now())
    const upcoming = upcomingShifts(shape, Date.now(), 8)
    const nameOf = await names([...shape.rotation, ...shape.overrides.map((o) => o.userId), ...(now ? [now.userId] : [])])
    const named = (s: Shift | null) => (s ? { ...s, userName: nameOf.get(s.userId) ?? null } : null)
    return {
      teamId: team.id,
      schedule: { ...shape, rotationNames: shape.rotation.map((id) => nameOf.get(id) ?? null), updatedAt: row.updatedAt },
      now: named(now),
      upcoming: upcoming.map(named),
    }
  })

  app.put('/teams/:teamId/oncall', { preHandler: read }, async (req) => {
    const { teamId } = req.params as { teamId: string }
    const team = await loadTeam(req, teamId)
    const body = scheduleSchema.parse(req.body)
    const isAdmin = req.memberRole === 'admin' || req.memberRole === 'owner'
    if (!isAdmin) {
      const [m] = await db
        .select({ r: teamMembers.teamRole })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, req.auth!.userId)))
        .limit(1)
      if (m?.r !== 'maintainer' || req.memberRole === 'viewer') {
        throw errors.forbidden('Only a workspace admin or a maintainer of this team can change its on-call')
      }
    }
    // everyone on the rotation or covering a shift must be a person in the team
    const people = [...new Set([...body.rotation, ...body.overrides.map((o) => o.userId)])]
    const inTeam = await db
      .select({ userId: teamMembers.userId, serviceTeamId: users.serviceTeamId })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(and(eq(teamMembers.teamId, team.id), inArray(teamMembers.userId, people)))
    const ok = new Set(inTeam.filter((r) => !r.serviceTeamId).map((r) => r.userId))
    const strangers = people.filter((p) => !ok.has(p))
    if (strangers.length) {
      throw errors.badRequest('not_in_team', 'Everyone on the rotation must be a member of the team', { userIds: strangers })
    }
    await db
      .insert(teamOncallSchedules)
      .values({ teamId: team.id, workspaceId: req.workspaceId!, ...body, updatedBy: req.auth!.userId })
      .onConflictDoUpdate({
        target: teamOncallSchedules.teamId,
        set: { ...body, updatedBy: req.auth!.userId },
      })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'team.oncall_update',
      resourceType: 'team',
      resourceId: team.id,
      metadata: { rotation: body.rotation.length, handoffHours: body.handoffHours, overrides: body.overrides.length },
      ip: req.ip,
    })
    return { teamId: team.id, now: onCallAt(body, Date.now()) }
  })

  app.delete('/teams/:teamId/oncall', { preHandler: app.requireRole('admin') }, async (req, reply) => {
    const { teamId } = req.params as { teamId: string }
    const team = await loadTeam(req, teamId)
    await db.delete(teamOncallSchedules).where(eq(teamOncallSchedules.teamId, team.id))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'team.oncall_delete',
      resourceType: 'team',
      resourceId: team.id,
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  /** Who is on call right now, for every team that has a rotation. */
  app.get('/oncall/now', { preHandler: read }, async (req) => {
    const rows = await db
      .select({ schedule: teamOncallSchedules, teamName: teams.name, slug: teams.slug })
      .from(teamOncallSchedules)
      .innerJoin(teams, eq(teams.id, teamOncallSchedules.teamId))
      .where(eq(teamOncallSchedules.workspaceId, req.workspaceId!))
    const shifts = rows.map((r) => ({ team: r, shift: onCallAt(toShape(r.schedule), Date.now()) }))
    const nameOf = await names(shifts.flatMap((s) => (s.shift ? [s.shift.userId] : [])))
    return {
      items: shifts.map(({ team, shift }) => ({
        teamId: team.schedule.teamId,
        teamName: team.teamName,
        slug: team.slug,
        now: shift ? { ...shift, userName: nameOf.get(shift.userId) ?? null } : null,
      })),
    }
  })
}
