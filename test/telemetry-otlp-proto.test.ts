import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import * as grpc from '@grpc/grpc-js'
import type { Worker } from 'bullmq'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { buildIngestApp } from '../src/ingest.js'
import { closeQueues, createWorker, getQueue } from '../src/queue/index.js'
import { normalizeOtlpLogs, normalizeOtlpMetrics, normalizeOtlpTraces } from '../src/modules/telemetry/normalize.js'
import { startOtlpGrpcServer, type OtlpGrpcServer } from '../src/modules/telemetry/otlp-grpc.js'
import {
  decodeOtlp,
  decodeOtlpResponse,
  encodeOtlpRequest,
  OTLP_SIGNALS,
} from '../src/modules/telemetry/otlp-proto.js'
import { processTelemetryIngest } from '../src/modules/telemetry/queue.js'
import { LOG_INDEX, TRACE_INDEX, type TelemetrySignal } from '../src/modules/telemetry/store.js'
import type { LogDocument, MetricDocument, TraceDocument } from '../src/modules/telemetry/schemas.js'

/**
 * DATADOG_IMPLT_2 O1 — OTLP protobuf over HTTP and OTLP/gRPC.
 *
 * The fixtures in `test/fixtures/otlp` were exported by the REAL OpenTelemetry SDKs, not
 * hand-built: `node-*` by @opentelemetry/otlp-transformer's Protobuf*Serializer and
 * Json*Serializer over the same spans/logs/metrics, `python-*` by the Python SDK's OTLP
 * encoders (what a Litestar app ships) with the JSON side being that message's proto3
 * JSON mapping — base64 ids, string int64s and enum NAMES. The parity block is the
 * decision D15 gate: protobuf must produce the documents OTLP/JSON already produces.
 *
 * The pure block always runs. The HTTP and gRPC blocks need Postgres + Redis, and the
 * assertions that read documents back self-skip when Elasticsearch is down.
 */

const run = Date.now()
const CTX = { workspaceId: 'ws-1', nodeId: 'node-1', receivedAt: Date.parse('2026-08-18T04:11:02.000Z') }

const fixture = (name: string): Buffer => readFileSync(new URL(`./fixtures/otlp/${name}`, import.meta.url))
const fixtureJson = (name: string): unknown => JSON.parse(fixture(name).toString('utf8'))

const NORMALIZE: Record<TelemetrySignal, (payload: unknown, ctx: typeof CTX) => unknown[]> = {
  logs: normalizeOtlpLogs,
  traces: normalizeOtlpTraces,
  metrics: normalizeOtlpMetrics,
}
const SIGNALS: TelemetrySignal[] = ['logs', 'traces', 'metrics']

const b64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64')

// ---- pure: decode parity ----------------------------------------------------------------

