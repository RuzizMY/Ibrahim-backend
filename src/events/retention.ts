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
    case 'ibrahim-rum':
      return config.TELEMETRY_RETENTION_RUM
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

// ---- ILM fallback (Elasticsearch below 8.14) ----------------------------------------------

/**
 * A cluster without data stream lifecycle still has ILM (7.9+ manages data streams), so
 * "too old" is not "nothing expires" — it is a different mechanism. The policy mirrors what
 * DSL would do: roll the write index over on an age derived from the retention, then delete
 * a backing index `retention` after it rolled over. Like DSL, age counts from rollover, so a
 * document can outlive the retention by at most one rollover period.
 *
 * Shared by the platform's own event store and the data-source index editor, so both ask
 * the same question the same way.
 */

/** The marker in `_meta` that says Ibrahim wrote this policy and may overwrite it. */
export const ILM_MANAGED_BY = 'ibrahim'

export const ilmPolicyNameFor = (stream: string): string => `${stream}-retention`

const UNIT_MS: Record<string, number> = {
  nanos: 1e-6,
  micros: 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

/** An ES duration (`30d`, `12h`) in milliseconds; null for anything that is not one. */
export function durationMs(value: string | null | undefined): number | null {
  const m = /^(\d+)(nanos|micros|ms|s|m|h|d)$/.exec((value ?? '').trim())
  return m ? Number(m[1]) * UNIT_MS[m[2]!]! : null
}

/**
 * Rollover age, the way DSL's `auto` picks it: a short retention rolls often so a backing
 * index can actually become old enough to delete; keep-forever rolls monthly.
 */
export function ilmRolloverMaxAge(retention: string): string {
  const ms = durationMs(retention)
  if (ms === null) return '30d'
  if (ms <= UNIT_MS.d!) return '1h'
  if (ms <= 14 * UNIT_MS.d!) return '1d'
  if (ms <= 90 * UNIT_MS.d!) return '7d'
  return '30d'
}

/**
 * The policy body. Blank retention is a policy with rollover and no delete phase — written
 * rather than skipped for the same reason `lifecycleFor('')` is: clearing a retention must
 * remove the delete an earlier write added.
 */
export function ilmRetentionPolicy(
  retention: string,
  meta: Record<string, unknown> = {},
  tiers: IlmTiers = {},
): estypes.IlmPolicy {
  const deleteMs = retention ? durationMs(retention) : null
  // a tier only exists if it starts before the data is deleted — a warm phase at
  // 30d on a 7d retention would just be a phase nothing ever reaches
  const before = (age: string | undefined): age is string => {
    const ms = durationMs(age)
    return ms !== null && (deleteMs === null || ms < deleteMs)
  }
  const warm = before(tiers.warmAfter)
  const cold = before(tiers.coldAfter) && !!tiers.snapshotRepo &&
    (!warm || durationMs(tiers.coldAfter)! > durationMs(tiers.warmAfter)!)
  // ES injects a data-tier `migrate` into warm/cold; on a cluster with no warm/cold
  // nodes that would park every index in "waiting for allocation" forever
  const migrate = tiers.allocate === false ? { migrate: { enabled: false } } : {}
  return {
    _meta: {
      managed_by: ILM_MANAGED_BY,
      retention: retention || null,
      ...(warm ? { warm_after: tiers.warmAfter } : {}),
      ...(cold ? { cold_after: tiers.coldAfter, snapshot_repository: tiers.snapshotRepo } : {}),
      ...meta,
    },
    phases: {
      hot: {
        min_age: '0ms',
        actions: {
          rollover: { max_age: ilmRolloverMaxAge(retention), max_primary_shard_size: '50gb' },
        },
      },
      ...(warm
        ? {
            warm: {
              min_age: tiers.warmAfter,
              actions: {
                readonly: {},
                shrink: { number_of_shards: 1 },
                forcemerge: { max_num_segments: 1 },
                ...migrate,
              },
            },
          }
        : {}),
      ...(cold
        ? {
            cold: {
              min_age: tiers.coldAfter,
              actions: { searchable_snapshot: { snapshot_repository: tiers.snapshotRepo! }, ...migrate },
            },
          }
        : {}),
      ...(retention ? { delete: { min_age: retention, actions: { delete: {} } } } : {}),
    },
  }
}

/**
 * P1 storage tiering — optional warm/cold phases for an ILM policy. All opt-in:
 * with nothing set the policy is exactly the hot + delete it always was, so a
 * single-node dev cluster is unaffected.
 */
export interface IlmTiers {
  /** ES duration after rollover: readonly + shrink + forcemerge (+ move to warm nodes) */
  warmAfter?: string
  /** ES duration after rollover: mount as a searchable snapshot — only with a repository */
  coldAfter?: string
  snapshotRepo?: string
  /** false → disable the implicit data-tier migrate (no warm/cold nodes) */
  allocate?: boolean
}

/** The platform event store's tiers, from ES_ILM_* (never applied to a customer's cluster). */
export function platformIlmTiers(): IlmTiers {
  return {
    warmAfter: config.ES_ILM_WARM_AFTER || undefined,
    coldAfter: config.ES_ILM_COLD_AFTER || undefined,
    // a repository this deployment registers itself is the obvious place for cold data too
    snapshotRepo: config.ES_ILM_SNAPSHOT_REPO || (config.ES_SNAPSHOT_S3_BUCKET ? config.ES_SNAPSHOT_REPO : '') || undefined,
    allocate: config.ES_ILM_TIER_ALLOCATION,
  }
}

/**
 * Tiers need ILM: data stream lifecycle has no warm/cold phases. When any tier is
 * configured the event store manages its streams with ILM even on 8.14+.
 */
export function platformTieringEnabled(): boolean {
  const t = platformIlmTiers()
  return durationMs(t.warmAfter) !== null || (durationMs(t.coldAfter) !== null && !!t.snapshotRepo)
}

/** The retention an ILM policy enforces: its delete phase's age, or null when it deletes nothing. */
export function ilmDeleteAfter(policy: estypes.IlmPolicy | undefined | null): string | null {
  const del = policy?.phases?.delete as { min_age?: unknown; actions?: Record<string, unknown> } | undefined
  if (!del || !del.actions || !('delete' in del.actions)) return null
  return del.min_age != null ? String(del.min_age) : '0ms'
}

// ---- snapshot backup (SLM) ----------------------------------------------------------------

/**
 * ILM decides how long LIVE data stays; SLM is the backup beside it — a scheduled copy of
 * every `ibrahim-*` stream into the snapshot repository, kept past the point ILM deletes the
 * index. Unlike the cold phase it needs no Enterprise licence, but a snapshot is not
 * searchable until it is restored.
 */
export const SLM_POLICY_ID = 'ibrahim-telemetry-backup'

/** The repository registration, or null when this deployment registers none. */
export function s3RepositoryBody(): estypes.SnapshotRepository | null {
  if (!config.ES_SNAPSHOT_S3_BUCKET) return null
  return {
    type: 's3',
    settings: {
      bucket: config.ES_SNAPSHOT_S3_BUCKET,
      client: config.ES_SNAPSHOT_S3_CLIENT,
      ...(config.ES_SNAPSHOT_S3_BASE_PATH ? { base_path: config.ES_SNAPSHOT_S3_BASE_PATH } : {}),
      compress: true,
    },
  } as estypes.SnapshotRepository
}

/** The SLM policy body, or null when no schedule is configured. */
export function slmPolicyBody(): estypes.SlmPutLifecycleRequest | null {
  if (!config.ES_SLM_SCHEDULE.trim() || !config.ES_SNAPSHOT_REPO) return null
  return {
    policy_id: SLM_POLICY_ID,
    schedule: config.ES_SLM_SCHEDULE.trim(),
    // date math, so each snapshot gets a unique, sortable name
    name: '<ibrahim-{now/d}-{now{HH.mm}}>',
    repository: config.ES_SNAPSHOT_REPO,
    config: {
      // data stream names, so every backing index (and a mounted cold one) is included
      indices: ['ibrahim-*'],
      ignore_unavailable: true,
      include_global_state: false,
      metadata: { managed_by: ILM_MANAGED_BY },
    },
    retention: {
      expire_after: config.ES_SLM_EXPIRE_AFTER,
      min_count: config.ES_SLM_MIN_COUNT,
      max_count: Math.max(config.ES_SLM_MAX_COUNT, config.ES_SLM_MIN_COUNT),
    },
  }
}
