import type { estypes } from '@elastic/elasticsearch'
import { pino } from 'pino'
import { config } from '../../config.js'
import {
  configuredLogTiers,
  ilmPolicyNameFor,
  ilmRetentionPolicy,
  platformIlmTiers,
  platformTieringEnabled,
  lifecycleFor,
  MIN_LIFECYCLE_VERSION,
  retentionForStream,
  s3RepositoryBody,
  SLM_POLICY_ID,
  slmPolicyBody,
  supportsLifecycle,
} from '../../events/retention.js'
import { esClient } from './client.js'
import { platformEsInUse } from '../modes.js'

/**
 * The platform Elasticsearch's templates, lifecycles and backups — moved from `events/index.ts`
 * in docs/CLICKHOUSE.md C1. Deleted in C9 with the rest of `src/telemetry-store/es/`.
 */

const log = pino({ name: 'event-store', level: config.LOG_LEVEL })

const BASE_PROPS = {
  '@timestamp': { type: 'date' },
  workspaceId: { type: 'keyword' },
  kind: { type: 'keyword' },
  resourceType: { type: 'keyword' },
  resourceId: { type: 'keyword' },
  actor: { type: 'keyword' },
} as const

// plan 15: normalized metric points — serviceId/metric are aggregated on (term),
// value is a numeric agg field, labels stay a searchable flat object.
const METRIC_PROPS = {
  serviceId: { type: 'keyword' },
  metric: { type: 'keyword' },
  value: { type: 'double' },
  labels: { type: 'flattened' },
} as const

/**
 * PLAN_7 T0 — the telemetry contract (PLAN_7_IMPLT §4). Identity is `keyword` so every
 * field is aggregatable; `attributes` is `flattened` so a parser may emit anything
 * without a mapping explosion; tenant fields are written by the ingest path from the
 * authenticated agent/token and never from the payload.
 */
const TELEMETRY_PROPS = {
  '@timestamp': { type: 'date' },
  workspaceId: { type: 'keyword' },
  nodeId: { type: 'keyword' },
  appId: { type: 'keyword' },
  environment: { type: 'keyword' },
  trace_id: { type: 'keyword' },
  span_id: { type: 'keyword' },
  'service.name': { type: 'keyword' },
  'service.version': { type: 'keyword' },
  'host.name': { type: 'keyword' },
  'container.name': { type: 'keyword' },
  'container.image': { type: 'keyword' },
  'k8s.cluster.name': { type: 'keyword' },
  'k8s.namespace.name': { type: 'keyword' },
  'k8s.pod.name': { type: 'keyword' },
  'k8s.container.name': { type: 'keyword' },
  /** timestamp was further from ingest time than TELEMETRY_MAX_SKEW_MS — flagged, not dropped */
  late: { type: 'boolean' },
  attributes: { type: 'flattened' },
} as const satisfies Record<string, estypes.MappingProperty>

const LOG_PROPS = {
  ...TELEMETRY_PROPS,
  severity: { type: 'keyword' },
  /** the message. match_only_text: full-text search without the positions index */
  body: { type: 'match_only_text' },
  source: { type: 'keyword' },
  sourceId: { type: 'keyword' },
  sourcePath: { type: 'keyword' },
} as const satisfies Record<string, estypes.MappingProperty>

const TRACE_PROPS = {
  ...TELEMETRY_PROPS,
  parent_span_id: { type: 'keyword' },
  name: { type: 'keyword' },
  kind: { type: 'keyword' },
  startTime: { type: 'date' },
  endTime: { type: 'date' },
  durationMs: { type: 'double' },
  status: { type: 'keyword' },
  statusMessage: { type: 'match_only_text' },
  /** span events kept verbatim for the detail panel; never aggregated, so never indexed */
  events: { type: 'object', enabled: false },
} as const satisfies Record<string, estypes.MappingProperty>

/**
 * docs/ANALYTICS.md §7.1 — real-user monitoring events. Tenant and application come from
 * the RUM key, never the payload. `props` is `flattened` (§5.3: arbitrary customer JSON,
 * no mapping explosion, no type conflicts). Every string a browser sent is scrubbed
 * before it reaches here (`modules/rum/scrub.ts`).
 */
