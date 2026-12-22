import multipart from '@fastify/multipart'
import type { FastifyInstance, FastifyRequest } from 'fastify'

/**
 * Body parsing for the two PUBLIC runtimes (`/x/*` endpoints, `/m/*` mocks).
 * They are called by whatever the caller's client sends, not by our own UI, so
 * they accept what an ordinary API accepts: JSON (Fastify's own parser),
 * x-www-form-urlencoded, multipart form fields, and anything else as raw text.
 *
 * Content-type parsers are plugin-scoped, exactly as `/datasets/*` scopes
 * multipart — registering these here leaves the management API untouched.
 */
export async function registerRuntimeBodyParsers(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, payload, done) => {
      try {
        const out: Record<string, string> = {}
        for (const [key, value] of new URLSearchParams(payload as string)) out[key] = value
        done(null, out)
      } catch (err) {
        done(err as Error, undefined)
      }
    },
  )

  // text/plain is Fastify's own; xml and every unrecognized type arrive as a
  // raw string so a mock can echo it and a `body_raw` param can bind it. A
  // wildcard parser never shadows an exact one, so multipart and JSON still win.
  const asText = (_req: FastifyRequest, payload: string, done: (err: Error | null, body?: unknown) => void) =>
    done(null, payload)
  app.addContentTypeParser(['application/xml', 'text/xml', 'text/html'], { parseAs: 'string' }, asText)
  app.addContentTypeParser('*', { parseAs: 'string' }, asText)

  // Fields only: a SQL parameter and a canned response both take values, never
  // an upload, so file parts are read as values and nothing is written to disk.
  await app.register(multipart, {
    attachFieldsToBody: 'keyValues',
    limits: { fileSize: 1_000_000, files: 20, fields: 100 },
  })
}

/** The parsed body as named fields — JSON object, form fields, or nothing. */
export function bodyFields(body: unknown): Record<string, unknown> {
  return body != null && typeof body === 'object' && !Buffer.isBuffer(body) && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

/** The body as text — what a `raw` / XML / unrecognized content type carries. */
export function bodyText(body: unknown): string {
  if (typeof body === 'string') return body
  if (Buffer.isBuffer(body)) return body.toString('utf8')
  if (body == null) return ''
  try {
    return JSON.stringify(body)
  } catch {
    return ''
  }
}
