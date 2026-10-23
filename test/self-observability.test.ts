import { Writable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { pino } from 'pino'
import { Registry, register } from 'prom-client'
import { context, propagation, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { buildApp } from '../src/app.js'
import { logOptions, redactUrl, serializeReq } from '../src/lib/observability.js'
import { otelEnabled, otelServiceName } from '../src/otel.js'
import { registerQueueDepthMetrics } from '../src/queue/metrics.js'

/** pino destination that keeps every line, parsed */
function capture(): { lines: Record<string, any>[]; stream: Writable } {
  const lines: Record<string, any>[] = []
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const l of chunk.toString().split('\n')) if (l.trim()) lines.push(JSON.parse(l))
      cb()
    },
  })
  return { lines, stream }
}

describe('url redaction', () => {
  it('censors credential query params and leaves the rest byte-for-byte', () => {
    expect(redactUrl('/api/v1/events/stream?token=abc.def&workspace=w1')).toBe('/api/v1/events/stream?token=[redacted]&workspace=w1')
    expect(redactUrl('/auth/sso/callback?code=xyz&state=s1')).toBe('/auth/sso/callback?code=[redacted]&state=[redacted]')
    expect(redactUrl('/ws?page=2&ticket=t-1&access_token=a&X-Amz-Signature=sig')).toBe(
      '/ws?page=2&ticket=[redacted]&access_token=[redacted]&X-Amz-Signature=[redacted]',
    )
    // percent-encoded names are matched on their decoded form
    expect(redactUrl('/x?%74oken=abc')).toBe('/x?%74oken=[redacted]')
    expect(redactUrl('/plain/path')).toBe('/plain/path')
    expect(redactUrl('/q?tokens=5&page=1')).toBe('/q?tokens=5&page=1')
  })

  it('serializeReq keeps fastify-shaped fields with the url redacted', () => {
    expect(
      serializeReq({ method: 'GET', url: '/s?token=abc', host: 'api.local', ip: '10.0.0.1', socket: { remotePort: 5555 } }),
    ).toEqual({ method: 'GET', url: '/s?token=[redacted]', host: 'api.local', remoteAddress: '10.0.0.1', remotePort: 5555 })
  })
})

describe('pino redaction', () => {
  it('censors secret headers and secret fields at any common depth', () => {
    const { lines, stream } = capture()
    const log = pino({ ...logOptions() }, stream)
    log.info(
      {
        headers: {
          authorization: 'Bearer live',
          cookie: 'sid=1',
          'set-cookie': ['sid=2'],
          'x-api-key': 'k1',
          accept: 'application/json',
        },
        password: 'hunter2',
        body: { apiKey: 'k2', nested: { privateKey: '-----BEGIN', name: 'ok' } },
        token: 't',
      },
      'hello',
    )
    const line = lines[0]!
    expect(line.headers).toEqual({
      authorization: '[redacted]',
      cookie: '[redacted]',
      'set-cookie': '[redacted]',
      'x-api-key': '[redacted]',
      accept: 'application/json',
    })
    expect(line.password).toBe('[redacted]')
    expect(line.token).toBe('[redacted]')
    expect(line.body.apiKey).toBe('[redacted]')
    expect(line.body.nested).toEqual({ privateKey: '[redacted]', name: 'ok' })
    expect(JSON.stringify(line)).not.toMatch(/hunter2|Bearer live|k1|k2|BEGIN/)
  })

  it('a fastify request log never carries ?token=', async () => {
    const { lines, stream } = capture()
    const app = Fastify({ logger: { level: 'info', stream, ...logOptions() } })
    app.get('/stream', async () => ({ ok: true }))
    await app.inject({ method: 'GET', url: '/stream?token=sekret&x=1' })
    await app.close()
    const incoming = lines.find((l) => l.msg === 'incoming request')
    expect(incoming?.req.url).toBe('/stream?token=[redacted]&x=1')
    expect(JSON.stringify(lines)).not.toContain('sekret')
  })
})

