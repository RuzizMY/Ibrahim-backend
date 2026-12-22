import { config } from '../../config.js'
import { configuredLogTiers } from '../../events/retention.js'
import type { Signal } from '../types.js'

/**
 * docs/CLICKHOUSE.md §8.1 — retention becomes a column. The env vars keep their names and their
 * duration format (`30d`, `12h`, `90m`, `45s`); blank still means keep forever, which is
 * `retention_s = 0` and a delete TTL in 2106. A row's retention is decided once, at insert:
 * changing the env later reaches new rows only (§8.1 `telemetry:retention-apply` is the planned,
 * audited way to move old ones).
 */

const UNIT_S: Record<string, number> = { s: 1, m: 60, h: 3_600, d: 86_400 }

/** `30d` → 2 592 000; blank → 0 (keep forever). Throws on anything else — config validated it. */
export function durationToSeconds(v: string): number {
  const s = v.trim()
  if (s === '') return 0
  const m = /^(\d+)(d|h|m|s)$/.exec(s)
  if (!m) throw new Error(`not a retention duration: ${JSON.stringify(v)}`)
  return Number(m[1]) * UNIT_S[m[2]!]!
}

const SIGNAL_RETENTION: Record<Signal, () => string> = {
  logs: () => config.TELEMETRY_RETENTION_LOGS,
  traces: () => config.TELEMETRY_RETENTION_TRACES,
  metrics: () => config.TELEMETRY_RETENTION_METRICS,
  events: () => config.EVENTS_RETENTION,
}

/**
 * The retention a row is stamped with. `stream` is the O3b tier stream the ingest path chose
 * (`ibrahim-logs-<tier>`): a tier IS a duration (TELEMETRY_LOG_RETENTION_TIERS is validated as
 * durations), so its name is its retention. A tier the deployment does not define keeps the
 * signal default — the same fallback `logStreamFor` takes on the ES side.
 */
export function retentionFor(signal: Signal, stream?: string): number {
  if (signal === 'logs' && stream?.startsWith('ibrahim-logs-')) {
    const tier = stream.slice('ibrahim-logs-'.length)
    if (configuredLogTiers().includes(tier)) return durationToSeconds(tier)
  }
  return durationToSeconds(SIGNAL_RETENTION[signal]())
}
