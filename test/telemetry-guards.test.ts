import { gzipSync } from 'node:zlib'
import * as grpc from '@grpc/grpc-js'
import type { Worker } from 'bullmq'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { workspaceLimits } from '../src/db/schema/workspace-limits.js'
import { closeQueues, createWorker } from '../src/queue/index.js'
import {
  applyDropLabels,
  closeTelemetryGuards,
  compileDropRules,
  globToRegExp,
  invalidateTelemetryLimits,
  secondsUntilUtcMidnight,
  seriesId,
  suspectLabel,
} from '../src/modules/telemetry/guards.js'
import { boundAttributes, normalizeOtlpTraces, TRUNCATED_KEY } from '../src/modules/telemetry/normalize.js'
import { startOtlpGrpcServer, type OtlpGrpcServer } from '../src/modules/telemetry/otlp-grpc.js'
import { decodeRetryDelaySeconds, encodeOtlpRequest, OTLP_SIGNALS } from '../src/modules/telemetry/otlp-proto.js'
import { processTelemetryIngest } from '../src/modules/telemetry/queue.js'
import type { MetricDocument, TraceDocument } from '../src/modules/telemetry/schemas.js'

/**
 * DATADOG_IMPLT_2 O2 — ingest guards.
 *
 * The pure block always runs. The live block needs Postgres (migration 0063) + Redis;
 * nothing here reads Elasticsearch, because every guard decision and counter lives in
 * Redis — which is also why a noisy workspace can be refused without anyone else's
 * ingest being touched, the plan's "done when".
 */

const run = Date.now()
const CTX = { workspaceId: 'ws-1', nodeId: null, receivedAt: Date.parse('2026-08-18T04:11:02.000Z') }

// ---- pure --------------------------------------------------------------------------------

describe('attribute bounds', () => {
  it('returns the same object when nothing is over a bound', () => {
    const attrs = { a: 1, b: 'x'.repeat(100) }
    expect(boundAttributes(attrs)).toBe(attrs)
  })

  it('drops keys past the cap and names them, never silently', () => {
    const attrs = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]))
    const out = boundAttributes(attrs)
    const kept = Object.keys(out).filter((k) => k !== TRUNCATED_KEY)
    expect(kept).toHaveLength(config.TELEMETRY_MAX_ATTRIBUTES)
    expect(out.k0).toBe(0)
    expect(out[`k${config.TELEMETRY_MAX_ATTRIBUTES}`]).toBeUndefined()
    const named = out[TRUNCATED_KEY] as string[]
    expect(named).toHaveLength(65)
    expect(named[0]).toBe(`k${config.TELEMETRY_MAX_ATTRIBUTES}`)
    expect(named[64]).toBe(`+${200 - config.TELEMETRY_MAX_ATTRIBUTES - 64} more`)
  })

  it('clips an oversized value at a UTF-8 boundary', () => {
    const out = boundAttributes({ msg: 'é'.repeat(5_000), ok: true, stack: { frames: 'x'.repeat(10_000) } })
    const msg = out.msg as string
    expect(Buffer.byteLength(msg)).toBeLessThanOrEqual(config.TELEMETRY_MAX_ATTRIBUTE_BYTES)
    expect(msg.endsWith('é')).toBe(true)
    expect(msg).not.toContain('�')
    expect(typeof out.stack).toBe('string')
    expect(out.ok).toBe(true)
    expect(out[TRUNCATED_KEY]).toEqual(['msg', 'stack'])
  })

  it('applies to documents the normalizer builds', () => {
    const [span] = normalizeOtlpTraces(
      {
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: '5b8efff798038103d269b633813fc60c',
                    spanId: 'eee19b7ec3c1b174',
                    name: 'big',
                    attributes: [{ key: 'db.statement', value: { stringValue: 'SELECT '.repeat(4_000) } }],
                  },
                ],
              },
            ],
          },
        ],
      },
      CTX,
    ) as TraceDocument[]
    expect(span!.attributes[TRUNCATED_KEY]).toEqual(['db.statement'])
  })
})

