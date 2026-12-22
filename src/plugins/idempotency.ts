import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Redis } from 'ioredis'
import { config } from '../config.js'

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const TTL_SECONDS = 24 * 60 * 60

interface StoredResponse {
  hash: string
  status: number
  contentType: string | undefined
  body: string
}

declare module 'fastify' {
  interface FastifyRequest {
    idemKey: string | null
    idemReplay: boolean
    /** hash of the request AS SENT — taken before route-level schema validation rewrites `body` */
    idemHash: string | null
  }
  interface FastifyContextConfig {
    /** read-only POSTs (e.g. a query with a JSON body) — never store their responses */
    skipIdempotency?: boolean
    /** infra/money creates — a retried request must not provision twice (IDEMPOTENCY_ENFORCE) */
    requireIdempotency?: boolean
  }
}

function requestHash(req: { method: string; url: string; body: unknown }): string {
  return createHash('sha256')
    .update(req.method)
    .update(req.url)
    .update(req.body === undefined ? '' : JSON.stringify(req.body))
    .digest('hex')
}

/**
 * §3.1: every mutating request accepts Idempotency-Key; retries return the original
 * result. Same key + different payload → 409 idempotency_key_reuse.
 */
export interface IdempotencyOptions {
  /** reject `requireIdempotency` routes without a key; defaults to IDEMPOTENCY_ENFORCE */
  enforce?: boolean
}

export function registerIdempotency(app: FastifyInstance, redis: Redis, opts: IdempotencyOptions = {}): void {
  const enforce = opts.enforce ?? config.IDEMPOTENCY_ENFORCE
  app.decorateRequest('idemKey', null)
  app.decorateRequest('idemReplay', false)
  app.decorateRequest('idemHash', null)

  // preValidation runs after the body is parsed and BEFORE a route-level zod schema
  // replaces `req.body` with its parsed value (defaults filled, unknown keys stripped).
  // Hashing here keeps "same payload" meaning the bytes the client sent, whether the
  // route validates in a `schema` or in its handler (docs/OPENAPI.md).
  app.addHook('preValidation', async (req) => {
    if (MUTATING.has(req.method)) req.idemHash = requestHash(req)
  })

  app.addHook('preHandler', async (req, reply) => {
    if (!MUTATING.has(req.method)) return
    const key = req.headers['idempotency-key']
    if (typeof key !== 'string' || key.length === 0) {
      if (!req.routeOptions.config?.requireIdempotency) return
      if (!enforce) {
        req.log.debug({ route: req.routeOptions.url }, 'idempotency key missing on a requireIdempotency route')
        return
      }
      return reply.status(428).send({
        error: {
          code: 'idempotency_key_required',
          message: 'This endpoint requires an Idempotency-Key header so a retried request is not applied twice',
        },
      })
    }
    if (req.routeOptions.config?.skipIdempotency) return

    const redisKey = `idem:${req.workspaceId ?? 'global'}:${key}`
    req.idemKey = redisKey

    const existing = await redis.get(redisKey)
    if (!existing) return

    const stored: StoredResponse = JSON.parse(existing)
    if (stored.hash !== (req.idemHash ?? requestHash(req))) {
      req.idemKey = null
      return reply.status(409).send({
        error: {
          code: 'idempotency_key_reuse',
          message: 'Idempotency-Key was already used with a different request payload',
        },
      })
    }
    req.idemReplay = true
    if (stored.contentType) reply.type(stored.contentType)
    return reply.status(stored.status).send(stored.body)
  })

  app.addHook('onSend', async (req, reply, payload) => {
    if (!req.idemKey || req.idemReplay) return payload
    const stored: StoredResponse = {
      hash: req.idemHash ?? requestHash(req),
      status: reply.statusCode,
      contentType: reply.getHeader('content-type') as string | undefined,
      body: typeof payload === 'string' ? payload : '',
    }
    await redis.set(req.idemKey, JSON.stringify(stored), 'EX', TTL_SECONDS)
    return payload
  })
}
