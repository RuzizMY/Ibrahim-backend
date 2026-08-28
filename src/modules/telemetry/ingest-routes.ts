import { createGunzip, createInflate } from 'node:zlib'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { apiTokens } from '../../db/schema/auth.js'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { hashToken as hashApiToken, TOKEN_PREFIX } from '../../plugins/auth.js'
import { AGENT_TOKEN_PREFIX, nodeByAgentToken } from '../infra/service.js'
import {
  normalizeOtlpLogs,
  normalizeOtlpMetrics,
  normalizeOtlpTraces,
  normalizeRawLog,
  type IngestContext,
} from './normalize.js'
import { checkBackpressure, enqueueTelemetry, type TelemetryDoc } from './queue.js'
import { rawLogRecordSchema, type RawLogRecord } from './schemas.js'
import type { TelemetrySignal } from './store.js'

/**
 * PLAN_7 T0 — the write API. Registered on the standalone ingest entrypoint
 * (`src/ingest.ts`) and, while INGEST_INLINE is on, on the API process too.
 *
 * Everything here obeys three rules:
 *   - Tenant fields are RESOLVED from the credential, never read from the payload.
 *   - The response is 202 the moment the batch is durable in the queue. Ingest never
 *     waits on Elasticsearch, so an ES outage cannot surface as a 5xx (§0).
 *   - Over the queue ceiling the answer is 429 + Retry-After, which the collector's
 *     on-disk buffer (T1) turns into a delay instead of a loss.
 */

/** The `ingest:telemetry` scope on a workspace API token — for apps with no agent. */
export const INGEST_SCOPE = 'ingest:telemetry'

/**
 * Two accepted credentials, one resolved shape. An agent token identifies a host and
 * therefore stamps `nodeId`; a workspace token identifies only a tenant and leaves it
 * null. Nothing else about the caller is trusted.
 */
async function authIngest(req: FastifyRequest): Promise<IngestContext> {
  const bearer = req.headers.authorization
  const token = bearer?.startsWith('Bearer ') ? bearer.slice('Bearer '.length) : null
  if (!token) throw errors.unauthorized('Ingest credential required')

  if (token.startsWith(AGENT_TOKEN_PREFIX)) {
    const node = await nodeByAgentToken(token)
    if (!node) throw errors.unauthorized('Invalid agent token')
    return { workspaceId: node.workspaceId, nodeId: node.id, receivedAt: Date.now() }
  }

  if (token.startsWith(TOKEN_PREFIX)) {
    const [row] = await db
      .select()
      .from(apiTokens)
      .where(and(eq(apiTokens.tokenHash, hashApiToken(token)), isNull(apiTokens.revokedAt)))
      .limit(1)
    if (!row) throw errors.unauthorized('Invalid token')
    if (row.expiresAt && new Date(row.expiresAt) < new Date()) throw errors.unauthorized('Token expired')
    const scopes = (row.scopes as string[]) ?? []
    if (!scopes.includes(INGEST_SCOPE)) throw errors.forbidden(`Token missing scope ${INGEST_SCOPE}`)
    return { workspaceId: row.workspaceId, nodeId: null, receivedAt: Date.now() }
  }

  throw errors.unauthorized('Unrecognised ingest credential')
}

// ---- body handling ---------------------------------------------------------------------

/** `{ accepted, dropped }` — dropped counts records the normalizer could not shape. */
interface IngestOutcome {
  accepted: number
  dropped: number
}

function ndjsonRecords(raw: string): unknown[] {
  const out: unknown[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      out.push(JSON.parse(trimmed))
    } catch {
      // a shipper that flushed mid-line should not lose the whole batch
    }
  }
  return out
}

/**
 * The plain-batch body: a JSON array, a single object, `{ records: [...] }`, or NDJSON.
 * Fluent Bit's `http` output emits the array form; hand-rolled shippers emit all four.
 */
function asRecords(body: unknown): unknown[] {
  if (Array.isArray(body)) return body
  if (body && typeof body === 'object') {
    const records = (body as { records?: unknown }).records
    if (Array.isArray(records)) return records
    return [body]
  }
  if (typeof body === 'string') return ndjsonRecords(body)
  return []
}

