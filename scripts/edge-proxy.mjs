#!/usr/bin/env node
/**
 * One public URL, two processes.
 *
 * PLAN_7 D5 splits ingest into its own entrypoint so a telemetry flood cannot cost the
 * CRUD API its event loop — but the split gives you two ports, and a single-tunnel
 * deployment (ngrok, Cloudflare Quick Tunnel, one ALB listener) can only publish one.
 * Without something in front, `INGEST_INLINE=0` means the rendered collector configs
 * point at a URL that no longer answers `/api/v1/telemetry/logs`, and Fluent Bit's retry buffer
 * absorbs the 404 silently — the worst possible failure, because everything looks fine.
 *
 * This routes by path: ingest paths to the ingest process, everything else to the API.
 * It is deliberately dependency-free and stream-only — no body buffering, so a 50 MB
 * gzipped batch does not become 50 MB of proxy heap.
 *
 *   node scripts/edge-proxy.mjs            # :3080 → api :3000 + ingest :4318
 *   ngrok http 3080
 *
 *   EDGE_PORT       listen port                 (default 3080)
 *   API_TARGET      http://127.0.0.1:3000
 *   INGEST_TARGET   http://127.0.0.1:4318
 *
 * Then set TELEMETRY_INGEST_URL to the tunnel's URL, so the collector configs the plane
 * renders point HERE rather than at a port only reachable on the host.
 *
 * Not a production ingress: no TLS termination, no access log, no rate limit. For that,
 * put nginx/Caddy/an ALB in front with the same two rules.
 */

import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'

const PORT = Number(process.env.EDGE_PORT ?? 3080)
const API = new URL(process.env.API_TARGET ?? 'http://127.0.0.1:3000')
const INGEST = new URL(process.env.INGEST_TARGET ?? 'http://127.0.0.1:4318')

/**
 * Ingest is mounted under /api/v1 on both processes (src/ingest.ts), so one
 * telemetryIngestUrl() shape serves the inline and split deployments. That puts it
 * beside the READ API: `/api/v1/telemetry/logs/search`, `/histogram`, `/fields`,
 * `/facets` and `/stream` belong to the API process. So the raw-log path is an EXACT
 * match, and only `/api/v1/otlp/*` is a prefix.
 */
const INGEST_EXACT = ['/api/v1/telemetry/logs']
const INGEST_PREFIXES = ['/api/v1/otlp/']
// The ingest process serves its own liveness; expose them under a prefix so they do not
// collide with the API's.
const INGEST_HEALTH = { '/ingest/healthz': '/healthz', '/ingest/readyz': '/readyz' }

const isIngest = (path) => INGEST_EXACT.includes(path) || INGEST_PREFIXES.some((p) => path.startsWith(p))

const server = createServer((req, res) => {
  const path = req.url ?? '/'
  const rewritten = INGEST_HEALTH[path.split('?')[0]]
  const toIngest = rewritten !== undefined || isIngest(path.split('?')[0])
  const target = toIngest ? INGEST : API

  const proxied = httpRequest(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 80,
      method: req.method,
      path: rewritten ?? path,
      headers: {
        ...req.headers,
        host: target.host,
        // the API resolves cookies, CORS origins and redirect URLs against these
        'x-forwarded-host': req.headers.host ?? '',
        'x-forwarded-proto': req.headers['x-forwarded-proto'] ?? 'http',
      },
    },
    (upstream) => {
      res.writeHead(upstream.statusCode ?? 502, upstream.headers)
      upstream.pipe(res)
    },
  )

  proxied.on('error', (err) => {
    // Name the half that is down. "502" alone sends people to read the wrong log: the
    // whole point of the split is that these two fail independently.
    const which = toIngest ? 'ingest' : 'api'
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'upstream_unavailable', message: `${which}: ${err.message}` } }))
  })

  req.pipe(proxied)
})

/**
 * The agent channel, the browser terminal and the k8s exec shell all ride `upgrade` on
 * the API process. Dropping the event would leave every agent on the HTTP poll fallback
 * — still functional, ~15s command latency, no terminal — which is exactly the kind of
 * quiet degradation that gets blamed on the network for a week.
 */
server.on('upgrade', (req, socket, head) => {
  const upstream = connect(Number(API.port || 80), API.hostname, () => {
    const headers = Object.entries(req.headers)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
      .join('\r\n')
    upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`)
    if (head?.length) upstream.write(head)
    socket.pipe(upstream)
    upstream.pipe(socket)
  })
  const bail = () => socket.destroy()
  upstream.on('error', bail)
  socket.on('error', () => upstream.destroy())
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`edge proxy :${PORT}`)
  console.log(`  ${[...INGEST_EXACT, ...INGEST_PREFIXES.map((p) => `${p}*`)].join(', ')} → ${INGEST.origin}`)
  console.log(`  everything else (+ websocket upgrades) → ${API.origin}`)
})