describe('drop rules and label proposals', () => {
  it('matches metric names by glob, literally otherwise', () => {
    const re = globToRegExp('http.server.*')
    expect(re.test('http.server.duration')).toBe(true)
    expect(re.test('httpXserverXduration')).toBe(false)
    expect(globToRegExp('queue.?.depth').test('queue.a.depth')).toBe(true)
  })

  it('strips a matching label only on matching metrics', () => {
    const docs = [
      { metric: 'http.server.count', labels: { request_id: 'a', route: '/x' } },
      { metric: 'db.calls', labels: { request_id: 'b' } },
    ] as unknown as MetricDocument[]
    const removed = applyDropLabels(docs, compileDropRules([{ metric: 'http.server.*', label: 'request_id' }]))
    expect(removed).toBe(1)
    expect(docs[0]!.labels).toEqual({ route: '/x' })
    expect(docs[1]!.labels).toEqual({ request_id: 'b' })
  })

  it('identifies a series by name and label set, independent of label order', () => {
    expect(seriesId('m', { a: 1, b: 'x' })).toBe(seriesId('m', { b: 'x', a: 1 }))
    expect(seriesId('m', { a: 1 })).not.toBe(seriesId('m', { a: 2 }))
  })

  it('proposes only labels with many values AND an id-shaped name or values', () => {
    const many = config.TELEMETRY_CARDINALITY_SUSPECT_MIN
    expect(suspectLabel('request_id', many, [])).toEqual({ suspect: true, reason: 'name' })
    expect(suspectLabel('user.id', many, [])).toEqual({ suspect: true, reason: 'name' })
    expect(suspectLabel('path', many, ['7f1c9a0e-2b4d-4e6f-8a1b-3c5d7e9f0a2b', 'b1e2c3d4-5f6a-4b7c-8d9e-0f1a2b3c4d5e'])).toEqual({
      suspect: true,
      reason: 'values',
    })
    expect(suspectLabel('status', many, ['200', '404'])).toEqual({ suspect: false, reason: null })
    expect(suspectLabel('request_id', 5, [])).toEqual({ suspect: false, reason: null })
  })
})

// ---- live --------------------------------------------------------------------------------

let app: FastifyInstance
let ingestWorker: Worker | null = null

interface Actor {
  cookie: string
  workspaceId: string
  token: string
}

async function actor(who: string): Promise<Actor> {
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-guard-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const workspaceId = me.json().workspaces[0].id as string
  const token = await app.inject({
    method: 'POST',
    url: '/api/v1/api-tokens',
    headers: { cookie, 'x-workspace-id': workspaceId },
    payload: { name: `guard-${who}`, scopes: ['ingest:telemetry'] },
  })
  expect(token.statusCode, token.body).toBe(201)
  return { cookie, workspaceId, token: token.json().token }
}

const as = (who: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: who.cookie, 'x-workspace-id': who.workspaceId, ...(opts.headers ?? {}) },
})

const logsBody = (n: number) => ({
  resourceLogs: [
    {
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'guarded' } }] },
      scopeLogs: [
        {
          logRecords: Array.from({ length: n }, (_, i) => ({
            timeUnixNano: `${Date.now()}000000`,
            body: { stringValue: `line ${i}` },
          })),
        },
      ],
    },
  ],
})

const metricsBody = (name: string, points: Array<Record<string, string>>) => ({
  resourceMetrics: [
    {
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'loadgen' } }] },
      scopeMetrics: [
        {
          metrics: [
            {
              name,
              sum: {
                dataPoints: points.map((attrs) => ({
                  asDouble: 1,
                  timeUnixNano: `${Date.now()}000000`,
                  attributes: Object.entries(attrs).map(([key, v]) => ({ key, value: { stringValue: v } })),
                })),
              },
            },
          ],
        },
      ],
    },
  ],
})

