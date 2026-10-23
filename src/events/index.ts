import { Client, type estypes } from '@elastic/elasticsearch'
import { pino } from 'pino'
import { config } from '../config.js'
import { BreakerTransport } from '../lib/es-breaker.js'
import {
  configuredLogTiers,
  ilmPolicyNameFor,
  ilmRetentionPolicy,
  platformIlmTiers,
  platformTieringEnabled,
  lifecycleFor,
  MIN_LIFECYCLE_VERSION,
  retentionForStream,
  supportsLifecycle,
} from './retention.js'

const log = pino({ name: 'event-store', level: config.LOG_LEVEL })

// read requests (search/count/esql…) go through a circuit breaker — see lib/es-breaker.ts
export const esClient = new Client({ node: config.ES_URL, Transport: BreakerTransport })

export interface PlatformEvent {
  workspaceId: string
  kind: string
  resourceType: string
  resourceId: string
  actor?: string
  payload?: Record<string, unknown>
}

/**
 * Exact-match filter over an event-store field, tolerant of how it got mapped.
 *
 * Our own templates map these as `keyword`, but a field that arrived only through
 * dynamic mapping is `text` with a `.keyword` subfield — so both spellings are
 * tried and the one that does not exist simply never matches. Every read of the
 * event store needs this, so it lives here rather than being re-declared per module.
 */
export const exactFilter = (field: string, value: string): Record<string, unknown> => ({
  bool: {
    should: [field, `${field}.keyword`].map((f) => ({ term: { [f]: value } })),
    minimum_should_match: 1,
  },
})

/**
 * §21: every engine writes structured events to ibrahim-events-*.
 * Fire-and-forget: event-store failure must never crash a caller (NFR 7.3).
 */
export function emitEvent(event: PlatformEvent): void {
  void esClient
    .index({
      index: 'ibrahim-events',
      op_type: 'create',
      document: { '@timestamp': new Date().toISOString(), ...event },
    })
    .catch((err) => log.warn({ err: err.message, kind: event.kind }, 'event drop: es unreachable'))
}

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

const DATASTREAMS: Array<{ name: string; props: Record<string, estypes.MappingProperty> }> = [
  { name: 'ibrahim-events', props: BASE_PROPS },
  { name: 'ibrahim-workflow-runs', props: BASE_PROPS },
  { name: 'ibrahim-pipeline-runs', props: BASE_PROPS },
  { name: 'ibrahim-metrics', props: { ...BASE_PROPS, ...METRIC_PROPS } },
  // PLAN_7 T0: two new datastreams BESIDE the shipped ones — one event store (§0)
  { name: 'ibrahim-logs', props: LOG_PROPS },
  { name: 'ibrahim-traces', props: TRACE_PROPS },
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
  try {
    const info = await esClient.info()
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

export async function pingEventStore(): Promise<boolean> {
  try {
    await esClient.ping()
    return true
  } catch {
    return false
  }
}
