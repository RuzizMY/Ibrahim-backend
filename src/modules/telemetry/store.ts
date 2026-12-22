import { telemetryWriter } from '../../telemetry-store/index.js'
import type { LogDocument, MetricDocument, TraceDocument } from './schemas.js'

/**
 * PLAN_7 T0 — the only writer into the telemetry datastreams, for the ingest worker.
 * docs/CLICKHOUSE.md C1: the write itself is the telemetry store's (`telemetryWriter`); this
 * file keeps the ingest-facing names the queue, the DLQ and their tests already use.
 */

export {
  LOG_INDEX,
  LOG_READ_INDEX,
  logStreamFor,
  logTierStream,
  TRACE_INDEX,
  TRACE_READ_INDEX,
} from '../../telemetry-store/index.js'

export type TelemetrySignal = 'logs' | 'traces' | 'metrics'

export interface BulkResult {
  indexed: number
  failed: number
  firstError?: string
  /** P1: the documents ES refused one by one, with why — for the DLQ, not to retry here */
  rejected?: Array<{ doc: LogDocument | TraceDocument | MetricDocument; error: string }>
}

/**
 * Bulk-write a batch. Not made visible on write on purpose — the durable path optimises for
 * throughput, and the live tail (T2) is a separate sampled stream, not a search.
 *
 * Throws when the whole call fails (ES down, connection reset) so the queue retries
 * the job; per-document rejections are counted and reported instead, because a single
 * malformed document must not condemn the other 4,999 to be retried forever.
 */
export async function bulkWrite(
  signal: TelemetrySignal,
  docs: Array<LogDocument | TraceDocument | MetricDocument>,
  /** O3b: a tier stream chosen at accept time; only ever an `ibrahim-logs-*` name */
  stream?: string,
): Promise<BulkResult> {
  const res = await telemetryWriter.write(signal, docs as unknown as Array<Record<string, unknown>>, { stream })
  return res as BulkResult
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
  for (const [metric, value] of Object.entries(points)) {
    if (!Number.isFinite(value)) continue
    telemetryWriter.emit('metrics', {
      '@timestamp': ts,
      workspaceId,
      serviceId: 'telemetry-ingest',
      metric: `telemetry.ingest.${metric}`,
      value,
      labels: { kind: 'ingest', ...labels },
    })
  }
}
