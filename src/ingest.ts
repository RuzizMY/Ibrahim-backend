// first: OpenTelemetry must patch http/fastify/ioredis before anything loads them
import './otel.js'
import { pathToFileURL } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import { bindHost, config, isTest } from './config.js'
import { closeDb, pingDb } from './db/index.js'
import { bootstrapTelemetryStore } from './clickhouse/bootstrap.js'
import { closeClickHouse } from './lib/clickhouse.js'
import { bootstrapEventStore } from './events/index.js'
import { newId } from './lib/ids.js'
import { logOptions, registerHttpMetrics } from './lib/observability.js'
import { closeFastify, httpServerOptions, installGracefulShutdown, installProcessErrorHandlers, isShuttingDown } from './lib/shutdown.js'
import { registerErrorHandler } from './plugins/error-handler.js'
import { closeQueues } from './queue/index.js'
import { otlpRootRoutes, telemetryIngestRoutes } from './modules/telemetry/ingest-routes.js'
import { closeTelemetryGuards } from './modules/telemetry/guards.js'
import { closeRumGuards } from './modules/rum/guards.js'
import { rumIngestRoutes } from './modules/rum/ingest-routes.js'
import { startOtlpGrpcServer, type OtlpGrpcServer } from './modules/telemetry/otlp-grpc.js'
import { telemetryQueueDepth } from './modules/telemetry/queue.js'

/**
 * PLAN_7 T0 (decision D5) — the ingest entrypoint.
 *
 * Same codebase, same plugins, same queue; a *separate process*. That is the whole
 * point: "do not mix CRUD and ingestion" without a second repo, a second deploy
 * pipeline or a microservice. A telemetry flood costs this process's event loop and
 * nothing else, and ingest scales independently because it already is independent.
 *
 * Notably absent: cookies, sessions, workspace scoping, rate-limit, swagger, the
 * realtime hub and the module registry. Ingest authenticates with an agent token or a
 * scoped API token and writes to a queue — every one of those plugins would be an
 * attack surface and a startup dependency for something ingest never does.
 *
 * In dev and test the same routes are ALSO registered on the API process
 * (`INGEST_INLINE`), so a laptop runs one server.
 */
export async function buildIngestApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: isTest ? false : { level: config.LOG_LEVEL, ...logOptions() },
    genReqId: () => newId(),
    bodyLimit: config.TELEMETRY_BODY_MAX_BYTES,
    ...httpServerOptions(),
  })

  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  registerErrorHandler(app)
  registerHttpMetrics(app)

  // same /api/v1 prefix as the API process, so one telemetryIngestUrl() shape serves
  // both the inline (dev) and split (production) deployments
  await app.register(telemetryIngestRoutes, { prefix: '/api/v1' })
  // docs/ANALYTICS.md R0 — real-user monitoring events from visitors' browsers
  await app.register(rumIngestRoutes, { prefix: '/api/v1' })
  // DATADOG_IMPLT_2 O1: `/v1/<signal>` at the root too, so a dedicated ingest host is a
  // complete OTEL_EXPORTER_OTLP_ENDPOINT with no path. Ingest process only.
  await app.register(otlpRootRoutes)

  // Liveness is deliberately independent of Elasticsearch: ingest stays healthy
  // through an ES outage by design — the backlog is the queue's problem, not a
  // reason for an orchestrator to restart the process.
  app.get('/healthz', async () => ({ ok: true }))
  app.get('/readyz', async (_req, reply) => {
    if (isShuttingDown()) return reply.status(503).send({ ready: false, shuttingDown: true })
    const [dbOk, depth] = await Promise.all([pingDb(), telemetryQueueDepth().catch(() => -1)])
    const saturated = depth >= config.TELEMETRY_QUEUE_MAX
    return reply.status(dbOk ? 200 : 503).send({
      ready: dbOk,
      // surfaced, not fatal: a saturated queue means shed-and-retry, not "take me out"
      checks: { db: dbOk, queueDepth: depth, saturated },
    })
  })

  return app
}

async function main(): Promise<void> {
  const app = await buildIngestApp()
  installProcessErrorHandlers(app.log)
  await bootstrapEventStore()
  await bootstrapTelemetryStore()
  await app.listen({ port: config.INGEST_PORT, host: bindHost })
  app.log.info(`ibrahim ingest listening on ${bindHost}:${config.INGEST_PORT}`)

  // O1: on the dedicated ingest process a receiver that cannot bind is a boot failure —
  // this process exists to receive, and half a receiver would look healthy to /healthz
  let otlpGrpc: OtlpGrpcServer | null = null
  if (config.INGEST_GRPC_ENABLED) {
    otlpGrpc = await startOtlpGrpcServer({ host: bindHost, port: config.INGEST_GRPC_PORT, log: app.log })
    app.log.info(`ibrahim otlp/grpc listening on ${bindHost}:${otlpGrpc.port}`)
  }

  installGracefulShutdown({
    log: app.log,
    name: 'ingest',
    close: async () => {
      await otlpGrpc?.close()
      closeTelemetryGuards()
      closeRumGuards()
      await closeFastify(app)
      await closeQueues()
      await closeClickHouse()
      await closeDb()
    },
  })
}

// Importing this file (tests, the inline registration in app.ts) must never bind a port.
// Under pm2, argv[1] is pm2's ProcessContainerFork.js; the real script is in pm_exec_path.
const entry = process.env.pm_exec_path ?? process.argv[1]
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await main()
}
