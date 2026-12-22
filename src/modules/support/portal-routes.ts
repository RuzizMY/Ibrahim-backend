import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { notifyTrackers } from '../trackers/outbound.js'
import { and, asc, desc, eq, ilike, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { assistantContextDocuments } from '../../db/schema/assistant.js'
import {
  supportCaseMessages,
  supportCaseTasks,
  supportCases,
  supportChannels,
  supportPortalSettings,
} from '../../db/schema/support.js'
import { sessionCookieOptions } from '../../config.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import {
  PORTAL_COOKIE,
  adminPortalSettings,
  consumeMagicLink,
  createPortalSession,
  destroyPortalSession,
  getPortalSession,
  identityByEmail,
  issueMagicLink,
  loadPortalSettings,
  portalCase,
  portalCases,
  portalLoadCase,
  portalMessage,
  portalTask,
  publicPortalSettings,
  type PortalSession,
} from './portal.js'
import {
  defaultSlaPolicy,
  nextCaseNumber,
  recordCaseEvent,
  slaDueTimes,
} from './service.js'
import { caseEventPayload, fireSupportWorkflows } from './workflow-triggers.js'

/**
 * PLAN_10 Phase 7 — the customer portal HTTP surface, plus the staff-side
 * settings routes that configure it.
 *
 * The `/portal/*` routes are the only routes in the codebase that authenticate a
 * caller who is **not** a workspace member. They therefore:
 *
 *   - carry their own cookie and their own session store, never `req.auth`;
 *   - take the workspace from the session (or, before sign-in, from the path,
 *     where it is a public identifier and grants nothing);
 *   - are rate-limited on every door, because an unauthenticated door on a
 *     multi-tenant product is a door for everyone;
 *   - write through the same case engine the staff side uses, so a portal reply
 *     lands on the same timeline, satisfies the same SLA clock, and fires the
 *     same workflows.
 */

declare module 'fastify' {
  interface FastifyRequest {
    portal: PortalSession | null
  }
}

/**
 * Audit rows about sign-in attempts name an address that may not belong to a
 * customer at all — masking keeps a staff-readable trail without turning the
 * audit log into a list of addresses somebody probed.
 */
const maskEmail = (email: string): string => {
  const [user = '', domain = ''] = email.split('@')
  const head = user.slice(0, 2)
  return `${head}${'*'.repeat(Math.max(1, user.length - head.length))}@${domain}`
}

const cookieOpts = sessionCookieOptions

const workspaceParam = z.object({ workspaceId: z.string().uuid() })

const requestLinkSchema = z.object({ email: z.string().email().max(320) })
const verifySchema = z.object({ workspaceId: z.string().uuid(), token: z.string().min(10).max(200) })

const portalCreateCaseSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().min(1).max(20_000),
  /** the customer's own sense of urgency — never trusted as the case's priority */
  urgency: z.enum(['low', 'normal', 'high']).default('normal'),
})

const portalReplySchema = z.object({ body: z.string().min(1).max(20_000) })

const confirmSchema = z.object({
  confirmed: z.boolean(),
  comment: z.string().max(5_000).default(''),
})

const patchSettingsSchema = z.object({
  enabled: z.boolean(),
  brandName: z.string().max(120),
  brandColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a #rrggbb hex colour').or(z.literal('')),
  welcomeMessage: z.string().max(2_000),
  allowCaseCreation: z.boolean(),
  showTasks: z.boolean(),
  knowledgeEnabled: z.boolean(),
  loginChannelId: z.string().uuid().nullable(),
  linkTtlMinutes: z.number().int().min(5).max(24 * 60),
}).partial()

