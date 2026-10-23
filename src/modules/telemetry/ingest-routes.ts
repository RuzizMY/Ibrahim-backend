import { Transform } from 'node:stream'
import { createGunzip, createInflate } from 'node:zlib'
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { apiTokens } from '../../db/schema/auth.js'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { hashToken as hashApiToken, TOKEN_PREFIX } from '../../plugins/auth.js'
import { AGENT_TOKEN_PREFIX, nodeByAgentToken } from '../infra/service.js'
import {
  admitTelemetry,
  applyDropLabels,
  dropRulesFor,
  recordCardinality,
  refusedRecently,
  telemetryLimits,
  type GuardCode,
} from './guards.js'
import {
  normalizeOtlpLogs,
  normalizeOtlpMetrics,
  normalizeOtlpTraces,
  normalizeRawLog,
  type IngestContext,
} from './normalize.js'
import { decodeOtlp, encodeOtlpResponse } from './otlp-proto.js'
import { checkBackpressure, enqueueTelemetry, type TelemetryDoc } from './queue.js'
import { sampleDirectTraces, stampAgentSampleRate, traceSamplePercent } from './sampling.js'
import { rawLogRecordSchema, type MetricDocument, type RawLogRecord, type TraceDocument } from './schemas.js'
import { LOG_INDEX, logStreamFor, type TelemetrySignal } from './store.js'
import { ensureTokenRevocationSubscriber, ingestTokenCache, type CachedIngestTenant } from './token-cache.js'

/**
 * PLAN_7 T0 — the write API. Registered on the standalone ingest entrypoint
 * (`src/ingest.ts`) and, while INGEST_INLINE is on, on the API process too.
 *
 * Everything here obeys three rules:
 *   - Tenant fields are RESOLVED from the credential, never read from the payload.
 *   - The response is 2xx the moment the batch is durable in the queue. Ingest never
 *     waits on Elasticsearch, so an ES outage cannot surface as a 5xx (§0).
 *   - Over the queue ceiling the answer is 429 + Retry-After, which the collector's
 *     on-disk buffer (T1) turns into a delay instead of a loss.
 *
 * DATADOG_IMPLT_2 O1 — the auth + accept core is exported so the OTLP/gRPC receiver
 * (`otlp-grpc.ts`) resolves a tenant and sheds load through the SAME functions; a
 * second copy would be a second answer to "who is this" and "are we full".
 *
 * DATADOG_IMPLT_2 O2 — the same core applies the ingest guards (`guards.ts`), so every
 * transport is rate-limited, metered and cardinality-tracked identically.
 */

/** The `ingest:telemetry` scope on a workspace API token — for apps with no agent. */
export const INGEST_SCOPE = 'ingest:telemetry'

/**
 * P1: the token → tenant answer is cached per process (token-cache.ts), keyed by the
 * SHA-256 both token kinds already use, with revocations pushed over Redis pub/sub.
 */
async function cachedTenant(
  token: string,
  load: () => Promise<CachedIngestTenant | null>,
): Promise<CachedIngestTenant | null> {
  ensureTokenRevocationSubscriber()
  const hash = hashApiToken(token)
  const hit = ingestTokenCache.get(hash)
  if (hit !== undefined) return hit
  const value = await load()
  ingestTokenCache.set(hash, value)
  return value
}

/**
 * Two accepted credentials, one resolved shape. An agent token identifies a host and
 * therefore stamps `nodeId`; a workspace token identifies only a tenant and leaves it
 * null. Nothing else about the caller is trusted.
 *
 * Takes the raw `authorization` value rather than a request, so an HTTP header and a
 * gRPC metadata entry are the same input.
 */