describe('trace correlation', () => {
  let manager: AsyncLocalStorageContextManager

  beforeAll(() => {
    manager = new AsyncLocalStorageContextManager().enable()
    context.setGlobalContextManager(manager)
    propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  })
  afterAll(() => {
    context.disable()
    propagation.disable()
  })

  it('a log line inside an extracted traceparent context carries trace_id/span_id', () => {
    const { lines, stream } = capture()
    const log = pino({ ...logOptions() }, stream)
    log.info('outside')
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'
    const spanId = '00f067aa0ba902b7'
    const ctx = propagation.extract(context.active(), { traceparent: `00-${traceId}-${spanId}-01` })
    expect(trace.getSpanContext(ctx)?.traceId).toBe(traceId)
    context.with(ctx, () => log.info('inside'))
    expect(lines[0]).not.toHaveProperty('trace_id')
    expect(lines[1]).toMatchObject({ trace_id: traceId, span_id: spanId, trace_flags: '01' })
  })
})

describe('otel bootstrap switch', () => {
  it('is off by default and on with an OTLP endpoint, unless disabled', () => {
    expect(otelEnabled({})).toBe(false)
    expect(otelEnabled({ OTEL_TRACES_EXPORTER: 'none' })).toBe(false)
    expect(otelEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' })).toBe(true)
    expect(otelEnabled({ OTEL_TRACES_EXPORTER: 'console' })).toBe(true)
    expect(otelEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318', OTEL_SDK_DISABLED: 'true' })).toBe(false)
  })

  it('names the service after the process role', () => {
    expect(otelServiceName({ PROCESS_ROLE: 'worker' })).toBe('ibrahim-worker')
    expect(otelServiceName({ OTEL_SERVICE_NAME: 'custom', PROCESS_ROLE: 'worker' })).toBe('custom')
    expect(otelServiceName({ pm_exec_path: '/app/dist/ingest.js' })).toBe('ibrahim-ingest')
  })
})

describe('http_request_duration_seconds', () => {
  let app: FastifyInstance

  beforeAll(async () => {
    app = await buildApp()
    app.get('/obs-test/items/:id', async () => ({ ok: true }))
    await app.ready()
  })
  afterAll(async () => {
    await app.close()
  })

  it('labels by route template, never the raw url', async () => {
    await app.inject({ method: 'GET', url: '/obs-test/items/12345?token=abc' })
    const text = await register.getSingleMetricAsString('http_request_duration_seconds')
    expect(text).toMatch(/http_request_duration_seconds_count\{method="GET",route="\/obs-test\/items\/:id",status_code="200"\} 1/)
    expect(text).not.toContain('12345')
  })

  it('folds 404s into one unmatched series', async () => {
    await app.inject({ method: 'GET', url: '/obs-test/nope/1' })
    await app.inject({ method: 'GET', url: '/obs-test/nope/2' })
    const text = await register.getSingleMetricAsString('http_request_duration_seconds')
    expect(text).toMatch(/_count\{method="GET",route="unmatched",status_code="404"\} [2-9]/)
    expect(text).not.toContain('/obs-test/nope')
  })

  it('/metrics exposes the histogram and queue depth from Redis', async () => {
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('http_request_duration_seconds_bucket')
    expect(res.body).toMatch(/bullmq_queue_jobs\{queue="workflow-runs",state="waiting"\} \d+/)
  })
})

describe('bullmq_queue_jobs', () => {
  it('a hung Redis costs the scrape at most timeoutMs, then serves last-good counts', async () => {
    const registry = new Registry()
    let hang = false
    registerQueueDepthMetrics({
      registry,
      timeoutMs: 50,
      cacheMs: 0,
      fetchCounts: async (q) => (hang ? new Promise(() => {}) : { waiting: q === 'workflow-runs' ? 7 : 0 }),
    })
    expect(await registry.metrics()).toContain('bullmq_queue_jobs{queue="workflow-runs",state="waiting"} 7')

    hang = true
    const started = Date.now()
    const text = await registry.metrics()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(text).toContain('bullmq_queue_jobs{queue="workflow-runs",state="waiting"} 7')
  })

  it('serves the cached snapshot inside cacheMs without asking Redis', async () => {
    const registry = new Registry()
    let calls = 0
    registerQueueDepthMetrics({
      registry,
      cacheMs: 60_000,
      fetchCounts: async () => {
        calls++
        return { waiting: 1 }
      },
    })
    await registry.metrics()
    const first = calls
    await registry.metrics()
    expect(calls).toBe(first)
  })
})
