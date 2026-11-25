// first: OpenTelemetry must patch http/fastify/ioredis before anything loads them
import './otel.js'
import { pathToFileURL } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod'
import type { Redis } from 'ioredis'
import { bindHost, config, isTest } from './config.js'
import { closeDb, pingDb } from './db/index.js'
import { newId } from './lib/ids.js'
import { logOptions, registerHttpMetrics } from './lib/observability.js'
import { closeFastify, httpServerOptions, installGracefulShutdown, installProcessErrorHandlers, isShuttingDown } from './lib/shutdown.js'
import { closeAllPools } from './modules/data-sources/pools.js'
import { runtimeModules } from './modules/runtime-modules.js'
import { isModuleEnabled } from './lib/enabled-modules.js'
import { registerDeprecation } from './plugins/deprecation.js'
import { registerErrorHandler } from './plugins/error-handler.js'
import { registerWorkspaceScope } from './plugins/workspace.js'
import { createRedis } from './redis.js'

/**
 * IBRAHIM_RUNTIME Phase 1 — the public data plane entrypoint.
 *
 * `/x/*` (deployed SQL endpoints) and `/m/*` (mock servers) are called by other
 * people's clients at volumes we do not control. Same codebase as the API, a
 * *separate process* — the decision PLAN_7 made for ingest: a flood, a slow customer
 * database or a large result set costs this process's event loop and nothing else,
 * and it scales independently because it already is independent.
 *
 * Notably absent: cookies, sessions, rate-limit plugin, swagger, the realtime hub and
 * the module registry. The runtimes authenticate per endpoint (or not at all, for
 * mocks) and never read a session, so none of that is loaded here.
 *
 * The same routes are ALSO registered on the API process while `RUNTIME_INLINE` is on.
 */
export interface BuildRuntimeAppOptions {
  redis?: Redis
}

export async function buildRuntimeApp(opts: BuildRuntimeAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: isTest ? false : { level: config.LOG_LEVEL, ...logOptions() },
    genReqId: () => newId(),
    ...httpServerOptions(),
  })

  const redis = opts.redis ?? createRedis('runtime')
  app.decorate('redis', redis)
  app.addHook('onClose', async () => {
    if (!opts.redis) redis.disconnect()
  })

  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  registerErrorHandler(app)
  registerHttpMetrics(app)
  // `/x/*` resolves its workspace from X-Workspace-Id before the host subdomain
  registerWorkspaceScope(app)
  registerDeprecation(app)

  // ENABLED_MODULES: the runtimes are the API Builder's data plane — off with it
  if (isModuleEnabled('api')) for (const plugin of runtimeModules) await app.register(plugin)

  app.get('/healthz', async () => ({ ok: true }))
  // Redis is reported, not required: rate limiting and the redis cache both fail open
  app.get('/readyz', async (_req, reply) => {
    if (isShuttingDown()) return reply.status(503).send({ ready: false, shuttingDown: true })
    const [dbOk, redisOk] = await Promise.all([
      pingDb(),
      redis
        .ping()
        .then(() => true)
        .catch(() => false),
    ])
    return reply.status(dbOk ? 200 : 503).send({ ready: dbOk, checks: { db: dbOk, redis: redisOk } })
  })

  return app
}

async function main(): Promise<void> {
  const app = await buildRuntimeApp()
  installProcessErrorHandlers(app.log)
  await app.listen({ port: config.RUNTIME_PORT, host: bindHost })
  app.log.info(`ibrahim runtime listening on ${bindHost}:${config.RUNTIME_PORT}`)

  installGracefulShutdown({
    log: app.log,
    name: 'runtime',
    close: async () => {
      await closeFastify(app)
      await closeAllPools()
      await closeDb()
    },
  })
}

// Importing this file (tests) must never bind a port.
// Under pm2, argv[1] is pm2's ProcessContainerFork.js and the real script is in
// pm_exec_path — without it main() never runs, the process exits 0 and pm2 respawns it forever.
const entry = process.env.pm_exec_path ?? process.argv[1]
if (entry && import.meta.url === pathToFileURL(entry).href) {
  await main()
}
