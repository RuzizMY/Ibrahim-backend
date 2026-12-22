import type { Worker } from 'bullmq'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { parse } from 'yaml'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { workspaceLimits } from '../src/db/schema/workspace-limits.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import {
  ilmDeleteAfter,
  ilmRetentionPolicy,
  ilmRolloverMaxAge,
  lifecycleFor,
  retentionForStream,
  supportsLifecycle,
} from '../src/events/retention.js'
import { validateRetention, withLifecycleName } from '../src/modules/query-proxy/es-retention.js'
import { closeQueues, createWorker, getQueue } from '../src/queue/index.js'
import { renderCollectors } from '../src/modules/telemetry/collectors.js'
import { closeTelemetryGuards, invalidateTelemetryLimits } from '../src/modules/telemetry/guards.js'
import { processTelemetryIngest } from '../src/modules/telemetry/queue.js'
import {
  AGENT_PERCENT_KEY,
  AGENT_SLOW_KEY,
  SAMPLE_RATE_KEY,
  sampleDirectTraces,
  stampAgentSampleRate,
  traceKept,
} from '../src/modules/telemetry/sampling.js'
import { collectorConfigSchema, type CollectorConfig, type TraceDocument } from '../src/modules/telemetry/schemas.js'
import { LOG_READ_INDEX, logStreamFor, TRACE_READ_INDEX } from '../src/modules/telemetry/store.js'

/**
 * DATADOG_IMPLT_2 O3 — retention and sampling.
 *
 * The pure block always runs. The live block needs Postgres (migration 0064) + Redis; the
 * assertions that read Elasticsearch back self-skip when it is down, like the other
 * telemetry suites.
 */

const run = Date.now()
const hex = (n: number, len: number) => n.toString(16).padStart(len, '0').slice(-len)
const randomHex = (len: number) => Array.from({ length: len }, () => Math.floor(Math.random() * 16).toString(16)).join('')

function span(traceId: string, i: number, over: Partial<TraceDocument> = {}): TraceDocument {
  return {
    '@timestamp': new Date().toISOString(),
    workspaceId: 'ws-1',
    nodeId: null,
    trace_id: traceId,
    span_id: hex(i, 16),
    parent_span_id: null,
    name: 'op',
    kind: 'server',
    startTime: new Date().toISOString(),
    endTime: new Date().toISOString(),
    durationMs: 10,
    status: 'unset',
    attributes: {},
    ...over,
  }
}

// ---- pure: retention -----------------------------------------------------------------------

describe('data stream lifecycle', () => {
  it('needs Elasticsearch 8.14 or later', () => {
    expect(supportsLifecycle('8.13.4')).toBe(false)
    expect(supportsLifecycle('8.14.0')).toBe(true)
    expect(supportsLifecycle('8.15.0')).toBe(true)
    expect(supportsLifecycle('9.0.1')).toBe(true)
    expect(supportsLifecycle('7.17.9')).toBe(false)
    expect(supportsLifecycle(undefined)).toBe(false)
    expect(supportsLifecycle('', 'serverless')).toBe(true)
  })

  it('writes blank retention as managed-with-no-delete, so clearing the env removes a retention', () => {
    expect(lifecycleFor('30d')).toEqual({ enabled: true, data_retention: '30d' })
    expect(lifecycleFor('')).toEqual({ enabled: true })
  })

  it('manages the four telemetry/event streams and leaves the run streams alone', () => {
    expect(retentionForStream('ibrahim-logs')).toBe(config.TELEMETRY_RETENTION_LOGS)
    expect(retentionForStream('ibrahim-traces')).toBe(config.TELEMETRY_RETENTION_TRACES)
    expect(retentionForStream('ibrahim-metrics')).toBe(config.TELEMETRY_RETENTION_METRICS)
    expect(retentionForStream('ibrahim-events')).toBe(config.EVENTS_RETENTION)
    expect(retentionForStream('ibrahim-workflow-runs')).toBeUndefined()
  })

  it('routes a workspace to its tier stream, and never mints a stream for a tier nobody configured', () => {
    expect(logStreamFor(null)).toEqual({ stream: 'ibrahim-logs', tier: null, tierUnknown: false })
    expect(logStreamFor('7d')).toEqual({ stream: 'ibrahim-logs-7d', tier: '7d', tierUnknown: false })
    expect(logStreamFor('365d')).toEqual({ stream: 'ibrahim-logs', tier: '365d', tierUnknown: true })
  })

  it('reads through a pattern that covers every tier stream', () => {
    expect(LOG_READ_INDEX).toBe('ibrahim-logs*')
    expect(TRACE_READ_INDEX).toBe('ibrahim-traces*')
  })
})

