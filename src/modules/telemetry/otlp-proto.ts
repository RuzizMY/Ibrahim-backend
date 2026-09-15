import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Long from 'long'
import protobuf from 'protobufjs'
import { errors } from '../../lib/errors.js'
import type { TelemetrySignal } from './store.js'

/**
 * DATADOG_IMPLT_2 O1 — OTLP protobuf, decoded into the OTLP/JSON object shape.
 *
 * There is deliberately no second normalizer (D15). `toObject` with the options below
 * yields exactly what the shipped `normalizeOtlp*` functions already accept:
 *   - `bytes: String`  → base64 trace/span ids, which `normalizeId` decodes
 *   - `longs: String`  → `"1726…"` nanos, which `nanosToMs` reads without losing precision
 *   - `enums: Number`  → `kind: 2`, `status.code: 2`, which `spanKind`/`spanStatus` accept
 *   - protobufjs camelCases field names → `resourceSpans`, `scopeLogs`, `logRecords`
 *
 * The .proto files are vendored from opentelemetry-proto v1.5.0 (`./proto`, Apache-2.0)
 * and loaded at startup — no codegen step, no generated file to drift from the pin.
 */

// int64 nanos exceed 2^53: without Long, protobufjs decodes them as doubles and the
// sub-millisecond digits are gone before `longs: String` ever sees them
protobuf.util.Long = Long
protobuf.configure()

/** `src/…/proto` under tsx; `dist/…/proto` after `npm run build` copies it. */
function protoDir(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [join(here, 'proto'), resolve(process.cwd(), 'src/modules/telemetry/proto')]
  const found = candidates.find((dir) => existsSync(join(dir, 'opentelemetry/proto/common/v1/common.proto')))
  if (!found) throw new Error(`OTLP proto definitions not found (looked in ${candidates.join(', ')})`)
  return found
}

interface SignalProto {
  /** vendored file the service is declared in */
  file: string
  request: string
  response: string
  /** gRPC method path, `/<package>.<Service>/Export` */
  grpcPath: string
  /** the `ExportPartialSuccess` counter for this signal */
  rejectedField: string
}

export const OTLP_SIGNALS: Record<TelemetrySignal, SignalProto> = {
  logs: {
    file: 'opentelemetry/proto/collector/logs/v1/logs_service.proto',
    request: 'opentelemetry.proto.collector.logs.v1.ExportLogsServiceRequest',
    response: 'opentelemetry.proto.collector.logs.v1.ExportLogsServiceResponse',
    grpcPath: '/opentelemetry.proto.collector.logs.v1.LogsService/Export',
    rejectedField: 'rejectedLogRecords',
  },
  traces: {
    file: 'opentelemetry/proto/collector/trace/v1/trace_service.proto',
    request: 'opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest',
    response: 'opentelemetry.proto.collector.trace.v1.ExportTraceServiceResponse',
    grpcPath: '/opentelemetry.proto.collector.trace.v1.TraceService/Export',
    rejectedField: 'rejectedSpans',
  },
  metrics: {
    file: 'opentelemetry/proto/collector/metrics/v1/metrics_service.proto',
    request: 'opentelemetry.proto.collector.metrics.v1.ExportMetricsServiceRequest',
    response: 'opentelemetry.proto.collector.metrics.v1.ExportMetricsServiceResponse',
    grpcPath: '/opentelemetry.proto.collector.metrics.v1.MetricsService/Export',
    rejectedField: 'rejectedDataPoints',
  },
}

let root: protobuf.Root | null = null

function loadRoot(): protobuf.Root {
  if (root) return root
  const dir = protoDir()
  const next = new protobuf.Root()
  // every import in the vendored files is written from the repository root
  // (`opentelemetry/proto/common/v1/common.proto`), so the origin is irrelevant
  next.resolvePath = (_origin, target) => join(dir, target)
  next.loadSync(Object.values(OTLP_SIGNALS).map((s) => s.file))
  next.resolveAll()
  root = next
  return root
}

const TO_OBJECT: protobuf.IConversionOptions = {
  longs: String,
  enums: Number,
  bytes: String,
  defaults: false,
  arrays: false,
  objects: false,
  oneofs: false,
}

/**
 * Wire bytes → the OTLP/JSON object shape. A body that is not a valid message for this
 * signal is a client error that names itself, never a 500 and never an empty 200.
 */
export function decodeOtlp(signal: TelemetrySignal, bytes: Uint8Array): unknown {
  const type = loadRoot().lookupType(OTLP_SIGNALS[signal].request)
  let message: protobuf.Message
  try {
    message = type.decode(bytes)
  } catch (err) {
    throw errors.badRequest('invalid_protobuf', `Body is not a valid ${type.name}`, {
      reason: err instanceof Error ? err.message : String(err),
    })
  }
  return type.toObject(message, TO_OBJECT)
}

