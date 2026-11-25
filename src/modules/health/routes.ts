import type { FastifyInstance } from 'fastify'
import { timingSafeEqual } from 'node:crypto'
import { collectDefaultMetrics, register } from 'prom-client'
import { config, isProd } from '../../config.js'
import { pingDb } from '../../db/index.js'
import { pingEventStore } from '../../events/index.js'
import { pingClickHouse } from '../../lib/clickhouse.js'
import { isShuttingDown } from '../../lib/shutdown.js'
import { pingQueueRedis } from '../../queue/index.js'
import { registerQueueDepthMetrics } from '../../queue/metrics.js'
import { queueRedisIsSeparate } from '../../redis.js'

collectDefaultMetrics({ register })
// the API holds a BullMQ connection and serves /metrics, so it reports queue depth for
// the fleet (counts live in Redis — any one process sees every worker's backlog)
registerQueueDepthMetrics()

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const isLoopback = (ip: string | undefined): boolean => Boolean(ip && LOOPBACK.has(ip))

/** Constant-time bearer comparison — a length-independent `===` leaks the token by timing. */
function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith('Bearer ')) return false
  const got = Buffer.from(header.slice('Bearer '.length))
  const want = Buffer.from(expected)
  return got.length === want.length && timingSafeEqual(got, want)
}

/** §21: /healthz (liveness), /readyz (DB+Redis+queue), /metrics (Prometheus). */
export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/healthz', async () => ({ ok: true }))

  app.get('/readyz', async (req, reply) => {
    // SIGTERM received: fail readiness first so the load balancer drains us
    if (isShuttingDown()) return reply.status(503).send({ ready: false, shuttingDown: true })
    const [dbOk, redisOk, esOk, chOk, separateQueueOk] = await Promise.all([
      pingDb(),
      app.redis
        .ping()
        .then(() => true)
        .catch(() => false),
      pingEventStore(),
      pingClickHouse(),
      // QUEUE_REDIS_URL set apart: the queue is its own dependency and must answer too
      queueRedisIsSeparate() ? pingQueueRedis() : Promise.resolve(null),
    ])
    const queueOk = separateQueueOk ?? redisOk
    // ES is degraded-mode tolerable (events drop, NFR 7.3) — report but don't fail readiness on it.
    // ClickHouse is reported the same way (docs/CLICKHOUSE.md); `null` = not configured.
    const ready = dbOk && redisOk && queueOk
    return reply.status(ready ? 200 : 503).send({
      ready,
      checks: { db: dbOk, redis: redisOk, queue: queueOk, eventStore: esOk, telemetryStore: chOk },
    })
  })

  // A Prometheus dump names every route and exposes heap, event-loop and process shape,
  // so it is an internal surface even though it holds no user data. METRICS_TOKEN is the
  // gate when set; without one the endpoint answers loopback only, and never in prod.
  // 404 rather than 403: an unauthorised scraper learns nothing about what exists.
  app.get('/metrics', async (req, reply) => {
    if (config.METRICS_TOKEN) {
      if (!bearerMatches(req.headers.authorization, config.METRICS_TOKEN)) return reply.status(404).send()
    } else if (isProd || !isLoopback(req.ip)) {
      return reply.status(404).send()
    }
    reply.type(register.contentType)
    return register.metrics()
  })
}
