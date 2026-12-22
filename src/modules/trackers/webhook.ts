import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { getQueue } from '../../queue/index.js'
import { applySecretWrites, loadSourceSecrets } from '../data-sources/service.js'
import { loadSupportSettings } from '../support/settings.js'
import { SIGNATURE_MAX_AGE_SECONDS } from '../support/webhook-verify.js'
import { INBOUND_PRIORITY, JOB_OPTS } from './outbound.js'
import { isTrackerType, type TrackerConn, type TrackerEvent } from './provider.js'
import { providerFor } from './registry.js'

/**
 * TRACKER_SYNC.md §8.3 — the inbound door, one URL per connector:
 * `/hooks/trackers/:connectorId/:token`.
 *
 * A registered plugin with its own buffer parser, like `/hooks/support`: a
 * signature is over the exact bytes the tracker sent. The order is the point —
 * token, handshake, signature, replay, parse, enqueue, fast 2xx — and nothing is
 * written here. The body is only a hint: the worker re-reads the record through
 * the tracker's API before it changes anything.
 */

const log = pino({ name: 'tracker-webhooks', level: config.LOG_LEVEL })

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HANDSHAKE_SHOW_S = 15 * 60

const rateLimit = {
  max: 600,
  timeWindow: '1 minute',
  keyGenerator: (req: { params?: unknown }) => `trkw:${(req.params as { connectorId?: string })?.connectorId ?? 'none'}`,
}

const safeEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

export const webhookUrl = (connectorId: string, token: string) =>
  `${config.PUBLIC_URL.replace(/\/$/, '')}/api/v1/hooks/trackers/${connectorId}/${token}`

/** The path token, minted the first time anybody asks for the URL. */
export async function ensureWebhookToken(workspaceId: string, connectorId: string, secrets: Record<string, string>): Promise<string> {
  if (secrets.webhookToken) return secrets.webhookToken
  const token = randomBytes(24).toString('base64url')
  await applySecretWrites(workspaceId, connectorId, { webhookToken: token })
  return token
}

const handshakeKey = (connectorId: string) => `tracker:handshake:${connectorId}`
/** Notion's verification token, readable for a few minutes so an admin can paste it back into Notion */
export const pendingHandshake = (redis: Redis, connectorId: string) => redis.get(handshakeKey(connectorId))

export async function trackerWebhookRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, payload, done) => done(null, payload))

  app.post('/hooks/trackers/:connectorId/:token', { config: { rateLimit } }, async (req, reply) => {
    const { connectorId, token } = req.params as { connectorId: string; token: string }
    // an unknown connector and a wrong token are the same answer — the door does not say which
    const row = UUID.test(connectorId) ? (await db.select().from(dataSources).where(eq(dataSources.id, connectorId)).limit(1))[0] : undefined
    const secrets = row && isTrackerType(row.type) ? await loadSourceSecrets(row.id).catch(() => ({}) as Record<string, string>) : null
    if (!row || !secrets || !isTrackerType(row.type) || !secrets.webhookToken || !safeEqual(secrets.webhookToken, token)) {
      throw errors.notFound('webhook')
    }
    const raw = req.body as Buffer
    if (!Buffer.isBuffer(raw)) throw errors.badRequest('invalid_payload', 'Webhook body could not be read')

    const provider = providerFor(row.type)
    const conn: TrackerConn = { workspaceId: row.workspaceId, connectorId: row.id, config: row.config as Record<string, string>, secrets }
    const reject = async (reason: string, enforced = false) => {
      // an audit row, not a log line: a failing signature is a misconfiguration
      // somebody has to find, or somebody probing the door
      await writeAudit({
        workspaceId: row.workspaceId,
        actorId: null,
        action: 'tracker.webhook_rejected',
        resourceType: 'data_source',
        resourceId: row.id,
        metadata: { provider: row.type, reason, ...(enforced ? { enforced: true } : {}) },
        ip: req.ip,
      })
    }

    const hs = provider.webhook.handshake?.(conn, raw)
    if (hs) {
      await applySecretWrites(row.workspaceId, row.id, hs.secrets)
      if (hs.show) await app.redis.set(handshakeKey(row.id), hs.show, 'EX', HANDSHAKE_SHOW_S)
      await writeAudit({
        workspaceId: row.workspaceId,
        actorId: null,
        action: 'tracker.webhook_handshake',
        resourceType: 'data_source',
        resourceId: row.id,
        metadata: { provider: row.type },
        ip: req.ip,
      })
      return reply.send({ ok: true })
    }

    const outcome = provider.webhook.verify(conn, req.headers, raw)
    if (outcome.status === 'failed') {
      await reject(outcome.reason)
      throw errors.unauthorized('Webhook signature verification failed')
    }
    if (outcome.status === 'unverifiable') {
      if ((await loadSupportSettings(row.workspaceId)).requireWebhookSignature) {
        await reject(outcome.reason, true)
        throw errors.unauthorized('This workspace requires signed webhooks and this connector has no webhook secret')
      }
      log.warn({ connectorId: row.id, provider: row.type }, 'unverified tracker webhook')
    }

    const fresh = await app.redis.set(
      `trkhook:body:${row.id}:${createHash('sha256').update(raw).digest('hex')}`,
      '1',
      'EX',
      SIGNATURE_MAX_AGE_SECONDS,
      'NX',
    )
    if (!fresh) return reply.status(202).send({ ignored: true, reason: 'replayed delivery' })

    let events: TrackerEvent[]
    try {
      events = provider.webhook.parse(conn, req.headers, raw)
    } catch {
      throw errors.badRequest('invalid_payload', 'Webhook body is not valid JSON')
    }
    if (events.length === 0) return reply.status(202).send({ ignored: true, reason: 'event kind not sync-worthy' })

    await getQueue('tracker-sync').add(
      'inbound',
      { meta: { workspaceId: row.workspaceId, enqueuedAt: new Date().toISOString() }, kind: 'inbound', connectorId: row.id, events },
      { ...JOB_OPTS, priority: INBOUND_PRIORITY },
    )
    return reply.status(202).send({ accepted: events.length })
  })
}