const RUM_PROPS = {
  '@timestamp': { type: 'date' },
  received_at: { type: 'date' },
  ts_client: { type: 'date' },
  clock_skewed: { type: 'boolean' },
  workspaceId: { type: 'keyword' },
  'app.id': { type: 'keyword' },
  'app.env': { type: 'keyword' },
  'app.version': { type: 'keyword' },
  'event.id': { type: 'keyword' },
  'event.type': { type: 'keyword' },
  'event.name': { type: 'keyword' },
  'session.id': { type: 'keyword' },
  'session.replay': { type: 'boolean' },
  'user.id': { type: 'keyword' },
  'page.path': { type: 'keyword' },
  'page.route': { type: 'keyword' },
  'page.query': { type: 'keyword' },
  'page.referrer': { type: 'keyword' },
  'view.duration_ms': { type: 'double' },
  'action.target': { type: 'keyword' },
  'error.message': { type: 'match_only_text' },
  'error.type': { type: 'keyword' },
  /** R2: the aggregation key of the Errors view (`errorGroup` in modules/rum/scrub.ts) */
  'error.group': { type: 'keyword' },
  'error.stack': { type: 'text', index: false },
  'error.source': { type: 'keyword' },
  'vital.name': { type: 'keyword' },
  'vital.value': { type: 'double' },
  'vital.rating': { type: 'keyword' },
  'resource.url': { type: 'keyword' },
  'resource.method': { type: 'keyword' },
  'resource.status': { type: 'integer' },
  'resource.duration_ms': { type: 'double' },
  'resource.kind': { type: 'keyword' },
  'trace.id': { type: 'keyword' },
  'span.id': { type: 'keyword' },
  /** R4 — `replay_segment` events: what was uploaded, so listing a recording needs no object-store scan */
  'replay.seq': { type: 'integer' },
  'replay.bytes': { type: 'long' },
  'replay.enc': { type: 'keyword' },
  'replay.day': { type: 'keyword' },
  'replay.final': { type: 'boolean' },
  'replay.stopped': { type: 'keyword' },
  'device.type': { type: 'keyword' },
  'browser.name': { type: 'keyword' },
  'browser.version': { type: 'keyword' },
  'os.name': { type: 'keyword' },
  'geo.country': { type: 'keyword' },
  props: { type: 'flattened' },
} as const satisfies Record<string, estypes.MappingProperty>

const DATASTREAMS: Array<{ name: string; props: Record<string, estypes.MappingProperty> }> = [
  { name: 'ibrahim-events', props: BASE_PROPS },
  { name: 'ibrahim-workflow-runs', props: BASE_PROPS },
  { name: 'ibrahim-pipeline-runs', props: BASE_PROPS },
  { name: 'ibrahim-metrics', props: { ...BASE_PROPS, ...METRIC_PROPS } },
  // PLAN_7 T0: two new datastreams BESIDE the shipped ones — one event store (§0)
  { name: 'ibrahim-logs', props: LOG_PROPS },
  { name: 'ibrahim-traces', props: TRACE_PROPS },
  // docs/ANALYTICS.md R0 — RUM events (ES only; not a ClickHouse-routed signal yet)
  { name: 'ibrahim-rum', props: RUM_PROPS },
]

/**
 * Idempotent index-template bootstrap; logs and continues when ES is down.
 *
 * DATADOG_IMPLT_2 O3 — also owns retention: a lifecycle on every managed template, a
 * higher-priority template per log retention tier (the base `ibrahim-logs*` pattern matches
 * `ibrahim-logs-7d` too, and ES refuses two overlapping templates at one priority), and the
 * same lifecycle pushed onto streams that already exist.
 *
 * Below 8.14 there is no data stream lifecycle, so retention falls back to ILM: one policy
 * per managed stream (`<stream>-retention`, rollover + delete), named in the template's
 * `index.lifecycle.name` for backing indices created later and written onto the existing
 * stream's backing indices for the ones already there.
 */
