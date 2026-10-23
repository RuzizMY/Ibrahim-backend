import type { FastifyInstance, FastifyRequest } from 'fastify'
import underPressure from '@fastify/under-pressure'
import type { Redis } from 'ioredis'
import { config } from '../config.js'
import { AppError } from '../lib/errors.js'

/**
 * Platform-level load shedding for the API process (IMPROVEMENT P1). Two layers:
 *
 *  1. @fastify/under-pressure — when this process's event loop lags or its memory
 *     passes a ceiling, new requests get 503 + Retry-After in the usual error
 *     envelope instead of queuing behind work it cannot finish in time. Probes and
 *     /metrics are exempt: an overloaded instance must still be observable, and its
 *     readiness is the orchestrator's business.
 *  2. A global per-API-token budget (RATE_LIMIT_TOKEN_PER_MIN) across every route,
 *     so one runaway script cannot take the whole API's capacity. Session (browser)
 *     traffic is not counted; per-route @fastify/rate-limit opt-ins stay as they are.
 */

/** Routes neither layer applies to: probes, metrics, and ingest (it has its own guards). */
export function isSheddingExempt(url: string): boolean {
  const path = url.split('?', 1)[0]!
  return (
    path === '/healthz' ||
    path === '/readyz' ||
    path === '/metrics' ||
    // telemetry ingest — POST /api/v1/telemetry/logs (exact) and OTLP/HTTP
    path === '/api/v1/telemetry/logs' ||
    path.startsWith('/api/v1/otlp/') ||
    path.startsWith('/v1/') ||
    // browser-SDK diagnostics door: its own SUPPORT_DIAGNOSTIC_RATE_LIMIT
    path.startsWith('/api/v1/support/diagnostics/')
  )
}

export interface PressureOptions {
  maxEventLoopDelay: number
  maxHeapUsedBytes: number
  maxRssBytes: number
  retryAfterSeconds: number
  /** how often memory/event-loop are sampled (ms); the plugin's default when unset */
  sampleInterval?: number
}

export function pressureOptionsFromConfig(): PressureOptions {
  return {
    maxEventLoopDelay: config.PRESSURE_MAX_EVENT_LOOP_DELAY_MS,
    maxHeapUsedBytes: config.PRESSURE_MAX_HEAP_USED_BYTES,
    maxRssBytes: config.PRESSURE_MAX_RSS_BYTES,
    retryAfterSeconds: config.PRESSURE_RETRY_AFTER_S,
  }
}

export async function registerUnderPressure(app: FastifyInstance, opts: PressureOptions): Promise<void> {
  await app.register(underPressure, {
    maxEventLoopDelay: opts.maxEventLoopDelay,
    maxHeapUsedBytes: opts.maxHeapUsedBytes,
    maxRssBytes: opts.maxRssBytes,
    retryAfter: opts.retryAfterSeconds,
    ...(opts.sampleInterval ? { sampleInterval: opts.sampleInterval } : {}),
    // returning nothing lets the request through; a rejected promise goes to the
    // error handler, which renders the §3.1 envelope (AppError → 503)
    pressureHandler: (req, reply, type, value) => {
      if (isSheddingExempt(req.url)) return undefined
      reply.header('Retry-After', String(opts.retryAfterSeconds))
      req.log.warn({ type, value }, 'shedding load: server under pressure')
      return Promise.reject(
        new AppError('server_overloaded', 'The server is overloaded — retry shortly', 503, { reason: type }),
      )
    },
  })
}

export interface TokenRateLimitOptions {
  perMinute: number
  /** key prefix in Redis */
  prefix?: string
}

/**
 * Fixed one-minute window per API token, counted in Redis so every API replica
 * shares the budget. Fails open: a Redis blip must not turn into an API outage.
 */
export function registerTokenRateLimit(app: FastifyInstance, redis: Redis, opts: TokenRateLimitOptions): void {
  if (opts.perMinute <= 0) return
  const prefix = opts.prefix ?? 'rl:tok:'
  // onRequest, registered after registerAuth's onRequest → req.auth is resolved;
  // rejecting here costs no body parse
  app.addHook('onRequest', async (req: FastifyRequest, reply) => {
    const auth = req.auth
    if (auth?.kind !== 'token' || !auth.tokenId) return
    if (isSheddingExempt(req.url)) return
    const now = Date.now()
    const window = Math.floor(now / 60_000)
    const key = `${prefix}${auth.tokenId}:${window}`
    let count: number
    try {
      const res = await redis.multi().incr(key).pexpire(key, 61_000).exec()
      count = Number(res?.[0]?.[1] ?? 0)
    } catch (err) {
      req.log.warn({ err }, 'token rate limit unavailable — failing open')
      return
    }
    const remaining = Math.max(0, opts.perMinute - count)
    const resetS = Math.ceil(((window + 1) * 60_000 - now) / 1000)
    reply.header('x-ratelimit-token-limit', String(opts.perMinute))
    reply.header('x-ratelimit-token-remaining', String(remaining))
    if (count > opts.perMinute) {
      reply.header('Retry-After', String(resetS))
      throw new AppError('rate_limited', 'API token request budget exceeded — retry after the window resets', 429, {
        limitPerMinute: opts.perMinute,
        retryAfterSeconds: resetS,
      })
    }
  })
}
