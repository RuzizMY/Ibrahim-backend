// first: OpenTelemetry must patch http/fastify/ioredis before anything loads them
import './otel.js'
import { buildApp } from './app.js'
import { bindHost, config } from './config.js'
import { closeDb } from './db/index.js'
import { closeAssistantActions } from './modules/assistant/action-redis.js'
import { closeAssistantIndexer } from './modules/assistant/indexer.js'
import { closeAssistantToolRedis } from './modules/assistant/tools.platform.js'
import { bootstrapTelemetryStore } from './clickhouse/bootstrap.js'
import { closeClickHouse } from './lib/clickhouse.js'
import { bootstrapEventStore } from './events/index.js'
import { closeTelemetryGuards } from './modules/telemetry/guards.js'
import { closeRumGuards } from './modules/rum/guards.js'
import { startOtlpGrpcServer, type OtlpGrpcServer } from './modules/telemetry/otlp-grpc.js'
import { closeQueues } from './queue/index.js'
import { loadPlatformSettings, startPlatformSettingsSync } from './lib/platform-settings/index.js'
import { closeFastify, installGracefulShutdown, installProcessErrorHandlers } from './lib/shutdown.js'
import { ssoConfigProblems, ssoSettings } from './modules/auth/sso.js'

const app = await buildApp()
installProcessErrorHandlers(app.log)

// docs/PLATFORM_SETTINGS.md P0 — database settings overlaid onto config before
// anything serves, then kept in step with every other process
await loadPlatformSettings(app.log)
const platformSync = startPlatformSettingsSync(app.log)

await bootstrapEventStore()

await bootstrapTelemetryStore()

await app.listen({ port: config.PORT, host: bindHost })
app.log.info(`ibrahim api listening on ${bindHost}:${config.PORT}`)
{
  const missing = ssoConfigProblems()
  if (missing.length) app.log.warn({ missing }, 'AUTH_OIDC_ENABLED is set but single sign-on is OFF: missing ' + missing.join(', '))
  else if (ssoSettings()) app.log.info({ issuer: config.AUTH_OIDC_ISSUER || config.AUTH_OIDC_AUTH_URL }, 'single sign-on enabled')
}

// DATADOG_IMPLT_2 O1: with the ingest routes inline, the OTLP/gRPC receiver is too, so
// dev stays one process. A port clash here (a local collector already on 4317) must not
// take the API down — OTLP/HTTP is unaffected and the log says what happened.
let otlpGrpc: OtlpGrpcServer | null = null
if (config.INGEST_INLINE && config.INGEST_GRPC_ENABLED) {
  try {
    otlpGrpc = await startOtlpGrpcServer({ host: bindHost, port: config.INGEST_GRPC_PORT, log: app.log })
    app.log.info(`ibrahim otlp/grpc listening on ${bindHost}:${otlpGrpc.port}`)
  } catch (err) {
    app.log.error({ err }, 'otlp/grpc receiver did not start — OTLP/HTTP ingest is unaffected')
  }
}

// SIGTERM: /readyz fails, SHUTDOWN_DRAIN_MS for the balancer to notice, then close —
// in-flight requests get SHUTDOWN_CLOSE_GRACE_MS, SSE streams are cut after that
installGracefulShutdown({
  log: app.log,
  name: 'api',
  close: async () => {
    await otlpGrpc?.close()
    await platformSync.close()
    closeTelemetryGuards()
    closeRumGuards()
    await closeFastify(app)
    // PLAN_9 N4/N6 — the assistant's own Redis handles are opened lazily on first
    // use, so the API process may or may not hold them; closing is a no-op if not
    closeAssistantIndexer()
    closeAssistantActions()
    closeAssistantToolRedis()
    await closeQueues()
    await closeClickHouse()
    await closeDb()
  },
})
