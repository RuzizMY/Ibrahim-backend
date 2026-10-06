import { and, eq, or } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { monitoredServices } from '../../db/schema.js'
import { esClient } from '../../events/index.js'
import { AppError } from '../../lib/errors.js'
import { normalizeMapping, RANGES, type RangeKey } from '../observe/schemas.js'
import { getEvents, loadService, METRIC_INDEX, type MonitoredServiceRow } from '../observe/service.js'
import { esTimeout, esTransport, resolveAnchor } from '../telemetry/query-guard.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §7 — the metric store itself, and the rest of a service's page.
 *
 * `ibrahim-metrics` was reachable only through pre-shaped summaries: a service's SLO, a
 * host's four axes, a model's stats. Every one of those reads a FIXED set of keys, so a
 * custom OTLP metric — `checkout.cart_size`, `queue.depth`, the thing somebody instrumented
 * precisely because the built-in numbers did not answer their question — was stored, paid
 * for, charted on a dashboard, and invisible to the assistant.
 *
 * Two reads close that, and they are the same question in two steps because a model cannot
 * guess a metric name: `listMetricNames` says what exists, `queryMetric` reads one.
 *
 * What keeps this from being §8's "raw query proxy" wearing a nicer shape:
 *
 *  - there is no query language here. A caller names ONE metric, an aggregation from a
 *    fixed list, exact label matches and at most one label to group by; every one of them
 *    becomes a `term` or an aggregation WE wrote. Nothing a caller sends is ever parsed as
 *    a query string, a script or a field path beyond `labels.<key>` with a checked key
 *  - the workspace filter is not a parameter
 *  - a window is always chosen and never wider than seven days
 *  - the answer is a SUMMARY: totals, a dozen buckets, ten groups. The store keeps a point
 *    per scrape and a turn's byte budget could not carry them, and should not
 *
 * The other two tools are the remainder of `/observe/[id]`: the events a service's timeline
 * draws, and the panels somebody built for it — which is the fastest way to learn which
 * metric keys the people who run this service actually watch.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()
const timeSchema = z.string().max(64).optional()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The widest window a metric read may span. The logs/traces ceiling, chosen for the same reason. */
const MAX_WINDOW_MS = 7 * 86_400_000
/** Buckets in the returned shape: enough to see a step change, few enough to fit a turn. */
const SERIES_BUCKETS = 12
const MAX_GROUPS = 10

/**
 * A label key becomes part of a field path (`labels.<key>`), so it is the one caller value
 * that is not bound as a term. Constrained to what a metric label can actually be called —
 * no wildcard, no quote, no whitespace.
 */
const LABEL_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.\-/]{0,119}$/
const labelKeySchema = z.string().regex(LABEL_KEY_RE, 'not a label name')

interface Window {
  fromMs: number
  toMs: number
  from: string
  to: string
}

function resolveWindow(from: string | undefined, to: string | undefined, fallback: string): Window {
  const now = Date.now()
  const fromMs = resolveAnchor(from ?? fallback, now)
  const toMs = to ? resolveAnchor(to, now) : now
  if (fromMs >= toMs) throw new AppError('invalid_time_range', 'The range starts after it ends', 400)
  if (toMs - fromMs > MAX_WINDOW_MS) {
    throw new AppError('time_range_too_wide', 'A metric query can span at most 7d — narrow the range', 400)
  }
  return { fromMs, toMs, from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() }
}

const findMonitoredService = async (workspaceId: string, service: string): Promise<MonitoredServiceRow | null> => {
  const [match] = await db
    .select({ id: monitoredServices.id })
    .from(monitoredServices)
    .where(
      and(
        eq(monitoredServices.workspaceId, workspaceId),
        or(
          eq(monitoredServices.slug, service),
          eq(monitoredServices.name, service),
          // the id column is a uuid — comparing it to a plain name makes Postgres throw on the cast
          ...(UUID_RE.test(service) ? [eq(monitoredServices.id, service)] : []),
        ),
      ),
    )
    .limit(1)
  return match ? loadService(workspaceId, match.id) : null
}

