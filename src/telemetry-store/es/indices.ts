import { configuredLogTiers } from '../../events/retention.js'
import type { RunArchiveKind, Signal } from '../types.js'

/**
 * Physical Elasticsearch names. Nothing above `src/telemetry-store/` should need these —
 * callers speak a `Signal` — but the names are still re-exported from their historical homes
 * (`telemetry/store.ts`, `observe/service.ts`) for the tests and settings pages that print them.
 */

/** the default WRITE target; a workspace on a retention tier writes to `ibrahim-logs-<tier>` */
export const LOG_INDEX = 'ibrahim-logs'
export const TRACE_INDEX = 'ibrahim-traces'
export const METRIC_INDEX = 'ibrahim-metrics'
export const EVENT_INDEX = 'ibrahim-events'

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

/** Where each signal is read from. Metrics and events have one stream each. */
export const READ_INDEX: Record<Signal, string> = {
  logs: LOG_READ_INDEX,
  traces: TRACE_READ_INDEX,
  metrics: METRIC_INDEX,
  events: EVENT_INDEX,
}

/** Where each signal is written by default. */
export const WRITE_INDEX: Record<Signal, string> = {
  logs: LOG_INDEX,
  traces: TRACE_INDEX,
  // OTel metrics are normalized INTO the shipped shape — they get no store of their own (D2)
  metrics: METRIC_INDEX,
  events: EVENT_INDEX,
}

/** Run archives, one stream per kind. A legacy archive ref is `<one of these>/<_id>`. */
export const ARCHIVE_INDEX: Record<RunArchiveKind, string> = {
  workflow: 'ibrahim-workflow-runs',
  pipeline: 'ibrahim-pipeline-runs',
  deployment: 'ibrahim-deployments',
}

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
