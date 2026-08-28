#!/usr/bin/env node
// Ibrahim telemetry demo (PLAN_7 T3) — dependency-free, single file.
//
// Proves framework independence end to end: two services, real HTTP between them,
// W3C trace context propagated over the wire, and all three signals shipped to the
// platform's own ingest endpoint.
//
//   checkout  →  HTTP  →  payments
//      │                     │
//      └── spans + JSON logs ─┴──→  POST /v1/traces · POST /telemetry/logs
//                                   POST /v1/metrics
//
// One process runs both services because the thing under test is the *trace*, not
// process isolation: each has its own `service.name` resource, so the waterfall
// crosses a service boundary exactly as it would across two hosts.
//
// Usage:
//   IBRAHIM_INGEST_URL=http://localhost:3000 \
//   IBRAHIM_TOKEN=ibragent_xxx  node agent/demo/ibrahim-demo.mjs
//
// The token is an agent token (server-stamps workspaceId + nodeId) or a workspace
// API token carrying the `ingest:telemetry` scope.

import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const BASE = (process.env.IBRAHIM_INGEST_URL ?? 'http://localhost:3000').replace(/\/$/, '')
const TOKEN = process.env.IBRAHIM_TOKEN ?? ''
const PORT = Number(process.env.IBRAHIM_DEMO_PORT ?? 7411)
const INTERVAL_MS = Number(process.env.IBRAHIM_DEMO_INTERVAL_MS ?? 2000)
/** Fraction of requests that fail — the demo is only interesting if some do. */
const ERROR_RATE = Number(process.env.IBRAHIM_DEMO_ERROR_RATE ?? 0.2)

if (!TOKEN) {
  console.error('set IBRAHIM_TOKEN to an agent token or an API token with the ingest:telemetry scope')
  process.exit(1)
}

const hex = (bytes) => randomBytes(bytes).toString('hex')
const nowNanos = () => `${BigInt(Date.now()) * 1_000_000n}`

// ---- exporters -------------------------------------------------------------------------

async function post(path, body) {
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    })
    if (!res.ok) console.error(`${path} → ${res.status} ${await res.text()}`)
  } catch (err) {
    // an unreachable plane must not kill the demo — that is what the collectors'
    // disk buffer does for real workloads, and here it is simply a warning
    console.error(`${path} failed: ${err.message}`)
  }
}

const attr = (key, value) => ({
  key,
  value: typeof value === 'number' ? { doubleValue: value } : { stringValue: String(value) },
})

const resourceOf = (service) => ({
  attributes: [
    attr('service.name', service),
    attr('service.version', '1.0.0'),
    attr('deployment.environment', process.env.IBRAHIM_DEMO_ENV ?? 'development'),
    attr('host.name', process.env.HOSTNAME ?? 'demo-host'),
  ],
})

/** One OTLP/JSON export per service, so each carries its own resource block. */
function exportSpans(service, spans) {
  return post('/v1/traces', {
    resourceSpans: [
      {
        resource: resourceOf(service),
        scopeSpans: [{ scope: { name: 'ibrahim-demo' }, spans }],
      },
    ],
  })
}

/**
 * Logs go through the plain batch endpoint rather than OTLP — that is the path a
 * shipper without an OTel SDK takes, and exercising both is the point of the demo.
 * `trace_id` / `span_id` on the line are what make "View Trace" work.
 */
function exportLogs(service, records) {
  return post(
    '/telemetry/logs',
    records.map((r) => ({
      '@timestamp': new Date().toISOString(),
      ibr_service_name: service,
      ibr_environment: process.env.IBRAHIM_DEMO_ENV ?? 'development',
      ibr_format: 'json',
      source: 'otlp',
      ...r,
    })),
  )
}

function exportMetrics(service, points) {
  return post('/v1/metrics', {
    resourceMetrics: [
      {
        resource: resourceOf(service),
        scopeMetrics: [
          {
            metrics: points.map(({ name, value }) => ({
              name,
              gauge: { dataPoints: [{ asDouble: value, timeUnixNano: nowNanos() }] },
            })),
          },
        ],
      },
    ],
  })
}

// ---- span helper -----------------------------------------------------------------------

function span({ traceId, spanId, parentSpanId, name, kind, startMs, endMs, error, attributes = {} }) {
  return {
    traceId,
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    kind,
    startTimeUnixNano: `${BigInt(startMs) * 1_000_000n}`,
    endTimeUnixNano: `${BigInt(endMs) * 1_000_000n}`,
    status: error ? { code: 2, message: error } : { code: 1 },
    attributes: Object.entries(attributes).map(([k, v]) => attr(k, v)),
  }
}

