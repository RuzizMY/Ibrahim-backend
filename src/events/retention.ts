import type { estypes } from '@elastic/elasticsearch'
import { config } from '../config.js'

/**
 * DATADOG_IMPLT_2 O3a/O3b — how long each event-store data stream keeps documents.
 *
 * Retention is a DATA STREAM property (data stream lifecycle, "DSL"), so it is set in two
 * places: on the index template, which every stream created later inherits, and on each
 * stream that already exists — a template change never reaches an existing stream, and
 * skipping that half would leave every deployment that upgrades keeping data forever.
 *
 * Pure helpers only; `bootstrapEventStore()` does the writes. No module import here, so the
 * event store stays free of the modules that depend on it.
 */

/** DSL is GA from 8.14. Older clusters get a logged refusal, never a silent keep-forever. */
export const MIN_LIFECYCLE_VERSION = '8.14.0'

export function parseEsVersion(version: string | null | undefined): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

export function supportsLifecycle(version: string | null | undefined, flavor?: string | null): boolean {
  // serverless has no version to compare and always manages streams with DSL
  if (flavor === 'serverless') return true
  const parsed = parseEsVersion(version)
  const min = parseEsVersion(MIN_LIFECYCLE_VERSION)!
  if (!parsed) return false
  for (let i = 0; i < 3; i++) {
    if (parsed[i]! !== min[i]!) return parsed[i]! > min[i]!
  }
  return true
}

/** The log retention tiers a workspace can be placed on, as the deployment defines them. */
export const configuredLogTiers = (): string[] => [
  ...new Set(
    config.TELEMETRY_LOG_RETENTION_TIERS.split(',')
      .map((t) => t.trim())
      .filter(Boolean),
  ),
]

/** The signal each retention-managed base stream belongs to — also the settings page's rows. */
export const RETENTION_STREAMS = [
  { stream: 'ibrahim-logs', signal: 'logs' },
  { stream: 'ibrahim-traces', signal: 'traces' },
  { stream: 'ibrahim-metrics', signal: 'metrics' },
  { stream: 'ibrahim-events', signal: 'events' },
] as const

export type RetentionSignal = (typeof RETENTION_STREAMS)[number]['signal']

/**
 * The configured retention for a base stream: an ES duration, `''` for keep-forever, or
 * `undefined` for a stream this plan does not manage (workflow/pipeline run streams keep
 * whatever lifecycle they had).
 */
export function retentionForStream(stream: string): string | undefined {
  switch (stream) {
    case 'ibrahim-logs':
      return config.TELEMETRY_RETENTION_LOGS
    case 'ibrahim-traces':
      return config.TELEMETRY_RETENTION_TRACES
    case 'ibrahim-metrics':
      return config.TELEMETRY_RETENTION_METRICS
    case 'ibrahim-events':
      return config.EVENTS_RETENTION
    default:
      return undefined
  }
}

/**
 * Blank retention is still a MANAGED lifecycle (rollover keeps running) with no delete —
 * written explicitly rather than skipped, so clearing the env var actually removes a
 * retention an earlier boot applied.
 */
export const lifecycleFor = (retention: string): estypes.IndicesDataStreamLifecycle =>
  retention ? { enabled: true, data_retention: retention } : { enabled: true }
