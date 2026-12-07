import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify'
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import { serializerCompiler, validatorCompiler, jsonSchemaTransform } from 'fastify-type-provider-zod'
import type { Redis } from 'ioredis'
import { config, isProd, isTest } from './config.js'
import { newId } from './lib/ids.js'
import { logOptions, registerHttpMetrics } from './lib/observability.js'
import { registerAuth } from './plugins/auth.js'
import { registerDeprecation } from './plugins/deprecation.js'
import { registerErrorHandler } from './plugins/error-handler.js'
import { registerIdempotency } from './plugins/idempotency.js'
import { pressureOptionsFromConfig, registerTokenRateLimit, registerUnderPressure } from './plugins/load-shedding.js'
import { httpServerOptions } from './lib/shutdown.js'
import { registerWorkspaceScope } from './plugins/workspace.js'
import { createRedis } from './redis.js'
import { RealtimeHub } from './realtime/hub.js'
import { setupAgentWebSocket } from './modules/infra/agent-ws.js'
import { apiPlugins, loadPlugins, rootPlugins } from './modules/index.js'
import { isModuleEnabled } from './lib/enabled-modules.js'
import { installAccessGate } from './modules/teams/gate.js'
import { runtimeModules } from './modules/runtime-modules.js'
import { telemetryIngestRoutes } from './modules/telemetry/ingest-routes.js'
import { rumIngestRoutes } from './modules/rum/ingest-routes.js'

declare module 'fastify' {
  interface FastifyInstance {
    redis: Redis
    realtime: RealtimeHub
  }
}

export interface BuildAppOptions {
  redis?: Redis
  /** override RATE_LIMIT_TOKEN_PER_MIN (off under test unless given here) */
  tokenRateLimitPerMinute?: number
  /** register @fastify/under-pressure even under test (it is off there by default) */
  underPressure?: boolean
  /**
   * Observe every route as it is registered — `scripts/openapi-coverage.ts` uses it
   * to count schema coverage per plugin (docs/OPENAPI.md). `pluginName` is Fastify's
   * encapsulation chain, so the owning route plugin's function name is in it.
   */
  onRoute?: (route: RouteOptions, pluginName: string) => void
}