// ---- payments: the downstream service ----------------------------------------------------

const server = createServer((req, res) => {
  // W3C trace context — the whole reason the two services end up in ONE trace
  const traceparent = req.headers.traceparent ?? ''
  const [, traceId, parentSpanId] = /^00-([0-9a-f]{32})-([0-9a-f]{16})-/.exec(traceparent) ?? []
  const spanId = hex(8)
  const startMs = Date.now()

  const fail = Math.random() < ERROR_RATE
  const work = 20 + Math.floor(Math.random() * (fail ? 400 : 120))

  setTimeout(() => {
    const endMs = Date.now()
    res.writeHead(fail ? 500 : 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: !fail }))

    if (!traceId) return
    void exportSpans('payments', [
      span({
        traceId,
        spanId,
        parentSpanId,
        name: 'POST /charge',
        kind: 2, // SERVER
        startMs,
        endMs,
        error: fail ? 'card processor timeout' : null,
        attributes: {
          'http.request.method': 'POST',
          'url.path': '/charge',
          'http.response.status_code': fail ? 500 : 200,
        },
      }),
    ])
    void exportLogs('payments', [
      {
        severity: fail ? 'ERROR' : 'INFO',
        body: fail
          ? `charge failed after ${endMs - startMs}ms: card processor timeout`
          : `charge settled in ${endMs - startMs}ms`,
        trace_id: traceId,
        span_id: spanId,
      },
    ])
  }, work)
})

// ---- checkout: the upstream service -------------------------------------------------------

async function checkoutRequest() {
  const traceId = hex(16)
  const rootSpanId = hex(8)
  const clientSpanId = hex(8)
  const startMs = Date.now()

  await exportLogs('checkout', [
    {
      severity: 'INFO',
      body: `checkout started for order ${randomBytes(3).toString('hex')}`,
      trace_id: traceId,
      span_id: rootSpanId,
    },
  ])

  const clientStart = Date.now()
  let status = 0
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/charge`, {
      method: 'POST',
      headers: { traceparent: `00-${traceId}-${clientSpanId}-01` },
    })
    status = res.status
    await res.text()
  } catch (err) {
    console.error('checkout → payments failed:', err.message)
  }
  const endMs = Date.now()
  const failed = status >= 500

  await exportSpans('checkout', [
    span({
      traceId,
      spanId: rootSpanId,
      name: 'POST /checkout',
      kind: 2,
      startMs,
      endMs,
      error: failed ? 'payment declined' : null,
      attributes: { 'http.request.method': 'POST', 'url.path': '/checkout' },
    }),
    span({
      traceId,
      spanId: clientSpanId,
      parentSpanId: rootSpanId,
      name: 'POST payments/charge',
      kind: 3, // CLIENT — this is the span the service map joins on
      startMs: clientStart,
      endMs,
      error: failed ? `upstream ${status}` : null,
      attributes: { 'http.response.status_code': status, 'peer.service': 'payments' },
    }),
  ])

  await exportLogs('checkout', [
    {
      severity: failed ? 'ERROR' : 'INFO',
      body: failed
        ? `checkout failed: payments returned ${status}`
        : `checkout completed in ${endMs - startMs}ms`,
      trace_id: traceId,
      span_id: rootSpanId,
    },
  ])

  return { durationMs: endMs - startMs, failed }
}

// ---- main ---------------------------------------------------------------------------------

server.listen(PORT, '127.0.0.1', async () => {
  console.log(`ibrahim demo → ${BASE} (payments on 127.0.0.1:${PORT}, every ${INTERVAL_MS}ms)`)

  let requests = 0
  let failures = 0

  for (;;) {
    const { failed } = await checkoutRequest()
    requests += 1
    if (failed) failures += 1

    // host-shaped gauges so the demo also proves the metric path lands in the
    // shipped ibrahim-metrics store rather than a store of its own (D2)
    await exportMetrics('checkout', [
      { name: 'demo.requests', value: requests },
      { name: 'demo.failures', value: failures },
      { name: 'system.cpu.utilization', value: 0.2 + Math.random() * 0.5 },
    ])

    await sleep(INTERVAL_MS)
  }
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close()
    process.exit(0)
  })
}