/**
 * `serviceId` on a metric point is whatever wrote it: a monitored service's id for a
 * scrape, a node id or the OTLP `service.name` for telemetry. A model says the name a
 * person would, so a monitored service is resolved to its id and anything else is taken as
 * the literal source id — and the answer says which happened.
 */
async function resolveSource(
  ctx: ToolContext,
  ref: string | undefined,
): Promise<{ serviceId: string; resolvedAs: 'monitored_service' | 'literal'; name: string } | null> {
  if (!ref) return null
  const row = await findMonitoredService(ctx.workspaceId, ref)
  return row
    ? { serviceId: row.id, resolvedAs: 'monitored_service', name: row.name }
    : { serviceId: ref, resolvedAs: 'literal', name: ref }
}

const baseFilter = (ctx: ToolContext, window: Window): Record<string, unknown>[] => [
  { term: { workspaceId: ctx.workspaceId } },
  { range: { '@timestamp': { gte: window.from, lte: window.to } } },
]

const round = (n: number | null | undefined, digits = 4): number | null =>
  typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(digits)) : null

// ---- metric names ----------------------------------------------------------------------------

const listMetricNamesInput = z.object({
  q: z.string().max(200).optional(),
  service: z.string().max(200).optional(),
  from: timeSchema,
  limit: limitSchema,
})

interface NameBucket {
  key: string
  doc_count: number
  sources?: { value?: number }
  last?: { value_as_string?: string; value?: number | null }
}

const listMetricNames: AssistantTool<z.infer<typeof listMetricNamesInput>> = {
  name: 'listMetricNames',
  description:
    'The metric names this workspace actually stores — scraped service metrics, host metrics, and any custom metric an application sends over OTLP — ' +
    'with how many points each has in the window, how many sources report it and when it was last seen. ' +
    'Call this BEFORE queryMetric: a metric name cannot be guessed, and a name that does not exist reads the same as one that went quiet.',
  risk: 'read',
  input: listMetricNamesInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'only names containing this text, e.g. "queue" or "http"' },
    service: { type: 'string', description: 'only metrics from one source: a monitored service (name, slug or id) or an OTLP service name' },
    from: { type: 'string', description: 'start of the window: "now-24h" (default), "now-7d" or an ISO instant' },
    limit: limitField('how many names to return (default 50)'),
  }),
  async run(ctx, input) {
    const window = resolveWindow(input.from, undefined, 'now-24h')
    const source = await resolveSource(ctx, input.service)
    const filter = baseFilter(ctx, window)
    if (source) filter.push({ term: { serviceId: source.serviceId } })
    const res = await esClient.search(
      {
        index: `${METRIC_INDEX}*`,
        size: 0,
        timeout: esTimeout(),
        query: { bool: { filter } },
        aggregations: {
          names: {
            // read wide and filter here: a substring match is a regexp over every term in
            // Elasticsearch, and case-insensitivity there is a second one
            terms: { field: 'metric', size: 1_000 },
            aggregations: {
              sources: { cardinality: { field: 'serviceId' } },
              last: { max: { field: '@timestamp' } },
            },
          },
        },
      },
      esTransport(),
    )
    const agg = res.aggregations?.names as { buckets?: NameBucket[]; sum_other_doc_count?: number } | undefined
    const needle = input.q?.trim().toLowerCase()
    const all = (agg?.buckets ?? []).filter((b) => !needle || b.key.toLowerCase().includes(needle))
    const limit = clampLimit(input.limit, 50)
    return {
      window: { from: window.from, to: window.to },
      ...(source ? { source: { id: source.serviceId, name: source.name, resolvedAs: source.resolvedAs } } : {}),
      total: all.length,
      items: all.slice(0, limit).map((b) => ({
        metric: b.key,
        points: b.doc_count,
        sources: b.sources?.value ?? null,
        lastSeen: b.last?.value_as_string ?? null,
      })),
      ...(all.length > limit ? { truncated: true } : {}),
      // more than a thousand distinct names is a cardinality problem, and the answer must
      // not be read as the whole list
      ...((agg?.sum_other_doc_count ?? 0) > 0
        ? { note: 'This workspace stores more than 1000 metric names; only the busiest were read. Narrow with a service, or see getMetricCardinality.' }
        : all.length === 0
          ? {
              note: needle
                ? `No stored metric name contains "${input.q}" in this window. Try a shorter fragment, a wider window, or no filter at all.`
                : 'No metric points were stored in this window. That means nothing reported — it is not a reading of zero.',
            }
          : {}),
    }
  },
  cite: () => [{ kind: 'metric', label: 'Stored metrics', href: '/observe' }],
}

