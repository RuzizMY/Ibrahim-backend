import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z, ZodError } from 'zod'
import { db } from '../../db/index.js'
import { users, workspaceMembers } from '../../db/schema/auth.js'
import { teamMembers, teams } from '../../db/schema/teams.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError } from '../../lib/errors.js'
import { getMemberRole, hasScope } from '../../plugins/auth.js'
import { invalidateAccess } from './access.js'
import { deleteTeam, forgetWorkspaceMember } from './lifecycle.js'
import { slugify } from './ownership.js'

/**
 * docs/TEAMS.md TM4 — SCIM 2.0 (RFC 7643/7644) for identity providers: Okta,
 * Azure AD / Entra ID, Google, JumpCloud, OneLogin.
 *
 * Users map onto workspace MEMBERS and Groups onto TEAMS with `source = 'scim'`,
 * whose membership is then read-only in the UI — two writers on one list is how
 * an offboarded person stays in a team.
 *
 * Deliberate limits, each because the platform's own rules say so:
 *  - A provisioned member starts as a VIEWER. SCIM carries no workspace role, and
 *    the provider deciding who may write would be a second role system.
 *  - Deactivating a user removes them from THIS workspace only. An account opens
 *    every workspace its owner belongs to, so one workspace's provider may not
 *    delete it, rename it, or touch its password.
 *  - An owner is never removed over SCIM; ownership is changed by a person.
 *  - Auth is an API token holding `write:scim` whose owner is an admin of the
 *    workspace, re-checked on every call — the provider cannot send a workspace
 *    header, so the workspace is the token's.
 */

const SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User'
const SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group'
const SCHEMA_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse'
const SCHEMA_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error'

class ScimError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly scimType?: string,
  ) {
    super(message)
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** `attr eq "value"` — the only filter providers send for provisioning. Anything else is refused, not ignored. */
export function parseEqFilter(filter: string | undefined, allowed: string[]): { attr: string; value: string } | null {
  if (!filter) return null
  const m = /^\s*([A-Za-z.]+)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter)
  if (!m || !allowed.includes(m[1]!.toLowerCase())) {
    throw new ScimError(400, `Unsupported filter. Supported: ${allowed.map((a) => `${a} eq "…"`).join(', ')}`, 'invalidFilter')
  }
  return { attr: m[1]!.toLowerCase(), value: m[2]!.replace(/\\(.)/g, '$1') }
}

const truthy = (v: unknown): boolean => v === true || (typeof v === 'string' && v.toLowerCase() === 'true')

interface PatchOp {
  op: 'add' | 'remove' | 'replace'
  path?: string
  value?: unknown
}

export function normalizePatch(body: unknown): PatchOp[] {
  const parsed = z
    .object({
      Operations: z.array(z.object({ op: z.string(), path: z.string().optional(), value: z.unknown().optional() })).min(1).max(1000),
    })
    .safeParse(body)
  if (!parsed.success) throw new ScimError(400, 'A PatchOp with Operations is required', 'invalidSyntax')
  return parsed.data.Operations.map((o) => {
    const op = o.op.toLowerCase()
    if (op !== 'add' && op !== 'remove' && op !== 'replace') throw new ScimError(400, `Unknown op ${o.op}`, 'invalidSyntax')
    return { op, path: o.path, value: o.value }
  })
}

/** `members[value eq "id"]` → id */
const memberPathId = (path: string): string | null => /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i.exec(path)?.[1] ?? null

const memberValues = (value: unknown): string[] => {
  const arr = Array.isArray(value) ? value : value ? [value] : []
  return arr
    .map((v) => (typeof v === 'string' ? v : (v as { value?: unknown })?.value))
    .filter((v): v is string => typeof v === 'string')
}

