import { config } from '../config.js'
import type { Signal } from './types.js'

/**
 * docs/CLICKHOUSE.md §2.2 — where each signal is written and read.
 *
 * One deployment-wide switch, `TELEMETRY_STORE`, sets every signal at once:
 *
 *   es          write es          · read es           (the default — today's platform)
 *   dual        write dual        · read es           (ES stays the source of truth; ClickHouse fills up)
 *   clickhouse  write clickhouse  · read clickhouse   (Elasticsearch is not touched at all)
 *
 * A per-signal `TELEMETRY_WRITE_<SIGNAL>` / `TELEMETRY_READ_<SIGNAL>` that is SET wins over it, so
 * a signal-by-signal cutover (or `READ=shadow` on top of `dual`) still works. This module imports
 * no store, so the ES backend can ask "is ES in use" without importing the router.
 */

export type WriteMode = 'es' | 'dual' | 'clickhouse'
export type ReadMode = 'es' | 'shadow' | 'clickhouse'
export type StoreMode = 'es' | 'dual' | 'clickhouse'

export const SIGNALS: Signal[] = ['logs', 'traces', 'metrics', 'events']

const WRITE_FROM_STORE: Record<StoreMode, WriteMode> = { es: 'es', dual: 'dual', clickhouse: 'clickhouse' }
const READ_FROM_STORE: Record<StoreMode, ReadMode> = { es: 'es', dual: 'es', clickhouse: 'clickhouse' }

export function writeModes(): Record<Signal, WriteMode> {
  const d = WRITE_FROM_STORE[config.TELEMETRY_STORE]
  return {
    logs: config.TELEMETRY_WRITE_LOGS ?? d,
    traces: config.TELEMETRY_WRITE_TRACES ?? d,
    metrics: config.TELEMETRY_WRITE_METRICS ?? d,
    events: config.TELEMETRY_WRITE_EVENTS ?? d,
  }
}

export function readModes(): Record<Signal, ReadMode> {
  const d = READ_FROM_STORE[config.TELEMETRY_STORE]
  return {
    logs: config.TELEMETRY_READ_LOGS ?? d,
    traces: config.TELEMETRY_READ_TRACES ?? d,
    metrics: config.TELEMETRY_READ_METRICS ?? d,
    events: config.TELEMETRY_READ_EVENTS ?? d,
  }
}

/**
 * Does any signal still write or read the platform Elasticsearch? False only when every signal is
 * ClickHouse on both sides — then boot skips the ES bootstrap, /readyz reports `eventStore: null`,
 * and nothing dials ES_URL (the customer Elasticsearch connector is a data source, not this).
 */
export function platformEsInUse(w = writeModes(), r = readModes()): boolean {
  return SIGNALS.some((s) => w[s] !== 'clickhouse' || r[s] !== 'clickhouse')
}