// ---- one metric ------------------------------------------------------------------------------

const AGGS = ['avg', 'sum', 'min', 'max', 'p95', 'count'] as const
type Agg = (typeof AGGS)[number]

const queryMetricInput = z.object({
  metric: z.string().min(1).max(300),
  service: z.string().max(200).optional(),
  labels: z.record(labelKeySchema, z.string().max(300)).refine((l) => Object.keys(l).length <= 5, 'at most 5 labels').optional(),
  groupBy: labelKeySchema.optional(),
  agg: z.enum(AGGS).default('avg'),
  from: timeSchema,
  to: timeSchema,
})

const valueAgg = (agg: Agg): Record<string, unknown> =>
  agg === 'p95'
    ? { percentiles: { field: 'value', percents: [95] } }
    : agg === 'count'
      ? { value_count: { field: 'value' } }
      : { [agg]: { field: 'value' } }

const readValue = (agg: Agg, raw: unknown): number | null => {
  if (!raw || typeof raw !== 'object') return null
  if (agg === 'p95') return round((raw as { values?: Record<string, number | null> }).values?.['95.0'])
  return round((raw as { value?: number | null }).value)
}

interface StatsAgg {
  count?: number
  min?: number | null
  max?: number | null
  avg?: number | null
  sum?: number | null
}