export async function scimRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser('application/scim+json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body ? JSON.parse(body as string) : {})
    } catch (err) {
      done(err as Error, undefined)
    }
  })

  app.setErrorHandler((err: FastifyError | ScimError | AppError | ZodError, _req, reply) => {
    const status =
      err instanceof ScimError ? err.status : err instanceof AppError ? err.statusCode : err instanceof ZodError ? 400 : ((err as FastifyError).statusCode ?? 500)
    const detail = err instanceof ZodError ? err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : err.message
    return reply
      .status(status)
      .type('application/scim+json')
      .send({
        schemas: [SCHEMA_ERROR],
        status: String(status),
        ...(err instanceof ScimError && err.scimType ? { scimType: err.scimType } : {}),
        detail: status >= 500 ? 'Internal error' : detail,
      })
  })

  /** The workspace is the token's; the token owner must still administer it. */
  async function scimWorkspace(req: FastifyRequest): Promise<{ workspaceId: string; actorId: string }> {
    if (!req.auth || req.auth.kind !== 'token' || !req.auth.tokenWorkspaceId) {
      throw new ScimError(401, 'A SCIM token is required (Authorization: Bearer ibr_…)')
    }
    if (!hasScope(req, 'write:scim')) throw new ScimError(403, 'This token does not hold the write:scim scope')
    const role = await getMemberRole(req.auth.tokenWorkspaceId, req.auth.userId)
    if (role !== 'owner' && role !== 'admin') {
      throw new ScimError(403, 'The SCIM token belongs to someone who is no longer a workspace admin')
    }
    return { workspaceId: req.auth.tokenWorkspaceId, actorId: req.auth.userId }
  }

  const send = (reply: FastifyReply, status: number, body: unknown) => reply.status(status).type('application/scim+json').send(body)

  const location = (req: FastifyRequest, kind: 'Users' | 'Groups', id: string) =>
    `${req.protocol}://${req.hostname}/api/v1/scim/v2/${kind}/${id}`

  const audit = (ctx: { workspaceId: string; actorId: string }, req: FastifyRequest, action: string, resourceType: string, resourceId: string, metadata?: Record<string, unknown>) =>
    writeAudit({ workspaceId: ctx.workspaceId, actorId: ctx.actorId, action, resourceType, resourceId, metadata: { ...metadata, via: 'scim' }, ip: req.ip })

  const page = (q: Record<string, unknown>) => {
    const startIndex = Math.max(1, Number(q.startIndex ?? 1) || 1)
    const count = Math.min(200, Math.max(0, Number(q.count ?? 100) || 100))
    return { startIndex, count }
  }

  // ---- discovery ------------------------------------------------------------------------

  app.get('/scim/v2/ServiceProviderConfig', async (req, reply) => {
    await scimWorkspace(req)
    return send(reply, 200, {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'An Ibrahim API token with write:scim' }],
    })
  })

  app.get('/scim/v2/ResourceTypes', async (req, reply) => {
    await scimWorkspace(req)
    return send(reply, 200, {
      schemas: [SCHEMA_LIST],
      totalResults: 2,
      Resources: [
        { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: SCHEMA_USER },
        { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'Group', name: 'Group', endpoint: '/Groups', schema: SCHEMA_GROUP },
      ],
    })
  })

  // ---- users ----------------------------------------------------------------------------

  type MemberRow = { id: string; email: string; name: string; createdAt: string }

  const userResource = (req: FastifyRequest, u: MemberRow) => ({
    schemas: [SCHEMA_USER],
    id: u.id,
    userName: u.email,
    displayName: u.name,
    name: { formatted: u.name },
    emails: [{ value: u.email, primary: true, type: 'work' }],
    active: true,
    meta: { resourceType: 'User', created: u.createdAt, location: location(req, 'Users', u.id) },
  })

  async function loadMember(workspaceId: string, id: string): Promise<MemberRow> {
    if (!UUID.test(id)) throw new ScimError(404, 'User not found')
    const [row] = await db
      .select({ id: users.id, email: users.email, name: users.name, createdAt: workspaceMembers.createdAt })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, id), isNull(users.serviceTeamId)))
      .limit(1)
    if (!row) throw new ScimError(404, 'User not found')
    return row
  }

  async function deactivate(ctx: { workspaceId: string; actorId: string }, req: FastifyRequest, userId: string): Promise<void> {
    const role = await getMemberRole(ctx.workspaceId, userId)
    if (!role) return
    if (role === 'owner') throw new ScimError(409, 'A workspace owner cannot be removed over SCIM — transfer ownership first', 'mutability')
    await db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, ctx.workspaceId), eq(workspaceMembers.userId, userId)))
    await forgetWorkspaceMember(ctx.workspaceId, userId)
    await audit(ctx, req, 'member.remove', 'workspace_member', userId, { role })
  }

  app.get('/scim/v2/Users', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    const q = (req.query ?? {}) as Record<string, string>
    const f = parseEqFilter(q.filter, ['username', 'emails.value', 'externalid'])
    const { startIndex, count } = page(q)
    const conds = [eq(workspaceMembers.workspaceId, ctx.workspaceId), isNull(users.serviceTeamId)]
    // externalId is not stored for users — the provider matches on userName after a create
    if (f?.attr === 'externalid') return send(reply, 200, { schemas: [SCHEMA_LIST], totalResults: 0, startIndex, itemsPerPage: 0, Resources: [] })
    if (f) conds.push(sql`lower(${users.email}) = ${f.value.toLowerCase()}`)
    const where = and(...conds)
    const [total] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(where)
    const rows = await db
      .select({ id: users.id, email: users.email, name: users.name, createdAt: workspaceMembers.createdAt })
      .from(workspaceMembers)
      .innerJoin(users, eq(users.id, workspaceMembers.userId))
      .where(where)
      .orderBy(asc(users.email))
      .offset(startIndex - 1)
      .limit(count)
    return send(reply, 200, {
      schemas: [SCHEMA_LIST],
      totalResults: total?.n ?? 0,
      startIndex,
      itemsPerPage: rows.length,
      Resources: rows.map((r) => userResource(req, r)),
    })
  })

  app.get('/scim/v2/Users/:id', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    return send(reply, 200, userResource(req, await loadMember(ctx.workspaceId, (req.params as { id: string }).id)))
  })

  app.post('/scim/v2/Users', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    const body = z
      .object({
        userName: z.string().min(3).max(320),
        displayName: z.string().max(200).optional(),
        name: z.object({ formatted: z.string().optional(), givenName: z.string().optional(), familyName: z.string().optional() }).partial().optional(),
        emails: z.array(z.object({ value: z.string(), primary: z.unknown().optional() })).optional(),
        active: z.unknown().optional(),
      })
      .passthrough()
      .parse(req.body)
    const email = (body.emails?.find((e) => truthy(e.primary))?.value ?? body.emails?.[0]?.value ?? body.userName).trim()
    if (!z.string().email().safeParse(email).success) throw new ScimError(400, 'userName or emails must be an email address', 'invalidValue')
    if (body.active !== undefined && !truthy(body.active)) throw new ScimError(400, 'Create the user active; deactivate with PATCH', 'invalidValue')
    const display =
      body.displayName ?? body.name?.formatted ?? ([body.name?.givenName, body.name?.familyName].filter(Boolean).join(' ') || email.split('@')[0]!)

    const [found] = await db
      .select({ id: users.id, serviceTeamId: users.serviceTeamId })
      .from(users)
      .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
      .limit(1)
    if (found?.serviceTeamId) throw new ScimError(409, 'That address belongs to a service account', 'uniqueness')
    if (found && (await getMemberRole(ctx.workspaceId, found.id))) {
      throw new ScimError(409, 'A user with this userName is already provisioned', 'uniqueness')
    }
    // an existing account keeps its name and credential; a new one signs in with SSO (no password)
    let userId = found?.id
    if (!userId) {
      const [created] = await db.insert(users).values({ email, name: display, passwordHash: null }).returning({ id: users.id })
      if (!created) throw new ScimError(500, 'user insert failed')
      userId = created.id
    }
    await db.insert(workspaceMembers).values({ workspaceId: ctx.workspaceId, userId, role: 'viewer' }).onConflictDoNothing()
    await audit(ctx, req, 'member.add', 'workspace_member', userId, { role: 'viewer', accountCreated: !found })
    reply.header('Location', location(req, 'Users', userId))
    return send(reply, 201, userResource(req, await loadMember(ctx.workspaceId, userId)))
  })

  const replaceUser = async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = await scimWorkspace(req)
    const { id } = req.params as { id: string }
    const member = await loadMember(ctx.workspaceId, id)
    const body = (req.body ?? {}) as { active?: unknown }
    if (body.active !== undefined && !truthy(body.active)) {
      await deactivate(ctx, req, id)
      return send(reply, 200, { ...userResource(req, member), active: false })
    }
    return send(reply, 200, userResource(req, member))
  }
  app.put('/scim/v2/Users/:id', replaceUser)

  app.patch('/scim/v2/Users/:id', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    const { id } = req.params as { id: string }
    const member = await loadMember(ctx.workspaceId, id)
    let active: boolean | undefined
    for (const op of normalizePatch(req.body)) {
      if (op.op === 'remove') continue
      if (op.path?.toLowerCase() === 'active') active = truthy(op.value)
      else if (!op.path && op.value && typeof op.value === 'object' && 'active' in op.value) {
        active = truthy((op.value as { active: unknown }).active)
      }
      // names and emails are the ACCOUNT's, shared with other workspaces — accepted, not applied
    }
    if (active === false) {
      await deactivate(ctx, req, id)
      return send(reply, 200, { ...userResource(req, member), active: false })
    }
    return send(reply, 200, userResource(req, member))
  })

  app.delete('/scim/v2/Users/:id', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    const { id } = req.params as { id: string }
    await loadMember(ctx.workspaceId, id)
    await deactivate(ctx, req, id)
    return reply.status(204).send()
  })

  // ---- groups → teams ---------------------------------------------------------------------

  type TeamRow = typeof teams.$inferSelect

  async function groupResource(req: FastifyRequest, t: TeamRow, withMembers = true) {
    const members = withMembers
      ? await db
          .select({ id: users.id, email: users.email })
          .from(teamMembers)
          .innerJoin(users, eq(users.id, teamMembers.userId))
          .where(and(eq(teamMembers.teamId, t.id), isNull(users.serviceTeamId)))
      : []
    return {
      schemas: [SCHEMA_GROUP],
      id: t.id,
      displayName: t.name,
      ...(t.externalId ? { externalId: t.externalId } : {}),
      ...(withMembers ? { members: members.map((m) => ({ value: m.id, display: m.email, $ref: location(req, 'Users', m.id) })) } : {}),
      meta: { resourceType: 'Group', created: t.createdAt, lastModified: t.updatedAt, location: location(req, 'Groups', t.id) },
    }
  }

  async function loadGroup(workspaceId: string, id: string): Promise<TeamRow> {
    if (!UUID.test(id)) throw new ScimError(404, 'Group not found')
    const [row] = await db
      .select()
      .from(teams)
      .where(and(eq(teams.id, id), eq(teams.workspaceId, workspaceId), eq(teams.source, 'scim')))
      .limit(1)
    if (!row) throw new ScimError(404, 'Group not found')
    return row
  }

  /** Only workspace members can be in a team; anybody else is a provisioning-order problem, said out loud. */
  async function assertMembers(workspaceId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return
    const bad = ids.filter((i) => !UUID.test(i))
    const valid = ids.filter((i) => UUID.test(i))
    const rows = valid.length
      ? await db
          .select({ id: workspaceMembers.userId })
          .from(workspaceMembers)
          .innerJoin(users, eq(users.id, workspaceMembers.userId))
          .where(and(eq(workspaceMembers.workspaceId, workspaceId), inArray(workspaceMembers.userId, valid), isNull(users.serviceTeamId)))
      : []
    const known = new Set(rows.map((r) => r.id))
    const missing = [...bad, ...valid.filter((i) => !known.has(i))]
    if (missing.length) throw new ScimError(400, `Not provisioned in this workspace: ${missing.slice(0, 10).join(', ')}`, 'invalidValue')
  }

  async function setMembers(team: TeamRow, ids: string[], actorId: string): Promise<void> {
    await db.transaction(async (tx) => {
      const current = await tx
        .select({ userId: teamMembers.userId, serviceTeamId: users.serviceTeamId })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .where(eq(teamMembers.teamId, team.id))
      // the team's service account is not the provider's to remove
      const drop = current.filter((c) => !c.serviceTeamId && !ids.includes(c.userId)).map((c) => c.userId)
      if (drop.length) await tx.delete(teamMembers).where(and(eq(teamMembers.teamId, team.id), inArray(teamMembers.userId, drop)))
      if (ids.length) {
        await tx
          .insert(teamMembers)
          .values(ids.map((userId) => ({ teamId: team.id, userId, teamRole: 'member', addedBy: actorId })))
          .onConflictDoNothing()
      }
    })
  }

  async function uniqueSlug(workspaceId: string, name: string): Promise<string> {
    const base = slugify(name)
    const taken = new Set(
      (await db.select({ slug: teams.slug }).from(teams).where(eq(teams.workspaceId, workspaceId))).map((r) => r.slug),
    )
    if (!taken.has(base)) return base
    for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`
  }

  app.get('/scim/v2/Groups', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    const q = (req.query ?? {}) as Record<string, string>
    const f = parseEqFilter(q.filter, ['displayname', 'externalid'])
    const { startIndex, count } = page(q)
    const conds = [eq(teams.workspaceId, ctx.workspaceId), eq(teams.source, 'scim')]
    if (f?.attr === 'displayname') conds.push(eq(teams.name, f.value))
    if (f?.attr === 'externalid') conds.push(eq(teams.externalId, f.value))
    const rows = await db.select().from(teams).where(and(...conds)).orderBy(asc(teams.name))
    const slice = rows.slice(startIndex - 1, startIndex - 1 + count)
    const withMembers = !String(q.excludedAttributes ?? '').toLowerCase().includes('members')
    return send(reply, 200, {
      schemas: [SCHEMA_LIST],
      totalResults: rows.length,
      startIndex,
      itemsPerPage: slice.length,
      Resources: await Promise.all(slice.map((t) => groupResource(req, t, withMembers))),
    })
  })

  app.get('/scim/v2/Groups/:id', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    return send(reply, 200, await groupResource(req, await loadGroup(ctx.workspaceId, (req.params as { id: string }).id)))
  })

  const groupBody = z
    .object({
      displayName: z.string().trim().min(1).max(120),
      externalId: z.string().max(200).optional(),
      members: z.array(z.object({ value: z.string() }).passthrough()).optional(),
    })
    .passthrough()

  app.post('/scim/v2/Groups', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    const body = groupBody.parse(req.body)
    const memberIds = (body.members ?? []).map((m) => m.value)
    await assertMembers(ctx.workspaceId, memberIds)
    if (body.externalId) {
      const [dup] = await db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.workspaceId, ctx.workspaceId), eq(teams.externalId, body.externalId)))
        .limit(1)
      if (dup) throw new ScimError(409, 'A group with this externalId already exists', 'uniqueness')
    }
    const [team] = await db
      .insert(teams)
      .values({
        workspaceId: ctx.workspaceId,
        slug: await uniqueSlug(ctx.workspaceId, body.displayName),
        name: body.displayName,
        description: 'Synced from your identity provider',
        source: 'scim',
        externalId: body.externalId ?? null,
        createdBy: ctx.actorId,
      })
      .returning()
    await setMembers(team!, memberIds, ctx.actorId)
    await invalidateAccess(ctx.workspaceId)
    await audit(ctx, req, 'team.create', 'team', team!.id, { name: body.displayName, members: memberIds.length })
    reply.header('Location', location(req, 'Groups', team!.id))
    return send(reply, 201, await groupResource(req, team!))
  })

  app.put('/scim/v2/Groups/:id', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    const team = await loadGroup(ctx.workspaceId, (req.params as { id: string }).id)
    const body = groupBody.parse(req.body)
    const memberIds = (body.members ?? []).map((m) => m.value)
    await assertMembers(ctx.workspaceId, memberIds)
    const [row] = await db
      .update(teams)
      .set({ name: body.displayName, ...(body.externalId !== undefined ? { externalId: body.externalId } : {}) })
      .where(eq(teams.id, team.id))
      .returning()
    await setMembers(row!, memberIds, ctx.actorId)
    await invalidateAccess(ctx.workspaceId)
    await audit(ctx, req, 'team.sync', 'team', team.id, { members: memberIds.length })
    return send(reply, 200, await groupResource(req, row!))
  })

  app.patch('/scim/v2/Groups/:id', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    let team = await loadGroup(ctx.workspaceId, (req.params as { id: string }).id)
    const ops = normalizePatch(req.body)
    const current = (
      await db
        .select({ userId: teamMembers.userId, serviceTeamId: users.serviceTeamId })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .where(eq(teamMembers.teamId, team.id))
    )
      .filter((r) => !r.serviceTeamId)
      .map((r) => r.userId)
    const next = new Set(current)
    let name: string | undefined
    for (const op of ops) {
      const path = op.path?.trim()
      const lower = path?.toLowerCase()
      if (lower === 'displayname') {
        if (op.op !== 'remove' && typeof op.value === 'string') name = op.value
        continue
      }
      if (!path && op.op !== 'remove' && op.value && typeof op.value === 'object' && !Array.isArray(op.value)) {
        const v = op.value as { displayName?: unknown; members?: unknown }
        if (typeof v.displayName === 'string') name = v.displayName
        if (v.members !== undefined) {
          const ids = memberValues(v.members)
          if (op.op === 'replace') next.clear()
          for (const i of ids) next.add(i)
        }
        continue
      }
      const one = path ? memberPathId(path) : null
      if (lower === 'members' || one) {
        const ids = one ? [one] : memberValues(op.value)
        if (op.op === 'add') for (const i of ids) next.add(i)
        else if (op.op === 'replace') {
          next.clear()
          for (const i of ids) next.add(i)
        } else if (op.op === 'remove') {
          if (!one && ids.length === 0) next.clear()
          for (const i of ids) next.delete(i)
        }
        continue
      }
      if (lower === 'externalid') continue
      throw new ScimError(400, `Unsupported path ${path ?? '(none)'}`, 'invalidPath')
    }
    const added = [...next].filter((i) => !current.includes(i))
    await assertMembers(ctx.workspaceId, added)
    if (name !== undefined) {
      team = (await db.update(teams).set({ name: name.trim().slice(0, 120) || team.name }).where(eq(teams.id, team.id)).returning())[0]!
    }
    await setMembers(team, [...next], ctx.actorId)
    await invalidateAccess(ctx.workspaceId)
    await audit(ctx, req, 'team.sync', 'team', team.id, { added: added.length, removed: current.filter((c) => !next.has(c)).length })
    return send(reply, 200, await groupResource(req, team))
  })

  app.delete('/scim/v2/Groups/:id', async (req, reply) => {
    const ctx = await scimWorkspace(req)
    const team = await loadGroup(ctx.workspaceId, (req.params as { id: string }).id)
    const result = await deleteTeam(ctx.workspaceId, team.id)
    await audit(ctx, req, 'team.delete', 'team', team.id, { slug: team.slug, ...result })
    return reply.status(204).send()
  })

}
