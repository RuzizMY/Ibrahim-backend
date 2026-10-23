import { pino } from 'pino'
import { config } from '../../config.js'
import { esClient } from '../../events/index.js'
import { configuredLogTiers } from '../../events/retention.js'
import { METRIC_INDEX } from '../observe/service.js'
import type { LogDocument, MetricDocument, TraceDocument } from './schemas.js'

/**
 * PLAN_7 T0 — the only writer into the telemetry datastreams. One event store (§0):
 * these sit BESIDE `ibrahim-events` / `ibrahim-metrics` in the same cluster, created
 * by the same `bootstrapEventStore()` template pass.
 */

const log = pino({ name: 'telemetry-store', level: config.LOG_LEVEL })

/** the default WRITE target; a workspace on a retention tier writes to `ibrahim-logs-<tier>` */
export const LOG_INDEX = 'ibrahim-logs'
export const TRACE_INDEX = 'ibrahim-traces'

/**
 * DATADOG_IMPLT_2 O3b — the READ target. Retention is a property of a data stream, so a
 * per-workspace retention tier means logs live in more than one stream; every read goes
 * through these patterns and never through the exact write name, or a workspace moved to
 * a tier would see its logs vanish from every explorer. The index templates already own
 * the `ibrahim-logs*` prefix, so the wildcard cannot pick up a stranger's index. A pattern
 * matching nothing (a fresh cluster) is an empty result, not a 404.
 */
export const LOG_READ_INDEX = `${LOG_INDEX}*`
export const TRACE_READ_INDEX = `${TRACE_INDEX}*`

/** The tier stream name. Tiers are `TELEMETRY_LOG_RETENTION_TIERS`, bounded on purpose (D11). */
export const logTierStream = (tier: string): string => `${LOG_INDEX}-${tier}`

/**
 * Where a workspace's logs are written. A tier the deployment does not define writes to
 * the default stream rather than minting a stream nobody configured a retention for —
 * and says so (`tierUnknown`), so the settings page can name the mismatch instead of
 * pretending the tier applies.
 */
export function logStreamFor(tier: string | null | undefined): { stream: string; tier: string | null; tierUnknown: boolean } {
  if (!tier) return { stream: LOG_INDEX, tier: null, tierUnknown: false }
  if (!configuredLogTiers().includes(tier)) return { stream: LOG_INDEX, tier, tierUnknown: true }
  return { stream: logTierStream(tier), tier, tierUnknown: false }
}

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
  /** P1: the documents ES refused one by one, with why — for the DLQ, not to retry here */
  rejected?: Array<{ doc: LogDocument | TraceDocument | MetricDocument; error: string }>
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
  /** O3b: a tier stream chosen at accept time; only ever an `ibrahim-logs-*` name */
  stream?: string,
): Promise<BulkResult> {
  if (docs.length === 0) return { indexed: 0, failed: 0 }
  const index = signal === 'logs' && stream?.startsWith(`${LOG_INDEX}-`) ? stream : INDEX_FOR[signal]
  const operations = docs.flatMap((doc) => [{ create: {} }, doc])
  const res = await esClient.bulk({ index, refresh: false, operations })
  if (!res.errors) return { indexed: docs.length, failed: 0 }
  let failed = 0
  let firstError: string | undefined
  const rejected: NonNullable<BulkResult['rejected']> = []
  res.items.forEach((item, i) => {
    const error = item.create?.error
    if (!error) return
    failed += 1
    const message = `${error.type}: ${error.reason ?? 'unknown'}`
    firstError ??= message
    // items come back in request order, one per action
    const doc = docs[i]
    if (doc) rejected.push({ doc, error: message })
  })
  if (failed) log.warn({ index, failed, firstError }, 'telemetry bulk write partially rejected')
  return { indexed: docs.length - failed, failed, firstError, rejected }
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