// ---- pure: server-side sampling -----------------------------------------------------------

describe('ILM fallback below 8.14', () => {
  it('rolls over on an age derived from the retention, the way DSL auto does', () => {
    expect(ilmRolloverMaxAge('12h')).toBe('1h')
    expect(ilmRolloverMaxAge('7d')).toBe('1d')
    expect(ilmRolloverMaxAge('30d')).toBe('7d')
    expect(ilmRolloverMaxAge('365d')).toBe('30d')
    expect(ilmRolloverMaxAge('')).toBe('30d')
  })

  it('deletes after the retention, and keep-forever is a policy with no delete phase', () => {
    const p = ilmRetentionPolicy('30d')
    expect(p.phases.delete).toEqual({ min_age: '30d', actions: { delete: {} } })
    expect(ilmDeleteAfter(p)).toBe('30d')
    const forever = ilmRetentionPolicy('')
    expect(forever.phases.delete).toBeUndefined()
    expect(forever.phases.hot?.actions).toHaveProperty('rollover')
    expect(ilmDeleteAfter(forever)).toBeNull()
  })

  it('reads a delete phase without a delete action as keeping everything', () => {
    expect(ilmDeleteAfter({ phases: { delete: { min_age: '5d', actions: {} } } })).toBeNull()
  })

  it('accepts a positive duration or null, nothing else', () => {
    expect(validateRetention('30d')).toBe('30d')
    expect(validateRetention(null)).toBe('')
    expect(() => validateRetention('30 days')).toThrow()
    expect(() => validateRetention('10s')).toThrow()
    expect(() => validateRetention('-1')).toThrow()
  })

  it('writes index.lifecycle.name into template settings once, whichever spelling was there', () => {
    expect(withLifecycleName(undefined, 'p')).toEqual({ index: { lifecycle: { name: 'p' } } })
    expect(
      withLifecycleName({ 'index.lifecycle.name': 'old', index: { number_of_shards: '1', lifecycle: { name: 'x' } } }, 'p'),
    ).toEqual({ index: { number_of_shards: '1', lifecycle: { name: 'p' } } })
  })
})

describe('direct OTLP sampling', () => {
  it('decides per trace, deterministically, at roughly the configured rate', () => {
    const ids = Array.from({ length: 20_000 }, () => randomHex(32))
    const kept = ids.filter((id) => traceKept(id, 10)).length / ids.length
    expect(kept).toBeGreaterThan(0.085)
    expect(kept).toBeLessThan(0.115)
    for (const id of ids.slice(0, 100)) expect(traceKept(id, 10)).toBe(traceKept(id, 10))
    expect(traceKept(ids[0]!, 100)).toBe(true)
    expect(traceKept(ids[0]!, 0)).toBe(false)
  })

  it('keeps 100% of error spans and whole traces otherwise, stamping the rate it applied', () => {
    const docs: TraceDocument[] = []
    let errors = 0
    for (let t = 0; t < 2_000; t++) {
      const traceId = randomHex(32)
      docs.push(span(traceId, 1), span(traceId, 2))
      if (t % 10 === 0) {
        docs.push(span(traceId, 3, { status: 'error' }))
        errors++
      }
    }
    const { docs: kept, sampled } = sampleDirectTraces(docs, 10)
    expect(kept.length + sampled).toBe(docs.length)
    expect(kept.filter((d) => d.status === 'error')).toHaveLength(errors)
    for (const d of kept) expect(d.attributes[SAMPLE_RATE_KEY]).toBe(d.status === 'error' ? 1 : 0.1)

    // every non-error span of a kept trace is kept: a trace is never half-sampled
    const byTrace = new Map<string, number>()
    for (const d of kept) if (d.status !== 'error') byTrace.set(d.trace_id, (byTrace.get(d.trace_id) ?? 0) + 1)
    for (const count of byTrace.values()) expect(count).toBe(2)
  })

  it('is a no-op at 100%', () => {
    const docs = [span(randomHex(32), 1)]
    expect(sampleDirectTraces(docs, 100)).toEqual({ docs, sampled: 0 })
    expect(docs[0]!.attributes[SAMPLE_RATE_KEY]).toBeUndefined()
  })

  it("stamps an agent's span with rate 1 only where the span proves its trace was always kept", () => {
    const policy = { [AGENT_PERCENT_KEY]: 10, [AGENT_SLOW_KEY]: 500 }
    const error = span('a'.repeat(32), 1, { status: 'error', attributes: { ...policy } })
    const slow = span('b'.repeat(32), 2, { durationMs: 800, attributes: { ...policy } })
    const ordinary = span('c'.repeat(32), 3, { attributes: { ...policy } })
    const unsampled = span('d'.repeat(32), 4, { status: 'error' })
    stampAgentSampleRate([error, slow, ordinary, unsampled])
    expect(error.attributes[SAMPLE_RATE_KEY]).toBe(1)
    expect(slow.attributes[SAMPLE_RATE_KEY]).toBe(1)
    // kept at 10% or at 100% — unknowable from one span, so nothing rather than a guess
    expect(ordinary.attributes[SAMPLE_RATE_KEY]).toBeUndefined()
    expect(unsampled.attributes[SAMPLE_RATE_KEY]).toBeUndefined()
  })
})

