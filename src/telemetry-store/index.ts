import { esReader } from './es/reader.js'
import { esWriter } from './es/writer.js'
import { routedReader, routedWriter, setShadowEmitter } from './clickhouse/routing.js'
export { shadowTarget } from './clickhouse/routing.js'
import type { TelemetryReader, TelemetryWriter } from './types.js'

/**
 * docs/CLICKHOUSE.md §2 — the telemetry store seam. Every read and write of the platform's own
 * logs, traces, metrics and events goes through `telemetryReader` / `telemetryWriter`; no other
 * file imports a store client. Behind these two names sit the per-signal switches:
 * `TELEMETRY_WRITE_*` (es · dual · clickhouse, C3) and `TELEMETRY_READ_*` (es · shadow ·
 * clickhouse, C4). Every flag defaults to `es`, which is exactly the C1 store.
 */
setShadowEmitter((signal, doc) => esWriter.emit(signal, doc))
export const telemetryReader: TelemetryReader = routedReader(esReader)
export const telemetryWriter: TelemetryWriter = routedWriter(esWriter)

export { runArchive } from './run-archive.js'
export { resolveDateMath, resolveRange, resolveTime } from './time.js'
export type * from './types.js'

// the platform ES's own administration — removed with the ES backend in C9
export { bootstrapEventStore, pingEventStore } from './es/bootstrap.js'
export { MISSING, readRetentionState, type AppliedLifecycle, type RetentionState } from './es/admin.js'
export {
  EVENT_INDEX,
  LOG_INDEX,
  LOG_READ_INDEX,
  logStreamFor,
  logTierStream,
  METRIC_INDEX,
  TRACE_INDEX,
  TRACE_READ_INDEX,
} from './es/indices.js'
export { recordIqlUnsupported } from './es/self-metrics.js'
// docs/ANALYTICS.md R0 — RUM events, Elasticsearch-only for now
export { RUM_INDEX, RUM_READ_INDEX, rumStore, rumStoreAvailable } from './es/rum.js'
// docs/ANALYTICS.md R2 — the read side
export {
  RUM_POOR_LCP_MS,
  RUM_VITALS,
  rumErrors,
  rumInterval,
  rumLocateSession,
  rumOverview,
  rumPages,
  rumReplaySegments,
  rumSession,
  rumSessionIdsForUser,
  rumSessions,
  rumSlowLoads,
  rumWorkspaceApps,
  RUM_WORKSPACE_APPS_MAX,
  type RumAppSummary,
  type RumReadScope,
  type RumReplaySegment,
  type RumSessionCriteria,
} from './es/rum-read.js'
// docs/ANALYTICS.md R5 — alert scalar, canary split, traffic breakdowns
export {
  RUM_BOUNCE_SESSION_CAP,
  rumHealth,
  rumTraffic,
  rumVersionSplit,
  rumVersionsIn,
  type RumHealth,
  type RumTraffic,
  type RumVitalName,
} from './es/rum-signals.js'
