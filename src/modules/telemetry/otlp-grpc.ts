import { readFileSync } from 'node:fs'
import * as grpc from '@grpc/grpc-js'
import type { FastifyBaseLogger } from 'fastify'
import { config } from '../../config.js'
import { AppError } from '../../lib/errors.js'
import { acceptTelemetry, otlpDocs } from './ingest-routes.js'
import { decodeOtlp, encodeOtlpResponse, encodeRetryStatus, OTLP_SIGNALS, preloadOtlpProto } from './otlp-proto.js'
import type { TelemetrySignal } from './store.js'

/**
 * DATADOG_IMPLT_2 O1 — the OTLP/gRPC receiver (`OTEL_EXPORTER_OTLP_PROTOCOL=grpc`).
 *
 * Started by `src/ingest.ts`, and by the API process while INGEST_INLINE is on, so a
 * laptop still runs one server. It is not a Fastify plugin and carries none: it answers
 * exactly three unary methods, and every one goes through the same `acceptTelemetry` the
 * HTTP routes use — same credential resolution, same backpressure, same normalizers.
 *
 * Messages are passed through grpc-js as raw bytes and decoded by `decodeOtlp` — the one
 * decoder the HTTP protobuf path uses — rather than through @grpc/proto-loader, which
 * would be a second opinion on how an OTLP message maps to an object.
 *
 * Status mapping follows the OTLP/gRPC spec: shedding is UNAVAILABLE (retryable), a bad
 * credential UNAUTHENTICATED, a malformed message INVALID_ARGUMENT (not retryable). An
 * unexpected failure — Redis unreachable mid-enqueue — is also UNAVAILABLE, because a
 * retried export is recoverable and a dropped one is not. Incoming gzip is inflated by
 * grpc-js itself.
 */

export interface OtlpGrpcServer {
  port: number
  close(): Promise<void>
}

const raw = (value: Buffer): Buffer => value

function toStatus(err: unknown, log: Pick<FastifyBaseLogger, 'error'>): Partial<grpc.StatusObject> {
  if (err instanceof AppError) {
    const code =
      err.statusCode === 401
        ? grpc.status.UNAUTHENTICATED
        : err.statusCode === 403
          ? grpc.status.PERMISSION_DENIED
          : err.statusCode < 500
            ? grpc.status.INVALID_ARGUMENT
            : grpc.status.UNAVAILABLE
    return { code, details: err.message }
  }
  log.error({ err }, 'otlp/grpc export failed')
  return { code: grpc.status.UNAVAILABLE, details: 'Ingest is temporarily unable to accept this export' }
}

function exportHandler(signal: TelemetrySignal, log: FastifyBaseLogger): grpc.handleUnaryCall<Buffer, Buffer> {
  return (call, callback) => {
    const [authorization] = call.metadata.get('authorization')
    acceptTelemetry({
      authorization: typeof authorization === 'string' ? authorization : undefined,
      signal,
      // grpc-js has already inflated a gzip message, so this is the decoded size
      bytes: call.request.length,
      build: (ctx) => otlpDocs(signal, decodeOtlp(signal, call.request), ctx),
      log,
    })
      .then((result) => {
        if ('shed' in result) {
          callback({ code: grpc.status.UNAVAILABLE, details: 'Ingest queue is saturated — retry shortly' })
          return
        }
        if ('limited' in result) {
          // O2: the OTLP/gRPC spec's throttling answer — RESOURCE_EXHAUSTED is retryable
          // only WITH a RetryInfo detail, which carries the same delay HTTP's Retry-After does
          const metadata = new grpc.Metadata()
          metadata.set(
            'grpc-status-details-bin',
            encodeRetryStatus(grpc.status.RESOURCE_EXHAUSTED, result.message, result.retryAfterSeconds),
          )
          callback({ code: grpc.status.RESOURCE_EXHAUSTED, details: result.message, metadata })
          return
        }
        callback(null, encodeOtlpResponse(signal, result.dropped))
      })
      .catch((err: unknown) => callback(toStatus(err, log)))
  }
}

/** TLS when both halves are configured; half a keypair is a boot error, not plaintext. */
function serverCredentials(): grpc.ServerCredentials {
  const cert = config.INGEST_GRPC_TLS_CERT
  const key = config.INGEST_GRPC_TLS_KEY
  if (!cert && !key) return grpc.ServerCredentials.createInsecure()
  if (!cert || !key) throw new Error('INGEST_GRPC_TLS_CERT and INGEST_GRPC_TLS_KEY must be set together')
  return grpc.ServerCredentials.createSsl(null, [{ cert_chain: readFileSync(cert), private_key: readFileSync(key) }], false)
}

export async function startOtlpGrpcServer(opts: {
  host: string
  port: number
  log: FastifyBaseLogger
}): Promise<OtlpGrpcServer> {
  // fail at boot, not on the first export, if the vendored protos are missing
  preloadOtlpProto()

  const server = new grpc.Server({
    'grpc.max_receive_message_length': config.TELEMETRY_BODY_MAX_BYTES,
  })
  for (const signal of Object.keys(OTLP_SIGNALS) as TelemetrySignal[]) {
    const definition: grpc.ServiceDefinition = {
      Export: {
        path: OTLP_SIGNALS[signal].grpcPath,
        requestStream: false,
        responseStream: false,
        requestSerialize: raw,
        requestDeserialize: raw,
        responseSerialize: raw,
        responseDeserialize: raw,
        originalName: 'export',
      },
    }
    server.addService(definition, { Export: exportHandler(signal, opts.log) })
  }

  const credentials = serverCredentials()
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(`${opts.host}:${opts.port}`, credentials, (err, bound) => (err ? reject(err) : resolve(bound))),
  )

  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        // in-flight exports get a moment to enqueue; a stuck client does not hold shutdown
        const timer = setTimeout(() => {
          server.forceShutdown()
          resolve()
        }, 5_000)
        server.tryShutdown(() => {
          clearTimeout(timer)
          resolve()
        })
      }),
  }
}
