import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Redis } from 'ioredis'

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
  }
  interface FastifyContextConfig {
    /** read-only POSTs (e.g. a query with a JSON body) — never store their responses */
    skipIdempotency?: boolean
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
export function registerIdempotency(app: FastifyInstance, redis: Redis): void {
  app.decorateRequest('idemKey', null)
  app.decorateRequest('idemReplay', false)

  app.addHook('preHandler', async (req, reply) => {
    const key = req.headers['idempotency-key']
    if (!MUTATING.has(req.method) || typeof key !== 'string' || key.length === 0) return
    if (req.routeOptions.config?.skipIdempotency) return

    const redisKey = `idem:${req.workspaceId ?? 'global'}:${key}`
    req.idemKey = redisKey

    const existing = await redis.get(redisKey)
    if (!existing) return

    const stored: StoredResponse = JSON.parse(existing)
    if (stored.hash !== requestHash(req)) {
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
      hash: requestHash(req),
      status: reply.statusCode,
      contentType: reply.getHeader('content-type') as string | undefined,
      body: typeof payload === 'string' ? payload : '',
    }
    await redis.set(req.idemKey, JSON.stringify(stored), 'EX', TTL_SECONDS)
    return payload
  })
}
