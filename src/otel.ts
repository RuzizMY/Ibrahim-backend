import { createRequire, register } from 'node:module'
import { basename, extname } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { config } from './config.js'
import { SECRET_QUERY_PARAMS } from './lib/observability.js'
import { onShutdownFinal } from './lib/shutdown.js'

/**
 * OpenTelemetry bootstrap for the service's OWN traces (not the telemetry it ingests).
 *
 * Off unless an exporter is configured, so dev and test pay one env read. On when
 * OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set or
 * OTEL_TRACES_EXPORTER names a real exporter, and OTEL_SDK_DISABLED isn't 'true' —
 * the standard OTel env knobs, nothing invented.
 *
 * Load order is the whole game: instrumentations patch modules as they are loaded,
 * so this must run before fastify / ioredis / http are. Two ways in:
 *
 *   - `node --import ./dist/otel.js dist/server.js` (preferred): runs before the
 *     entry's import graph is even resolved, so the ESM loader hook below applies too;
 *   - `import './otel.js'` as the FIRST import of each entrypoint: ESM evaluates
 *     imports in order and every instrumented package here (fastify, ioredis, pino)
 *     is CommonJS, loaded through Module._load at evaluation time — after this file.
 *     The ESM hook is too late on this path; nothing we depend on needs it.
 *
 * Both may happen in one process; the second is a no-op. Everything is loaded with
 * require() so it finishes synchronously — a top-level await here would let sibling
 * imports evaluate before the patches are in.
 */

const STARTED = Symbol.for('ibrahim.otel.started')
type Global = typeof globalThis & { [STARTED]?: boolean }

const ROLE_BY_ENTRY: Record<string, string> = { server: 'api', worker: 'worker', ingest: 'ingest', runtime: 'runtime' }

/** `ibrahim-<role>`: PROCESS_ROLE when pm2 sets it, else inferred from the entry script name. */
export function otelServiceName(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OTEL_SERVICE_NAME) return env.OTEL_SERVICE_NAME
  const entry = env.pm_exec_path ?? process.argv[1] ?? ''
  const role = env.PROCESS_ROLE ?? ROLE_BY_ENTRY[basename(entry, extname(entry))] ?? 'api'
  return `ibrahim-${role}`
}

export function otelEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OTEL_SDK_DISABLED?.toLowerCase() === 'true') return false
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return true
  const exporters = (env.OTEL_TRACES_EXPORTER ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return exporters.length > 0 && !exporters.includes('none')
}

// probes and scrapes would be most of the spans and none of the signal
const UNTRACED_PATHS = new Set(['/healthz', '/readyz', '/metrics'])

// url.query on a span is as exported as a log line. The instrumentation matches names
// case-sensitively and REPLACES its defaults when given a list, so both go in.
const OTEL_QUERY_DEFAULTS = ['sig', 'Signature', 'AWSAccessKeyId', 'X-Goog-Signature', 'X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token']
const REDACTED_QUERY = [...new Set([...OTEL_QUERY_DEFAULTS, ...SECRET_QUERY_PARAMS])]

function start(): void {
  const g = globalThis as Global
  if (g[STARTED] || config.NODE_ENV === 'test' || !otelEnabled()) return
  g[STARTED] = true

  process.env.OTEL_SERVICE_NAME = otelServiceName()
  // traces only: metrics stay on prom-client (/metrics) and logs on pino → stdout, so
  // the SDK must not default those to an OTLP exporter nobody is listening for
  process.env.OTEL_METRICS_EXPORTER ??= 'none'
  process.env.OTEL_LOGS_EXPORTER ??= 'none'

  // ESM instrumentation needs import-in-the-middle's loader hook; only effective on the
  // --import path (see above), harmless on the other
  try {
    register('@opentelemetry/instrumentation/hook.mjs', import.meta.url)
  } catch {
    /* loader hooks unavailable — CommonJS instrumentation still works */
  }

  const require = createRequire(import.meta.url)
  const { NodeSDK } = require('@opentelemetry/sdk-node') as typeof import('@opentelemetry/sdk-node')
  const { getNodeAutoInstrumentations } = require('@opentelemetry/auto-instrumentations-node') as typeof import('@opentelemetry/auto-instrumentations-node')

  const sdk = new NodeSDK({
    instrumentations: [
      getNodeAutoInstrumentations({
        // per-syscall spans: noise and overhead, no answers
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
        // the logger mixin in lib/observability.ts already stamps trace_id/span_id
        '@opentelemetry/instrumentation-pino': { enabled: false },
        '@opentelemetry/instrumentation-http': {
          redactedQueryParams: REDACTED_QUERY,
          redactedQueryParamsServer: REDACTED_QUERY,
          ignoreIncomingRequestHook: (req: IncomingMessage) => UNTRACED_PATHS.has((req.url ?? '').split('?')[0] ?? ''),
        },
      }),
    ],
  })
  sdk.start()
  // An ESM `import 'ioredis'` reaches the CJS loader through Module._load, which
  // require-in-the-middle never sees — without --import the client would go untraced.
  // Requiring it here, hooked, patches the prototype the later import shares.
  try {
    require('ioredis')
  } catch {
    /* not installed in this build — nothing to patch */
  }
  // flush buffered spans after the entrypoint's own close sequence, before exit
  onShutdownFinal(() => sdk.shutdown())
}

start()
