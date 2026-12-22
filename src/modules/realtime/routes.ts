import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { getMemberRole } from '../../plugins/auth.js'
import { writeSseHead } from '../../lib/sse.js'
import { isIdAfter, type RealtimeMessage, type SubscribeContext } from '../../realtime/hub.js'
import type { ModuleKey } from '../../lib/modules.js'
import { hasModule, loadRequestAccess, moduleRestricted } from '../teams/gate.js'
import { moduleLevelOf } from '../teams/access.js'

/**
 * docs/TEAMS.md §6.2 — which module a channel streams. A ticket is refused for a
 * module the caller may not view, so a restricted module cannot be watched live
 * through the back door of the hub.
 */
const CHANNEL_MODULE: Record<string, ModuleKey> = {
  'node-logs': 'fleet',
  'node-commands': 'fleet',
  k8s: 'kubernetes',
  'workflow-run': 'workflows',
  'pipeline-run': 'apps',
  app: 'apps',
  deployment: 'apps',
  'loadtest-run': 'testing',
  alerts: 'alerts',
  'telemetry-logs': 'observe',
  page: 'pages',
  'page-tree': 'pages',
  remediation: 'remediation',
}

async function assertChannelModule(req: FastifyRequest, channel: string): Promise<void> {
  const module = CHANNEL_MODULE[channel.split(':')[0] ?? '']
  if (!module) return
  const access = await loadRequestAccess(req)
  if (access && !hasModule(req, module, 'view')) throw moduleRestricted(module, 'view', moduleLevelOf(access, module))
}

/**
 * Realtime hub routes (§20, plan 05): SSE stream endpoint, ticket issuance,
 * and the /alerts/stream + /notifications/stream aliases.
 */

const ticketBodySchema = z.object({
  channels: z.array(z.string().min(1).max(200)).min(1).max(20),
})

// EventSource cannot set headers, so ticket/resume/workspace also come via query.
const streamQuerySchema = z.object({
  token: z.string().optional(),
  lastEventId: z.string().optional(),
  workspaceId: z.string().optional(),
})

function sseWrite(reply: FastifyReply, msg: RealtimeMessage): void {
  reply.raw.write(`id: ${msg.id}\nevent: ${msg.type}\ndata: ${msg.data}\n\n`)
}

// exported: feature routes reuse the SSE plumbing (e.g. workflow run logs, plan 06)
export async function openStream(
  app: FastifyInstance,
  req: FastifyRequest,
  reply: FastifyReply,
  channel: string,
): Promise<void> {
  const query = streamQuerySchema.parse(req.query)

  // Auth: session cookie / bearer token, or short-lived ?token= ticket.
  // Ticket channel scope was authorized at issuance and TTL is short, so no re-check.
  let ctx: SubscribeContext
  if (query.token) {
    const ticket = app.realtime.verifyTicket(query.token)
    if (!ticket) throw errors.unauthorized('Invalid or expired ticket')
    if (!ticket.channels.includes(channel)) throw errors.forbidden('Ticket is not valid for this channel')
    ctx = { userId: ticket.userId }
  } else if (req.auth) {
    ctx = { userId: req.auth.userId }
    await assertChannelModule(req, channel)
    if (!(await app.realtime.authorize(channel, ctx))) {
      throw errors.forbidden('Not authorized for this channel')
    }
  } else {
    throw errors.unauthorized()
  }

  const lastEventId = (req.headers['last-event-id'] as string | undefined) ?? query.lastEventId

  // Subscribe BEFORE sending headers: once the client sees 200 the channel must
  // already be live (Redis SUBSCRIBE confirmed), and nothing published during
  // replay is lost. Live messages buffer until the replay flush, deduped by id.
  let buffering = true
  const backlog: RealtimeMessage[] = []
  const sink = (msg: RealtimeMessage): void => {
    if (buffering) backlog.push(msg)
    else sseWrite(reply, msg)
  }
  const unsubscribe = await app.realtime.subscribe(channel, sink)

  reply.hijack()
  writeSseHead(reply)
  reply.raw.write('retry: 3000\n\n')

  let lastSent = lastEventId ?? null
  if (lastEventId) {
    try {
      for (const msg of await app.realtime.replay(channel, lastEventId)) {
        sseWrite(reply, msg)
        lastSent = msg.id
      }
    } catch {
      // malformed Last-Event-ID → skip replay, go straight to live
    }
  }
  for (const msg of backlog) {
    if (lastSent === null || isIdAfter(msg.id, lastSent)) {
      sseWrite(reply, msg)
      lastSent = msg.id
    }
  }
  backlog.length = 0
  buffering = false

  const heartbeat = setInterval(() => reply.raw.write(': hb\n\n'), config.REALTIME_HEARTBEAT_MS)
  const cleanup = (): void => {
    clearInterval(heartbeat)
    void unsubscribe()
  }
  req.raw.on('close', cleanup)
  if (req.raw.destroyed) cleanup() // client vanished while we were subscribing
}

export async function realtimeRoutes(app: FastifyInstance): Promise<void> {
  // Built-in authorizers (§20). Later plans register their own prefixes
  // (workflow-run, pipeline-run, deployment, node-terminal).
  app.realtime.registerAuthorizer('alerts', async (channel, ctx) => {
    const workspaceId = channel.slice('alerts:'.length)
    return workspaceId.length > 0 && (await getMemberRole(workspaceId, ctx.userId)) !== null
  })
  app.realtime.registerAuthorizer('notifications', (channel, ctx) => channel === `notifications:${ctx.userId}`)

  app.post('/realtime/ticket', { preHandler: [app.requireAuth] }, async (req, reply) => {
    const { channels } = ticketBodySchema.parse(req.body)
    const ctx: SubscribeContext = { userId: req.auth!.userId }
    for (const channel of channels) {
      await assertChannelModule(req, channel)
      if (!(await app.realtime.authorize(channel, ctx))) {
        throw errors.forbidden(`Not authorized for channel ${channel}`)
      }
    }
    return reply.code(201).send(app.realtime.createTicket(ctx.userId, channels))
  })

  app.get('/stream/:channel', async (req, reply) => {
    const { channel } = z.object({ channel: z.string().min(1).max(200) }).parse(req.params)
    await openStream(app, req, reply, channel)
  })

  // §20 aliases onto hub channels
  app.get('/alerts/stream', async (req, reply) => {
    const query = streamQuerySchema.parse(req.query)
    const workspaceId = req.workspaceId ?? query.workspaceId
    if (!workspaceId) {
      throw errors.badRequest('workspace_required', 'Provide X-Workspace-Id header or ?workspaceId=')
    }
    await openStream(app, req, reply, `alerts:${workspaceId}`)
  })

  app.get('/notifications/stream', async (req, reply) => {
    const query = streamQuerySchema.parse(req.query)
    const userId = req.auth?.userId ?? (query.token ? app.realtime.verifyTicket(query.token)?.userId : undefined)
    if (!userId) throw errors.unauthorized()
    await openStream(app, req, reply, `notifications:${userId}`)
  })
}
