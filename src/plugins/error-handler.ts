import type { FastifyInstance } from 'fastify'
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod'
import { ZodError } from 'zod'
import { AppError } from '../lib/errors.js'

/**
 * Supavisor/PgBouncer refusing a connection because every client slot is taken.
 * Postgres reports it as a generic XX000, so the marker is in the message.
 */
function isPoolExhausted(err: unknown): boolean {
  const e = err as { code?: string; message?: string }
  if (e?.code !== 'XX000') return false
  const message = e.message ?? ''
  return (
    message.includes('EMAXCONNSESSION') ||
    message.includes('max clients reached') ||
    message.includes('no more connections allowed')
  )
}

/** Maps everything thrown to the §3.1 envelope: { error: { code, message, details } }. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, req, reply) => {
    // reply.send() auto-omits `details` when undefined; req.log already carries reqId/method/url.
    const clientError = (status: number, code: string, message: string, details?: unknown) => {
      const level = status >= 500 ? 'error' : 'warn'
      req.log[level]({ code, statusCode: status, details }, status >= 500 ? 'server error' : 'client error')
      return reply.status(status).send({ error: { code, message, details: details ?? undefined } })
    }

    if (err instanceof AppError) {
      return clientError(err.statusCode, err.code, err.message, err.details)
    }
    // manual schema.parse() inside handlers
    if (err instanceof ZodError) {
      return clientError(400, 'validation_error', 'Request failed schema validation', { issues: err.issues })
    }
    // route-level `schema: { body, querystring, params }` (docs/OPENAPI.md). The type
    // provider wraps each zod issue as an ajv-shaped error with the original under
    // `params.issue`; unwrap it so a converted route answers byte-for-byte what the
    // in-handler `.parse()` above answered — clients key on `details.issues[].path`.
    if (hasZodFastifySchemaValidationErrors(err)) {
      const issues = err.validation.map((v) => v.params.issue)
      return clientError(400, 'validation_error', 'Request failed schema validation', { issues })
    }
    /**
     * The pooler is out of client slots. Nothing is wrong with the request and
     * nothing is wrong with the data — the next attempt may well succeed — so it is
     * a 503 with a Retry-After, not an anonymous 500 that reads as a broken feature.
     * See DB_POOL_MAX for the sizing that keeps us under the pooler's ceiling.
     */
    if (isPoolExhausted(err)) {
      reply.header('Retry-After', '2')
      return clientError(
        503,
        'database_unavailable',
        'The database connection pool is exhausted — retry in a moment',
      )
    }
    // @fastify/rate-limit and friends attach statusCode
    const known = err as { statusCode?: number; message?: string }
    const statusCode = typeof known.statusCode === 'number' ? known.statusCode : 500
    if (statusCode === 429) {
      return clientError(429, 'rate_limited', 'Too many requests')
    }
    if (statusCode < 500) {
      return clientError(statusCode, 'bad_request', known.message ?? 'Bad request')
    }
    req.log.error({ err }, 'unhandled error')
    return reply.status(500).send({
      error: { code: 'internal_error', message: 'Internal server error' },
    })
  })

  app.setNotFoundHandler((req, reply) => {
    reply.status(404).send({
      error: { code: 'not_found', message: `Route ${req.method} ${req.url} not found` },
    })
  })
}