export async function buildApp(opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  // ENABLED_MODULES: a disabled module's plugins are never imported, so its routes 404.
  // Resolved before any register: the imports can take longer than avvio's plugin timeout.
  const rootLoaded = await loadPlugins(rootPlugins, isModuleEnabled)
  const apiLoaded = await loadPlugins(apiPlugins, isModuleEnabled)

  const app = Fastify({
    logger: isTest ? false : { level: config.LOG_LEVEL, ...logOptions() },
    genReqId: () => newId(),
    ...httpServerOptions(),
  })

  const redis = opts.redis ?? createRedis('api')
  app.decorate('redis', redis)
  app.addHook('onClose', async () => {
    if (!opts.redis) redis.disconnect()
  })

  const realtime = new RealtimeHub(redis)
  app.decorate('realtime', realtime)
  // registered after the redis hook → runs first on close (LIFO)
  app.addHook('onClose', async () => {
    await realtime.close()
  })

  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)

  registerErrorHandler(app)
  // first onRequest hook: an overloaded process sheds before doing any other work
  if (opts.underPressure ?? !isTest) await registerUnderPressure(app, pressureOptionsFromConfig())
  registerHttpMetrics(app)
  await app.register(cors, (): ((req: any, cb: any) => void) => {
    return (req, cb) => {
      // PLAN_10 Phase 2 — the browser-SDK ingest door is called from customer
      // sites on arbitrary origins. It authenticates with a Bearer token, never
      // a cookie, so a wildcard origin without credentials grants nothing.
      // docs/ANALYTICS.md §7.5 — RUM ingest is the same shape: a public key plus an
      // Origin allow-list the route checks itself, no cookie.
      if (typeof req.url === 'string' && (req.url.startsWith('/api/v1/support/diagnostics/') || req.url.startsWith('/api/v1/rum/v1/'))) {
        cb(null, { origin: true, credentials: false })
        return
      }
      // exact origins — required for credentials (no '*'); allows session cookie
      cb(null, { origin: config.CORS_ORIGINS, credentials: true })
    }
  })
  await app.register(cookie, { secret: config.COOKIE_SECRET })
  registerWorkspaceScope(app)
  registerAuth(app) // hook added before rate-limit so keyGenerator sees req.auth
  // global per-API-token budget across every route (P1); after auth so req.auth is set
  registerTokenRateLimit(app, redis, {
    perMinute: opts.tokenRateLimitPerMinute ?? (isTest ? 0 : config.RATE_LIMIT_TOKEN_PER_MIN),
  })
  registerIdempotency(app, redis)
  // onRoute hook — must precede every route registration below
  registerDeprecation(app)
  if (opts.onRoute) {
    const observe = opts.onRoute
    app.addHook('onRoute', function (route) {
      observe(route, this.pluginName)
    })
  }

  await app.register(rateLimit, {
    global: false, // opt-in per route
    redis,
    nameSpace: 'rl:',
    hook: 'preHandler', // after body parse so login can key by email
    // per-token rate limiting (§4.1): API-token requests share one bucket per token
    keyGenerator: (req) => (req.auth?.kind === 'token' && req.auth.tokenId ? `token:${req.auth.tokenId}` : req.ip),
  })

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'Ibrahim API', version: '0.1.0' },
      servers: [{ url: '/api/v1' }],
    },
    transform: jsonSchemaTransform,
  })
  // The schema dump names every route, parameter and shape. Public in dev because that
  // is what makes it useful; credentialed in production unless PUBLIC_OPENAPI says the
  // API is meant to be self-describing to anyone who can reach it.
  app.get(
    '/api/v1/openapi.json',
    { preHandler: isProd && !config.PUBLIC_OPENAPI ? [app.requireAuth] : [] },
    async () => app.swagger(),
  )

  for (const { plugin } of rootLoaded) await app.register(plugin)
  // IBRAHIM_RUNTIME Phase 1: `/x/*` and `/m/*` normally run as their own process
  // (src/runtime.ts). Inline until the proxy is cut over, so a deploy never drops them.
  if (config.RUNTIME_INLINE && isModuleEnabled('api')) for (const plugin of runtimeModules) await app.register(plugin)
  // PLAN_7 T0: the ingest routes normally run as their own process (src/ingest.ts).
  // Inline registration keeps dev and test to one server; production leaves it off so
  // a telemetry flood cannot cost the CRUD API its event loop (D5).
  if (config.INGEST_INLINE) await app.register(telemetryIngestRoutes, { prefix: '/api/v1' })
  if (config.INGEST_INLINE) await app.register(rumIngestRoutes, { prefix: '/api/v1' })
  await app.register(
    async (scoped) => {
      // docs/TEAMS.md §6.2 — each plugin gets its own scope carrying the module gate
      for (const { plugin, module } of apiLoaded) {
        await scoped.register(async (gated) => {
          installAccessGate(gated, module)
          await gated.register(plugin)
        })
      }
    },
    { prefix: '/api/v1' },
  )

  // plan 16: SSH terminal WS bridge on the underlying http server (bypasses routing)
  if (isModuleEnabled('fleet')) (await import('./modules/infra/terminal.js')).setupTerminalWebSocket(app)
  // PLAN_2 P1: persistent agent channel — both handlers filter on pathname, so they
  // coexist on the one `upgrade` event. Always on: besides the fleet, deploys onto an
  // `agent` target, remediation and workflow host executors all speak through it.
  setupAgentWebSocket(app)
  // PLAN_5 K2: pod exec + kubectl interpreter — third handler on the same event
  if (isModuleEnabled('kubernetes')) (await import('./modules/k8s/exec.js')).setupK8sExecWebSocket(app)
  // docs/CI_GAPS.md G7 — the "Debug this job" terminal and its reaper
  if (isModuleEnabled('apps')) (await import('./modules/pipelines/debug.js')).setupPipelineDebug(app)

  return app
}
