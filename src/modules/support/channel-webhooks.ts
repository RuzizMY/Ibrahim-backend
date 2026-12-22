import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { supportChannels } from '../../db/schema/support.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { loadSourceSecrets } from '../data-sources/service.js'
import { ingestChannelEvent, parseChannelEvent, type ChannelRow } from './channels.js'
import type { ChannelKind } from './schemas.js'
import { loadSupportSettings } from './settings.js'
import { SIGNATURE_MAX_AGE_SECONDS, verifyChannelWebhook } from './webhook-verify.js'

/**
 * PLAN_10 Phase 3 — the inbound door for every provider: one URL per channel,
 * authenticated by the unguessable path token (same model as pipelines' git
 * webhooks and workflow webhook triggers). Non-actionable deliveries answer
 * 202 `{ ignored }` so providers stop retrying; duplicates are absorbed by the
 * ingest engine (redis + unique index), so replays never duplicate messages
 * or cases.
 *
 * PLAN_10 Phase 8 layers authenticity on top of reachability. This file is a
 * *registered plugin* rather than a plain function call so its buffer
 * content-type parser stays inside its own encapsulation context — HMAC needs
 * the exact bytes the provider sent, and every other support route still wants
 * parsed JSON.
 */

const log = pino({ name: 'support-webhooks', level: config.LOG_LEVEL })

const rateLimit = {
  max: 240,
  timeWindow: '1 minute',
  keyGenerator: (req: { params?: unknown }) => `supw:${(req.params as { token?: string })?.token ?? 'none'}`,
}

async function channelByToken(token: string): Promise<ChannelRow> {
  const [row] = await db.select().from(supportChannels).where(eq(supportChannels.webhookToken, token)).limit(1)
  if (!row) throw errors.notFound('webhook')
  return row
}

export async function supportChannelWebhookRoutes(app: FastifyInstance): Promise<void> {
  // Phase 8: the signature is over the raw bytes, so this scope parses to a Buffer
  // and JSON.parse happens only after verification. Encapsulated — see the header.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, payload, done) => done(null, payload))
  // Meta and Slack both post form-encoded variants on some event types; taking the
  // bytes verbatim keeps one verification path instead of two
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'buffer' },
    (_req, payload, done) => done(null, payload),
  )

  /** Meta (WhatsApp) subscription handshake — echo hub.challenge on a token match. */
  app.get('/hooks/support/:token', { config: { rateLimit } }, async (req, reply) => {
    const { token } = req.params as { token: string }
    const channel = await channelByToken(token)
    const q = req.query as Record<string, string | undefined>
    const expected = (channel.config as Record<string, string>).verifyToken || channel.webhookToken
    if (q['hub.mode'] === 'subscribe' && q['hub.verify_token'] === expected) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '')
    }
    throw errors.unauthorized('Webhook verification failed')
  })

  app.post('/hooks/support/:token', { config: { rateLimit } }, async (req, reply) => {
    const { token } = req.params as { token: string }
    const channel = await channelByToken(token)

    const raw = req.body as Buffer
    if (!Buffer.isBuffer(raw)) throw errors.badRequest('invalid_payload', 'Webhook body could not be read')

    // Phase 8 — authenticity before anything is parsed, let alone stored.
    const secrets = channel.sourceId ? await loadSourceSecrets(channel.sourceId).catch(() => ({})) : {}
    const outcome = verifyChannelWebhook({
      kind: channel.kind as ChannelKind,
      req,
      raw,
      secrets: secrets as Record<string, string>,
      webhookToken: channel.webhookToken,
    })

    if (outcome.status === 'failed') {
      // an audit row, not a log line: a failing signature is either a
      // misconfiguration someone has to find, or someone probing the door
      await writeAudit({
        workspaceId: channel.workspaceId,
        actorId: null,
        action: 'support_channel.webhook_rejected',
        resourceType: 'support_channel',
        resourceId: channel.id,
        metadata: { kind: channel.kind, reason: outcome.reason },
        ip: req.ip,
      })
      throw errors.unauthorized('Webhook signature verification failed')
    }

    if (outcome.status === 'unverifiable') {
      const settings = await loadSupportSettings(channel.workspaceId)
      if (settings.requireWebhookSignature) {
        await writeAudit({
          workspaceId: channel.workspaceId,
          actorId: null,
          action: 'support_channel.webhook_rejected',
          resourceType: 'support_channel',
          resourceId: channel.id,
          metadata: { kind: channel.kind, reason: outcome.reason, enforced: true },
          ip: req.ip,
        })
        throw errors.unauthorized('This workspace requires signed webhooks and this channel has no signing secret')
      }
      // allowed, but never silently: the channel list renders this as a warning
      log.warn({ channelId: channel.id, kind: channel.kind, reason: outcome.reason }, 'unverified support webhook')
    }

    let body: Record<string, unknown>
    try {
      body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>
    } catch {
      throw errors.badRequest('invalid_payload', 'Webhook body is not valid JSON')
    }

    // slack URL-verification handshake happens before anything else
    if (channel.kind === 'slack' && body.type === 'url_verification' && typeof body.challenge === 'string') {
      return reply.send({ challenge: body.challenge })
    }
    if (!channel.enabled) return reply.status(202).send({ ignored: true, reason: 'channel disabled' })

    /**
     * Phase 8 replay guard. `ingestChannelEvent` already dedups on the provider's
     * message id, which is the strong key — but not every provider sends one, and
     * a signature-less scheme like Telegram's authenticates the caller rather than
     * the bytes. Hashing the exact body closes that gap for the length of the
     * replay window, before any work is done.
     */
    const bodyHash = createHash('sha256').update(raw).digest('hex')
    const fresh = await app.redis.set(
      `suphook:body:${channel.id}:${bodyHash}`,
      '1',
      'EX',
      SIGNATURE_MAX_AGE_SECONDS,
      'NX',
    )
    if (!fresh) return reply.status(202).send({ ignored: true, reason: 'replayed delivery' })

    const event = parseChannelEvent(channel.kind as ChannelKind, body)
    if (!event) return reply.status(202).send({ ignored: true, reason: 'event kind not ingest-worthy' })

    const result = await ingestChannelEvent(app.redis, channel, event)
    if (result.ignored) return reply.status(202).send({ ignored: true, reason: result.ignored })
    return reply.status(202).send({ caseId: result.caseId, caseKey: result.caseKey, created: result.createdCase })
  })
}