export async function authIngestToken(authorization: string | undefined): Promise<IngestContext> {
  const token = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : null
  if (!token) throw errors.unauthorized('Ingest credential required')

  if (token.startsWith(AGENT_TOKEN_PREFIX)) {
    const tenant = await cachedTenant(token, async () => {
      const node = await nodeByAgentToken(token)
      return node ? { workspaceId: node.workspaceId, nodeId: node.id, expiresAt: null, ingestScope: true } : null
    })
    if (!tenant) throw errors.unauthorized('Invalid agent token')
    return { workspaceId: tenant.workspaceId, nodeId: tenant.nodeId, receivedAt: Date.now() }
  }

  if (token.startsWith(TOKEN_PREFIX)) {
    const tenant = await cachedTenant(token, async () => {
      const [row] = await db
        .select()
        .from(apiTokens)
        .where(and(eq(apiTokens.tokenHash, hashApiToken(token)), isNull(apiTokens.revokedAt)))
        .limit(1)
      if (!row) return null
      const scopes = (row.scopes as string[]) ?? []
      return {
        workspaceId: row.workspaceId,
        nodeId: null,
        expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
        ingestScope: scopes.includes(INGEST_SCOPE),
      }
    })
    if (!tenant) throw errors.unauthorized('Invalid token')
    if (tenant.expiresAt && new Date(tenant.expiresAt) < new Date()) throw errors.unauthorized('Token expired')
    if (!tenant.ingestScope) throw errors.forbidden(`Token missing scope ${INGEST_SCOPE}`)
    return { workspaceId: tenant.workspaceId, nodeId: null, receivedAt: Date.now() }
  }

  throw errors.unauthorized('Unrecognised ingest credential')
}

// ---- accept core -----------------------------------------------------------------------

/**
 * `{ accepted, dropped }` — dropped counts records the normalizer could not shape.
 * `sampled` (O3c, present only when non-zero) counts spans left out by the workspace's
 * sampling policy: a choice, not a failure, so it is never reported as `dropped` — OTLP's
 * `partial_success.rejected_spans` would make every exporter log a warning for it.
 */
export interface IngestOutcome {
  accepted: number
  dropped: number
  sampled?: number
}

/** Shedding is not an error condition — it is a documented back-off answer. */
export interface Shed {
  shed: true
  retryAfterSeconds: number
}

/** O2 — this workspace is over its own limit; other workspaces are unaffected. */
export interface Limited {
  limited: true
  code: GuardCode
  retryAfterSeconds: number
  message: string
}

export type IngestResult = IngestOutcome | Shed | Limited

type Build = (ctx: IngestContext) => { docs: TelemetryDoc[]; received: number }

export interface AcceptInput {
  authorization: string | undefined
  signal: TelemetrySignal
  /** decoded (post-gzip) body bytes — what the quota and the bytes bucket measure */
  bytes: number
  build: Build
  log: Pick<FastifyBaseLogger, 'warn'>
}

/**
 * Enqueue, shed, or refuse. The counts let a shipper tell "you took 500 of my 500" from
 * "you took 480 and shaped away 20".
 *
 * Order matters: credential, then queue pressure, then a cached recent refusal — all
 * before `build`. A protobuf body is decoded inside `build`, so an unauthenticated
 * caller, any caller while the queue is full, or a workspace that was just refused never
 * gets to spend this process's CPU on a 16 MB decode. The exact rate/quota decision needs
 * the record count, so it runs after `build` and before anything is queued.
 */
export async function acceptTelemetry(input: AcceptInput): Promise<IngestResult> {
  const { signal } = input
  const ctx = await authIngestToken(input.authorization)
  const pressure = await checkBackpressure()
  if (pressure.shed) {
    input.log.warn({ depth: pressure.depth, signal }, 'telemetry ingest shedding')
    return { shed: true, retryAfterSeconds: pressure.retryAfterSeconds }
  }
  const early = refusedRecently(ctx.workspaceId, signal)
  if (early && !early.allowed) return limited(early)

  const limits = await telemetryLimits(ctx.workspaceId)
  const built = input.build(ctx)
  const { received } = built
  let docs = built.docs

  // O3c — before the guard, so a sampled-away span is never counted against the quota as
  // records or stored. Agentless traces are sampled here; an agent's were tail-sampled on
  // its host and are only stamped, since sampling them twice would multiply the rates.
  let sampled = 0
  if (signal === 'traces') {
    if (ctx.nodeId === null) {
      const percent = await traceSamplePercent(ctx.workspaceId)
      if (percent !== null) ({ docs, sampled } = sampleDirectTraces(docs as TraceDocument[], percent))
    } else {
      stampAgentSampleRate(docs as TraceDocument[])
    }
  }

  // drop rules run before the guard counts and before cardinality is recorded, so a
  // dropped label never reaches a counter, an estimate or a document
  if (signal === 'metrics') {
    const rules = await dropRulesFor(ctx.workspaceId)
    applyDropLabels(docs as MetricDocument[], rules)
  }

  const decision = await admitTelemetry({
    workspaceId: ctx.workspaceId,
    signal,
    bytes: input.bytes,
    records: docs.length,
    limits,
  })
  if (!decision.allowed) return limited(decision)

  // O3b — the tier is read here, from limits this request already loaded, and travels
  // with the job; the worker never looks it up again
  const stream = signal === 'logs' ? logStreamFor(limits.logRetentionTier).stream : undefined
  await enqueueTelemetry(ctx.workspaceId, signal, docs, stream === LOG_INDEX ? undefined : stream)
  // after the enqueue: tracking is best-effort and must never cost a document
  if (signal === 'metrics') await recordCardinality(ctx.workspaceId, docs as MetricDocument[], limits)
  const dropped = Math.max(0, received - docs.length - sampled)
  return sampled ? { accepted: docs.length, dropped, sampled } : { accepted: docs.length, dropped }
}