export async function supportPortalRoutes(app: FastifyInstance): Promise<void> {
  app.decorateRequest('portal', null)

  const staffRead: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:support')]
  const staffWrite: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:support')]

  // ── staff-side configuration ───────────────────────────────────────────────

  app.get('/support/portal/settings', { preHandler: staffRead }, async (req) => {
    return adminPortalSettings(await loadPortalSettings(req.workspaceId!))
  })

  app.patch('/support/portal/settings', { preHandler: staffWrite }, async (req) => {
    const body = patchSettingsSchema.parse(req.body)
    const existing = await loadPortalSettings(req.workspaceId!)
    if (Object.keys(body).length === 0) return adminPortalSettings(existing)

    // the sign-in channel must be an email channel this workspace owns, or the
    // portal would silently never deliver a link
    if (body.loginChannelId) {
      const [channel] = await db
        .select({ kind: supportChannels.kind, enabled: supportChannels.enabled, sourceId: supportChannels.sourceId })
        .from(supportChannels)
        .where(and(eq(supportChannels.id, body.loginChannelId), eq(supportChannels.workspaceId, req.workspaceId!)))
        .limit(1)
      if (!channel) throw errors.notFound('support channel', body.loginChannelId)
      if (channel.kind !== 'email') {
        throw errors.badRequest('wrong_channel_kind', 'Sign-in links are delivered by email — pick an email channel')
      }
      if (!channel.sourceId) {
        throw errors.badRequest('channel_not_configured', 'That email channel has no connector to send through')
      }
    }
    if (body.enabled && body.loginChannelId === undefined && !existing.loginChannelId) {
      throw errors.badRequest(
        'no_login_channel',
        'Pick the email channel that delivers sign-in links before enabling the portal',
      )
    }

    const [row] = await db
      .update(supportPortalSettings)
      .set({ ...body, updatedBy: req.auth!.userId })
      .where(eq(supportPortalSettings.workspaceId, req.workspaceId!))
      .returning()
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action: 'support_portal.settings.update',
      resourceType: 'support_portal',
      resourceId: req.workspaceId!,
      metadata: { fields: Object.keys(body) },
      ip: req.ip,
    })
    return adminPortalSettings(row ?? existing)
  })

  // ── portal session plumbing ────────────────────────────────────────────────

  const resolvePortal = async (req: FastifyRequest): Promise<PortalSession | null> => {
    const sid = req.cookies?.[PORTAL_COOKIE]
    if (!sid) return null
    return getPortalSession(app.redis, sid)
  }

  /**
   * The portal's own auth gate. A disabled portal logs everyone out on the next
   * request rather than leaving live sessions running against a switched-off
   * surface.
   */
  const requirePortal: preHandlerHookHandler = async (req) => {
    const session = await resolvePortal(req)
    if (!session) throw errors.unauthorized('Sign in to view your cases')
    const settings = await loadPortalSettings(session.workspaceId)
    if (!settings.enabled) throw errors.unauthorized('This support portal is not available')
    req.portal = session
  }

  const portalLimit = (max: number) => ({ rateLimit: { max, timeWindow: '1 minute' } })

  // ── unauthenticated portal doors ───────────────────────────────────────────

  /** Branding + capabilities for the sign-in screen. Public by design. */
  app.get('/portal/:workspaceId/settings', { config: portalLimit(60) }, async (req) => {
    const { workspaceId } = workspaceParam.parse(req.params)
    return publicPortalSettings(await loadPortalSettings(workspaceId))
  })

  /**
   * Request a sign-in link. Always 202, always the same body, whatever happened:
   * an unknown address, a customer of another workspace and a disabled portal are
   * indistinguishable from here. Failures are recorded in the audit log, where
   * only staff can read them.
   */
  app.post(
    '/portal/:workspaceId/auth/request',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '10 minutes',
          keyGenerator: (req: any) => `portal:${req.params?.workspaceId ?? 'none'}:${req.ip}`,
        },
      },
    },
    async (req, reply) => {
      const { workspaceId } = workspaceParam.parse(req.params)
      const body = requestLinkSchema.parse(req.body)
      const settings = await loadPortalSettings(workspaceId)

      let outcome = 'portal disabled'
      if (settings.enabled) {
        const identity = await identityByEmail(workspaceId, body.email)
        if (!identity) outcome = 'no matching customer'
        else {
          try {
            const result = await issueMagicLink(workspaceId, settings, identity, req.ip)
            outcome = result.sent ? 'sent' : (result.reason ?? 'not sent')
          } catch (err) {
            outcome = `delivery failed: ${err instanceof Error ? err.message : String(err)}`
          }
        }
      }
      await writeAudit({
        workspaceId,
        actorId: null,
        action: 'support_portal.link_requested',
        resourceType: 'support_portal',
        resourceId: workspaceId,
        metadata: { email: maskEmail(body.email), outcome },
        ip: req.ip,
      })
      return reply.status(202).send({ accepted: true })
    },
  )

  /** Exchange a link token for a portal session cookie. */
  app.post('/portal/auth/verify', { config: portalLimit(20) }, async (req, reply) => {
    const body = verifySchema.parse(req.body)
    const settings = await loadPortalSettings(body.workspaceId)
    if (!settings.enabled) throw errors.unauthorized('This support portal is not available')

    const identity = await consumeMagicLink(body.workspaceId, body.token)
    const sid = await createPortalSession(app.redis, {
      workspaceId: body.workspaceId,
      customerId: identity.customerId,
      contactId: identity.contactId,
      email: identity.email,
    })
    reply.setCookie(PORTAL_COOKIE, sid, cookieOpts())
    await writeAudit({
      workspaceId: body.workspaceId,
      actorId: null,
      action: 'support_portal.signed_in',
      resourceType: 'support_customer',
      resourceId: identity.customerId,
      metadata: { email: maskEmail(identity.email) },
      ip: req.ip,
    })
    return {
      identity: { name: identity.name, email: identity.email },
      settings: publicPortalSettings(settings),
    }
  })

  app.post('/portal/auth/logout', { config: portalLimit(30) }, async (req, reply) => {
    const sid = req.cookies?.[PORTAL_COOKIE]
    if (sid) await destroyPortalSession(app.redis, sid)
    reply.clearCookie(PORTAL_COOKIE, { path: '/' })
    return { ok: true }
  })

  /** Who am I — the portal's session bootstrap. 401 when there is no session. */
  app.get('/portal/session', { preHandler: requirePortal, config: portalLimit(120) }, async (req) => {
    const session = req.portal!
    const settings = await loadPortalSettings(session.workspaceId)
    return {
      identity: { email: session.email, customerId: session.customerId },
      settings: publicPortalSettings(settings),
      showTasks: settings.showTasks,
    }
  })

  // ── the customer's cases ───────────────────────────────────────────────────

  app.get('/portal/cases', { preHandler: requirePortal, config: portalLimit(120) }, async (req) => {
    const session = req.portal!
    const rows = await portalCases(session, 100)
    return { items: rows.map(portalCase) }
  })

  app.post('/portal/cases', { preHandler: requirePortal, config: portalLimit(10) }, async (req, reply) => {
    const session = req.portal!
    const settings = await loadPortalSettings(session.workspaceId)
    if (!settings.allowCaseCreation) {
      throw errors.forbidden('New cases are not accepted through the portal — reply to an existing one instead')
    }
    const body = portalCreateCaseSchema.parse(req.body)

    // the customer's urgency is a starting point the workspace's own triage can
    // override; it never sets severity, and it can never reach P1
    const priority = body.urgency === 'high' ? 'P2' : body.urgency === 'low' ? 'P4' : 'P3'
    const policy = await defaultSlaPolicy(session.workspaceId)
    const dues = slaDueTimes(policy, priority, new Date().toISOString())
    const number = await nextCaseNumber(session.workspaceId)
    const [row] = await db
      .insert(supportCases)
      .values({
        workspaceId: session.workspaceId,
        number,
        title: body.title,
        description: body.description,
        type: 'ticket',
        status: 'new',
        priority,
        severity: 'medium',
        channel: 'portal',
        customerId: session.customerId,
        contactId: session.contactId,
        slaPolicyId: policy?.id ?? null,
        ...dues,
        metadata: { portal: { urgency: body.urgency, submittedBy: session.email } },
      })
      .returning()
    if (!row) throw errors.internal('case insert failed')

    await recordCaseEvent({
      workspaceId: session.workspaceId,
      caseId: row.id,
      type: 'case.created',
      actorName: session.email,
      message: 'Case opened from the customer portal',
      data: { channel: 'portal', urgency: body.urgency },
    })
    await fireSupportWorkflows(app.redis, session.workspaceId, caseEventPayload('case.created', row))
    return reply.status(201).send(portalCase(row))
  })

  app.get('/portal/cases/:id', { preHandler: requirePortal, config: portalLimit(180) }, async (req) => {
    const session = req.portal!
    const { id } = req.params as { id: string }
    const row = await portalLoadCase(session, id)
    const settings = await loadPortalSettings(session.workspaceId)

    // internal notes are excluded in the query, not filtered after the fact
    const messages = await db
      .select()
      .from(supportCaseMessages)
      .where(
        and(
          eq(supportCaseMessages.caseId, row.id),
          eq(supportCaseMessages.workspaceId, session.workspaceId),
          or(eq(supportCaseMessages.direction, 'inbound'), eq(supportCaseMessages.direction, 'outbound'))!,
        ),
      )
      .orderBy(asc(supportCaseMessages.createdAt), asc(supportCaseMessages.id))
      .limit(300)

    const tasks = settings.showTasks
      ? await db
          .select()
          .from(supportCaseTasks)
          .where(and(eq(supportCaseTasks.caseId, row.id), eq(supportCaseTasks.workspaceId, session.workspaceId)))
          .orderBy(asc(supportCaseTasks.createdAt))
          .limit(100)
      : []

    return {
      ...portalCase(row),
      messages: messages.map(portalMessage),
      tasks: tasks.map(portalTask),
    }
  })

  /**
   * A customer reply. Written through the same path a channel-inbound message
   * takes: it lands on the timeline, it moves a case that was waiting on the
   * customer back into the queue, and it fires `message.received` so the
   * workspace's automations see it.
   */
  app.post('/portal/cases/:id/messages', { preHandler: requirePortal, config: portalLimit(30) }, async (req, reply) => {
    const session = req.portal!
    const { id } = req.params as { id: string }
    const row = await portalLoadCase(session, id)
    const body = portalReplySchema.parse(req.body)

    const [message] = await db
      .insert(supportCaseMessages)
      .values({
        workspaceId: session.workspaceId,
        caseId: row.id,
        direction: 'inbound',
        authorType: 'customer',
        authorId: session.contactId ?? session.customerId,
        authorName: session.email,
        body: body.body,
        channel: 'portal',
      })
      .returning()
    if (!message) throw errors.internal('message insert failed')

    // a reply on a case that was parked on the customer puts it back in play; a
    // resolved case the customer answers is not silently reopened here — that is
    // what the explicit confirm-resolution route is for
    const nextStatus = row.status === 'waiting_customer' ? 'investigating' : row.status
    if (nextStatus !== row.status) {
      await db
        .update(supportCases)
        .set({ status: nextStatus })
        .where(and(eq(supportCases.id, row.id), eq(supportCases.workspaceId, session.workspaceId)))
    }

    await recordCaseEvent({
      workspaceId: session.workspaceId,
      caseId: row.id,
      type: 'message.added',
      actorName: session.email,
      message: 'Customer replied from the portal',
      data: { direction: 'inbound', messageId: message.id, channel: 'portal' },
    })
    await fireSupportWorkflows(
      app.redis,
      session.workspaceId,
      caseEventPayload('message.received', { ...row, status: nextStatus }, {
        messageId: message.id,
        channel: 'portal',
      }),
    )
    return reply.status(201).send(portalMessage(message))
  })

  /**
   * Confirm — or reject — a resolution. Confirming closes the case; rejecting
   * reopens it with the customer's comment recorded as an ordinary inbound
   * message, so the agent sees *why* in the conversation rather than in a status.
   */
  app.post(
    '/portal/cases/:id/confirm-resolution',
    { preHandler: requirePortal, config: portalLimit(20) },
    async (req) => {
      const session = req.portal!
      const { id } = req.params as { id: string }
      const row = await portalLoadCase(session, id)
      const body = confirmSchema.parse(req.body)
      if (row.status !== 'resolved') {
        throw errors.badRequest('not_resolved', 'This case has not been marked resolved yet')
      }

      const now = new Date().toISOString()
      const status = body.confirmed ? 'closed' : 'investigating'
      const [updated] = await db
        .update(supportCases)
        .set({
          status,
          ...(body.confirmed ? { closedAt: now } : { resolvedAt: null }),
        })
        .where(and(eq(supportCases.id, row.id), eq(supportCases.workspaceId, session.workspaceId)))
        .returning()

      if (body.comment.trim()) {
        await db.insert(supportCaseMessages).values({
          workspaceId: session.workspaceId,
          caseId: row.id,
          direction: 'inbound',
          authorType: 'customer',
          authorId: session.contactId ?? session.customerId,
          authorName: session.email,
          body: body.comment.trim(),
          channel: 'portal',
        })
      }
      await recordCaseEvent({
        workspaceId: session.workspaceId,
        caseId: row.id,
        type: body.confirmed ? 'case.status_changed' : 'case.reopened',
        actorName: session.email,
        message: body.confirmed
          ? 'Customer confirmed the resolution — case closed'
          : 'Customer reported the issue is not resolved — case reopened',
        data: { from: row.status, to: status, source: 'portal' },
      })
      await notifyTrackers(session.workspaceId, row.id, { type: 'status', status })
      const result = updated ?? row
      await fireSupportWorkflows(
        app.redis,
        session.workspaceId,
        caseEventPayload('case.updated', result, { changes: ['case.status_changed'], source: 'portal' }),
      )
      return portalCase(result)
    },
  )

  /**
   * Customer-safe knowledge search.
   *
   * Only documents an author explicitly marked portal-visible are searchable, and
   * only their text is returned — no path, no source, no metadata, since a repo
   * path alone tells a customer more about the tenant's internals than the article
   * body ever would. Matching is plain full-text: semantic retrieval runs against
   * the whole index by design, and pointing it at a customer would be one bug away
   * from answering out of an internal runbook.
   */
  app.get('/portal/knowledge', { preHandler: requirePortal, config: portalLimit(60) }, async (req) => {
    const session = req.portal!
    const settings = await loadPortalSettings(session.workspaceId)
    if (!settings.knowledgeEnabled) return { items: [], enabled: false }

    const query = z.object({ q: z.string().max(200).default('') }).parse(req.query)
    const conds = [
      eq(assistantContextDocuments.workspaceId, session.workspaceId),
      sql`${assistantContextDocuments.metadata}->>'visibility' = 'portal'`,
    ]
    if (query.q.trim()) {
      const like = `%${query.q.trim()}%`
      conds.push(or(ilike(assistantContextDocuments.title, like), ilike(assistantContextDocuments.content, like))!)
    }
    const rows = await db
      .select({
        id: assistantContextDocuments.id,
        title: assistantContextDocuments.title,
        content: assistantContextDocuments.content,
        chunkIndex: assistantContextDocuments.chunkIndex,
        updatedAt: assistantContextDocuments.updatedAt,
      })
      .from(assistantContextDocuments)
      .where(and(...conds))
      .orderBy(asc(assistantContextDocuments.title), asc(assistantContextDocuments.chunkIndex))
      .limit(30)

    return {
      enabled: true,
      items: rows.map((row) => ({
        id: row.id,
        title: row.title,
        excerpt: row.content.length > 600 ? `${row.content.slice(0, 599)}…` : row.content,
        updatedAt: row.updatedAt,
      })),
    }
  })

  /** Full text of one portal-visible article. */
  app.get('/portal/knowledge/:id', { preHandler: requirePortal, config: portalLimit(60) }, async (req) => {
    const session = req.portal!
    const settings = await loadPortalSettings(session.workspaceId)
    if (!settings.knowledgeEnabled) throw errors.notFound('article')
    const { id } = req.params as { id: string }

    const [chunk] = await db
      .select({ path: assistantContextDocuments.path, title: assistantContextDocuments.title })
      .from(assistantContextDocuments)
      .where(
        and(
          eq(assistantContextDocuments.id, id),
          eq(assistantContextDocuments.workspaceId, session.workspaceId),
          sql`${assistantContextDocuments.metadata}->>'visibility' = 'portal'`,
        ),
      )
      .limit(1)
    if (!chunk?.path) throw errors.notFound('article')

    const chunks = await db
      .select({ content: assistantContextDocuments.content, updatedAt: assistantContextDocuments.updatedAt })
      .from(assistantContextDocuments)
      .where(
        and(
          eq(assistantContextDocuments.workspaceId, session.workspaceId),
          eq(assistantContextDocuments.path, chunk.path),
          sql`${assistantContextDocuments.metadata}->>'visibility' = 'portal'`,
        ),
      )
      .orderBy(asc(assistantContextDocuments.chunkIndex))
      .limit(50)

    return {
      title: chunk.title,
      content: chunks.map((row) => row.content).join('\n\n'),
      updatedAt: chunks.map((row) => row.updatedAt).sort().at(-1) ?? null,
    }
  })

  // ── staff view of portal activity ──────────────────────────────────────────

  /** Cases that arrived through the portal — the settings page's activity strip. */
  app.get('/support/portal/cases', { preHandler: staffRead }, async (req) => {
    const rows = await db
      .select({
        id: supportCases.id,
        number: supportCases.number,
        title: supportCases.title,
        status: supportCases.status,
        createdAt: supportCases.createdAt,
      })
      .from(supportCases)
      .where(and(eq(supportCases.workspaceId, req.workspaceId!), eq(supportCases.channel, 'portal')))
      .orderBy(desc(supportCases.createdAt))
      .limit(50)
    return { items: rows.map((row) => ({ ...row, key: `SUP-${row.number}` })) }
  })
}
