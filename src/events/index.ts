import { Client, type estypes } from '@elastic/elasticsearch'
import { pino } from 'pino'
import { config } from '../config.js'
import {
  configuredLogTiers,
  lifecycleFor,
  MIN_LIFECYCLE_VERSION,
  retentionForStream,
  supportsLifecycle,
} from './retention.js'

const log = pino({ name: 'event-store', level: config.LOG_LEVEL })

export const esClient = new Client({ node: config.ES_URL })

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
 */
export async function bootstrapEventStore(): Promise<boolean> {
  try {
    const info = await esClient.info()
    const lifecycle = supportsLifecycle(info.version?.number, info.version?.build_flavor)
    if (!lifecycle) {
      log.error(
        { version: info.version?.number, required: MIN_LIFECYCLE_VERSION },
        'Elasticsearch is too old for data stream lifecycle — telemetry retention is NOT applied; documents are kept until deleted by hand',
      )
    }

    for (const { name, props } of DATASTREAMS) {
      const retention = retentionForStream(name)
      await esClient.indices.putIndexTemplate({
        name: `${name}-template`,
        index_patterns: [`${name}*`],
        data_stream: {},
        template: {
          mappings: {
            properties: props,
          },
          ...(lifecycle && retention !== undefined ? { lifecycle: lifecycleFor(retention) } : {}),
        },
      })
    }

    const tiers = configuredLogTiers()
    for (const tier of tiers) {
      await esClient.indices.putIndexTemplate({
        name: `ibrahim-logs-${tier}-template`,
        index_patterns: [`ibrahim-logs-${tier}`],
        data_stream: {},
        priority: 100,
        template: {
          mappings: { properties: LOG_PROPS },
          ...(lifecycle ? { lifecycle: lifecycleFor(tier) } : {}),
        },
      })
    }

    if (lifecycle) {
      const existing: Array<[string, string]> = [
        ...DATASTREAMS.flatMap(({ name }): Array<[string, string]> => {
          const retention = retentionForStream(name)
          return retention === undefined ? [] : [[name, retention]]
        }),
        ...tiers.map((tier): [string, string] => [`ibrahim-logs-${tier}`, tier]),
      ]
      // one call per stream: a stream that does not exist yet is a 404 we expect, and it
      // will inherit the template's lifecycle the moment its first document lands
      for (const [name, retention] of existing) {
        await esClient.indices.putDataLifecycle({ name, ...lifecycleFor(retention) }, { ignore: [404] })
      }
    }

    log.info({ retention: lifecycle, tiers }, 'event store templates ready')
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