const limited = (d: { code: GuardCode; retryAfterSeconds: number; message: string }): Limited => ({
  limited: true,
  code: d.code,
  retryAfterSeconds: d.retryAfterSeconds,
  message: d.message,
})

/**
 * An OTLP export request (already in the OTLP/JSON object shape) → documents. Shared by
 * OTLP/HTTP JSON, OTLP/HTTP protobuf and OTLP/gRPC, so all three produce identical rows.
 */
export function otlpDocs(
  signal: TelemetrySignal,
  body: unknown,
  ctx: IngestContext,
): { docs: TelemetryDoc[]; received: number } {
  switch (signal) {
    case 'logs': {
      const docs = normalizeOtlpLogs(body, ctx)
      return { docs, received: docs.length }
    }
    case 'traces': {
      const docs = normalizeOtlpTraces(body, ctx)
      return { docs, received: countOtlp(body, 'resourceSpans', 'scopeSpans', 'spans') }
    }
    case 'metrics': {
      const docs = normalizeOtlpMetrics(body, ctx)
      return { docs, received: docs.length }
    }
  }
}

// ---- body handling ---------------------------------------------------------------------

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

const routeOpts = { bodyLimit: config.TELEMETRY_BODY_MAX_BYTES }

/**
 * O2 — decoded body size per request, counted as the (inflated) stream passes through
 * `preParsing`. A JSON body is parsed into an object and a gzipped body's Content-Length
 * describes compressed bytes, so neither can be measured after the fact.
 */
const bodyBytes = new WeakMap<FastifyRequest, number>()

/** Content-type parsers and hooks are plugin-scoped — every ingest plugin calls this. */
function registerBodyHandling(app: FastifyInstance): void {
  // NDJSON is the second shape every log shipper speaks; the parser hands the raw text
  // to `asRecords`, which splits it. Content-type parsers are plugin-scoped, so this
  // does not change how the rest of the API reads bodies.
  app.addContentTypeParser(
    ['application/x-ndjson', 'application/ndjson', 'text/plain'],
    { parseAs: 'string', bodyLimit: config.TELEMETRY_BODY_MAX_BYTES },
    (_req, body, done) => done(null, body),
  )

  // O1: OTLP/protobuf is the OTel SDK default (`http/protobuf`). The parser only
  // buffers — the route decodes after authenticating, so a Buffer body is the signal
  // that this request wants a protobuf answer too.
  app.addContentTypeParser(
    ['application/x-protobuf', 'application/protobuf'],
    { parseAs: 'buffer', bodyLimit: config.TELEMETRY_BODY_MAX_BYTES },
    (_req, body, done) => done(null, body),
  )

  // gzip is the default for OTLP/HTTP and common for log shippers. Fastify does not
  // inflate bodies, so the payload stream is swapped before any parser sees it — and
  // every body, compressed or not, passes a byte counter on the way (O2).
  app.addHook('preParsing', async (req, _reply, payload) => {
    const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase()
    const inflate = encoding === 'gzip' || encoding === 'deflate'
    const source = inflate ? payload.pipe(encoding === 'gzip' ? createGunzip() : createInflate()) : payload

    let bytes = 0
    const counted = new Transform({
      transform(chunk: Buffer, _enc, done) {
        bytes += chunk.length
        done(null, chunk)
      },
      flush(done) {
        bodyBytes.set(req, bytes)
        done()
      },
    })
    source.on('error', (err) => counted.destroy(err))
    if (inflate) payload.on('error', (err) => counted.destroy(err))

    if (inflate) {
      // Fastify validates body size against Content-Length, which describes the
      // COMPRESSED bytes — without this the inflated stream always mismatches and
      // every gzipped batch dies with a 400 before parsing.
      const contentLength = Number(req.headers['content-length'])
      if (Number.isFinite(contentLength)) {
        ;(counted as unknown as { receivedEncodedLength: number }).receivedEncodedLength = contentLength
      }
    }
    return source.pipe(counted)
  })
}

