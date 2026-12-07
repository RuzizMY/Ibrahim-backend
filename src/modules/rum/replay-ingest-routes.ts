import type { FastifyInstance, FastifyRequest } from 'fastify'
import { config } from '../../config.js'
import { AppError, errors } from '../../lib/errors.js'
import { putObject, s3Configured } from '../../lib/storage.js'
import { rumStoreAvailable } from '../../telemetry-store/index.js'
import { originAllowed, resolveRumKey, type RumTenant } from './keys.js'
import { rumDocId } from './normalize.js'
import { enqueueRum } from './queue.js'
import { admitReplay } from './replay-guard.js'
import { REPLAY_MAX_SEQ, REPLAY_SESSION_ID, replayObjectKey, segmentBodyOk, type ReplayEncoding } from './replay-store.js'
import type { RumDocument } from './schemas.js'
import { isBot, parseUa } from './ua.js'

/**
 * docs/ANALYTICS.md R4 §7.5 — the two browser-facing replay routes, beside `/rum/v1/events`
 * (same key, same Origin allow-list, same open CORS without credentials):
 *
 *   GET  /rum/v1/config?key=…   — is replay on for this app, and at what rates. The SDK asks
 *        once per session. The decision is the SERVER's: a snippet cannot turn recording on.
 *   POST /rum/v1/replay?key=…&session=…&seq=…&enc=gzip|none[&final=1&stop=…]
 *        — one recording segment, stored as-is in object storage.
 *
 * The segment's parameters ride the query string and its body is `text/plain` for the same
 * reason the events do: `sendBeacon` cannot set headers, and any other content type forces
 * a preflight the last segment of a closing page does not get. The body is BYTES (gzip), so
 * this plugin swaps the parent's JSON text parser for a buffer one.
 *
 * Ordering, so nothing is read or stored "just in case":
 *   key → Origin → app has replay on (else 404) → session/seq/encoding shape → a
 *   Content-Length within the segment limit → the quota (sessions/day, bytes/day, session
 *   size) — all BEFORE the body is read; then the body's shape; then the object; then the
 *   `replay_segment` event.
 */

const CONFIG_PATH = '/rum/v1/config'
const REPLAY_PATH = '/rum/v1/replay'
const STOP_REASONS = new Set(['duration', 'size', 'quota', 'hidden'])

interface ReplayCtx {
  tenant: RumTenant
  sessionId: string
  seq: number
  enc: ReplayEncoding
  final: boolean
  stopped: string | null
  day: string
}

declare module 'fastify' {
  interface FastifyRequest {
    /** null = a bot: the body is drained and nothing is stored */
    rumReplay?: ReplayCtx | null
  }
}

const refuse = (status: number, code: string, message: string) => new AppError(code, message, status)

async function tenantFor(req: FastifyRequest): Promise<RumTenant> {
  const key = (req.query as { key?: string }).key
  if (!key) throw errors.unauthorized('RUM key required')
  const tenant = await resolveRumKey(key)
  if (!tenant) throw errors.unauthorized('Unknown or revoked RUM key')
  if (!originAllowed(req.headers.origin, tenant.origins)) {
    throw refuse(403, 'rum_origin_refused', 'This page origin is not on the RUM key’s allow-list')
  }
  return tenant
}