// ---- pure: agent tail sampling --------------------------------------------------------------

describe('otelcol tail sampling render', () => {
  const base = (over: Partial<CollectorConfig['otlp']> = {}, platform: CollectorConfig['platform'] = 'linux') =>
    collectorConfigSchema.parse({ platform, otlp: { enabled: true, ...over } })

  it('renders byte-identically when sampling is absent, off, or at 100% — no fleet restart', () => {
    const hash = renderCollectors(base(), 3).hash
    expect(renderCollectors(base({ sampling: { enabled: false, percent: 10, slowMs: null } }), 3).hash).toBe(hash)
    expect(renderCollectors(base({ sampling: { enabled: true, percent: 100, slowMs: 2000 } }), 3).hash).toBe(hash)
  })

  it('adds tail_sampling to the traces pipeline only, after enrichment and before batch', () => {
    const cfg = base({ sampling: { enabled: true, percent: 10, slowMs: 2000 } }, 'kubernetes')
    const doc = parse(renderCollectors(cfg, 4).files['otelcol.yaml']!)
    const pipelines = doc.service.pipelines
    expect(pipelines.traces.processors).toEqual([
      'memory_limiter',
      'k8sattributes',
      'tail_sampling/ibrahim',
      'attributes/ibrahim-sampling',
      'batch',
    ])
    expect(pipelines.logs.processors).not.toContain('tail_sampling/ibrahim')
    expect(pipelines.metrics.processors).not.toContain('tail_sampling/ibrahim')

    const policies = doc.processors['tail_sampling/ibrahim'].policies
    expect(policies.map((p: { type: string }) => p.type)).toEqual(['status_code', 'latency', 'probabilistic'])
    expect(policies[0].status_code.status_codes).toEqual(['ERROR'])
    expect(policies[1].latency.threshold_ms).toBe(2000)
    expect(policies[2].probabilistic.sampling_percentage).toBe(10)
    expect(doc.processors['attributes/ibrahim-sampling'].actions).toEqual([
      { key: AGENT_PERCENT_KEY, value: 10, action: 'upsert' },
      { key: AGENT_SLOW_KEY, value: 2000, action: 'upsert' },
    ])
  })

  it('at 0% keeps errors (and slow traces) only — no probabilistic policy', () => {
    const doc = parse(renderCollectors(base({ sampling: { enabled: true, percent: 0, slowMs: null } }), 5).files['otelcol.yaml']!)
    expect(doc.processors['tail_sampling/ibrahim'].policies.map((p: { name: string }) => p.name)).toEqual(['keep-errors'])
  })

  it('refuses a sampling policy on a host whose OTLP receiver is off', () => {
    const res = collectorConfigSchema.safeParse({ otlp: { enabled: false, sampling: { enabled: true, percent: 10 } } })
    expect(res.success).toBe(false)
  })
})

// ---- live ---------------------------------------------------------------------------------

