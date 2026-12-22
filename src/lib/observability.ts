import type { FastifyInstance } from 'fastify'
import { isSpanContextValid, trace } from '@opentelemetry/api'
import type { LoggerOptions } from 'pino'
import { Histogram, register } from 'prom-client'

/**
 * The service watching itself: shared logger options (redaction + trace correlation),
 * and the HTTP duration histogram. One module so every Fastify builder and the worker
 * log, and are measured, the same way. (Queue depth lives in queue/metrics.ts — this
 * file must stay importable by processes that never load BullMQ.)
 */

export const REDACTED = '[redacted]'

// header names are lower-case on IncomingMessage; pino paths need brackets for the dashes
const SECRET_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-agent-token']
// object keys that hold a credential wherever they turn up in a logged object
const SECRET_KEYS = [
  'password',
  'passwd',
  'token',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'idToken',
  'secret',
  'clientSecret',
  'client_secret',
  'apiKey',
  'api_key',
  'privateKey',
  'private_key',
  'authorization',
  'cookie',
]

function redactPaths(): string[] {
  const paths: string[] = []
  for (const h of SECRET_HEADERS) {
    for (const prefix of ['headers', 'req.headers', 'res.headers', '*.headers']) paths.push(`${prefix}["${h}"]`)
  }
  // pino's `*` is exactly one level — three depths covers `{ body: { creds: { password } } }`
  for (const k of SECRET_KEYS) paths.push(k, `*.${k}`, `*.*.${k}`)
  return paths
}

// query params that carry a credential: SSE/WS auth (`?token=`), SSO tickets, OAuth
// codes and tokens, presigned-URL signatures
export const SECRET_QUERY_PARAMS = [
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'ticket',
  'code',
  'state',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'signature',
  'sig',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
]
const SECRET_QUERY = new Set(SECRET_QUERY_PARAMS)

/** `?token=abc&page=2` → `?token=[redacted]&page=2`; everything else byte-for-byte. */
export function redactUrl(url: string | undefined): string | undefined {
  if (!url || !url.includes('?')) return url
  return url.replace(/([?&])([^=&#]+)=([^&#]*)/g, (whole, sep: string, name: string) => {
    let key = name
    try {
      key = decodeURIComponent(name)
    } catch {
      /* malformed escape — match on the raw name */
    }
    return SECRET_QUERY.has(key.toLowerCase()) ? `${sep}${name}=${REDACTED}` : whole
  })
}

interface LoggableRequest {
  method?: string
  url?: string
  hostname?: string
  host?: string
  ip?: string
  socket?: { remotePort?: number } | null
}

/** Fastify's default req serializer, minus credentials in the query string. */
export function serializeReq(req: LoggableRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: redactUrl(req.url),
    host: req.host ?? req.hostname,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  }
}

/** trace_id/span_id on every line logged inside a traced request or job (no-op with OTel off). */
export function traceMixin(): Record<string, string> {
  const span = trace.getActiveSpan()
  if (!span) return {}
  const ctx = span.spanContext()
  if (!isSpanContextValid(ctx)) return {}
  return { trace_id: ctx.traceId, span_id: ctx.spanId, trace_flags: `0${ctx.traceFlags.toString(16)}` }
}

/** Options every pino in the process should share — spread into Fastify's `logger` and `pino()`. */
export function logOptions(): Pick<LoggerOptions, 'redact' | 'mixin' | 'serializers'> {
  return {
    redact: { paths: redactPaths(), censor: REDACTED },
    mixin: traceMixin,
    serializers: { req: serializeReq as (req: unknown) => unknown },
  }
}

// ---- HTTP request duration ------------------------------------------------------

const httpDuration =
  (register.getSingleMetric('http_request_duration_seconds') as Histogram<'method' | 'route' | 'status_code'> | undefined) ??
  new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration by route template',
    labelNames: ['method', 'route', 'status_code'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  })

/**
 * Duration per route TEMPLATE (`/api/v1/workflows/:id`), never the raw URL — ids in a
 * label are a cardinality bomb. 404s share one `unmatched` series for the same reason.
 * Also names the active OTel server span after the route, which the http
 * instrumentation alone cannot (it never sees Fastify's router).
 */
export function registerHttpMetrics(app: FastifyInstance): void {
  app.addHook('onRequest', async (req) => {
    const route = req.routeOptions.url
    if (!route) return
    const span = trace.getActiveSpan()
    if (span) {
      span.setAttribute('http.route', route)
      span.updateName(`${req.method} ${route}`)
    }
  })
  app.addHook('onResponse', async (req, reply) => {
    httpDuration.observe(
      { method: req.method, route: req.routeOptions.url ?? 'unmatched', status_code: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    )
  })
}