export async function rumReplayIngestRoutes(app: FastifyInstance): Promise<void> {
  // bytes, not JSON — scoped to this plugin only
  app.removeContentTypeParser('text/plain')
  app.addContentTypeParser('text/plain', { parseAs: 'buffer', bodyLimit: config.RUM_REPLAY_SEGMENT_MAX_BYTES }, (_req, body, done) =>
    done(null, body),
  )

  app.get(CONFIG_PATH, async (req, reply) => {
    const tenant = await tenantFor(req)
    const r = tenant.replay
    // a minute of caching keeps this one request per session cheap; turning replay OFF
    // still reaches every new session within a minute (+ the 30 s key cache)
    reply.header('cache-control', 'public, max-age=60')
    if (!r.enabled || !s3Configured()) return { replay: { enabled: false } }
    return {
      replay: {
        enabled: true,
        sampleRate: r.sampleRate,
        onErrorSampleRate: r.onErrorSampleRate,
        allowUnmask: r.allowUnmask,
        maxDurationMs: config.RUM_REPLAY_SESSION_MAX_MS,
        maxBytes: config.RUM_REPLAY_SESSION_MAX_BYTES,
      },
    }
  })

  app.post(
    REPLAY_PATH,
    {
      bodyLimit: config.RUM_REPLAY_SEGMENT_MAX_BYTES,
      // everything that can refuse does so before a byte of the body is read
      preParsing: async (req, reply, payload) => {
        req.rumReplay = undefined
        const tenant = await tenantFor(req)
        // §7.6: off means nothing is stored — not even "just in case"
        if (!tenant.replay.enabled) throw refuse(404, 'replay_disabled', 'Session replay is not enabled for this application')
        if (!s3Configured() || !rumStoreAvailable()) {
          throw refuse(503, 'replay_storage_unavailable', 'Session replay needs object storage and the platform Elasticsearch')
        }
        const q = req.query as Record<string, string | undefined>
        const sessionId = q.session ?? ''
        const seq = Number(q.seq)
        const enc = q.enc === 'none' ? 'none' : q.enc === 'gzip' ? 'gzip' : null
        if (!REPLAY_SESSION_ID.test(sessionId) || !Number.isInteger(seq) || seq < 0 || seq > REPLAY_MAX_SEQ || !enc) {
          throw errors.badRequest('invalid_replay_segment', 'session, seq (0–9999) and enc (gzip|none) are required')
        }
        const length = Number(req.headers['content-length'])
        if (!Number.isFinite(length) || length <= 0) throw refuse(411, 'length_required', 'Content-Length is required')
        if (length > config.RUM_REPLAY_SEGMENT_MAX_BYTES) {
          throw refuse(413, 'replay_segment_too_large', `A segment is at most ${config.RUM_REPLAY_SEGMENT_MAX_BYTES} bytes`)
        }
        // bots are never recorded (§5.2) — and never told
        if (isBot((req.headers['user-agent'] as string | undefined) ?? '')) {
          req.rumReplay = null
          return payload
        }
        const decision = await admitReplay({
          appId: tenant.appId,
          sessionId,
          bytes: length,
          sessionsPerDay: tenant.replay.sessionsPerDay,
          bytesPerDay: tenant.replay.bytesPerDay,
        })
        if (!decision.allowed) {
          reply.header('retry-after', String(decision.retryAfterSeconds))
          throw refuse(429, decision.code, decision.message)
        }
        const stop = q.stop && STOP_REASONS.has(q.stop) ? q.stop : null
        req.rumReplay = { tenant, sessionId, seq, enc, final: q.final === '1', stopped: stop, day: decision.day }
        return payload
      },
    },
    async (req, reply) => {
      if (req.rumReplay === null) return reply.status(202).send({ stored: false })
      const ctx = req.rumReplay
      if (!ctx) throw errors.internal()
      const body = req.body as Buffer
      if (!Buffer.isBuffer(body) || !segmentBodyOk(body, ctx.enc)) {
        throw errors.badRequest('invalid_replay_body', ctx.enc === 'gzip' ? 'Body is not gzip' : 'Body is not a JSON array')
      }
      const { tenant } = ctx
      const key = replayObjectKey({ workspaceId: tenant.workspaceId, appId: tenant.appId, day: ctx.day, sessionId: ctx.sessionId, seq: ctx.seq, enc: ctx.enc })
      await putObject(key, body, ctx.enc === 'gzip' ? 'application/gzip' : 'application/json')

      const now = new Date().toISOString()
      const ua = parseUa((req.headers['user-agent'] as string | undefined) ?? '')
      const doc: RumDocument = {
        _id: rumDocId(tenant.appId, `replay:${ctx.sessionId}:${ctx.seq}`),
        '@timestamp': now,
        received_at: now,
        ts_client: null,
        workspaceId: tenant.workspaceId,
        app: { id: tenant.appId },
        event: { id: `replay-${ctx.sessionId}-${ctx.seq}`, type: 'replay_segment' },
        session: { id: ctx.sessionId, replay: true },
        replay: {
          seq: ctx.seq,
          bytes: body.length,
          enc: ctx.enc,
          day: ctx.day,
          ...(ctx.final ? { final: true as const } : {}),
          ...(ctx.stopped ? { stopped: ctx.stopped } : {}),
        },
        device: { type: ua.device },
        browser: { name: ua.browser, ...(ua.browserVersion ? { version: ua.browserVersion } : {}) },
        os: { name: ua.os },
      }
      await enqueueRum(tenant.workspaceId, [doc])
      return reply.status(201).send({ stored: true, seq: ctx.seq })
    },
  )
}
