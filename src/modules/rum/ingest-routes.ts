import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { errors } from '../../lib/errors.js'
import { rumStoreAvailable } from '../../telemetry-store/index.js'
import { checkBackpressure } from '../telemetry/queue.js'
import { admitRum, countRum, firstSeen, forgetSeen } from './guards.js'
import { originAllowed, originHost, resolveRumKey } from './keys.js'
import { normalizeBatch } from './normalize.js'
import { enqueueRum } from './queue.js'
import { rumReplayIngestRoutes } from './replay-ingest-routes.js'
import { RUM_BODY_MAX_BYTES, rumBatchSchema } from './schemas.js'
import { countryFromHeaders, isBot, parseUa, truncateIp } from './ua.js'

/**
 * docs/ANALYTICS.md §7.5 — `POST /rum/v1/events`, called from visitors' browsers on the
 * customer's origins. Registered on the ingest process and, while INGEST_INLINE is on, on
 * the API process (beside the telemetry ingest).
 *
 * The key rides in the QUERY STRING (`?key=rum_…`): `navigator.sendBeacon` cannot set a
 * header, and a custom header would force a CORS preflight on every batch. It is a public
 * value, so a URL is no worse a home for it than the page source it came from.
 *
 * CORS is open on these paths and nowhere else, with no credentials: the request carries
 * no cookie, and what lets it in is the key + the `Origin` allow-list, checked here.
 */

const PATH = '/rum/v1/events'

function setCors(req: FastifyRequest, reply: FastifyReply): void {
  // the API process's @fastify/cors may already have answered for this path
  if (reply.getHeader('access-control-allow-origin')) return
  const origin = req.headers.origin
  reply.header('access-control-allow-origin', origin && origin !== 'null' ? origin : '*')
  reply.header('vary', 'Origin')
}

export async function rumIngestRoutes(app: FastifyInstance): Promise<void> {
  // `sendBeacon(url, string)` posts text/plain — the one content type that needs no
  // preflight. Plugin-scoped, so the rest of the API's body parsing is untouched.
  app.addContentTypeParser('text/plain', { parseAs: 'string', bodyLimit: RUM_BODY_MAX_BYTES }, (_req, body, done) => {
    try {
      done(null, JSON.parse(body as string))
    } catch {
      done(errors.badRequest('invalid_json', 'Body is not JSON'), undefined)
    }
  })

  app.addHook('onRequest', async (req, reply) => setCors(req, reply))

  app.options(PATH, async (_req, reply) =>
    reply
      .header('access-control-allow-methods', 'GET, POST, OPTIONS')
      .header('access-control-allow-headers', 'content-type')
      .header('access-control-max-age', '86400')
      .status(204)
      .send(),
  )

  // R4 — config + replay segments; own plugin, so its body parser (bytes) stays its own.
  // Registered after the CORS hook above, which it inherits.
  await app.register(rumReplayIngestRoutes)

  app.post(PATH, { bodyLimit: RUM_BODY_MAX_BYTES }, async (req, reply) => {
    const q = req.query as { key?: string }
    const key = q.key ?? (req.headers['x-rum-key'] as string | undefined)
    if (!key) throw errors.unauthorized('RUM key required')

    // 1. key → app + workspace; Origin against the allow-list (missing Origin = refuse)
    const tenant = await resolveRumKey(key)
    if (!tenant) throw errors.unauthorized('Unknown or revoked RUM key')
    const origin = req.headers.origin
    if (!originAllowed(origin, tenant.origins)) {
      return reply.status(403).send({
        error: { code: 'rum_origin_refused', message: 'This page origin is not on the RUM key’s allow-list' },
      })
    }

    if (!rumStoreAvailable()) {
      return reply.status(503).send({
        error: { code: 'rum_store_unavailable', message: 'Real-user monitoring needs the platform Elasticsearch' },
      })
    }
    const pressure = await checkBackpressure()
    if (pressure.shed) {
      return reply
        .status(429)
        .header('retry-after', String(pressure.retryAfterSeconds))
        .send({ error: { code: 'ingest_overloaded', message: 'Ingest queue is saturated — retry shortly' } })
    }

    // 2. parse; events are validated one by one inside normalize
    const batch = rumBatchSchema.parse(req.body)

    // 4 (early). bots are counted and never stored — and never told
    const ua = (req.headers['user-agent'] as string | undefined) ?? ''
    if (isBot(ua, { webdriver: batch.context?.webdriver })) {
      await countRum(tenant.appId, { bots: batch.events.length })
      return reply.status(202).send({ accepted: 0, dropped: 0 })
    }

    // 3–4. scrub; UA → device/browser/os; country from the CDN; the IP goes no further
    const receivedAt = Date.now()
    const { docs, invalid } = normalizeBatch(batch, {
      workspaceId: tenant.workspaceId,
      appId: tenant.appId,
      originHost: originHost(origin),
      ua: parseUa(ua),
      country: countryFromHeaders(req.headers),
      queryAllowList: tenant.queryAllowList,
      receivedAt,
    })

    // 5. dedup on the client event id
    const seen = await firstSeen(
      tenant.appId,
      docs.map((d) => d.event.id),
    )
    const fresh = docs.filter((_, i) => seen[i])
    const duplicates = docs.length - fresh.length

    // 6. per-application quota + rate + per-IP bucket
    if (fresh.length) {
      const decision = await admitRum({
        appId: tenant.appId,
        events: fresh.length,
        truncatedIp: truncateIp(req.ip),
        eventsPerDay: tenant.eventsPerDay,
        eventsPerSecond: tenant.eventsPerSecond,
        now: receivedAt,
      })
      if (!decision.allowed) {
        await forgetSeen(
          tenant.appId,
          fresh.map((d) => d.event.id),
        )
        return reply
          .status(429)
          .header('retry-after', String(decision.retryAfterSeconds))
          .send({ error: { code: decision.code, message: decision.message } })
      }
      // 7. durable in the queue → answered; the worker writes ibrahim-rum
      await enqueueRum(tenant.workspaceId, fresh)
    }
    await countRum(tenant.appId, { invalid, duplicates }, receivedAt)
    return reply.status(202).send({ accepted: fresh.length, dropped: invalid, duplicates })
  })
}