const queryMetric: AssistantTool<z.infer<typeof queryMetricInput>> = {
  name: 'queryMetric',
  description:
    'Read ONE stored metric by its exact name over a time window: the latest value, the average, minimum, maximum and p95, and a short series ' +
    'showing how it moved — optionally narrowed to one source or to exact label values, and optionally broken down by one label. ' +
    'This is the read for a custom or OTLP metric that no summary covers. Get the name from listMetricNames first. ' +
    'For a monitored service\'s SLO use getServiceMetrics, and for a host\'s CPU, memory, disk and network use getNodeMetrics — both already know what their numbers mean.',
  risk: 'read',
  input: queryMetricInput,
  parameters: objectSchema(
    {
      metric: { type: 'string', description: 'the exact metric name, as listMetricNames returns it' },
      service: { type: 'string', description: 'one source: a monitored service (name, slug or id) or an OTLP service name' },
      labels: {
        type: 'object',
        description: 'exact label matches, e.g. {"queue":"emails"} — at most 5',
        additionalProperties: { type: 'string' },
      },
      groupBy: { type: 'string', description: 'one label name to break the result down by, e.g. "queue" — the 10 busiest values are returned' },
      agg: { type: 'string', enum: [...AGGS], description: 'how points in each time bucket are combined (default avg)' },
      from: { type: 'string', description: 'start of the window: "now-1h" (default), "now-24h" or an ISO instant — at most 7d' },
      to: { type: 'string', description: 'end of the window; defaults to now' },
    },
    ['metric'],
  ),
  async run(ctx, input) {
    const window = resolveWindow(input.from, input.to, 'now-1h')
    const source = await resolveSource(ctx, input.service)
    const filter = baseFilter(ctx, window)
    filter.push({ term: { metric: input.metric } })
    if (source) filter.push({ term: { serviceId: source.serviceId } })
    for (const [key, value] of Object.entries(input.labels ?? {})) filter.push({ term: { [`labels.${key}`]: value } })

    const stepSeconds = Math.max(1, Math.ceil((window.toMs - window.fromMs) / SERIES_BUCKETS / 1000))
    const res = await esClient.search(
      {
        index: `${METRIC_INDEX}*`,
        size: 0,
        timeout: esTimeout(),
        query: { bool: { filter } },
        aggregations: {
          stats: { stats: { field: 'value' } },
          p95: { percentiles: { field: 'value', percents: [95] } },
          latest: {
            top_hits: { size: 1, sort: [{ '@timestamp': 'desc' }], _source: ['@timestamp', 'value'] },
          },
          sources: { terms: { field: 'serviceId', size: 6 } },
          series: {
            // min_doc_count 1: an interval with no reading is LEFT OUT rather than filled
            // with 0 — "nothing reported for ten minutes" and "it read zero" are different
            // facts, and only the second belongs in an average
            date_histogram: { field: '@timestamp', fixed_interval: `${stepSeconds}s`, min_doc_count: 1 },
            aggregations: { v: valueAgg(input.agg) },
          },
          ...(input.groupBy
            ? {
                groups: {
                  terms: { field: `labels.${input.groupBy}`, size: MAX_GROUPS },
                  aggregations: { v: valueAgg(input.agg), stats: { stats: { field: 'value' } } },
                },
              }
            : {}),
        },
      },
      esTransport(),
    )

    const aggs = (res.aggregations ?? {}) as Record<string, unknown>
    const stats = (aggs.stats ?? {}) as StatsAgg
    const latestHit = (aggs.latest as { hits?: { hits?: Array<{ _source?: { '@timestamp'?: string; value?: number } }> } })?.hits
      ?.hits?.[0]?._source
    const sources = ((aggs.sources as { buckets?: Array<{ key: string; doc_count: number }> })?.buckets ?? []).map((b) => ({
      id: b.key,
      points: b.doc_count,
    }))
    const series = (
      (aggs.series as { buckets?: Array<{ key: number; key_as_string?: string; doc_count: number; v?: unknown }> })?.buckets ?? []
    ).map((b) => ({
      time: b.key_as_string ?? new Date(b.key).toISOString(),
      value: readValue(input.agg, b.v),
      points: b.doc_count,
    }))
    const groupAgg = aggs.groups as
      | { buckets?: Array<{ key: string; doc_count: number; v?: unknown; stats?: StatsAgg }>; sum_other_doc_count?: number }
      | undefined
    const points = stats.count ?? 0

    return {
      metric: input.metric,
      agg: input.agg,
      window: { from: window.from, to: window.to, bucketSeconds: stepSeconds },
      ...(source ? { source: { id: source.serviceId, name: source.name, resolvedAs: source.resolvedAs } } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      points,
      latest: latestHit ? { value: round(latestHit.value), at: latestHit['@timestamp'] ?? null } : null,
      summary:
        points > 0
          ? {
              avg: round(stats.avg),
              min: round(stats.min),
              max: round(stats.max),
              sum: round(stats.sum),
              p95: readValue('p95', aggs.p95),
            }
          : null,
      series,
      // every bucket in the window had a reading, or some had none — gaps are not zeros
      gaps: Math.max(0, SERIES_BUCKETS - series.length),
      sources,
      ...(groupAgg
        ? {
            groupBy: input.groupBy,
            groups: (groupAgg.buckets ?? []).map((b) => ({
              value: b.key,
              points: b.doc_count,
              [input.agg]: readValue(input.agg, b.v),
              min: round(b.stats?.min),
              max: round(b.stats?.max),
            })),
            ...((groupAgg.sum_other_doc_count ?? 0) > 0 ? { groupsTruncated: true } : {}),
          }
        : {}),
      ...(res.timed_out ? { timedOut: true } : {}),
      note:
        points === 0
          ? 'No points for this metric in the window. A name that does not exist and a metric that stopped reporting look identical here — ' +
            'check the spelling with listMetricNames, then widen the window. This is not a reading of zero.'
          : !source && sources.length > 1
            ? `This mixes ${sources.length}${sources.length >= 6 ? '+' : ''} sources that report a metric of the same name. The summary is over all of them; ` +
              'name a service to read one, since averaging unrelated sources rarely means anything.'
            : input.groupBy && (groupAgg?.buckets ?? []).length === 0
              ? `No point carries a "${input.groupBy}" label, so there is nothing to break down by. The ungrouped figures above are still valid.`
              : `Summary figures are over the raw points; the series is ${input.agg} per ${stepSeconds}s bucket, and a bucket with no reading is omitted rather than shown as 0.`,
    }
  },
  cite: (input, output) => {
    const source = (output as { source?: { id: string; name: string; resolvedAs: string } }).source
    return [
      source?.resolvedAs === 'monitored_service'
        ? { kind: 'metric' as const, label: `${input.metric} — ${source.name}`, href: `/observe/${source.id}`, resourceId: source.id }
        : { kind: 'metric' as const, label: input.metric, href: '/observe' },
    ]
  },
}

// ---- a service's timeline --------------------------------------------------------------------

const RANGE_KEYS = Object.keys(RANGES) as [RangeKey, ...RangeKey[]]
const NOT_A_SERVICE =
  'No monitored service by that name exists in Observe. This tool only reads services registered on the /observe screen — listServices shows their names.'

const getServiceEventsInput = z.object({
  service: z.string().min(1).max(200),
  range: z.enum(RANGE_KEYS).optional(),
  level: z.enum(['critical', 'warning', 'info']).optional(),
  limit: limitSchema,
})

const getServiceEvents: AssistantTool<z.infer<typeof getServiceEventsInput>> = {
  name: 'getServiceEvents',
  description:
    'The timeline of one monitored service: its own scrape failures and status changes, plus every deployment and alert event that names it, newest first. ' +
    'These are the markers drawn on the service\'s charts — use it to place the moment a number turned against a deploy or an alert. ' +
    'It is narrower than searchEvents on purpose: it knows which events belong to THIS service.',
  risk: 'read',
  input: getServiceEventsInput,
  parameters: objectSchema(
    {
      service: { type: 'string', description: 'name, slug or id of a monitored service in Observe' },
      range: { type: 'string', enum: [...RANGE_KEYS], description: 'time window (default 24h)' },
      level: { type: 'string', enum: ['critical', 'warning', 'info'], description: 'only events of this level' },
      limit: limitField('how many events to return (default 20)'),
    },
    ['service'],
  ),
  async run(ctx, input) {
    const row = await findMonitoredService(ctx.workspaceId, input.service)
    if (!row) return { found: false, service: input.service, hint: NOT_A_SERVICE }
    const range = input.range ?? '24h'
    const all = (await getEvents(row, range)).filter((event) => !input.level || event.level === input.level)
    const limit = clampLimit(input.limit)
    const byLevel = { critical: 0, warning: 0, info: 0 }
    for (const event of all) byLevel[event.level] += 1
    return {
      found: true,
      id: row.id,
      name: row.name,
      range,
      total: all.length,
      byLevel,
      // `payload` is left to searchEvents: the message line is what a timeline shows, and
      // twenty whole payloads would spend the turn on one tool
      items: all.slice(0, limit).map((event) => ({
        time: event.time,
        kind: event.kind,
        level: event.level,
        message: event.message,
        resourceType: event.resourceType,
        resourceId: event.resourceId,
      })),
      ...(all.length > limit ? { truncated: true } : {}),
      ...(all.length === 0
        ? {
            note:
              'No events for this service in the window. A deployment or alert appears here only when it names the service ' +
              '(a rule tagged labels.service, a deploy of an application bound to it), and an unreachable event store also reads as empty — ' +
              'so this is not proof that nothing was deployed. searchEvents reads the whole workspace.',
          }
        : {}),
    }
  },
  cite: (_input, output) => {
    const result = output as { found: boolean; id?: string; name?: string }
    return result.found
      ? [{ kind: 'metric', label: `${result.name ?? 'service'} — events`, href: `/observe/${result.id}`, resourceId: result.id }]
      : []
  },
}

// ---- a service's panels ----------------------------------------------------------------------

const getServiceDashboardInput = z.object({ service: z.string().min(1).max(200) })

interface StoredPanel {
  id?: string
  title?: string
  description?: string
  type?: string
  unit?: string
  percentiles?: boolean
  series?: Array<{ key?: string; label?: string }>
  thresholds?: Array<{ value?: number; color?: string }>
}

const getServiceDashboard: AssistantTool<z.infer<typeof getServiceDashboardInput>> = {
  name: 'getServiceDashboard',
  description:
    'What one monitored service measures and how its page is laid out: every metric key it maps (with the expression behind it and its unit), ' +
    'and the panels built on those keys — title, chart type, which keys each one plots and any threshold lines. ' +
    'Use it to learn which numbers the people who run this service watch, and what a key like "queue_depth" is actually computed from.',
  risk: 'read',
  input: getServiceDashboardInput,
  parameters: objectSchema({ service: { type: 'string', description: 'name, slug or id of a monitored service in Observe' } }, ['service']),
  async run(ctx, input) {
    const row = await findMonitoredService(ctx.workspaceId, input.service)
    if (!row) return { found: false, service: input.service, hint: NOT_A_SERVICE }
    const scrape = (row.scrape ?? {}) as { type?: string; intervalSeconds?: number; mapping?: unknown }
    const dashboard = (row.dashboard ?? {}) as { panels?: StoredPanel[]; defaultRange?: string; templateId?: string | null }
    const mapping = normalizeMapping(scrape.mapping)
    const panels = dashboard.panels ?? []
    const plotted = new Set(panels.flatMap((panel) => (panel.series ?? []).map((s) => s.key)))
    return {
      found: true,
      id: row.id,
      name: row.name,
      env: row.env,
      // the driver and its cadence, and nothing else from `scrape`: the URL and the auth
      // scheme are the connection, which is the scrape's business and not the dashboard's
      driver: scrape.type ?? null,
      intervalSeconds: scrape.intervalSeconds ?? null,
      slo: row.slo,
      templateId: dashboard.templateId ?? null,
      defaultRange: dashboard.defaultRange ?? null,
      metrics: Object.entries(mapping).map(([key, def]) => {
        const d = def as { expr?: string; unit?: string; label?: string }
        return { key, label: d.label ?? null, unit: d.unit ?? null, expr: d.expr ?? null, plotted: plotted.has(key) }
      }),
      panels: panels.map((panel) => ({
        id: panel.id ?? null,
        title: panel.title ?? null,
        description: panel.description ?? null,
        type: panel.type ?? 'line',
        unit: panel.unit ?? null,
        percentiles: panel.percentiles ?? false,
        series: (panel.series ?? []).map((s) => s.key ?? null),
        thresholds: (panel.thresholds ?? []).map((t) => t.value ?? null),
      })),
      ...(panels.length === 0
        ? { note: 'This service has no panels yet. Its mapped metrics above are still collected and still readable.' }
        : {}),
    }
  },
  cite: (_input, output) => {
    const result = output as { found: boolean; id?: string; name?: string }
    return result.found
      ? [{ kind: 'metric', label: `${result.name ?? 'service'} — panels`, href: `/observe/${result.id}`, resourceId: result.id }]
      : []
  },
}

export const ASSISTANT_METRIC_TOOLS: AssistantTool<never>[] = [
  listMetricNames,
  queryMetric,
  getServiceEvents,
  getServiceDashboard,
] as unknown as AssistantTool<never>[]
