import { pino } from 'pino'
import { config } from '../../config.js'
import { esClient } from '../../events/index.js'
import { METRIC_INDEX } from '../observe/service.js'
import type { LogDocument, MetricDocument, TraceDocument } from './schemas.js'

/**
 * PLAN_7 T0 — the only writer into the telemetry datastreams. One event store (§0):
 * these sit BESIDE `ibrahim-events` / `ibrahim-metrics` in the same cluster, created
 * by the same `bootstrapEventStore()` template pass.
 */

const log = pino({ name: 'telemetry-store', level: config.LOG_LEVEL })

export const LOG_INDEX = 'ibrahim-logs'
export const TRACE_INDEX = 'ibrahim-traces'

export type TelemetrySignal = 'logs' | 'traces' | 'metrics'

export const INDEX_FOR: Record<TelemetrySignal, string> = {
  logs: LOG_INDEX,
  traces: TRACE_INDEX,
  // OTel metrics are normalized INTO the shipped shape — they get no store of their own (D2)
  metrics: METRIC_INDEX,
}

export interface BulkResult {
  indexed: number
  failed: number
  firstError?: string
}

/**
 * Bulk-write a batch. `refresh: false` on purpose — the durable path optimises for
 * throughput, and the live tail (T2) is a separate sampled stream, not a search.
 *
 * Throws when the whole call fails (ES down, connection reset) so the queue retries
 * the job; per-document rejections are counted and reported instead, because a single
 * malformed document must not condemn the other 4,999 to be retried forever.
 */
export async function bulkWrite(
  signal: TelemetrySignal,
  docs: Array<LogDocument | TraceDocument | MetricDocument>,
): Promise<BulkResult> {
  if (docs.length === 0) return { indexed: 0, failed: 0 }
  const index = INDEX_FOR[signal]
  const operations = docs.flatMap((doc) => [{ create: {} }, doc])
  const res = await esClient.bulk({ index, refresh: false, operations })
  if (!res.errors) return { indexed: docs.length, failed: 0 }
  let failed = 0
  let firstError: string | undefined
  for (const item of res.items) {
    const error = item.create?.error
    if (!error) continue
    failed += 1
    firstError ??= `${error.type}: ${error.reason ?? 'unknown'}`
  }
  if (failed) log.warn({ index, failed, firstError }, 'telemetry bulk write partially rejected')
  return { indexed: docs.length - failed, failed, firstError }
}

/**
 * §38 self-observability. Ingest health rides the SHIPPED metric path, so it shows up
 * on the existing charts and alert conditions for free rather than needing an internal
 * dashboard nobody wired. Best-effort by construction: a failure to record how ingest
 * is doing must never fail ingest.
 */
export function recordIngestMetrics(
  workspaceId: string,
  points: Record<string, number>,
  labels: Record<string, unknown> = {},
): void {
  const ts = new Date().toISOString()
  const operations = Object.entries(points)
    .filter(([, v]) => Number.isFinite(v))
    .flatMap(([metric, value]) => [
      { create: {} },
      {
        '@timestamp': ts,
        workspaceId,
        serviceId: 'telemetry-ingest',
        metric: `telemetry.ingest.${metric}`,
        value,
        labels: { kind: 'ingest', ...labels },
      },
    ])
  if (operations.length === 0) return
  void esClient
    .bulk({ index: METRIC_INDEX, refresh: false, operations })
    .catch((err: Error) => log.debug({ err: err.message }, 'ingest self-metric dropped'))
}