export async function bootstrapEventStore(): Promise<boolean> {
  // TELEMETRY_STORE=clickhouse (every signal on ClickHouse both ways): the platform ES is not part
  // of this deployment, so it is neither bootstrapped nor dialled
  if (!platformEsInUse()) {
    log.info('every telemetry signal is on ClickHouse — skipping the platform Elasticsearch bootstrap')
    return false
  }
  try {
    const info = await esClient.info()
    // the repository first: an ILM cold phase naming a repository that does not exist is refused
    await bootstrapSnapshots()
    // P1 storage tiering: warm/cold phases exist only in ILM, so configuring a tier
    // (ES_ILM_WARM_AFTER / ES_ILM_COLD_AFTER + ES_ILM_SNAPSHOT_REPO) opts the event
    // store into ILM even where data stream lifecycle is available
    const tiering = platformTieringEnabled()
    const lifecycle = supportsLifecycle(info.version?.number, info.version?.build_flavor) && !tiering
    if (tiering) {
      log.info({ tiers: platformIlmTiers() }, 'ILM storage tiers configured — event store retention is managed by ILM')
    } else if (!lifecycle) {
      log.warn(
        { version: info.version?.number, required: MIN_LIFECYCLE_VERSION },
        'Elasticsearch has no data stream lifecycle — telemetry retention is applied through ILM policies instead',
      )
    }

    const tiers = configuredLogTiers()
    // stream → retention, for every stream this plan manages ('' = keep forever)
    const managed: Array<[string, string]> = [
      ...DATASTREAMS.flatMap(({ name }): Array<[string, string]> => {
        const retention = retentionForStream(name)
        return retention === undefined ? [] : [[name, retention]]
      }),
      ...tiers.map((tier): [string, string] => [`ibrahim-logs-${tier}`, tier]),
    ]

    // ILM: the policy must exist before a template names it, or the first backing index
    // created from that template is an ILM error from birth
    let ilm = false
    if (!lifecycle) {
      try {
        for (const [name, retention] of managed) {
          await esClient.ilm.putLifecycle({
            name: ilmPolicyNameFor(name),
            policy: ilmRetentionPolicy(retention, {}, platformIlmTiers()),
          })
        }
        ilm = true
      } catch (err) {
        log.error(
          { err: (err as Error).message },
          'could not write ILM retention policies — telemetry retention is NOT applied; documents are kept until deleted by hand',
        )
      }
    }

    /** What a template carries for retention: a DSL lifecycle, an ILM policy name, or nothing. */
    const retentionTemplate = (name: string, retention: string | undefined) => {
      if (retention === undefined) return {}
      if (lifecycle) return { lifecycle: lifecycleFor(retention) }
      if (ilm) return { settings: { 'index.lifecycle.name': ilmPolicyNameFor(name) } }
      return {}
    }

    for (const { name, props } of DATASTREAMS) {
      await esClient.indices.putIndexTemplate({
        name: `${name}-template`,
        index_patterns: [`${name}*`],
        data_stream: {},
        template: {
          mappings: {
            properties: props,
          },
          ...retentionTemplate(name, retentionForStream(name)),
        },
      })
    }

    // docs/ANALYTICS.md R2 — a template change never reaches a backing index that exists, so a
    // field added to the RUM mapping (`error.group`, which the Errors view aggregates on) is
    // also pushed onto the live stream. Additive only; a conflict is logged, never fatal.
    try {
      await esClient.indices.putMapping({ index: 'ibrahim-rum', properties: RUM_PROPS }, { ignore: [404] })
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'could not update the ibrahim-rum mapping — new RUM fields apply from the next rollover')
    }

    for (const tier of tiers) {
      const name = `ibrahim-logs-${tier}`
      await esClient.indices.putIndexTemplate({
        name: `${name}-template`,
        index_patterns: [name],
        data_stream: {},
        priority: 100,
        template: {
          mappings: { properties: LOG_PROPS },
          ...retentionTemplate(name, tier),
        },
      })
    }

    // one call per stream: a stream that does not exist yet is a 404 we expect, and it
    // will inherit the template's retention the moment its first document lands
    if (lifecycle) {
      for (const [name, retention] of managed) {
        await esClient.indices.putDataLifecycle({ name, ...lifecycleFor(retention) }, { ignore: [404] })
      }
    } else if (ilm) {
      for (const [name] of managed) {
        await esClient.indices.putSettings(
          { index: name, settings: { 'index.lifecycle.name': ilmPolicyNameFor(name) } as never },
          { ignore: [404] },
        )
      }
    }

    log.info({ retention: lifecycle ? 'dsl' : ilm ? 'ilm' : 'none', tiers }, 'event store templates ready')
    return true
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'event store unavailable — events will be dropped')
    return false
  }
}

/**
 * Snapshot repository + SLM backup policy, both from env. Best-effort and separate from the
 * templates: a missing S3 plugin or a keystore without credentials must cost the backup,
 * never the event store. Credentials are the keystore's (never sent from here).
 */
async function bootstrapSnapshots(): Promise<void> {
  const repo = s3RepositoryBody()
  if (repo) {
    try {
      await esClient.snapshot.createRepository({ name: config.ES_SNAPSHOT_REPO, repository: repo, verify: true })
      log.info({ repository: config.ES_SNAPSHOT_REPO, bucket: config.ES_SNAPSHOT_S3_BUCKET }, 'snapshot repository registered')
    } catch (err) {
      log.error(
        { err: (err as Error).message, repository: config.ES_SNAPSHOT_REPO },
        'could not register the snapshot repository — check the bucket and s3.client.* in the Elasticsearch keystore; no backup or cold tier until it is fixed',
      )
      return
    }
  }

  const slm = slmPolicyBody()
  try {
    if (slm) {
      await esClient.slm.putLifecycle(slm)
      log.info({ policy: SLM_POLICY_ID, schedule: slm.schedule, repository: slm.repository }, 'SLM backup policy written')
    } else {
      // clearing ES_SLM_SCHEDULE removes the policy an earlier boot wrote
      await esClient.slm.deleteLifecycle({ policy_id: SLM_POLICY_ID }, { ignore: [404] })
    }
  } catch (err) {
    log.error({ err: (err as Error).message, policy: SLM_POLICY_ID }, 'could not write the SLM backup policy — telemetry is NOT being backed up')
  }
}

/** `null` = the platform ES is not in use (TELEMETRY_STORE=clickhouse), the same as an unconfigured ClickHouse. */
export async function pingEventStore(): Promise<boolean | null> {
  if (!platformEsInUse()) return null
  try {
    await esClient.ping()
    return true
  } catch {
    return false
  }
}