const postJson = (who: Actor, url: string, body: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${who.token}`, 'content-type': 'application/json', ...headers },
    payload: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  })

async function setLimits(who: Actor, values: Partial<typeof workspaceLimits.$inferInsert>): Promise<void> {
  await db
    .insert(workspaceLimits)
    .values({ workspaceId: who.workspaceId, ...values })
    .onConflictDoUpdate({ target: workspaceLimits.workspaceId, set: values })
  invalidateTelemetryLimits(who.workspaceId)
}

const usageToday = async (who: Actor) => {
  const res = await app.inject(as(who, { method: 'GET', url: '/api/v1/telemetry/usage?days=1' }))
  expect(res.statusCode, res.body).toBe(200)
  return res.json()
}

const uuid = () => crypto.randomUUID()

let quota: Actor
let bystander: Actor
let rated: Actor
let loadgen: Actor

beforeAll(async () => {
  app = await buildApp()
  ingestWorker = createWorker('telemetry-ingest', processTelemetryIngest, { concurrency: 2 })
  quota = await actor('quota')
  bystander = await actor('bystander')
  rated = await actor('rated')
  loadgen = await actor('loadgen')
})

afterEach(() => {
  config.TELEMETRY_ENFORCE_LIMITS = false
})

afterAll(async () => {
  await ingestWorker?.close()
  await app?.close()
  closeTelemetryGuards()
  await closeQueues()
  await closeDb()
})

describe('usage counters', () => {
  it('counts decoded bytes and records per signal, gzip included', async () => {
    const plain = JSON.stringify(logsBody(3))
    const zipped = JSON.stringify(logsBody(2))
    expect((await postJson(bystander, '/api/v1/otlp/v1/logs', plain)).statusCode).toBe(202)
    const gz = await postJson(bystander, '/api/v1/otlp/v1/logs', gzipSync(zipped), { 'content-encoding': 'gzip' })
    expect(gz.statusCode, gz.body).toBe(202)

    const usage = await usageToday(bystander)
    expect(usage.enforced).toBe(false)
    const today = usage.days[0]
    expect(today.signals.logs.records).toBe(5)
    // decoded bytes, not the compressed Content-Length
    expect(today.signals.logs.bytes).toBe(Buffer.byteLength(plain) + Buffer.byteLength(zipped))
    expect(today.bytes).toBe(today.signals.logs.bytes)
    expect(usage.limits.bytesPerDay).toEqual({ value: config.TELEMETRY_DEFAULT_BYTES_PER_DAY, source: 'default' })
  })
})

describe('quota and rate limits', () => {
  it('with enforcement off, an over-quota batch is admitted and the refusal is only tallied', async () => {
    await setLimits(quota, { telemetryBytesPerDay: 1 })
    const res = await postJson(quota, '/api/v1/otlp/v1/logs', logsBody(1))
    expect(res.statusCode, res.body).toBe(202)
    const usage = await usageToday(quota)
    expect(usage.limits.bytesPerDay).toEqual({ value: 1, source: 'workspace' })
    expect(usage.days[0].wouldRefuse.ingest_quota_exceeded.logs).toBe(1)
    expect(usage.days[0].refused).toEqual({})
  })

  it('with enforcement on, the workspace over its byte quota gets 429 and another workspace does not', async () => {
    config.TELEMETRY_ENFORCE_LIMITS = true
    const refused = await postJson(quota, '/api/v1/otlp/v1/logs', logsBody(1))
    expect(refused.statusCode).toBe(429)
    expect(refused.json().error.code).toBe('ingest_quota_exceeded')
    const retryAfter = Number(refused.headers['retry-after'])
    expect(Math.abs(retryAfter - secondsUntilUtcMidnight(Date.now()))).toBeLessThan(10)

    const other = await postJson(bystander, '/api/v1/otlp/v1/logs', logsBody(1))
    expect(other.statusCode, other.body).toBe(202)

    const usage = await usageToday(quota)
    expect(usage.enforced).toBe(true)
    expect(usage.days[0].refused.ingest_quota_exceeded.logs).toBe(1)
  })

  it('refuses a burst past the records bucket with ingest_rate_limited', async () => {
    config.TELEMETRY_ENFORCE_LIMITS = true
    // 1 record/s with a 10s burst: ten records fit, the next five must wait five seconds
    await setLimits(rated, { telemetryRecordsPerSecond: 1 })
    expect((await postJson(rated, '/api/v1/otlp/v1/logs', logsBody(10))).statusCode).toBe(202)
    const refused = await postJson(rated, '/api/v1/otlp/v1/logs', logsBody(5))
    expect(refused.statusCode).toBe(429)
    expect(refused.json().error.code).toBe('ingest_rate_limited')
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(4)
    // buckets are per signal: traces were never spent
    const traces = await postJson(rated, '/api/v1/otlp/v1/traces', { resourceSpans: [] })
    expect(traces.statusCode, traces.body).toBe(202)
  })

  it('answers a limited gRPC export with RESOURCE_EXHAUSTED carrying RetryInfo', async () => {
    config.TELEMETRY_ENFORCE_LIMITS = true
    let server: OtlpGrpcServer | null = null
    let client: grpc.Client | null = null
    try {
      server = await startOtlpGrpcServer({ host: '127.0.0.1', port: 0, log: app.log })
      client = new grpc.Client(`127.0.0.1:${server.port}`, grpc.credentials.createInsecure())
      const body = encodeOtlpRequest('logs', logsBody(5))
      const metadata = new grpc.Metadata()
      metadata.set('authorization', `Bearer ${quota.token}`)
      const err = await new Promise<grpc.ServiceError | null>((resolve) =>
        client!.makeUnaryRequest(
          OTLP_SIGNALS.logs.grpcPath,
          (v: Buffer) => v,
          (v: Buffer) => v,
          body,
          metadata,
          { deadline: Date.now() + 10_000 },
          (e) => resolve(e),
        ),
      )
      expect(err?.code).toBe(grpc.status.RESOURCE_EXHAUSTED)
      const [details] = err!.metadata.get('grpc-status-details-bin')
      expect(Buffer.isBuffer(details)).toBe(true)
      expect(decodeRetryDelaySeconds(details as Buffer)).toBeGreaterThan(0)
    } finally {
      client?.close()
      await server?.close()
    }
  })
})

describe('metric cardinality', () => {
  it('names request_id when a load generator mints one per point', async () => {
    const points = Array.from({ length: 150 }, () => ({ request_id: uuid(), route: '/checkout' }))
    const res = await postJson(loadgen, '/api/v1/otlp/v1/metrics', metricsBody('http.request.count', points))
    expect(res.statusCode, res.body).toBe(202)

    const card = await app.inject(as(loadgen, { method: 'GET', url: '/api/v1/telemetry/cardinality' }))
    expect(card.statusCode, card.body).toBe(200)
    const top = card.json().metrics[0]
    expect(top.metric).toBe('http.request.count')
    expect(top.series).toBeGreaterThanOrEqual(145)
    const requestId = top.labels.find((l: { key: string }) => l.key === 'request_id')
    expect(requestId).toMatchObject({ suspect: true, reason: 'name', dropped: false })
    expect(requestId.values).toBeGreaterThanOrEqual(145)
    expect(requestId.sample.length).toBeGreaterThan(0)
    const route = top.labels.find((l: { key: string }) => l.key === 'route')
    expect(route).toMatchObject({ values: 1, suspect: false })
  })

  it('warns past the soft series limit and drops nothing', async () => {
    await setLimits(loadgen, { metricSeriesPerDay: 50 })
    const card = (await app.inject(as(loadgen, { method: 'GET', url: '/api/v1/telemetry/cardinality' }))).json()
    expect(card).toMatchObject({ limit: 50, exceeded: true })
    expect(card.estimate).toBeGreaterThanOrEqual(145)
    expect((await usageToday(loadgen)).days[0].signals.metrics.records).toBe(150)
  })

  it('a drop rule strips the label before it is counted', async () => {
    const put = await app.inject(
      as(loadgen, {
        method: 'PUT',
        url: '/api/v1/telemetry/drop-labels',
        payload: { rules: [{ metric: 'http.request.*', label: 'request_id' }, { metric: 'http.request.*', label: 'request_id' }] },
      }),
    )
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().rules).toEqual([{ metric: 'http.request.*', label: 'request_id' }])

    const points = Array.from({ length: 50 }, () => ({ request_id: uuid(), route: '/checkout' }))
    expect((await postJson(loadgen, '/api/v1/otlp/v1/metrics', metricsBody('http.request.latency', points))).statusCode).toBe(202)

    const card = (await app.inject(as(loadgen, { method: 'GET', url: '/api/v1/telemetry/cardinality' }))).json()
    const latency = card.metrics.find((m: { metric: string }) => m.metric === 'http.request.latency')
    expect(latency.series).toBe(1)
    expect(latency.labels.map((l: { key: string }) => l.key)).not.toContain('request_id')
    const count = card.metrics.find((m: { metric: string }) => m.metric === 'http.request.count')
    expect(count.labels.find((l: { key: string }) => l.key === 'request_id').dropped).toBe(true)
  })

  it('validates drop rules and requires a session to change them', async () => {
    const bad = await app.inject(
      as(loadgen, { method: 'PUT', url: '/api/v1/telemetry/drop-labels', payload: { rules: [{ metric: 'no spaces', label: 'x' }] } }),
    )
    expect(bad.statusCode).toBe(400)
    const anon = await app.inject({ method: 'PUT', url: '/api/v1/telemetry/drop-labels', payload: { rules: [] } })
    expect(anon.statusCode).toBe(401)
    const list = await app.inject(as(loadgen, { method: 'GET', url: '/api/v1/telemetry/drop-labels' }))
    expect(list.json().rules).toEqual([{ metric: 'http.request.*', label: 'request_id' }])
  })
})