export async function telemetryIngestRoutes(app: FastifyInstance): Promise<void> {
  // NDJSON is the second shape every log shipper speaks; the parser hands the raw text
  // to `asRecords`, which splits it. Content-type parsers are plugin-scoped, so this
  // does not change how the rest of the API reads bodies.
  app.addContentTypeParser(
    ['application/x-ndjson', 'application/ndjson', 'text/plain'],
    { parseAs: 'string', bodyLimit: config.TELEMETRY_BODY_MAX_BYTES },
    (_req, body, done) => done(null, body),
  )

  // OTLP/protobuf is deliberately refused with a message that names the fix. Both
  // collectors can be told to emit JSON, so protobuf is an optimisation (§T0), and a
  // silent 415 would look like a network fault to whoever configured the exporter.
  app.addContentTypeParser('application/x-protobuf', { parseAs: 'buffer' }, (_req, _body, done) =>
    done(errors.badRequest('unsupported_encoding', 'OTLP/protobuf is not supported yet — export with encoding: json')),
  )

  // gzip is the default for OTLP/HTTP and common for log shippers. Fastify does not
  // inflate bodies, so the payload stream is swapped before any parser sees it.
  app.addHook('preParsing', async (req, _reply, payload) => {
    const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase()
    if (encoding !== 'gzip' && encoding !== 'deflate') return payload
    const inflated = payload.pipe(encoding === 'gzip' ? createGunzip() : createInflate())
    // Fastify validates body size against Content-Length, which describes the
    // COMPRESSED bytes — without this the inflated stream always mismatches and
    // every gzipped batch dies with a 400 before parsing.
    const contentLength = Number(req.headers['content-length'])
    if (Number.isFinite(contentLength)) {
      ;(inflated as unknown as { receivedEncodedLength: number }).receivedEncodedLength = contentLength
    }
    return inflated
  })

  const routeOpts = { bodyLimit: config.TELEMETRY_BODY_MAX_BYTES }

  /** Shedding is not an error condition — it is a documented back-off answer. */
  interface Shed {
    shed: true
    retryAfterSeconds: number
  }

  /**
   * Enqueue, or shed. The 202 body carries the counts so a shipper can tell "you took
   * 500 of my 500" from "you took 480 and shaped away 20".
   */
  async function accept(
    req: FastifyRequest,
    signal: TelemetrySignal,
    build: (ctx: IngestContext) => { docs: TelemetryDoc[]; received: number },
  ): Promise<IngestOutcome | Shed> {
    const ctx = await authIngest(req)
    const pressure = await checkBackpressure()
    if (pressure.shed) {
      req.log.warn({ depth: pressure.depth, signal }, 'telemetry ingest shedding')
      return { shed: true, retryAfterSeconds: pressure.retryAfterSeconds }
    }
    const { docs, received } = build(ctx)
    await enqueueTelemetry(ctx.workspaceId, signal, docs)
    return { accepted: docs.length, dropped: Math.max(0, received - docs.length) }
  }

  /**
   * 202 on enqueue, 429 + Retry-After when shedding. The 429 envelope is written here
   * rather than thrown, because the header is the actionable half of the answer and
   * the shared error handler has no reason to know about backpressure.
   */
  const reply202 = async (reply: FastifyReply, result: IngestOutcome | Shed) => {
    if ('shed' in result) {
      return reply
        .status(429)
        .header('retry-after', String(result.retryAfterSeconds))
        .send({ error: { code: 'ingest_overloaded', message: 'Ingest queue is saturated — retry shortly' } })
    }
    return reply.status(202).send(result)
  }

  // ---- plain batch ---------------------------------------------------------------------

  app.post('/telemetry/logs', routeOpts, async (req, reply) =>
    reply202(
      reply,
      await accept(req, 'logs', (ctx) => {
        const records = asRecords(req.body)
        const docs: TelemetryDoc[] = []
        for (const record of records) {
          const parsed = rawLogRecordSchema.safeParse(record)
          if (!parsed.success) continue
          docs.push(normalizeRawLog(parsed.data as RawLogRecord, ctx))
        }
        return { docs, received: records.length }
      }),
    ),
  )

  // ---- OTLP/HTTP (JSON) ------------------------------------------------------------------
  //
  // Mounted at /otlp so the full paths keep the OTLP `/v1/<signal>` suffix under the
  // /api/v1 prefix (`/api/v1/otlp/v1/logs`, not `/api/v1/v1/logs`) — so
  // `OTEL_EXPORTER_OTLP_ENDPOINT=<ingest url>/otlp` is the entire client
  // configuration. Responses are 202 with our own counts rather than OTLP's
  // `partialSuccess` — every exporter treats 2xx as delivered.

  app.post('/otlp/v1/logs', routeOpts, async (req, reply) =>
    reply202(
      reply,
      await accept(req, 'logs', (ctx) => {
        const docs = normalizeOtlpLogs(req.body, ctx)
        return { docs, received: docs.length }
      }),
    ),
  )

  app.post('/otlp/v1/traces', routeOpts, async (req, reply) =>
    reply202(
      reply,
      await accept(req, 'traces', (ctx) => {
        const docs = normalizeOtlpTraces(req.body, ctx)
        return { docs, received: countOtlp(req.body, 'resourceSpans', 'scopeSpans', 'spans') }
      }),
    ),
  )

  app.post('/otlp/v1/metrics', routeOpts, async (req, reply) =>
    reply202(
      reply,
      await accept(req, 'metrics', (ctx) => {
        const docs = normalizeOtlpMetrics(req.body, ctx)
        return { docs, received: docs.length }
      }),
    ),
  )
}

/** How many records the payload actually held — the denominator for `dropped`. */
function countOtlp(body: unknown, resourceKey: string, scopeKey: string, itemKey: string): number {
  const resources = (body as Record<string, unknown>)?.[resourceKey]
  if (!Array.isArray(resources)) return 0
  let total = 0
  for (const resource of resources) {
    const scopes = (resource as Record<string, unknown>)?.[scopeKey]
    if (!Array.isArray(scopes)) continue
    for (const scope of scopes) {
      const items = (scope as Record<string, unknown>)?.[itemKey]
      if (Array.isArray(items)) total += items.length
    }
  }
  return total
}