/**
 * `Export*ServiceResponse`. Zero bytes is the valid encoding of "everything accepted";
 * `partial_success` is set only when the normalizer shaped records away, which is the
 * OTLP way of saying what our JSON 202 says with `dropped`.
 */
export function encodeOtlpResponse(signal: TelemetrySignal, rejected: number): Buffer {
  if (rejected <= 0) return Buffer.alloc(0)
  const spec = OTLP_SIGNALS[signal]
  const type = loadRoot().lookupType(spec.response)
  const message = type.fromObject({
    partialSuccess: {
      [spec.rejectedField]: rejected,
      errorMessage: `${rejected} record(s) could not be shaped into a document (a span needs both a trace id and a span id)`,
    },
  })
  return Buffer.from(type.encode(message).finish())
}

/** Test seam: an OTLP/JSON-shaped object → request bytes, for hand-built edge cases. */
export function encodeOtlpRequest(signal: TelemetrySignal, body: Record<string, unknown>): Buffer {
  const type = loadRoot().lookupType(OTLP_SIGNALS[signal].request)
  return Buffer.from(type.encode(type.fromObject(body)).finish())
}

/** Test seam: the same response decoded, so an assertion reads fields rather than bytes. */
export function decodeOtlpResponse(signal: TelemetrySignal, bytes: Uint8Array): Record<string, unknown> {
  const type = loadRoot().lookupType(OTLP_SIGNALS[signal].response)
  return type.toObject(type.decode(bytes), TO_OBJECT)
}

// ---- google.rpc.Status + RetryInfo (O2) ----------------------------------------------------
//
// OTLP/gRPC says a throttled export is RESOURCE_EXHAUSTED and is retryable only when the
// status carries a RetryInfo detail. Four tiny well-known messages, declared inline rather
// than vendoring googleapis for them.

let rpcRoot: protobuf.Root | null = null

function rpc(): protobuf.Root {
  rpcRoot ??= protobuf.Root.fromJSON({
    nested: {
      google: {
        nested: {
          protobuf: {
            nested: {
              Any: { fields: { typeUrl: { type: 'string', id: 1 }, value: { type: 'bytes', id: 2 } } },
              Duration: { fields: { seconds: { type: 'int64', id: 1 }, nanos: { type: 'int32', id: 2 } } },
            },
          },
          rpc: {
            nested: {
              Status: {
                fields: {
                  code: { type: 'int32', id: 1 },
                  message: { type: 'string', id: 2 },
                  details: { rule: 'repeated', type: 'google.protobuf.Any', id: 3 },
                },
              },
              RetryInfo: { fields: { retryDelay: { type: 'google.protobuf.Duration', id: 1 } } },
            },
          },
        },
      },
    },
  })
  return rpcRoot
}

const RETRY_INFO_URL = 'type.googleapis.com/google.rpc.RetryInfo'

/** `grpc-status-details-bin`: a google.rpc.Status carrying one RetryInfo. */
export function encodeRetryStatus(code: number, message: string, retryAfterSeconds: number): Buffer {
  const root = rpc()
  const RetryInfo = root.lookupType('google.rpc.RetryInfo')
  const Status = root.lookupType('google.rpc.Status')
  const info = RetryInfo.encode(RetryInfo.fromObject({ retryDelay: { seconds: retryAfterSeconds } })).finish()
  return Buffer.from(
    Status.encode(Status.fromObject({ code, message, details: [{ typeUrl: RETRY_INFO_URL, value: info }] })).finish(),
  )
}

/** Test seam: the retry delay a client would read back, or null when none is attached. */
export function decodeRetryDelaySeconds(bytes: Uint8Array): number | null {
  const root = rpc()
  const status = root.lookupType('google.rpc.Status').decode(bytes) as unknown as {
    details?: Array<{ typeUrl: string; value: Uint8Array }>
  }
  const detail = status.details?.find((d) => d.typeUrl === RETRY_INFO_URL)
  if (!detail) return null
  const info = root.lookupType('google.rpc.RetryInfo').toObject(root.lookupType('google.rpc.RetryInfo').decode(detail.value), {
    longs: Number,
  }) as { retryDelay?: { seconds?: number } }
  return info.retryDelay?.seconds ?? 0
}

/** Load eagerly at process start so a missing proto dir fails boot, not the first export. */
export function preloadOtlpProto(): void {
  loadRoot()
}