describe('protobuf decodes to the documents OTLP/JSON produces', () => {
  for (const sdk of ['node', 'python']) {
    for (const signal of SIGNALS) {
      it(`${sdk} SDK — ${signal}`, () => {
        const normalize = NORMALIZE[signal]
        const fromProto = normalize(decodeOtlp(signal, fixture(`${sdk}-${signal}.pb`)), CTX)
        const fromJson = normalize(fixtureJson(`${sdk}-${signal}.json`), CTX)
        expect(fromProto.length).toBeGreaterThan(0)
        expect(fromProto).toEqual(fromJson)
      })
    }
  }

  it('keeps ids, kinds, statuses, nanos and typed attributes through the wire format', () => {
    const spans = normalizeOtlpTraces(decodeOtlp('traces', fixture('node-traces.pb')), CTX)
    expect(spans).toHaveLength(3)
    const root = spans.find((s) => s.name === 'POST /checkout') as TraceDocument
    const charge = spans.find((s) => s.name === 'charge card') as TraceDocument
    const render = spans.find((s) => s.name === 'render') as TraceDocument

    expect(root.trace_id).toMatch(/^[0-9a-f]{32}$/)
    expect(root.span_id).toMatch(/^[0-9a-f]{16}$/)
    expect(root.parent_span_id).toBeNull()
    expect(charge.trace_id).toBe(root.trace_id)
    expect(charge.parent_span_id).toBe(root.span_id)

    expect(root.kind).toBe('server')
    expect(charge.kind).toBe('client')
    expect(render.kind).toBe('internal')
    expect(charge.status).toBe('error')
    expect(charge.statusMessage).toBe('card declined')
    expect(render.status).toBe('ok')
    expect(root.status).toBe('unset')

    // fixed64 nanos → exact milliseconds (a double would round sub-ms digits into ms)
    expect(charge.startTime).toBe('2026-08-18T04:11:00.010Z')
    expect(charge.durationMs).toBe(45)
    expect(charge.events?.[0]).toMatchObject({ name: 'exception' })

    expect(root['service.name']).toBe('checkout-api')
    expect(root.environment).toBe('production')
    expect(root.attributes).toMatchObject({
      'http.request.method': 'POST',
      'http.response.status_code': 500,
      retry: false,
      ratio: 0.25,
      tags: ['a', 'b'],
    })
  })

  it('joins a Python log to the span it was emitted inside', () => {
    const spans = normalizeOtlpTraces(decodeOtlp('traces', fixture('python-traces.pb')), CTX)
    const logs = normalizeOtlpLogs(decodeOtlp('logs', fixture('python-logs.pb')), CTX) as LogDocument[]
    const db = spans.find((s) => s.name === 'SELECT orders') as TraceDocument
    const failed = logs.find((l) => l.body === 'order lookup failed') as LogDocument

    expect(db.kind).toBe('client')
    expect(db.status).toBe('error')
    expect(failed.severity).toBe('ERROR')
    expect(failed.trace_id).toBe(db.trace_id)
    expect(failed.span_id).toBe(db.span_id)
    expect(failed['service.name']).toBe('orders-litestar')
    // a JSON string body still has its fields extracted, whichever encoding carried it
    const slow = logs.find((l) => l.body.includes('slow query')) as LogDocument
    expect(slow.severity).toBe('WARN')
    expect(slow.attributes).toMatchObject({ event: 'slow query', ms: 812 })
  })

  it('maps counters, gauges and histograms onto ibrahim-metrics', () => {
    const points = normalizeOtlpMetrics(decodeOtlp('metrics', fixture('node-metrics.pb')), CTX) as MetricDocument[]
    const byName = (metric: string) => points.find((p) => p.metric === metric)
    expect(byName('http.server.requests')?.value).toBe(7)
    expect(byName('http.server.requests')?.labels).toMatchObject({ route: '/checkout', service: 'checkout-api' })
    expect(byName('queue.depth')?.value).toBe(-3)
    expect(byName('cpu.temp')?.value).toBe(61.5)
    expect(byName('http.server.duration.count')?.value).toBe(2)
    expect(byName('http.server.duration.sum')?.value).toBe(92.5)
  })

  it('names a body that is not an OTLP message instead of returning nothing', () => {
    expect(() => decodeOtlp('traces', Buffer.from([0x0a, 0x05, 0x01]))).toThrow(/ExportTraceServiceRequest/)
  })

  it('decodes an empty body as an empty export, which is valid protobuf', () => {
    expect(normalizeOtlpLogs(decodeOtlp('logs', Buffer.alloc(0)), CTX)).toEqual([])
  })
})

// ---- live: HTTP + gRPC -----------------------------------------------------------------

let app: FastifyInstance
let ingestApp: FastifyInstance
let esUp = false
let ingestWorker: Worker | null = null

interface Actor {
  cookie: string
  workspaceId: string
}
let owner: Actor
let agentToken = ''
let apiToken = ''

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

async function settleIngest(timeoutMs = 15_000): Promise<void> {
  const queue = getQueue('telemetry-ingest')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const [waiting, active, delayed] = await Promise.all([
      queue.getWaitingCount(),
      queue.getActiveCount(),
      queue.getDelayedCount(),
    ])
    if (waiting + active + delayed === 0) break
    if (Date.now() > deadline) break
    await new Promise((r) => setTimeout(r, 200))
  }
  await esClient.indices.refresh({ index: `${LOG_INDEX},${TRACE_INDEX}` }).catch(() => {})
}

async function tracesFor(filter: Record<string, unknown>[]): Promise<TraceDocument[]> {
  const res = await esClient.search<TraceDocument>({
    index: TRACE_INDEX,
    size: 50,
    query: { bool: { filter: [{ term: { workspaceId: owner.workspaceId } }, ...filter] } },
  })
  return res.hits.hits.map((h) => h._source as TraceDocument)
}

