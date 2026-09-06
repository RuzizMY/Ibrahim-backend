import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import argon2 from 'argon2'
import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { users, workspaces, workspaceMembers } from '../../db/schema/auth.js'
import { errors } from '../../lib/errors.js'
import { slugify, newId } from '../../lib/ids.js'
import { writeAudit } from '../../lib/audit.js'
import { config, isProd, isTest } from '../../config.js'
import { SESSION_COOKIE } from '../../plugins/auth.js'
import { createSession, destroySession } from './sessions.js'
import { oidcStart, oidcCallback } from './oidc.js'

const credentialsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(200),
})
const registerSchema = credentialsSchema.extend({ name: z.string().min(1).max(120) })
/**
 * Which dashboard opens as the first page, per USER.
 *
 * It names a dashboard rather than describing one: the panels, their layout and
 * what they read all live in the dashboards module, so the first page is an
 * ordinary dashboard somebody built and not a second, parallel dashboard
 * system that would drift from it. Absent or null ⇒ the built-in workspace
 * overview, which is what every account already sees.
 *
 * The id is NOT resolved here. A dashboard the user cannot read 404s when the
 * page asks for it, and the page falls back to the overview — the same answer a
 * deleted dashboard gets, without this route needing to know about grants.
 */
const firstPageDashboardSchema = z.object({
  dashboardId: z.string().uuid(),
})
const preferencesPatchSchema = z.object({
  firstPageDashboard: firstPageDashboardSchema.nullish(),
})

function cookieOpts() {
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: isProd }
}

async function uniqueWorkspaceSlug(base: string): Promise<string> {
  const slug = slugify(base) || 'workspace'
  const [existing] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.slug, slug)).limit(1)
  return existing ? `${slug}-${newId().slice(-6)}` : slug
}

/** Creates a workspace + owner membership; reused by register + POST /workspaces. */
export async function createWorkspaceWithOwner(name: string, ownerId: string) {
  const slug = await uniqueWorkspaceSlug(name)
  const [ws] = await db.insert(workspaces).values({ name, slug }).returning()
  if (!ws) throw errors.internal('workspace insert failed')
  await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: ownerId, role: 'owner' })
  return ws
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/auth/register',
    // unauthenticated and it creates a user *and* a workspace, so it is throttled per IP
    // the way login is. ALLOW_REGISTRATION=0 closes it entirely for invite-only estates.
    // Off under test: the suites create many accounts from one address, and the buckets
    // live in redis, so a shared limit would leak across runs instead of resetting.
    { config: { rateLimit: isTest ? false : { max: 10, timeWindow: '1 hour' } } },
    async (req, reply) => {
      if (!config.ALLOW_REGISTRATION) throw errors.forbidden('Self-serve registration is disabled')
      const body = registerSchema.parse(req.body)
      const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, body.email)).limit(1)
      if (existing) throw errors.conflict('email_taken', 'An account with this email already exists')

      const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id })
      const [user] = await db.insert(users).values({ email: body.email, passwordHash, name: body.name }).returning()
      if (!user) throw errors.internal('user insert failed')
      const ws = await createWorkspaceWithOwner(`${body.name}'s workspace`, user.id)

      const sid = await createSession(app.redis, { userId: user.id, ip: req.ip, userAgent: req.headers['user-agent'] })
      reply.setCookie(SESSION_COOKIE, sid, cookieOpts())
      await writeAudit({ workspaceId: ws.id, actorId: user.id, action: 'auth.register', resourceType: 'user', resourceId: user.id, ip: req.ip })
      return reply.status(201).send({ user: { id: user.id, email: user.email, name: user.name } })
    },
  )

  app.post(
    '/auth/login',
    // login throttling (§4.1): per IP+email
    { config: { rateLimit: { max: 10, timeWindow: '1 minute', keyGenerator: (req: any) => `${req.ip}:${req.body?.email ?? ''}` } } },
    async (req, reply) => {
      const body = credentialsSchema.parse(req.body)
      const [user] = await db.select().from(users).where(eq(users.email, body.email)).limit(1)
      const valid = user?.passwordHash ? await argon2.verify(user.passwordHash, body.password) : false
      if (!user || !valid) throw errors.unauthorized('Invalid email or password')

      const sid = await createSession(app.redis, { userId: user.id, ip: req.ip, userAgent: req.headers['user-agent'] })
      reply.setCookie(SESSION_COOKIE, sid, cookieOpts())

      const memberships = await db
        .select({ workspaceId: workspaceMembers.workspaceId })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, user.id))
      const first = memberships[0]
      if (first) {
        await writeAudit({ workspaceId: first.workspaceId, actorId: user.id, action: 'auth.login', resourceType: 'user', resourceId: user.id, ip: req.ip })
      }
      return { user: { id: user.id, email: user.email, name: user.name } }
    },
  )

  app.post('/auth/logout', async (req, reply) => {
    const sid = req.cookies?.[SESSION_COOKIE]
    if (sid) await destroySession(app.redis, sid)
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    return { ok: true }
  })

  app.get('/auth/me', { preHandler: app.requireAuth }, async (req) => {
    const userId = req.auth!.userId
    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        avatarUrl: users.avatarUrl,
        preferences: users.preferences,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    if (!user) throw errors.unauthorized()
    const memberships = await db
      .select({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(eq(workspaceMembers.userId, userId))
    return { user, workspaces: memberships }
  })

  app.patch('/auth/me/preferences', { preHandler: app.requireAuth }, async (req) => {
    const userId = req.auth!.userId
    const body = preferencesPatchSchema.parse(req.body)
    const [current] = await db
      .select({ preferences: users.preferences })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
    if (!current) throw errors.unauthorized()

    const existing =
      current.preferences && typeof current.preferences === 'object' && !Array.isArray(current.preferences)
        ? (current.preferences as Record<string, unknown>)
        : {}
    const preferences = {
      ...existing,
      firstPageDashboard: body.firstPageDashboard ?? null,
    }

    const [user] = await db
      .update(users)
      .set({ preferences })
      .where(eq(users.id, userId))
      .returning({
        id: users.id,
        email: users.email,
        name: users.name,
        avatarUrl: users.avatarUrl,
        preferences: users.preferences,
      })
    if (!user) throw errors.unauthorized()
    return user
  })

  app.get('/auth/oidc/:provider/start', async (req, reply) => oidcStart(app, req, reply))
  app.get('/auth/oidc/:provider/callback', async (req, reply) => oidcCallback(app, req, reply))
  void config // config referenced via cookieOpts/isProd
}
