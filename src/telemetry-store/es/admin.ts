import type { estypes } from '@elastic/elasticsearch'
import { config } from '../../config.js'
import { ilmDeleteAfter, platformTieringEnabled, SLM_POLICY_ID, supportsLifecycle } from '../../events/retention.js'
import { esClient } from './client.js'

/**
 * What the platform Elasticsearch actually APPLIED for retention and backup — the settings page
 * shows it beside what is configured (`/telemetry/retention`). Moved out of the route in
 * docs/CLICKHOUSE.md C1; the ClickHouse equivalent (TTL + BACKUP) arrives with C3/C9.
 */

export interface AppliedLifecycle {
  /** the stream exists in the cluster */
  exists: boolean
  /** data stream lifecycle manages it */
  managed: boolean
  /** retention as ES reports it; null = managed but kept forever, or not managed */
  retention: string | null
  /** the ILM policy managing it, on a cluster below 8.14 */
  policy?: string | null
}

export const MISSING: AppliedLifecycle = { exists: false, managed: false, retention: null }

async function readLifecycles(): Promise<Map<string, AppliedLifecycle>> {
  const res = (await esClient.indices.getDataLifecycle({ name: 'ibrahim-*' }, { ignore: [404] })) as
    | estypes.IndicesGetDataLifecycleResponse
    | Record<string, unknown>
  const out = new Map<string, AppliedLifecycle>()
  for (const ds of (res as estypes.IndicesGetDataLifecycleResponse).data_streams ?? []) {
    const lifecycle = ds.lifecycle
    out.set(ds.name, {
      exists: true,
      managed: !!lifecycle && lifecycle.enabled !== false,
      retention: lifecycle?.data_retention !== undefined ? String(lifecycle.data_retention) : null,
    })
  }
  return out
}

/**
 * Below 8.14: which ILM policy each stream's template names, and what that policy deletes.
 * `_data_stream` reports the policy the stream's template sets, which is the one every
 * backing index created from here on gets.
 */
async function readIlmLifecycles(): Promise<Map<string, AppliedLifecycle>> {
  const res = (await esClient.indices.getDataStream({ name: 'ibrahim-*' }, { ignore: [404] })) as
    | estypes.IndicesGetDataStreamResponse
    | Record<string, unknown>
  const streams = (res as estypes.IndicesGetDataStreamResponse).data_streams ?? []
  const names = [...new Set(streams.map((ds) => ds.ilm_policy).filter((p): p is string => !!p))]
  const policies = names.length
    ? ((await esClient.ilm.getLifecycle({ name: names.join(',') }, { ignore: [404] })) as estypes.IlmGetLifecycleResponse)
    : {}
  const out = new Map<string, AppliedLifecycle>()
  for (const ds of streams) {
    const policy = ds.ilm_policy ?? null
    out.set(ds.name, {
      exists: true,
      managed: !!policy && !!policies[policy],
      retention: policy ? ilmDeleteAfter(policies[policy]?.policy) : null,
      policy,
    })
  }
  return out
}

/**
 * The backup half: is the repository there, and when did the SLM policy last succeed. Read
 * from the cluster, never from env — a schedule that was configured but refused at boot must
 * not read as "backed up".
 */
async function readBackup() {
  const repository = config.ES_SNAPSHOT_REPO
  const repoRes = (await esClient.snapshot.getRepository({ name: repository }, { ignore: [404] })) as Record<
    string,
    { type?: string; settings?: Record<string, unknown> }
  >
  const repo = repoRes?.[repository]
  const slmRes = (await esClient.slm.getLifecycle({ policy_id: SLM_POLICY_ID }, { ignore: [404] })) as Record<
    string,
    estypes.SlmSnapshotLifecycle
  >
  const p = slmRes?.[SLM_POLICY_ID]
  // the client types omit `details` and `time_string`, which the API does return
  type Invocation = { snapshot_name: string; time?: unknown; time_string?: string; details?: string }
  const success = p?.last_success as Invocation | undefined
  const failure = p?.last_failure as Invocation | undefined
  const time = (t: unknown) => (t == null ? null : typeof t === 'number' ? new Date(t).toISOString() : String(t))
  return {
    repository: {
      name: repository,
      exists: !!repo?.type,
      type: repo?.type ?? null,
      bucket: (repo?.settings?.bucket as string | undefined) ?? null,
      basePath: (repo?.settings?.base_path as string | undefined) ?? null,
    },
    configured: !!config.ES_SLM_SCHEDULE.trim(),
    policy: p
      ? {
          id: SLM_POLICY_ID,
          schedule: p.policy.schedule,
          expireAfter: p.policy.retention?.expire_after != null ? String(p.policy.retention.expire_after) : null,
          maxCount: p.policy.retention?.max_count ?? null,
          lastSuccess: success ? { snapshot: success.snapshot_name, at: time(success.time ?? success.time_string) } : null,
          lastFailure: failure
            ? {
                snapshot: failure.snapshot_name,
                at: time(failure.time ?? failure.time_string),
                // a stack trace is not a reason; the first line is
                reason: failure.details ? String(failure.details).split('\n')[0]!.slice(0, 500) : null,
              }
            : null,
          nextAt: time(p.next_execution_millis ?? p.next_execution),
          taken: p.stats?.snapshots_taken ?? 0,
          failed: p.stats?.snapshots_failed ?? 0,
        }
      : null,
  }
}

export interface RetentionState {
  reachable: boolean
  version: string | null
  supported: boolean
  applied: Map<string, AppliedLifecycle>
  backup: Awaited<ReturnType<typeof readBackup>> | null
}

/** One read of the cluster's retention state; an unreachable cluster is `reachable: false`, never a throw. */
export async function readRetentionState(): Promise<RetentionState> {
  const state: RetentionState = { reachable: true, version: null, supported: false, applied: new Map(), backup: null }
  // configured warm/cold tiers move the event store onto ILM even where DSL exists
  const tiering = platformTieringEnabled()
  try {
    const info = await esClient.info()
    state.version = info.version?.number ?? null
    state.supported = supportsLifecycle(state.version, info.version?.build_flavor)
    // an old cluster has no lifecycle API to read; retention there is ILM's
    state.applied = state.supported && !tiering ? await readLifecycles() : await readIlmLifecycles()
    // serverless has no snapshot API; that is "no backup visible", not an outage
    state.backup = await readBackup().catch(() => null)
  } catch {
    state.reachable = false
  }
  return state
}