/** A saturated queue without filling one: depth ≥ 0 is always true. */
async function withSaturatedQueue<T>(fn: () => Promise<T>): Promise<T> {
  const previous = config.TELEMETRY_QUEUE_MAX
  config.TELEMETRY_QUEUE_MAX = 0
  try {
    return await fn()
  } finally {
    config.TELEMETRY_QUEUE_MAX = previous
  }
}

beforeAll(async () => {
  app = await buildApp()
  ingestApp = await buildIngestApp()
  ingestWorker = createWorker('telemetry-ingest', processTelemetryIngest, { concurrency: 2 })

  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-otlp@example.com`, password: 'correct-horse-battery', name: 'otlp' },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  owner = { cookie, workspaceId: me.json().workspaces[0].id }

  const node = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `otlp-${run}` } }))
  expect(node.statusCode, node.body).toBe(201)
  const enrolled = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: node.json().joinToken, agentVersion: '2.4.0' },
  })
  expect(enrolled.statusCode, enrolled.body).toBe(201)
  agentToken = enrolled.json().agentToken

  const token = await app.inject(
    asOwner({ method: 'POST', url: '/api/v1/api-tokens', payload: { name: `otlp-${run}`, scopes: ['ingest:telemetry'] } }),
  )
  expect(token.statusCode, token.body).toBe(201)
  apiToken = token.json().token

  esUp = await fetch(`${config.ES_URL}/_cluster/health`)
    .then((r) => r.ok)
    .catch(() => false)
  if (esUp) await bootstrapEventStore()
})

afterAll(async () => {
  await ingestWorker?.close()
  await ingestApp?.close()
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('OTLP/HTTP protobuf', () => {
  const post = (target: FastifyInstance, url: string, payload: Buffer, headers: Record<string, string> = {}) =>
    target.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/x-protobuf', ...headers },
      payload,
    })

  it('answers 200 with an empty Export*ServiceResponse, as the OTLP spec says', async () => {
    for (const signal of SIGNALS) {
      const res = await post(app, `/api/v1/otlp/v1/${signal}`, fixture(`node-${signal}.pb`))
      expect(res.statusCode, res.body).toBe(200)
      expect(res.headers['content-type']).toMatch(/^application\/x-protobuf/)
      expect(res.rawPayload.length).toBe(0)
    }
  })

  it('inflates gzip before decoding — the exporter default', async () => {
    const res = await post(app, '/api/v1/otlp/v1/logs', gzipSync(fixture('python-logs.pb')), { 'content-encoding': 'gzip' })
    expect(res.statusCode, res.body).toBe(200)
  })

  it('reports a shaped-away span as partial_success rather than a silent 200', async () => {
    const body = encodeOtlpRequest('traces', {
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                { traceId: b64('5b8efff798038103d269b633813fc60c'), spanId: b64('eee19b7ec3c1b174'), name: 'kept' },
                { traceId: b64('5b8efff798038103d269b633813fc60c'), name: 'no span id' },
              ],
            },
          ],
        },
      ],
    })
    const res = await post(app, '/api/v1/otlp/v1/traces', body)
    expect(res.statusCode, res.body).toBe(200)
    const decoded = decodeOtlpResponse('traces', res.rawPayload) as {
      partialSuccess?: { rejectedSpans?: string; errorMessage?: string }
    }
    expect(decoded.partialSuccess?.rejectedSpans).toBe('1')
    expect(decoded.partialSuccess?.errorMessage).toBeTruthy()
  })

  it('authenticates before it decodes anything', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/otlp/v1/traces',
      headers: { 'content-type': 'application/x-protobuf' },
      payload: Buffer.from([0x0a, 0x05, 0x01]),
    })
    expect(res.statusCode).toBe(401)
  })

  it('keeps OTLP/JSON on its shipped 202 answer', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/otlp/v1/traces',
      headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
      payload: fixture('node-traces.json').toString('utf8'),
    })
    expect(res.statusCode, res.body).toBe(202)
    expect(res.json()).toEqual({ accepted: 3, dropped: 0 })
  })

  it('mounts /v1/<signal> at the root of the ingest process, and only there', async () => {
    const ingest = await post(ingestApp, '/v1/metrics', fixture('python-metrics.pb'))
    expect(ingest.statusCode, ingest.body).toBe(200)
    const prefixed = await post(ingestApp, '/api/v1/otlp/v1/metrics', fixture('python-metrics.pb'))
    expect(prefixed.statusCode, prefixed.body).toBe(200)
    const api = await post(app, '/v1/metrics', fixture('python-metrics.pb'))
    expect(api.statusCode).toBe(404)
  })

  it('sheds a protobuf export with 429 + Retry-After', async () => {
    const res = await withSaturatedQueue(() => post(app, '/api/v1/otlp/v1/traces', fixture('node-traces.pb')))
    expect(res.statusCode).toBe(429)
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0)
  })

  it('lands protobuf spans in ibrahim-traces, stamped with the agent node', async () => {
    if (!esUp) return
    await settleIngest()
    const spans = await tracesFor([{ term: { 'service.name': 'checkout-api' } }, { term: { name: 'charge card' } }])
    expect(spans.length).toBeGreaterThan(0)
    expect(spans[0]!.status).toBe('error')
    expect(spans[0]!.nodeId).toBeTruthy()
  })

  it('advertises the endpoint an SDK should be given, and the gRPC one beside it', async () => {
    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/telemetry/ingest' }))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    // the SDK appends /v1/<signal>, so the endpoint must be the parent of those paths
    expect(`${body.otlpEndpoint}/v1/traces`).toBe(body.endpoints.traces)
    expect(body.grpc).toMatch(new RegExp(`:${config.INGEST_GRPC_PORT}$`))
  })
})

describe('OTLP/gRPC', () => {
  let server: OtlpGrpcServer
  let client: grpc.Client
  const raw = (value: Buffer) => value

  const exportCall = (signal: TelemetrySignal, body: Buffer, token?: string) =>
    new Promise<{ err: grpc.ServiceError | null; res?: Buffer }>((resolve) => {
      const metadata = new grpc.Metadata()
      if (token) metadata.set('authorization', `Bearer ${token}`)
      client.makeUnaryRequest(
        OTLP_SIGNALS[signal].grpcPath,
        raw,
        raw,
        body,
        metadata,
        { deadline: Date.now() + 10_000 },
        (err, res) => resolve({ err, res }),
      )
    })

  beforeAll(async () => {
    server = await startOtlpGrpcServer({ host: '127.0.0.1', port: 0, log: app.log })
    // gzip on the channel: grpc-js inflates on the server side without any handler code
    client = new grpc.Client(`127.0.0.1:${server.port}`, grpc.credentials.createInsecure(), {
      'grpc.default_compression_algorithm': 2,
    })
  })

  afterAll(async () => {
    client?.close()
    await server?.close()
  })

  it('round-trips every signal with a workspace ingest token', async () => {
    for (const signal of SIGNALS) {
      const { err, res } = await exportCall(signal, fixture(`python-${signal}.pb`), apiToken)
      expect(err, err?.details).toBeNull()
      expect(res?.length).toBe(0)
    }
  })

  it('refuses a missing or bad credential with UNAUTHENTICATED', async () => {
    const missing = await exportCall('traces', fixture('python-traces.pb'))
    expect(missing.err?.code).toBe(grpc.status.UNAUTHENTICATED)
    const bogus = await exportCall('traces', fixture('python-traces.pb'), 'ibragent_nope')
    expect(bogus.err?.code).toBe(grpc.status.UNAUTHENTICATED)
  })

  it('refuses a malformed message with INVALID_ARGUMENT, which exporters do not retry', async () => {
    const { err } = await exportCall('logs', Buffer.from([0x0a, 0x05, 0x01]), apiToken)
    expect(err?.code).toBe(grpc.status.INVALID_ARGUMENT)
  })

  it('sheds with UNAVAILABLE, which exporters do retry', async () => {
    const { err } = await withSaturatedQueue(() => exportCall('traces', fixture('python-traces.pb'), apiToken))
    expect(err?.code).toBe(grpc.status.UNAVAILABLE)
  })

  it('lands gRPC spans in ibrahim-traces with no node, as a direct exporter', async () => {
    if (!esUp) return
    await settleIngest()
    const spans = await tracesFor([{ term: { 'service.name': 'orders-litestar' } }])
    const db = spans.find((s) => s.name === 'SELECT orders')
    expect(db, 'span should be searchable').toBeTruthy()
    expect(db!.nodeId).toBeNull()
    expect(db!.environment).toBe('staging')
  })
})