let app: FastifyInstance
let ingestWorker: Worker | null = null
let esUp = false

interface Actor {
  cookie: string
  workspaceId: string
  token: string
}

async function actor(who: string): Promise<Actor> {
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-o3-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  const cookie = reg.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const workspaceId = me.json().workspaces[0].id as string
  const token = await app.inject({
    method: 'POST',
    url: '/api/v1/api-tokens',
    headers: { cookie, 'x-workspace-id': workspaceId },
    payload: { name: `o3-${who}`, scopes: ['ingest:telemetry'] },
  })
  expect(token.statusCode, token.body).toBe(201)
  return { cookie, workspaceId, token: token.json().token }
}

const as = (who: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: who.cookie, 'x-workspace-id': who.workspaceId, ...(opts.headers ?? {}) },
})

const postJson = (who: Actor, url: string, body: unknown) =>
  app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${who.token}`, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  })

/** `traces` traces of two spans each; every fifth has an error on its second span. */
function tracesBody(traceIds: string[]) {
  const now = BigInt(Date.now()) * 1_000_000n
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'sampled-api' } }] },
        scopeSpans: [
          {
            spans: traceIds.flatMap((traceId, t) => [
              { traceId, spanId: hex(t * 2 + 1, 16), name: 'GET /', kind: 2, startTimeUnixNano: `${now}`, endTimeUnixNano: `${now + 5_000_000n}` },
              {
                traceId,
                spanId: hex(t * 2 + 2, 16),
                parentSpanId: hex(t * 2 + 1, 16),
                name: 'db',
                kind: 3,
                startTimeUnixNano: `${now}`,
                endTimeUnixNano: `${now + 2_000_000n}`,
                ...(t % 5 === 0 ? { status: { code: 2, message: 'boom' } } : {}),
              },
            ]),
          },
        ],
      },
    ],
  }
}

const logsBody = (n: number) => ({
  resourceLogs: [
    {
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'tiered' } }] },
      scopeLogs: [{ logRecords: Array.from({ length: n }, (_, i) => ({ timeUnixNano: `${Date.now()}000000`, body: { stringValue: `tiered ${i}` } })) }],
    },
  ],
})

async function settleIngest(timeoutMs = 15_000): Promise<void> {
  const queue = getQueue('telemetry-ingest')
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const [waiting, active, delayed] = await Promise.all([queue.getWaitingCount(), queue.getActiveCount(), queue.getDelayedCount()])
    if (waiting + active + delayed === 0 || Date.now() > deadline) break
    await new Promise((r) => setTimeout(r, 200))
  }
  await esClient.indices.refresh({ index: `${LOG_READ_INDEX},${TRACE_READ_INDEX}` }).catch(() => {})
}

let sampler: Actor
let tiered: Actor

beforeAll(async () => {
  app = await buildApp()
  ingestWorker = createWorker('telemetry-ingest', processTelemetryIngest, { concurrency: 2 })
  sampler = await actor('sampler')
  tiered = await actor('tiered')
  esUp = await fetch(`${config.ES_URL}/_cluster/health`)
    .then((r) => r.ok)
    .catch(() => false)
  if (esUp) await bootstrapEventStore()
})

afterAll(async () => {
  await ingestWorker?.close()
  await app?.close()
  closeTelemetryGuards()
  await closeQueues()
  await closeDb()
})

describe('server-side sampling policy', () => {
  it('is admin-written, and a 10% sampled service still stores 100% of its error spans', async () => {
    const put = await app.inject(as(sampler, { method: 'PUT', url: '/api/v1/telemetry/sampling', payload: { tracePercent: 10 } }))
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().traces.percent).toBe(10)

    const traceIds = Array.from({ length: 400 }, () => randomHex(32))
    const res = await postJson(sampler, '/api/v1/otlp/v1/traces', tracesBody(traceIds))
    expect(res.statusCode, res.body).toBe(202)
    const body = res.json()

    const errorTraces = traceIds.filter((_, t) => t % 5 === 0)
    const expectedKept = traceIds.reduce((n, id, t) => n + (traceKept(id, 10) ? 2 : t % 5 === 0 ? 1 : 0), 0)
    expect(body.accepted).toBe(expectedKept)
    expect(body.dropped).toBe(0)
    expect(body.accepted + body.sampled).toBe(800)

    if (!esUp) return
    await settleIngest()
    const count = await esClient.count({
      index: TRACE_READ_INDEX,
      query: { bool: { filter: [{ term: { workspaceId: sampler.workspaceId } }, { term: { status: 'error' } }] } },
    })
    expect(count.count).toBe(errorTraces.length)
  })

  it('removing the policy keeps everything again', async () => {
    const put = await app.inject(as(sampler, { method: 'PUT', url: '/api/v1/telemetry/sampling', payload: { tracePercent: null } }))
    expect(put.statusCode, put.body).toBe(200)
    expect(put.json().traces.percent).toBeNull()
    const res = await postJson(sampler, '/api/v1/otlp/v1/traces', tracesBody([randomHex(32), randomHex(32)]))
    expect(res.json()).toEqual({ accepted: 4, dropped: 0 })
  })

  it('refuses a percentage out of range', async () => {
    const put = await app.inject(as(sampler, { method: 'PUT', url: '/api/v1/telemetry/sampling', payload: { tracePercent: 120 } }))
    expect(put.statusCode).toBe(400)
  })
})

describe('retention', () => {
  it('applies the configured retention to the base streams', async () => {
    if (!esUp) return
    // make sure the stream exists, then read what ES says about it
    await esClient.index({ index: 'ibrahim-logs', op_type: 'create', document: { '@timestamp': new Date().toISOString(), workspaceId: 'o3-probe', body: 'probe' } })
    const res = await esClient.indices.getDataLifecycle({ name: 'ibrahim-logs' })
    expect(res.data_streams[0]?.lifecycle?.data_retention).toBe(config.TELEMETRY_RETENTION_LOGS)
  })

  it('writes a tiered workspace to its tier stream, and every read still finds the lines', async () => {
    await db
      .insert(workspaceLimits)
      .values({ workspaceId: tiered.workspaceId, logRetentionTier: '7d' })
      .onConflictDoUpdate({ target: workspaceLimits.workspaceId, set: { logRetentionTier: '7d' } })
    invalidateTelemetryLimits(tiered.workspaceId)

    const res = await postJson(tiered, '/api/v1/otlp/v1/logs', logsBody(3))
    expect(res.statusCode, res.body).toBe(202)

    const retention = await app.inject(as(tiered, { method: 'GET', url: '/api/v1/telemetry/retention' }))
    expect(retention.statusCode, retention.body).toBe(200)
    const r = retention.json()
    expect(r.logs).toMatchObject({ tier: '7d', tierUnknown: false, stream: 'ibrahim-logs-7d', configured: '7d' })
    expect(r.signals.map((s: { signal: string }) => s.signal)).toEqual(['logs', 'traces', 'metrics', 'events'])

    if (!esUp) return
    await settleIngest()
    const inTier = await esClient.count({ index: 'ibrahim-logs-7d', query: { term: { workspaceId: tiered.workspaceId } } })
    expect(inTier.count).toBe(3)
    const lifecycle = await esClient.indices.getDataLifecycle({ name: 'ibrahim-logs-7d' })
    expect(lifecycle.data_streams[0]?.lifecycle?.data_retention).toBe('7d')

    const search = await app.inject(as(tiered, { method: 'POST', url: '/api/v1/telemetry/logs/search', payload: { from: 'now-1h' } }))
    expect(search.statusCode, search.body).toBe(200)
    expect(search.json().total).toBe(3)

    const after = (await app.inject(as(tiered, { method: 'GET', url: '/api/v1/telemetry/retention' }))).json()
    expect(after.tiers.find((t: { tier: string }) => t.tier === '7d').applied).toEqual({ exists: true, managed: true, retention: '7d' })
  })

  it('names a tier the deployment does not define instead of pretending it applies', async () => {
    await db.update(workspaceLimits).set({ logRetentionTier: '365d' }).where(eq(workspaceLimits.workspaceId, tiered.workspaceId))
    invalidateTelemetryLimits(tiered.workspaceId)
    const r = (await app.inject(as(tiered, { method: 'GET', url: '/api/v1/telemetry/retention' }))).json()
    expect(r.logs).toMatchObject({ tier: '365d', tierUnknown: true, stream: 'ibrahim-logs' })
  })
})