/**
 * 429 + Retry-After for shedding and for an O2 limit. The envelope is written here
 * rather than thrown, because the header is the actionable half of the answer and the
 * shared error handler has no reason to know about backpressure. The code says which:
 * `ingest_overloaded` is the platform, `ingest_rate_limited` / `ingest_quota_exceeded`
 * is this workspace. The same 429 answers a protobuf request — OTLP/HTTP specifies 429 +
 * Retry-After as retryable, and exporters read the status.
 */
function reply429(reply: FastifyReply, result: Shed | Limited) {
  const error =
    'shed' in result
      ? { code: 'ingest_overloaded', message: 'Ingest queue is saturated — retry shortly' }
      : { code: result.code, message: result.message }
  return reply.status(429).header('retry-after', String(result.retryAfterSeconds)).send({ error })
}

const refused = (result: IngestResult): result is Shed | Limited => 'shed' in result || 'limited' in result

/** 202 with our counts on enqueue. */
const reply202 = async (reply: FastifyReply, result: IngestResult) =>
  refused(result) ? reply429(reply, result) : reply.status(202).send(result)

const SIGNALS: TelemetrySignal[] = ['logs', 'traces', 'metrics']

/**
 * The three OTLP/HTTP routes under `base` (`/otlp/v1` or, on the ingest process, `/v1`).
 *
 * JSON keeps the shipped answer — 202 with `{ accepted, dropped }` — so no existing
 * client changes. Protobuf gets the OTLP answer: 200, `application/x-protobuf`, an
 * `Export*ServiceResponse` that is zero bytes unless records were shaped away.
 */
function registerOtlpRoutes(app: FastifyInstance, base: string): void {
  for (const signal of SIGNALS) {
    app.post(`${base}/${signal}`, routeOpts, async (req, reply) => {
      const proto = Buffer.isBuffer(req.body)
      const result = await acceptTelemetry({
        authorization: req.headers.authorization,
        signal,
        bytes: bodyBytes.get(req) ?? 0,
        build: (ctx) => otlpDocs(signal, proto ? decodeOtlp(signal, req.body as Buffer) : req.body, ctx),
        log: req.log,
      })
      if (!proto) return reply202(reply, result)
      if (refused(result)) return reply429(reply, result)
      return reply
        .status(200)
        .header('content-type', 'application/x-protobuf')
        .send(encodeOtlpResponse(signal, result.dropped))
    })
  }
}

export async function telemetryIngestRoutes(app: FastifyInstance): Promise<void> {
  registerBodyHandling(app)

  // ---- plain batch ---------------------------------------------------------------------

  app.post('/telemetry/logs', routeOpts, async (req, reply) =>
    reply202(
      reply,
      await acceptTelemetry({
        authorization: req.headers.authorization,
        signal: 'logs',
        bytes: bodyBytes.get(req) ?? 0,
        build: (ctx) => {
          const records = asRecords(req.body)
          const docs: TelemetryDoc[] = []
          for (const record of records) {
            const parsed = rawLogRecordSchema.safeParse(record)
            if (!parsed.success) continue
            docs.push(normalizeRawLog(parsed.data as RawLogRecord, ctx))
          }
          return { docs, received: records.length }
        },
        log: req.log,
      }),
    ),
  )

  // ---- OTLP/HTTP (JSON + protobuf) ------------------------------------------------------
  //
  // Mounted at /otlp so the full paths keep the OTLP `/v1/<signal>` suffix under the
  // /api/v1 prefix (`/api/v1/otlp/v1/logs`, not `/api/v1/v1/logs`) — so
  // `OTEL_EXPORTER_OTLP_ENDPOINT=<ingest url>/otlp` is the entire client configuration.

  registerOtlpRoutes(app, '/otlp/v1')
}

/**
 * O1 — `/v1/{logs,traces,metrics}` at the root, registered on the INGEST process only,
 * so `OTEL_EXPORTER_OTLP_ENDPOINT=https://otlp.<host>` works with no path at all. The
 * API process never mounts it: a root `/v1` beside `/api/v1` would be a second API.
 */
export async function otlpRootRoutes(app: FastifyInstance): Promise<void> {
  registerBodyHandling(app)
  registerOtlpRoutes(app, '/v1')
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
