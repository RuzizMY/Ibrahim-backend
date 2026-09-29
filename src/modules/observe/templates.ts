import {
  PANEL_GRID_COLUMNS,
  type DashboardConfig,
  type MetricDef,
  type PanelColor,
  type PanelConfig,
  type PanelType,
  type ScrapeConfig,
  type SloConfig,
} from './schemas.js'

/**
 * Built-in dashboard templates (§11.3, plan 15b). A template is a ready-made
 * `{ mapping, panels }` pair for a well-known exporter: pick one, point it at a
 * URL, and the service comes up with charts already laid out instead of an empty
 * dashboard and six placeholder metric names.
 *
 * Templates are seed data, not a live link — applying one copies its mapping and
 * panels onto the service, after which both are freely editable. `templateId` is
 * recorded on the dashboard purely for provenance in the UI.
 *
 * PromQL expressions are written to work against a stock exporter with no
 * relabeling. They aggregate across every instance the query API returns; add a
 * job/instance selector after applying to scope one target.
 */

export type TemplateCategory =
  | 'application'
  | 'infrastructure'
  | 'database'
  | 'messaging'
  | 'web'
  | 'probe'
  | 'logs'

export type TemplateAuth =
  | { type: 'basic'; username: string; secretHint: string }
  | { type: 'bearer'; secretHint: string }

export interface ObserveTemplate {
  id: string
  name: string
  description: string
  category: TemplateCategory
  driver: ScrapeConfig['type']
  /** what has to be running on the other end for the expressions to resolve */
  requires: string
  /** example target, shown as the URL placeholder when the template is picked */
  urlHint: string
  /**
   * A target URL that is fully determined except for the caller's own
   * identifiers, which are written as `<placeholder>`. Prefilled into the form,
   * where a leftover `<…>` blocks the save — so a hosted service whose metrics
   * URL is always the same shape costs one substitution instead of a doc lookup.
   * Left unset for every template whose URL is genuinely the operator's to
   * invent (`http://service:9090/metrics` is an example, not a value).
   */
  urlTemplate?: string
  /**
   * The credential shape the endpoint requires, prefilled when the template is
   * applied. A template never carries a secret — `secretHint` says what to
   * paste, and the value goes to the vault like any other scrape credential.
   */
  auth?: TemplateAuth
  intervalSeconds: number
  slo: SloConfig
  mapping: Record<string, MetricDef>
  panels: PanelConfig[]
}

// ---- authoring helpers ---------------------------------------------------------------

type MetricInput = Omit<MetricDef, 'unit' | 'agg'> & Partial<Pick<MetricDef, 'unit' | 'agg'>>

const m = (input: MetricInput): MetricDef => ({ unit: 'none', agg: 'avg', ...input })

interface PanelInput {
  id: string
  title: string
  description?: string
  type?: PanelType
  series: Array<{ key: string; label?: string; color?: PanelColor }>
  unit?: MetricDef['unit']
  min?: number
  max?: number
  stacked?: boolean
  percentiles?: boolean
  thresholds?: PanelConfig['thresholds']
  /** grid columns out of 12; defaults to half width */
  w?: number
  h?: number
}

/**
 * Flow panels left-to-right across the 12-column grid, wrapping when the next
 * panel no longer fits. Saves every template from hand-computing x/y, and keeps
 * the generated layouts gap-free.
 */
function flow(inputs: PanelInput[]): PanelConfig[] {
  let x = 0
  let y = 0
  let rowHeight = 0
  return inputs.map((input) => {
    const w = Math.min(input.w ?? 6, PANEL_GRID_COLUMNS)
    const h = input.h ?? 8
    if (x + w > PANEL_GRID_COLUMNS) {
      x = 0
      y += rowHeight
      rowHeight = 0
    }
    const layout = { x, y, w, h }
    x += w
    rowHeight = Math.max(rowHeight, h)
    return {
      id: input.id,
      title: input.title,
      ...(input.description ? { description: input.description } : {}),
      type: input.type ?? 'line',
      series: input.series,
      ...(input.unit ? { unit: input.unit } : {}),
      ...(input.min != null ? { min: input.min } : {}),
      ...(input.max != null ? { max: input.max } : {}),
      stacked: input.stacked ?? false,
      percentiles: input.percentiles ?? false,
      thresholds: input.thresholds ?? [],
      layout,
    }
  })
}

/** Percent panels share the same 0–100 axis and warn/critical bands. */
const PCT_THRESHOLDS: PanelConfig['thresholds'] = [
  { value: 70, color: 'amber' },
  { value: 85, color: 'red' },
]

const DEFAULT_SLO: SloConfig = { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 }

// ---- catalog -------------------------------------------------------------------------

const TEMPLATE_LIST: ObserveTemplate[] = [
  {
    id: 'website-uptime',
    name: 'Website / frontend uptime',
    description:
      'Point it at a URL and get availability, response time, status code and page weight. Nothing needs to be installed on the target — the platform makes the request itself.',
    category: 'probe',
    driver: 'http',
    requires: 'a reachable public URL',
    urlHint: 'https://example.com',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 1500, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      // `requests`/`errors`/`latency` keep their reserved meaning so the SLO
      // summary and computed status work without extra configuration
      requests: m({ expr: 'probe.checks', label: 'Checks', unit: 'count', agg: 'sum' }),
      errors: m({ expr: 'probe.down', label: 'Failed checks', unit: 'count', agg: 'sum' }),
      latency: m({ expr: 'probe.latency_ms', label: 'Response time', unit: 'ms', agg: 'p95' }),
      up: m({ expr: 'probe.up', label: 'Availability', unit: 'percent', agg: 'avg' }),
      status_code: m({ expr: 'probe.status', label: 'HTTP status', unit: 'none', agg: 'last' }),
      page_bytes: m({ expr: 'probe.bytes', label: 'Page size', unit: 'bytes', agg: 'avg' }),
    },
    panels: flow([
      {
        id: 'availability',
        title: 'Availability',
        type: 'area',
        series: [{ key: 'up', color: 'emerald' }],
        min: 0,
        max: 1,
        description: '1 = the check passed, 0 = it failed',
      },
      {
        id: 'latency',
        title: 'Response time',
        type: 'line',
        series: [{ key: 'latency', color: 'primary' }],
        unit: 'ms',
        percentiles: true,
      },
      { id: 'failures', title: 'Failed checks', type: 'bar', series: [{ key: 'errors', color: 'red' }], unit: 'count', w: 4, h: 6 },
      { id: 'status', title: 'Last HTTP status', type: 'stat', series: [{ key: 'status_code', color: 'slate' }], w: 4, h: 6 },
      { id: 'weight', title: 'Page size', type: 'area', series: [{ key: 'page_bytes', color: 'violet' }], unit: 'bytes', w: 4, h: 6 },
    ]),
  },

  {
    id: 'json-api',
    name: 'JSON API endpoint',
    description:
      'Probes an endpoint and charts numbers out of its JSON response. Mapping values are dotted paths into the body (`data.orders.total`) alongside the probe built-ins — rename them to match your payload.',
    category: 'application',
    driver: 'http',
    requires: 'an endpoint returning a JSON object',
    urlHint: 'https://api.example.com/stats',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 1000, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      requests: m({ expr: 'probe.checks', label: 'Checks', unit: 'count', agg: 'sum' }),
      errors: m({ expr: 'probe.down', label: 'Failed checks', unit: 'count', agg: 'sum' }),
      latency: m({ expr: 'probe.latency_ms', label: 'Response time', unit: 'ms', agg: 'p95' }),
      up: m({ expr: 'probe.up', label: 'Availability', unit: 'percent' }),
      value_total: m({ expr: 'data.total', label: 'Total', unit: 'count' }),
      value_active: m({ expr: 'data.active', label: 'Active', unit: 'count' }),
    },
    panels: flow([
      {
        id: 'business',
        title: 'Reported values',
        type: 'line',
        series: [
          { key: 'value_total', label: 'total', color: 'primary' },
          { key: 'value_active', label: 'active', color: 'emerald' },
        ],
        unit: 'count',
      },
      { id: 'latency', title: 'Response time', type: 'area', series: [{ key: 'latency', color: 'violet' }], unit: 'ms' },
      { id: 'availability', title: 'Availability', type: 'area', series: [{ key: 'up', color: 'emerald' }], min: 0, max: 1, w: 6, h: 6 },
      { id: 'failures', title: 'Failed checks', type: 'bar', series: [{ key: 'errors', color: 'red' }], unit: 'count', w: 6, h: 6 },
    ]),
  },

  {
    id: 'http-red',
    name: 'HTTP service (RED)',
    description:
      'Rate, Errors, Duration for any service exposing the Prometheus HTTP client/server histograms. The default starting point for an API.',
    category: 'application',
    driver: 'promql',
    requires: 'http_requests_total and http_request_duration_seconds_bucket',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 300, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      requests: m({ expr: 'sum(rate(http_requests_total[5m]))', label: 'Requests/s', unit: 'ops' }),
      errors: m({
        expr: 'sum(rate(http_requests_total{status=~"5.."}[5m]))',
        label: '5xx/s',
        unit: 'ops',
      }),
      error_ratio: m({
        expr: '100 * sum(rate(http_requests_total{status=~"5.."}[5m])) / clamp_min(sum(rate(http_requests_total[5m])), 1)',
        label: 'Error ratio',
        unit: 'percent',
      }),
      latency: m({
        expr: 'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m]))) * 1000',
        label: 'p95 latency',
        unit: 'ms',
      }),
      latency_p50: m({
        expr: 'histogram_quantile(0.50, sum by (le) (rate(http_request_duration_seconds_bucket[5m]))) * 1000',
        label: 'p50 latency',
        unit: 'ms',
      }),
      inflight: m({ expr: 'sum(http_requests_in_flight)', label: 'In-flight', unit: 'count' }),
    },
    panels: flow([
      { id: 'rate', title: 'Request rate', type: 'area', series: [{ key: 'requests', color: 'primary' }], unit: 'ops' },
      {
        id: 'errors',
        title: 'Errors',
        type: 'area',
        series: [
          { key: 'errors', label: '5xx/s', color: 'red' },
          { key: 'error_ratio', label: 'Error %', color: 'amber' },
        ],
        unit: 'ops',
      },
      {
        id: 'latency',
        title: 'Latency',
        type: 'line',
        series: [
          { key: 'latency_p50', label: 'p50', color: 'violet' },
          { key: 'latency', label: 'p95', color: 'primary' },
        ],
        unit: 'ms',
      },
      { id: 'inflight', title: 'In-flight requests', type: 'line', series: [{ key: 'inflight', color: 'sky' }], unit: 'count' },
    ]),
  },

  {
    id: 'node-exporter',
    name: 'Host (node_exporter)',
    description: 'CPU, memory, disk, load and network for a Linux host running node_exporter.',
    category: 'infrastructure',
    driver: 'promql',
    requires: 'prometheus/node_exporter',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 1000, errorRatePct: 5, uptimePct: 99.5 },
    mapping: {
      cpu: m({
        expr: '100 - (avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)',
        label: 'CPU busy',
        unit: 'percent',
      }),
      memory: m({
        expr: '100 * (1 - avg(node_memory_MemAvailable_bytes) / avg(node_memory_MemTotal_bytes))',
        label: 'Memory used',
        unit: 'percent',
      }),
      disk_used: m({
        expr: '100 - 100 * avg(node_filesystem_avail_bytes{fstype!~"tmpfs|overlay|squashfs"}) / avg(node_filesystem_size_bytes{fstype!~"tmpfs|overlay|squashfs"})',
        label: 'Disk used',
        unit: 'percent',
      }),
      load1: m({ expr: 'avg(node_load1)', label: 'Load 1m', unit: 'none' }),
      net_rx: m({
        expr: 'sum(rate(node_network_receive_bytes_total{device!="lo"}[5m]))',
        label: 'Network in',
        unit: 'bytes',
      }),
      net_tx: m({
        expr: 'sum(rate(node_network_transmit_bytes_total{device!="lo"}[5m]))',
        label: 'Network out',
        unit: 'bytes',
      }),
      disk_io: m({
        expr: 'sum(rate(node_disk_io_time_seconds_total[5m])) * 100',
        label: 'Disk busy',
        unit: 'percent',
      }),
      uptime_days: m({
        expr: '(time() - max(node_boot_time_seconds)) / 86400',
        label: 'Uptime',
        unit: 'none',
      }),
    },
    panels: flow([
      {
        id: 'cpu',
        title: 'CPU',
        type: 'area',
        series: [{ key: 'cpu', color: 'primary' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
      },
      {
        id: 'memory',
        title: 'Memory',
        type: 'area',
        series: [{ key: 'memory', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
      },
      {
        id: 'disk',
        title: 'Disk used',
        type: 'gauge',
        series: [{ key: 'disk_used', color: 'amber' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: [
          { value: 75, color: 'amber' },
          { value: 90, color: 'red' },
        ],
        w: 4,
        h: 6,
      },
      { id: 'load', title: 'Load average (1m)', type: 'line', series: [{ key: 'load1', color: 'violet' }], w: 4, h: 6 },
      {
        id: 'uptime',
        title: 'Uptime (days)',
        type: 'stat',
        series: [{ key: 'uptime_days', color: 'sky' }],
        w: 4,
        h: 6,
      },
      {
        id: 'network',
        title: 'Network throughput',
        type: 'line',
        series: [
          { key: 'net_rx', label: 'in', color: 'sky' },
          { key: 'net_tx', label: 'out', color: 'pink' },
        ],
        unit: 'bytes',
      },
      {
        id: 'diskio',
        title: 'Disk utilisation',
        type: 'area',
        series: [{ key: 'disk_io', color: 'amber' }],
        unit: 'percent',
      },
    ]),
  },

  {
    id: 'process-runtime',
    name: 'Process runtime (direct scrape)',
    description:
      'Default process/Go runtime gauges exposed by client_golang, prom-client and friends. Pulls /metrics directly — no Prometheus server needed.',
    category: 'application',
    driver: 'prometheus',
    requires: 'an app exposing /metrics in the Prometheus text format',
    urlHint: 'http://service:9090/metrics',
    intervalSeconds: 30,
    slo: DEFAULT_SLO,
    mapping: {
      memory: m({ expr: 'process_resident_memory_bytes', label: 'RSS', unit: 'bytes' }),
      heap: m({ expr: 'go_memstats_heap_inuse_bytes', label: 'Heap in use', unit: 'bytes' }),
      open_fds: m({ expr: 'process_open_fds', label: 'Open FDs', unit: 'count' }),
      max_fds: m({ expr: 'process_max_fds', label: 'FD limit', unit: 'count' }),
      goroutines: m({ expr: 'go_goroutines', label: 'Goroutines', unit: 'count' }),
      threads: m({ expr: 'go_threads', label: 'OS threads', unit: 'count' }),
      cpu_seconds: m({ expr: 'process_cpu_seconds_total', label: 'CPU seconds (cumulative)', unit: 's' }),
    },
    panels: flow([
      {
        id: 'memory',
        title: 'Memory',
        type: 'area',
        series: [
          { key: 'memory', label: 'RSS', color: 'emerald' },
          { key: 'heap', label: 'heap', color: 'primary' },
        ],
        unit: 'bytes',
      },
      {
        id: 'fds',
        title: 'File descriptors',
        type: 'line',
        series: [
          { key: 'open_fds', label: 'open', color: 'sky' },
          { key: 'max_fds', label: 'limit', color: 'slate' },
        ],
        unit: 'count',
      },
      { id: 'goroutines', title: 'Goroutines', type: 'line', series: [{ key: 'goroutines', color: 'violet' }], unit: 'count' },
      { id: 'threads', title: 'OS threads', type: 'stat', series: [{ key: 'threads', color: 'amber' }], unit: 'count' },
    ]),
  },

  {
    id: 'postgres-exporter',
    name: 'PostgreSQL (postgres_exporter)',
    description: 'Connections, transaction throughput, cache hit ratio, deadlocks and replication lag.',
    category: 'database',
    driver: 'promql',
    requires: 'prometheus-community/postgres_exporter',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 200, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      connections: m({ expr: 'sum(pg_stat_database_numbackends)', label: 'Backends', unit: 'count' }),
      max_connections: m({ expr: 'max(pg_settings_max_connections)', label: 'Max connections', unit: 'count' }),
      commits: m({ expr: 'sum(rate(pg_stat_database_xact_commit[5m]))', label: 'Commits/s', unit: 'ops' }),
      rollbacks: m({ expr: 'sum(rate(pg_stat_database_xact_rollback[5m]))', label: 'Rollbacks/s', unit: 'ops' }),
      cache_hit: m({
        expr: '100 * sum(rate(pg_stat_database_blks_hit[5m])) / clamp_min(sum(rate(pg_stat_database_blks_hit[5m])) + sum(rate(pg_stat_database_blks_read[5m])), 1)',
        label: 'Cache hit ratio',
        unit: 'percent',
      }),
      deadlocks: m({ expr: 'sum(rate(pg_stat_database_deadlocks[5m]))', label: 'Deadlocks/s', unit: 'ops' }),
      replication_lag: m({ expr: 'max(pg_replication_lag)', label: 'Replication lag', unit: 's' }),
      db_size: m({ expr: 'sum(pg_database_size_bytes)', label: 'Database size', unit: 'bytes' }),
    },
    panels: flow([
      {
        id: 'connections',
        title: 'Connections',
        type: 'area',
        series: [
          { key: 'connections', label: 'active', color: 'primary' },
          { key: 'max_connections', label: 'limit', color: 'slate' },
        ],
        unit: 'count',
      },
      {
        id: 'throughput',
        title: 'Transactions',
        type: 'line',
        series: [
          { key: 'commits', label: 'commits', color: 'emerald' },
          { key: 'rollbacks', label: 'rollbacks', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'cache',
        title: 'Cache hit ratio',
        type: 'gauge',
        series: [{ key: 'cache_hit', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        w: 4,
        h: 6,
      },
      { id: 'deadlocks', title: 'Deadlocks', type: 'bar', series: [{ key: 'deadlocks', color: 'red' }], unit: 'ops', w: 4, h: 6 },
      {
        id: 'replication',
        title: 'Replication lag',
        type: 'stat',
        series: [{ key: 'replication_lag', color: 'amber' }],
        unit: 's',
        w: 4,
        h: 6,
      },
      { id: 'size', title: 'Database size', type: 'area', series: [{ key: 'db_size', color: 'violet' }], unit: 'bytes', w: 12 },
    ]),
  },

  /**
   * Supabase publishes one privileged Prometheus exposition page per project,
   * carrying postgres_exporter and node_exporter series for the instance behind
   * it. No Prometheus server sits in between, so this is the direct scrape, and
   * the expressions are written in the exposition grammar rather than PromQL.
   *
   * Two of them are shaped by what that grammar deliberately cannot do. It has
   * no subtraction, so CPU is read as the non-idle share of total CPU seconds
   * rather than as `100 - idle`, and memory is charted as total against
   * available in bytes instead of as a "used %" that cannot be computed. A cache
   * hit RATIO is missing for the same reason — `hits / (hits + reads)` needs an
   * addition — so buffer reads are charted as two rates, where a climbing read
   * rate is the signal somebody came for anyway.
   *
   * A series this project does not publish yields no point rather than an error,
   * so the host metrics are safe to ship for every plan: where the endpoint
   * stops at Postgres, those panels read as gaps and the rest still fills in.
   */
  {
    id: 'supabase-project',
    name: 'Supabase project',
    description:
      'Connections against the project limit, transaction throughput, buffer reads, deadlocks, database size, and the host CPU/memory/disk behind it. Scrapes the project metrics endpoint directly — no Prometheus server needed.',
    category: 'database',
    driver: 'prometheus',
    requires: "a Supabase project with the metrics endpoint available on its plan",
    urlHint: 'https://<project-ref>.supabase.co/customer/v1/privileged/metrics',
    urlTemplate: 'https://<project-ref>.supabase.co/customer/v1/privileged/metrics',
    auth: { type: 'basic', username: 'service_role', secretHint: "the project's service_role key" },
    intervalSeconds: 60,
    slo: { p95LatencyMs: 200, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      connections: m({ expr: 'sum(pg_stat_database_numbackends)', label: 'Backends', unit: 'count' }),
      max_connections: m({ expr: 'max(pg_settings_max_connections)', label: 'Connection limit', unit: 'count' }),
      // the number that actually pages somebody on a hosted Postgres
      connections_pct: m({
        expr: 'ratio(sum(pg_stat_database_numbackends), max(pg_settings_max_connections))',
        label: 'Connections used',
        unit: 'percent',
      }),
      commits: m({ expr: 'rate(pg_stat_database_xact_commit)', label: 'Commits/s', unit: 'ops' }),
      rollbacks: m({ expr: 'rate(pg_stat_database_xact_rollback)', label: 'Rollbacks/s', unit: 'ops' }),
      blocks_hit: m({ expr: 'rate(pg_stat_database_blks_hit)', label: 'Buffer hits/s', unit: 'ops' }),
      blocks_read: m({ expr: 'rate(pg_stat_database_blks_read)', label: 'Disk reads/s', unit: 'ops' }),
      deadlocks: m({ expr: 'rate(pg_stat_database_deadlocks)', label: 'Deadlocks/s', unit: 'ops' }),
      db_size: m({ expr: 'sum(pg_database_size_bytes)', label: 'Database size', unit: 'bytes' }),
      cpu: m({
        expr: 'ratio(rate(node_cpu_seconds_total{mode!="idle"}), rate(node_cpu_seconds_total))',
        label: 'CPU busy',
        unit: 'percent',
      }),
      load1: m({ expr: 'max(node_load1)', label: 'Load average (1m)', unit: 'none' }),
      memory_total: m({ expr: 'max(node_memory_MemTotal_bytes)', label: 'Memory total', unit: 'bytes' }),
      memory_available: m({ expr: 'min(node_memory_MemAvailable_bytes)', label: 'Memory available', unit: 'bytes' }),
      disk_available: m({ expr: 'min(node_filesystem_avail_bytes)', label: 'Disk free', unit: 'bytes' }),
    },
    panels: flow([
      {
        id: 'connections',
        title: 'Connections',
        type: 'area',
        series: [
          { key: 'connections', label: 'backends', color: 'primary' },
          { key: 'max_connections', label: 'limit', color: 'slate' },
        ],
        unit: 'count',
      },
      {
        id: 'connections_pct',
        title: 'Connections used',
        description: 'Share of the project connection limit in use — the first thing to exhaust on a hosted Postgres.',
        type: 'gauge',
        series: [{ key: 'connections_pct', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
      },
      {
        id: 'throughput',
        title: 'Transactions',
        type: 'line',
        series: [
          { key: 'commits', label: 'commits', color: 'emerald' },
          { key: 'rollbacks', label: 'rollbacks', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'buffers',
        title: 'Buffer reads',
        description: 'Hits are served from shared buffers; a climbing disk-read rate is the working set outgrowing them.',
        type: 'line',
        series: [
          { key: 'blocks_hit', label: 'buffer hits', color: 'sky' },
          { key: 'blocks_read', label: 'disk reads', color: 'amber' },
        ],
        unit: 'ops',
      },
      { id: 'deadlocks', title: 'Deadlocks', type: 'bar', series: [{ key: 'deadlocks', color: 'red' }], unit: 'ops', w: 4, h: 6 },
      { id: 'size', title: 'Database size', type: 'area', series: [{ key: 'db_size', color: 'violet' }], unit: 'bytes', w: 8, h: 6 },
      {
        id: 'cpu',
        title: 'CPU busy',
        type: 'area',
        series: [{ key: 'cpu', color: 'sky' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 4,
        h: 6,
      },
      {
        id: 'memory',
        title: 'Memory',
        description: 'Total against available — the gap is what the instance is using.',
        type: 'line',
        series: [
          { key: 'memory_total', label: 'total', color: 'slate' },
          { key: 'memory_available', label: 'available', color: 'emerald' },
        ],
        unit: 'bytes',
        w: 4,
        h: 6,
      },
      { id: 'load', title: 'Load average (1m)', type: 'stat', series: [{ key: 'load1', color: 'violet' }], w: 2, h: 6 },
      { id: 'disk', title: 'Disk free', type: 'stat', series: [{ key: 'disk_available', color: 'amber' }], unit: 'bytes', w: 2, h: 6 },
    ]),
  },

  {
    id: 'mysql-exporter',
    name: 'MySQL (mysqld_exporter, via Prometheus)',
    description:
      'Query throughput, slow queries, connection usage, InnoDB buffer efficiency and replica lag. The URL is the Prometheus SERVER that scrapes mysqld_exporter, not the exporter itself — point this at an exporter and every query 404s. To scrape the exporter directly, pick the direct-scrape template.',
    category: 'database',
    driver: 'promql',
    requires: 'a Prometheus server scraping mysqld_exporter',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 200, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      connections: m({ expr: 'sum(mysql_global_status_threads_connected)', label: 'Threads connected', unit: 'count' }),
      max_connections: m({ expr: 'max(mysql_global_variables_max_connections)', label: 'Max connections', unit: 'count' }),
      queries: m({ expr: 'sum(rate(mysql_global_status_queries[5m]))', label: 'Queries/s', unit: 'ops' }),
      slow_queries: m({ expr: 'sum(rate(mysql_global_status_slow_queries[5m]))', label: 'Slow queries/s', unit: 'ops' }),
      buffer_hit: m({
        expr: '100 * (1 - sum(rate(mysql_global_status_innodb_buffer_pool_reads[5m])) / clamp_min(sum(rate(mysql_global_status_innodb_buffer_pool_read_requests[5m])), 1))',
        label: 'InnoDB buffer hit',
        unit: 'percent',
      }),
      replication_lag: m({ expr: 'max(mysql_slave_status_seconds_behind_master)', label: 'Seconds behind master', unit: 's' }),
      aborted_connects: m({ expr: 'sum(rate(mysql_global_status_aborted_connects[5m]))', label: 'Aborted connects/s', unit: 'ops' }),
    },
    panels: flow([
      {
        id: 'connections',
        title: 'Connections',
        type: 'area',
        series: [
          { key: 'connections', label: 'connected', color: 'primary' },
          { key: 'max_connections', label: 'limit', color: 'slate' },
        ],
        unit: 'count',
      },
      {
        id: 'queries',
        title: 'Query throughput',
        type: 'line',
        series: [
          { key: 'queries', label: 'queries', color: 'emerald' },
          { key: 'slow_queries', label: 'slow', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'buffer',
        title: 'InnoDB buffer hit',
        type: 'gauge',
        series: [{ key: 'buffer_hit', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        w: 4,
        h: 6,
      },
      { id: 'lag', title: 'Replica lag', type: 'stat', series: [{ key: 'replication_lag', color: 'amber' }], unit: 's', w: 4, h: 6 },
      {
        id: 'aborted',
        title: 'Aborted connects',
        type: 'bar',
        series: [{ key: 'aborted_connects', color: 'red' }],
        unit: 'ops',
        w: 4,
        h: 6,
      },
    ]),
  },

  {
    id: 'mysql-exporter-direct',
    name: 'MySQL (mysqld_exporter, direct scrape)',
    description:
      "Scrapes mysqld_exporter's own /metrics — no Prometheus server needed. Connection pressure, read/write mix, work falling to disk, lock waits and replica lag, computed between scrapes.",
    category: 'database',
    driver: 'prometheus',
    requires: 'mysqld_exporter with collect.global_status + collect.global_variables (collect.slave_status for the lag panel)',
    urlHint: 'http://mysqld-exporter:9104/metrics',
    intervalSeconds: 30,
    slo: { p95LatencyMs: 200, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      up: m({ expr: 'mysql_up', label: 'MySQL reachable', agg: 'last' }),
      uptime: m({ expr: 'mysql_global_status_uptime', label: 'Uptime', unit: 's', agg: 'last' }),
      // the exporter answers 200 with every collector failing, so its own verdict is a metric:
      // min() across collectors is 0 the moment one of them stops returning rows
      collectors_ok: m({ expr: 'min(mysql_exporter_collector_success)', label: 'All collectors healthy', agg: 'last' }),

      connections: m({ expr: 'sum(mysql_global_status_threads_connected)', label: 'Threads connected', unit: 'count' }),
      threads_running: m({ expr: 'sum(mysql_global_status_threads_running)', label: 'Threads running', unit: 'count' }),
      max_connections: m({ expr: 'max(mysql_global_variables_max_connections)', label: 'Max connections', unit: 'count', agg: 'last' }),
      connections_pct: m({
        expr: 'ratio(sum(mysql_global_status_threads_connected), max(mysql_global_variables_max_connections))',
        label: 'Connection pool used',
        unit: 'percent',
      }),
      conn_refused: m({
        expr: 'rate(mysql_global_status_connection_errors_total{error="max_connections"})',
        label: 'Refused at the limit/s',
        unit: 'ops',
        description: 'Connections MySQL turned away because max_connections was reached — not the same as an aborted connect',
      }),
      aborted_connects: m({ expr: 'rate(mysql_global_status_aborted_connects)', label: 'Aborted connects/s', unit: 'ops' }),
      aborted_clients: m({ expr: 'rate(mysql_global_status_aborted_clients)', label: 'Aborted clients/s', unit: 'ops' }),

      queries: m({ expr: 'rate(mysql_global_status_queries)', label: 'Queries/s', unit: 'ops' }),
      slow_queries: m({ expr: 'rate(mysql_global_status_slow_queries)', label: 'Slow queries/s', unit: 'ops' }),
      reads: m({ expr: 'rate(mysql_global_status_commands_total{command="select"})', label: 'SELECT/s', unit: 'ops' }),
      writes: m({
        expr: 'rate(mysql_global_status_commands_total{command=~"insert|insert_select|update|update_multi|delete|delete_multi|replace|replace_select"})',
        label: 'Writes/s',
        unit: 'ops',
      }),
      rollbacks: m({ expr: 'rate(mysql_global_status_commands_total{command="rollback"})', label: 'Rollbacks/s', unit: 'ops' }),

      // The exposition grammar has no subtraction, so there is no `1 - misses` to write:
      // what is chartable here is the SHARE of logical reads that went to disk. Same signal,
      // inverted — it rises when the buffer pool is too small, and never pretends to be a hit rate.
      disk_read_ratio: m({
        expr: 'ratio(rate(mysql_global_status_innodb_buffer_pool_reads), rate(mysql_global_status_innodb_buffer_pool_read_requests))',
        label: 'InnoDB reads served from disk',
        unit: 'percent',
        description: 'Share of logical reads that missed the buffer pool. Lower is better; this is the inverse of the usual hit rate',
      }),
      tmp_disk_ratio: m({
        expr: 'ratio(rate(mysql_global_status_created_tmp_disk_tables), rate(mysql_global_status_created_tmp_tables))',
        label: 'Temp tables on disk',
        unit: 'percent',
      }),
      buffer_pool_data: m({ expr: 'sum(mysql_global_status_buffer_pool_pages{state="data"})', label: 'Pages holding data', unit: 'count' }),
      buffer_pool_free: m({ expr: 'sum(mysql_global_status_buffer_pool_pages{state="free"})', label: 'Free pages', unit: 'count' }),
      log_waits: m({ expr: 'rate(mysql_global_status_innodb_log_waits)', label: 'Redo log waits/s', unit: 'ops' }),

      // innodb_row_lock_time_avg is an average since server start and cannot move for a
      // long-running server, so contention is read as the rate of new waits plus how many
      // transactions are blocked right now.
      row_lock_waits: m({ expr: 'rate(mysql_global_status_innodb_row_lock_waits)', label: 'New lock waits/s', unit: 'ops' }),
      row_lock_waiting: m({ expr: 'sum(mysql_global_status_innodb_row_lock_current_waits)', label: 'Waiting on a row lock', unit: 'count' }),

      full_scans: m({
        expr: 'rate(mysql_global_status_handlers_total{handler="read_rnd_next"})',
        label: 'Sequential row reads/s',
        unit: 'ops',
        description: 'read_rnd_next — the handler a full table scan walks with',
      }),
      rows_read: m({ expr: 'rate(mysql_global_status_innodb_row_ops_total{operation="read"})', label: 'InnoDB rows read/s', unit: 'ops' }),

      network_in: m({ expr: 'rate(mysql_global_status_bytes_received)', label: 'Bytes in/s', unit: 'bytes' }),
      network_out: m({ expr: 'rate(mysql_global_status_bytes_sent)', label: 'Bytes out/s', unit: 'bytes' }),

      // Absent on a server that is not a replica: the panel reads as a gap, never as 0 lag.
      replication_lag: m({ expr: 'max(mysql_slave_status_seconds_behind_master)', label: 'Seconds behind source', unit: 's', agg: 'last' }),
    },
    panels: flow([
      {
        id: 'connections',
        title: 'Connections',
        type: 'area',
        series: [
          { key: 'connections', label: 'connected', color: 'primary' },
          { key: 'threads_running', label: 'running', color: 'emerald' },
          { key: 'max_connections', label: 'limit', color: 'slate' },
        ],
        unit: 'count',
      },
      {
        id: 'queries',
        title: 'Query throughput',
        type: 'line',
        series: [
          { key: 'queries', label: 'queries', color: 'emerald' },
          { key: 'slow_queries', label: 'slow', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'mix',
        title: 'Read / write mix',
        type: 'area',
        stacked: true,
        series: [
          { key: 'reads', label: 'select', color: 'primary' },
          { key: 'writes', label: 'writes', color: 'violet' },
          { key: 'rollbacks', label: 'rollback', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'to_disk',
        title: 'Work falling to disk',
        description: 'Both rise when memory is the constraint: the buffer pool for reads, tmp_table_size for sorts and joins',
        type: 'line',
        series: [
          { key: 'disk_read_ratio', label: 'InnoDB reads from disk', color: 'amber' },
          { key: 'tmp_disk_ratio', label: 'temp tables on disk', color: 'violet' },
        ],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
      },
      {
        id: 'pool_pressure',
        title: 'Connection pool used',
        type: 'gauge',
        series: [{ key: 'connections_pct', color: 'primary' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 4,
        h: 6,
      },
      { id: 'lag', title: 'Replica lag', type: 'stat', series: [{ key: 'replication_lag', color: 'amber' }], unit: 's', w: 4, h: 6 },
      { id: 'collectors', title: 'Exporter collectors', type: 'stat', series: [{ key: 'collectors_ok', color: 'emerald' }], w: 4, h: 6 },
      {
        id: 'locks',
        title: 'Row lock contention',
        type: 'line',
        series: [
          { key: 'row_lock_waits', label: 'new waits/s', color: 'amber' },
          { key: 'row_lock_waiting', label: 'blocked now', color: 'red' },
        ],
      },
      {
        id: 'rejected',
        title: 'Connections not served',
        type: 'bar',
        series: [
          { key: 'conn_refused', label: 'at the limit', color: 'red' },
          { key: 'aborted_connects', label: 'aborted connect', color: 'amber' },
          { key: 'aborted_clients', label: 'aborted client', color: 'slate' },
        ],
        unit: 'ops',
      },
      {
        id: 'scans',
        title: 'Rows touched',
        description: 'Sequential reads climbing while queries stay flat is a plan that stopped using an index',
        type: 'line',
        series: [
          { key: 'full_scans', label: 'sequential', color: 'amber' },
          { key: 'rows_read', label: 'InnoDB rows', color: 'primary' },
        ],
        unit: 'ops',
      },
      {
        id: 'buffer_pool',
        title: 'Buffer pool pages',
        type: 'area',
        stacked: true,
        series: [
          { key: 'buffer_pool_data', label: 'data', color: 'primary' },
          { key: 'buffer_pool_free', label: 'free', color: 'slate' },
        ],
        unit: 'count',
      },
      {
        id: 'network',
        title: 'Network',
        type: 'area',
        series: [
          { key: 'network_in', label: 'in', color: 'sky' },
          { key: 'network_out', label: 'out', color: 'violet' },
        ],
        unit: 'bytes',
      },
      { id: 'log_waits', title: 'Redo log waits', type: 'stat', series: [{ key: 'log_waits', color: 'red' }], unit: 'ops', w: 6, h: 6 },
    ]),
  },

  {
    id: 'redis-exporter',
    name: 'Redis (redis_exporter)',
    description: 'Command throughput, keyspace hit rate, memory pressure, evictions and client connections.',
    category: 'database',
    driver: 'promql',
    requires: 'oliver006/redis_exporter',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 30,
    slo: { p95LatencyMs: 50, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      ops: m({ expr: 'sum(rate(redis_commands_processed_total[5m]))', label: 'Commands/s', unit: 'ops' }),
      hit_rate: m({
        expr: '100 * sum(rate(redis_keyspace_hits_total[5m])) / clamp_min(sum(rate(redis_keyspace_hits_total[5m])) + sum(rate(redis_keyspace_misses_total[5m])), 1)',
        label: 'Keyspace hit rate',
        unit: 'percent',
      }),
      memory: m({ expr: 'sum(redis_memory_used_bytes)', label: 'Memory used', unit: 'bytes' }),
      memory_max: m({ expr: 'sum(redis_memory_max_bytes)', label: 'Memory limit', unit: 'bytes' }),
      connections: m({ expr: 'sum(redis_connected_clients)', label: 'Connected clients', unit: 'count' }),
      blocked: m({ expr: 'sum(redis_blocked_clients)', label: 'Blocked clients', unit: 'count' }),
      evictions: m({ expr: 'sum(rate(redis_evicted_keys_total[5m]))', label: 'Evictions/s', unit: 'ops' }),
      keys: m({ expr: 'sum(redis_db_keys)', label: 'Keys', unit: 'count' }),
    },
    panels: flow([
      { id: 'ops', title: 'Commands', type: 'area', series: [{ key: 'ops', color: 'primary' }], unit: 'ops' },
      {
        id: 'memory',
        title: 'Memory',
        type: 'area',
        series: [
          { key: 'memory', label: 'used', color: 'violet' },
          { key: 'memory_max', label: 'limit', color: 'slate' },
        ],
        unit: 'bytes',
      },
      {
        id: 'hit',
        title: 'Hit rate',
        type: 'gauge',
        series: [{ key: 'hit_rate', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        w: 4,
        h: 6,
      },
      {
        id: 'clients',
        title: 'Clients',
        type: 'line',
        series: [
          { key: 'connections', label: 'connected', color: 'sky' },
          { key: 'blocked', label: 'blocked', color: 'red' },
        ],
        unit: 'count',
        w: 4,
        h: 6,
      },
      { id: 'evictions', title: 'Evictions', type: 'bar', series: [{ key: 'evictions', color: 'red' }], unit: 'ops', w: 4, h: 6 },
      { id: 'keys', title: 'Keys', type: 'line', series: [{ key: 'keys', color: 'amber' }], unit: 'count', w: 12, h: 6 },
    ]),
  },

  {
    id: 'mongodb-exporter',
    name: 'MongoDB (mongodb_exporter)',
    description: 'Operation counters, connection usage, replication lag and WiredTiger cache pressure.',
    category: 'database',
    driver: 'promql',
    requires: 'percona/mongodb_exporter',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 200, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      ops: m({ expr: 'sum(rate(mongodb_ss_opcounters[5m]))', label: 'Operations/s', unit: 'ops' }),
      connections: m({ expr: 'sum(mongodb_ss_connections{conn_type="current"})', label: 'Current connections', unit: 'count' }),
      available_connections: m({
        expr: 'sum(mongodb_ss_connections{conn_type="available"})',
        label: 'Available connections',
        unit: 'count',
      }),
      replication_lag: m({ expr: 'max(mongodb_mongod_replset_member_replication_lag)', label: 'Replica lag', unit: 's' }),
      cache_used: m({ expr: 'sum(mongodb_ss_wt_cache_bytes_currently_in_the_cache)', label: 'Cache in use', unit: 'bytes' }),
      queued: m({ expr: 'sum(mongodb_ss_globalLock_currentQueue{count_type="total"})', label: 'Queued ops', unit: 'count' }),
    },
    panels: flow([
      { id: 'ops', title: 'Operations', type: 'area', series: [{ key: 'ops', color: 'primary' }], unit: 'ops' },
      {
        id: 'connections',
        title: 'Connections',
        type: 'line',
        series: [
          { key: 'connections', label: 'current', color: 'sky' },
          { key: 'available_connections', label: 'available', color: 'slate' },
        ],
        unit: 'count',
      },
      { id: 'cache', title: 'WiredTiger cache', type: 'area', series: [{ key: 'cache_used', color: 'violet' }], unit: 'bytes' },
      {
        id: 'lag',
        title: 'Replication lag',
        type: 'stat',
        series: [{ key: 'replication_lag', color: 'amber' }],
        unit: 's',
        w: 3,
        h: 6,
      },
      { id: 'queue', title: 'Queued operations', type: 'line', series: [{ key: 'queued', color: 'red' }], unit: 'count', w: 3, h: 6 },
    ]),
  },

  {
    id: 'nginx-exporter',
    name: 'NGINX (nginx-prometheus-exporter)',
    description: 'Request rate and connection state from the stub_status endpoint.',
    category: 'web',
    driver: 'promql',
    requires: 'nginxinc/nginx-prometheus-exporter',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 30,
    slo: { p95LatencyMs: 200, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      requests: m({ expr: 'sum(rate(nginx_http_requests_total[5m]))', label: 'Requests/s', unit: 'ops' }),
      connections: m({ expr: 'sum(nginx_connections_active)', label: 'Active connections', unit: 'count' }),
      waiting: m({ expr: 'sum(nginx_connections_waiting)', label: 'Waiting', unit: 'count' }),
      reading: m({ expr: 'sum(nginx_connections_reading)', label: 'Reading', unit: 'count' }),
      writing: m({ expr: 'sum(nginx_connections_writing)', label: 'Writing', unit: 'count' }),
      dropped: m({
        expr: 'sum(rate(nginx_connections_accepted[5m])) - sum(rate(nginx_connections_handled[5m]))',
        label: 'Dropped/s',
        unit: 'ops',
      }),
    },
    panels: flow([
      { id: 'requests', title: 'Request rate', type: 'area', series: [{ key: 'requests', color: 'primary' }], unit: 'ops' },
      {
        id: 'connections',
        title: 'Connection state',
        type: 'area',
        stacked: true,
        series: [
          { key: 'reading', label: 'reading', color: 'sky' },
          { key: 'writing', label: 'writing', color: 'violet' },
          { key: 'waiting', label: 'waiting', color: 'slate' },
        ],
        unit: 'count',
      },
      { id: 'active', title: 'Active connections', type: 'stat', series: [{ key: 'connections', color: 'emerald' }], unit: 'count', w: 6, h: 6 },
      { id: 'dropped', title: 'Dropped connections', type: 'bar', series: [{ key: 'dropped', color: 'red' }], unit: 'ops', w: 6, h: 6 },
    ]),
  },

  {
    id: 'jvm-micrometer',
    name: 'JVM / Spring Boot (Micrometer)',
    description: 'Heap, GC pause, threads and HTTP server RED metrics from Micrometer/Actuator.',
    category: 'application',
    driver: 'promql',
    requires: 'micrometer-registry-prometheus (Spring Boot Actuator)',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 400, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      requests: m({ expr: 'sum(rate(http_server_requests_seconds_count[5m]))', label: 'Requests/s', unit: 'ops' }),
      errors: m({
        expr: 'sum(rate(http_server_requests_seconds_count{status=~"5.."}[5m]))',
        label: '5xx/s',
        unit: 'ops',
      }),
      latency: m({
        expr: 'histogram_quantile(0.95, sum by (le) (rate(http_server_requests_seconds_bucket[5m]))) * 1000',
        label: 'p95 latency',
        unit: 'ms',
      }),
      heap: m({ expr: 'sum(jvm_memory_used_bytes{area="heap"})', label: 'Heap used', unit: 'bytes' }),
      heap_max: m({ expr: 'sum(jvm_memory_max_bytes{area="heap"})', label: 'Heap max', unit: 'bytes' }),
      gc_pause: m({
        expr: '1000 * sum(rate(jvm_gc_pause_seconds_sum[5m])) / clamp_min(sum(rate(jvm_gc_pause_seconds_count[5m])), 1)',
        label: 'Mean GC pause',
        unit: 'ms',
      }),
      threads: m({ expr: 'sum(jvm_threads_live_threads)', label: 'Live threads', unit: 'count' }),
      cpu: m({ expr: 'avg(process_cpu_usage) * 100', label: 'Process CPU', unit: 'percent' }),
    },
    panels: flow([
      {
        id: 'red',
        title: 'Requests & errors',
        type: 'line',
        series: [
          { key: 'requests', label: 'requests', color: 'primary' },
          { key: 'errors', label: '5xx', color: 'red' },
        ],
        unit: 'ops',
      },
      { id: 'latency', title: 'p95 latency', type: 'area', series: [{ key: 'latency', color: 'violet' }], unit: 'ms' },
      {
        id: 'heap',
        title: 'Heap',
        type: 'area',
        series: [
          { key: 'heap', label: 'used', color: 'emerald' },
          { key: 'heap_max', label: 'max', color: 'slate' },
        ],
        unit: 'bytes',
      },
      { id: 'gc', title: 'GC pause (mean)', type: 'bar', series: [{ key: 'gc_pause', color: 'amber' }], unit: 'ms' },
      { id: 'threads', title: 'Live threads', type: 'line', series: [{ key: 'threads', color: 'sky' }], unit: 'count', w: 6, h: 6 },
      {
        id: 'cpu',
        title: 'Process CPU',
        type: 'gauge',
        series: [{ key: 'cpu', color: 'primary' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 6,
        h: 6,
      },
    ]),
  },

  {
    id: 'jvm-micrometer-direct',
    name: 'JVM / Quarkus (Micrometer, direct scrape)',
    description:
      'Scrapes the app\'s own /q/metrics (Quarkus) or /actuator/prometheus (Spring Boot) — no Prometheus server needed. Request rate, 5xx ratio, response time, heap, GC, threads and worker pool, computed between scrapes.',
    category: 'application',
    driver: 'prometheus',
    requires: 'quarkus-micrometer-registry-prometheus (or micrometer-registry-prometheus on Spring Boot)',
    urlHint: 'http://my-service:8080/q/metrics',
    intervalSeconds: 30,
    slo: { p95LatencyMs: 400, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      // rates need two scrapes, so these fill in from the second tick on
      requests: m({ expr: 'rate(http_server_requests_seconds_count)', label: 'Requests/s', unit: 'ops' }),
      errors: m({ expr: 'rate(http_server_requests_seconds_count{status=~"5.."})', label: '5xx/s', unit: 'ops' }),
      client_errors: m({ expr: 'rate(http_server_requests_seconds_count{status=~"4.."})', label: '4xx/s', unit: 'ops' }),
      error_ratio: m({
        expr: 'ratio(rate(http_server_requests_seconds_count{status=~"5.."}), rate(http_server_requests_seconds_count))',
        label: 'Error ratio',
        unit: 'percent',
      }),
      // Micrometer publishes no histogram buckets unless asked, so the honest number
      // from the page alone is the mean between scrapes, plus the timer's own max
      latency: m({
        expr: 'mean(http_server_requests_seconds) * 1000',
        label: 'Mean response time',
        unit: 'ms',
        description: 'Δ sum / Δ count between two scrapes — a mean, not a percentile',
      }),
      latency_max: m({ expr: 'max(http_server_requests_seconds_max) * 1000', label: 'Slowest request (recent)', unit: 'ms', agg: 'max' }),
      inflight: m({ expr: 'sum(http_server_active_requests)', label: 'In-flight', unit: 'count' }),
      heap: m({ expr: 'sum(jvm_memory_used_bytes{area="heap"})', label: 'Heap used', unit: 'bytes' }),
      heap_committed: m({ expr: 'sum(jvm_memory_committed_bytes{area="heap"})', label: 'Heap committed', unit: 'bytes' }),
      // G1 reports -1 for eden/survivor; the old gen carries -Xmx, so max() not sum()
      heap_max: m({ expr: 'max(jvm_memory_max_bytes{area="heap"})', label: 'Heap max', unit: 'bytes', agg: 'last' }),
      memory: m({
        expr: 'ratio(sum(jvm_memory_used_bytes{area="heap"}), max(jvm_memory_max_bytes{area="heap"}))',
        label: 'Heap used %',
        unit: 'percent',
      }),
      nonheap: m({ expr: 'sum(jvm_memory_used_bytes{area="nonheap"})', label: 'Non-heap used', unit: 'bytes' }),
      gc_pause: m({ expr: 'mean(jvm_gc_pause_seconds) * 1000', label: 'Mean GC pause', unit: 'ms' }),
      gc_rate: m({ expr: 'rate(jvm_gc_pause_seconds_count)', label: 'GC pauses/s', unit: 'ops' }),
      gc_overhead: m({ expr: 'jvm_gc_overhead * 100', label: 'GC overhead', unit: 'percent' }),
      threads: m({ expr: 'jvm_threads_live_threads', label: 'Live threads', unit: 'count' }),
      cpu: m({ expr: 'process_cpu_usage * 100', label: 'Process CPU', unit: 'percent' }),
      system_cpu: m({ expr: 'system_cpu_usage * 100', label: 'System CPU', unit: 'percent' }),
      worker_active: m({ expr: 'sum(worker_pool_active)', label: 'Busy workers', unit: 'count' }),
      worker_queue: m({ expr: 'sum(worker_pool_queue_size)', label: 'Queued tasks', unit: 'count' }),
      uptime: m({ expr: 'process_uptime_seconds', label: 'Uptime', unit: 's', agg: 'last' }),
    },
    panels: flow([
      {
        id: 'traffic',
        title: 'Requests',
        type: 'area',
        series: [
          { key: 'requests', label: 'all', color: 'primary' },
          { key: 'client_errors', label: '4xx', color: 'amber' },
          { key: 'errors', label: '5xx', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'error_ratio',
        title: '5xx ratio',
        type: 'line',
        series: [{ key: 'error_ratio', color: 'red' }],
        unit: 'percent',
        min: 0,
        thresholds: [
          { value: 1, color: 'amber' },
          { value: 5, color: 'red' },
        ],
      },
      {
        id: 'latency',
        title: 'Response time',
        type: 'line',
        series: [
          { key: 'latency', label: 'mean', color: 'violet' },
          { key: 'latency_max', label: 'slowest', color: 'slate' },
        ],
        unit: 'ms',
      },
      { id: 'inflight', title: 'In-flight requests', type: 'line', series: [{ key: 'inflight', color: 'sky' }], unit: 'count' },
      {
        id: 'heap',
        title: 'Heap',
        type: 'area',
        series: [
          { key: 'heap', label: 'used', color: 'emerald' },
          { key: 'heap_committed', label: 'committed', color: 'primary' },
          { key: 'heap_max', label: 'max', color: 'slate' },
        ],
        unit: 'bytes',
      },
      {
        id: 'heap_pct',
        title: 'Heap used',
        type: 'gauge',
        series: [{ key: 'memory', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 3,
      },
      {
        id: 'cpu',
        title: 'Process CPU',
        type: 'gauge',
        series: [{ key: 'cpu', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 3,
      },
      {
        id: 'gc',
        title: 'GC',
        type: 'bar',
        series: [{ key: 'gc_pause', label: 'mean pause', color: 'amber' }],
        unit: 'ms',
      },
      {
        id: 'cpu_trend',
        title: 'CPU',
        type: 'line',
        series: [
          { key: 'cpu', label: 'process', color: 'primary' },
          { key: 'system_cpu', label: 'system', color: 'slate' },
          { key: 'gc_overhead', label: 'GC overhead', color: 'amber' },
        ],
        unit: 'percent',
        min: 0,
        max: 100,
      },
      {
        id: 'workers',
        title: 'Worker pool',
        description: 'Vert.x worker threads — a growing queue means blocking work is waiting for a thread',
        type: 'line',
        series: [
          { key: 'worker_active', label: 'busy', color: 'sky' },
          { key: 'worker_queue', label: 'queued', color: 'red' },
        ],
        unit: 'count',
        w: 4,
        h: 6,
      },
      { id: 'threads', title: 'Live threads', type: 'line', series: [{ key: 'threads', color: 'violet' }], unit: 'count', w: 4, h: 6 },
      { id: 'nonheap', title: 'Non-heap', type: 'area', series: [{ key: 'nonheap', color: 'sky' }], unit: 'bytes', w: 4, h: 6 },
    ]),
  },

  // Keycloak splits at the Quarkus rewrite (17). The WildFly releases (11–16) publish
  // server-level series on the management port (`keycloak-wildfly`) but nothing about
  // logins; those need the community keycloak-metrics-spi, a different URL again — so
  // three templates, because one monitored service scrapes one page.
  {
    id: 'keycloak',
    name: 'Keycloak 17–26 (Quarkus)',
    description:
      'Keycloak\'s built-in /metrics page: request rate, 5xx ratio, token endpoint failures, logins and bad passwords, database pool pressure, cache hit ratios, heap and CPU. Scrapes Keycloak directly — no Prometheus server needed.',
    category: 'application',
    driver: 'prometheus',
    requires:
      'metrics-enabled=true (KC_METRICS_ENABLED); login counters also need event-metrics-user-enabled=true (26.1+). Served on the management port 9000 from 25, on the main port 8080 before it',
    urlHint: 'http://<keycloak-host>:9000/metrics',
    urlTemplate: 'http://<keycloak-host>:9000/metrics',
    intervalSeconds: 30,
    slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      // `uri="NOT_FOUND"` is every request no route matched — on a public Keycloak that is
      // scanners asking for /.env, and it would drown both the rate and the error ratio
      requests: m({ expr: 'rate(http_server_requests_seconds_count{uri!="NOT_FOUND"})', label: 'Requests/s', unit: 'ops' }),
      errors: m({ expr: 'rate(http_server_requests_seconds_count{outcome="SERVER_ERROR"})', label: '5xx/s', unit: 'ops' }),
      client_errors: m({
        expr: 'rate(http_server_requests_seconds_count{outcome="CLIENT_ERROR",uri!="NOT_FOUND"})',
        label: '4xx/s',
        unit: 'ops',
      }),
      unrouted: m({ expr: 'rate(http_server_requests_seconds_count{uri="NOT_FOUND"})', label: 'Unrouted 404s/s', unit: 'ops' }),
      error_ratio: m({
        expr: 'ratio(rate(http_server_requests_seconds_count{outcome="SERVER_ERROR"}), rate(http_server_requests_seconds_count{uri!="NOT_FOUND"}))',
        label: 'Error ratio',
        unit: 'percent',
      }),
      latency: m({
        expr: 'mean(http_server_requests_seconds{uri!="NOT_FOUND"}) * 1000',
        label: 'Mean response time',
        unit: 'ms',
        description: 'Δ sum / Δ count between two scrapes — a mean, not a percentile',
      }),
      latency_max: m({ expr: 'max(http_server_requests_seconds_max) * 1000', label: 'Slowest request (recent)', unit: 'ms', agg: 'max' }),
      // the management port serves this scrape, so it is not traffic
      inflight: m({ expr: 'sum(http_server_active_requests{server_port!="9000"})', label: 'In-flight', unit: 'count' }),
      token_requests: m({
        expr: 'rate(http_server_requests_seconds_count{uri="/realms/{realm}/protocol/{protocol}/token"})',
        label: 'Token requests/s',
        unit: 'ops',
      }),
      token_errors: m({
        expr: 'rate(http_server_requests_seconds_count{uri="/realms/{realm}/protocol/{protocol}/token",outcome!="SUCCESS"})',
        label: 'Token failures/s',
        unit: 'ops',
      }),
      password_valid: m({
        expr: 'rate(keycloak_credentials_password_hashing_validations_total{outcome="valid"})',
        label: 'Correct passwords/s',
        unit: 'ops',
      }),
      password_invalid: m({
        expr: 'rate(keycloak_credentials_password_hashing_validations_total{outcome="invalid"})',
        label: 'Wrong passwords/s',
        unit: 'ops',
      }),
      logins: m({ expr: 'rate(keycloak_user_events_total{event="login",error=""})', label: 'Logins/s', unit: 'ops' }),
      login_failures: m({ expr: 'rate(keycloak_user_events_total{event="login",error!=""})', label: 'Failed logins/s', unit: 'ops' }),
      // the MicroProfile-shaped base_* series exist under SmallRye (17–21) and Micrometer
      // alike, where jvm_* only arrived with Micrometer; the CPU gauge gained a unit suffix
      heap: m({ expr: 'base_memory_usedHeap_bytes', label: 'Heap used', unit: 'bytes' }),
      heap_max: m({ expr: 'base_memory_maxHeap_bytes', label: 'Heap max', unit: 'bytes', agg: 'last' }),
      memory: m({ expr: 'ratio(base_memory_usedHeap_bytes, base_memory_maxHeap_bytes)', label: 'Heap used %', unit: 'percent' }),
      cpu: m({ expr: 'max({__name__=~"base_cpu_processCpuLoad(_percent)?"}) * 100', label: 'Process CPU', unit: 'percent' }),
      threads: m({ expr: 'base_thread_count', label: 'Live threads', unit: 'count' }),
      gc_rate: m({ expr: 'rate(base_gc_total)', label: 'GC runs/s', unit: 'ops' }),
      db_active: m({ expr: 'sum({__name__=~"(vendor_)?agroal_active_count"})', label: 'DB connections in use', unit: 'count' }),
      db_available: m({ expr: 'sum({__name__=~"(vendor_)?agroal_available_count"})', label: 'DB connections idle', unit: 'count' }),
      db_awaiting: m({ expr: 'sum({__name__=~"(vendor_)?agroal_awaiting_count"})', label: 'Threads waiting for a connection', unit: 'count' }),
      cache_users: m({ expr: 'avg(vendor_statistics_hit_ratio{cache="users"}) * 100', label: 'Users cache hit', unit: 'percent' }),
      cache_realms: m({ expr: 'avg(vendor_statistics_hit_ratio{cache="realms"}) * 100', label: 'Realms cache hit', unit: 'percent' }),
      cluster_size: m({ expr: 'max(vendor_cluster_size)', label: 'Cluster members', unit: 'count', agg: 'last' }),
      worker_queue: m({ expr: 'sum(worker_pool_queue_size)', label: 'Queued tasks', unit: 'count' }),
      uptime: m({ expr: 'process_uptime_seconds', label: 'Uptime', unit: 's', agg: 'last' }),
    },
    panels: flow([
      {
        id: 'traffic',
        title: 'Requests',
        description: 'Routed requests only. Unrouted 404s — scanners probing for files — are charted on their own.',
        type: 'area',
        series: [
          { key: 'requests', label: 'all', color: 'primary' },
          { key: 'client_errors', label: '4xx', color: 'amber' },
          { key: 'errors', label: '5xx', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'error_ratio',
        title: '5xx ratio',
        type: 'line',
        series: [{ key: 'error_ratio', color: 'red' }],
        unit: 'percent',
        min: 0,
        thresholds: [
          { value: 1, color: 'amber' },
          { value: 5, color: 'red' },
        ],
      },
      {
        id: 'latency',
        title: 'Response time',
        type: 'line',
        series: [
          { key: 'latency', label: 'mean', color: 'violet' },
          { key: 'latency_max', label: 'slowest', color: 'slate' },
        ],
        unit: 'ms',
      },
      {
        id: 'token',
        title: 'Token endpoint',
        description: 'Every grant — password, code exchange, refresh, client credentials — lands here. Failures are mostly bad credentials or expired refresh tokens.',
        type: 'line',
        series: [
          { key: 'token_requests', label: 'requests', color: 'primary' },
          { key: 'token_errors', label: 'failed', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'logins',
        title: 'Logins',
        description: 'From user event metrics (26.1+, event-metrics-user-enabled). Empty on a release or config without them.',
        type: 'area',
        series: [
          { key: 'logins', label: 'succeeded', color: 'emerald' },
          { key: 'login_failures', label: 'failed', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'passwords',
        title: 'Password checks',
        description: 'Every password Keycloak hashed to compare. A climbing wrong-password rate is a brute-force attempt before it is anything else.',
        type: 'line',
        series: [
          { key: 'password_valid', label: 'correct', color: 'emerald' },
          { key: 'password_invalid', label: 'wrong', color: 'amber' },
        ],
        unit: 'ops',
      },
      {
        id: 'db_pool',
        title: 'Database pool',
        description: 'Anything waiting for a connection means the pool (db-pool-max-size) is the bottleneck, not the database.',
        type: 'area',
        series: [
          { key: 'db_active', label: 'in use', color: 'primary' },
          { key: 'db_available', label: 'idle', color: 'slate' },
          { key: 'db_awaiting', label: 'waiting', color: 'red' },
        ],
        unit: 'count',
      },
      {
        id: 'cache',
        title: 'Cache hit ratio',
        description: 'Users and realms are read from the local cache; a low ratio sends every lookup to the database.',
        type: 'line',
        series: [
          { key: 'cache_users', label: 'users', color: 'sky' },
          { key: 'cache_realms', label: 'realms', color: 'violet' },
        ],
        unit: 'percent',
        min: 0,
        max: 100,
      },
      {
        id: 'heap',
        title: 'Heap',
        type: 'area',
        series: [
          { key: 'heap', label: 'used', color: 'emerald' },
          { key: 'heap_max', label: 'max', color: 'slate' },
        ],
        unit: 'bytes',
      },
      {
        id: 'heap_pct',
        title: 'Heap used',
        type: 'gauge',
        series: [{ key: 'memory', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 3,
      },
      {
        id: 'cpu',
        title: 'Process CPU',
        type: 'gauge',
        series: [{ key: 'cpu', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 3,
      },
      { id: 'unrouted', title: 'Unrouted 404s', type: 'bar', series: [{ key: 'unrouted', color: 'amber' }], unit: 'ops', w: 4, h: 6 },
      { id: 'inflight', title: 'In-flight requests', type: 'line', series: [{ key: 'inflight', color: 'sky' }], unit: 'count', w: 4, h: 6 },
      { id: 'worker_queue', title: 'Queued work', type: 'line', series: [{ key: 'worker_queue', color: 'amber' }], unit: 'count', w: 4, h: 6 },
      { id: 'threads', title: 'Live threads', type: 'line', series: [{ key: 'threads', color: 'violet' }], unit: 'count', w: 4, h: 6 },
      { id: 'gc', title: 'GC runs', type: 'bar', series: [{ key: 'gc_rate', color: 'amber' }], unit: 'ops', w: 4, h: 6 },
      { id: 'cluster', title: 'Cluster members', type: 'stat', series: [{ key: 'cluster_size', color: 'primary' }], unit: 'count', w: 4, h: 6 },
    ]),
  },

  {
    id: 'keycloak-wildfly',
    name: 'Keycloak 11–16 (WildFly)',
    description:
      'WildFly\'s own /metrics page on the management port — nothing to install. Request rate, 5xx ratio, mean processing time, the KeycloakDS connection pool (waits, timeouts, failures), transactions, I/O workers, heap, CPU and GC.',
    category: 'application',
    driver: 'prometheus',
    requires:
      'the management interface reachable from the platform (-Djboss.bind.address.management=0.0.0.0); a 401 means the metrics subsystem has security-enabled=true',
    urlHint: 'http://<keycloak-host>:9990/metrics',
    urlTemplate: 'http://<keycloak-host>:9990/metrics',
    intervalSeconds: 30,
    slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      // listener-level series carry `server`; the per-servlet ones carry `deployment`
      // instead and would count the same request twice
      requests: m({ expr: 'rate(wildfly_undertow_request_count_total{server="default-server"})', label: 'Requests/s', unit: 'ops' }),
      errors: m({ expr: 'rate(wildfly_undertow_error_count_total)', label: '5xx/s', unit: 'ops' }),
      error_ratio: m({
        expr: 'ratio(rate(wildfly_undertow_error_count_total), rate(wildfly_undertow_request_count_total{server="default-server"}))',
        label: 'Error ratio',
        unit: 'percent',
      }),
      // WildFly publishes a processing-time total, not a timer, so the mean is
      // Δ seconds / Δ requests: ratio() yields 100× that, and × 10 lands on ms
      latency: m({
        expr: 'ratio(rate(wildfly_undertow_processing_time_total_seconds), rate(wildfly_undertow_request_count_total{server="default-server"})) * 10',
        label: 'Mean processing time',
        unit: 'ms',
        description: 'Δ processing seconds / Δ requests between two scrapes — a mean, not a percentile',
      }),
      inflight: m({ expr: 'sum(wildfly_request_controller_active_requests)', label: 'In-flight', unit: 'count' }),
      bytes_sent: m({ expr: 'rate(wildfly_undertow_bytes_sent_total_bytes)', label: 'Sent/s', unit: 'bytes' }),
      bytes_received: m({ expr: 'rate(wildfly_undertow_bytes_received_total_bytes)', label: 'Received/s', unit: 'bytes' }),
      // KeycloakDS is the datasource name every Keycloak standalone*.xml ships; ExampleDS is WildFly's demo H2
      db_in_use: m({ expr: 'sum(wildfly_datasources_pool_in_use_count{data_source="KeycloakDS"})', label: 'DB connections in use', unit: 'count' }),
      db_idle: m({ expr: 'sum(wildfly_datasources_pool_idle_count{data_source="KeycloakDS"})', label: 'DB connections idle', unit: 'count' }),
      db_available: m({
        expr: 'sum(wildfly_datasources_pool_available_count{data_source="KeycloakDS"})',
        label: 'DB connections available',
        unit: 'count',
      }),
      // these are declared gauges but only ever grow, so they read as counters
      db_waits: m({ expr: 'rate(wildfly_datasources_pool_wait_count{data_source="KeycloakDS"})', label: 'Waited for a connection/s', unit: 'ops' }),
      db_timeouts: m({ expr: 'rate(wildfly_datasources_pool_timed_out{data_source="KeycloakDS"})', label: 'Connection timeouts/s', unit: 'ops' }),
      db_failures: m({
        expr: 'rate(wildfly_datasources_pool_blocking_failure_count{data_source="KeycloakDS"})',
        label: 'Connection failures/s',
        unit: 'ops',
      }),
      tx_committed: m({ expr: 'rate(wildfly_transactions_number_of_committed_transactions_total)', label: 'Commits/s', unit: 'ops' }),
      tx_rolled_back: m({ expr: 'rate(wildfly_transactions_number_of_aborted_transactions_total)', label: 'Rollbacks/s', unit: 'ops' }),
      tx_timed_out: m({ expr: 'rate(wildfly_transactions_number_of_timed_out_transactions_total)', label: 'Timed-out transactions/s', unit: 'ops' }),
      io_busy: m({ expr: 'sum(wildfly_io_busy_task_thread_count)', label: 'Busy worker threads', unit: 'count' }),
      io_max: m({ expr: 'sum(wildfly_io_max_pool_size)', label: 'Worker thread limit', unit: 'count', agg: 'last' }),
      io_queue: m({ expr: 'sum(wildfly_io_queue_size)', label: 'Queued tasks', unit: 'count' }),
      heap: m({ expr: 'base_memory_usedHeap_bytes', label: 'Heap used', unit: 'bytes' }),
      heap_max: m({ expr: 'base_memory_maxHeap_bytes', label: 'Heap max', unit: 'bytes', agg: 'last' }),
      memory: m({ expr: 'ratio(base_memory_usedHeap_bytes, base_memory_maxHeap_bytes)', label: 'Heap used %', unit: 'percent' }),
      cpu: m({ expr: 'max({__name__=~"base_cpu_processCpuLoad(_percent)?"}) * 100', label: 'Process CPU', unit: 'percent' }),
      threads: m({ expr: 'base_thread_count', label: 'Live threads', unit: 'count' }),
      gc_rate: m({ expr: 'rate(base_gc_total)', label: 'GC runs/s', unit: 'ops' }),
      // seconds of GC per second of wall clock — the share of time the JVM was collecting
      gc_time: m({ expr: 'rate(base_gc_time_total_seconds) * 100', label: 'Time in GC', unit: 'percent' }),
      uptime: m({ expr: 'base_jvm_uptime_seconds', label: 'Uptime', unit: 's', agg: 'last' }),
    },
    panels: flow([
      {
        id: 'traffic',
        title: 'Requests',
        type: 'area',
        series: [
          { key: 'requests', label: 'all', color: 'primary' },
          { key: 'errors', label: '5xx', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'error_ratio',
        title: '5xx ratio',
        type: 'line',
        series: [{ key: 'error_ratio', color: 'red' }],
        unit: 'percent',
        min: 0,
        thresholds: [
          { value: 1, color: 'amber' },
          { value: 5, color: 'red' },
        ],
      },
      { id: 'latency', title: 'Processing time', type: 'line', series: [{ key: 'latency', label: 'mean', color: 'violet' }], unit: 'ms' },
      {
        id: 'db_pool',
        title: 'KeycloakDS pool',
        description: 'Connections in use against those still available. When available reaches zero, requests queue for a connection.',
        type: 'area',
        series: [
          { key: 'db_in_use', label: 'in use', color: 'primary' },
          { key: 'db_idle', label: 'idle', color: 'slate' },
          { key: 'db_available', label: 'available', color: 'emerald' },
        ],
        unit: 'count',
      },
      {
        id: 'db_pressure',
        title: 'Pool pressure',
        description: 'Any timeout or failure here is a login that waited on the database and gave up.',
        type: 'bar',
        series: [
          { key: 'db_waits', label: 'waited', color: 'amber' },
          { key: 'db_timeouts', label: 'timed out', color: 'red' },
          { key: 'db_failures', label: 'failed', color: 'pink' },
        ],
        unit: 'ops',
      },
      {
        id: 'transactions',
        title: 'Transactions',
        type: 'line',
        series: [
          { key: 'tx_committed', label: 'committed', color: 'emerald' },
          { key: 'tx_rolled_back', label: 'rolled back', color: 'amber' },
          { key: 'tx_timed_out', label: 'timed out', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'heap',
        title: 'Heap',
        type: 'area',
        series: [
          { key: 'heap', label: 'used', color: 'emerald' },
          { key: 'heap_max', label: 'max', color: 'slate' },
        ],
        unit: 'bytes',
      },
      {
        id: 'heap_pct',
        title: 'Heap used',
        type: 'gauge',
        series: [{ key: 'memory', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 3,
      },
      {
        id: 'cpu',
        title: 'Process CPU',
        type: 'gauge',
        series: [{ key: 'cpu', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 3,
      },
      {
        id: 'workers',
        title: 'I/O workers',
        type: 'line',
        series: [
          { key: 'io_busy', label: 'busy', color: 'primary' },
          { key: 'io_max', label: 'limit', color: 'slate' },
          { key: 'io_queue', label: 'queued', color: 'red' },
        ],
        unit: 'count',
        w: 4,
        h: 6,
      },
      {
        id: 'gc',
        title: 'GC',
        type: 'line',
        series: [{ key: 'gc_time', label: 'time in GC', color: 'amber' }],
        unit: 'percent',
        min: 0,
        w: 4,
        h: 6,
      },
      { id: 'inflight', title: 'In-flight requests', type: 'line', series: [{ key: 'inflight', color: 'sky' }], unit: 'count', w: 4, h: 6 },
      {
        id: 'bandwidth',
        title: 'Bandwidth',
        type: 'area',
        series: [
          { key: 'bytes_sent', label: 'sent', color: 'primary' },
          { key: 'bytes_received', label: 'received', color: 'violet' },
        ],
        unit: 'bytes',
        w: 8,
        h: 6,
      },
      { id: 'threads', title: 'Live threads', type: 'line', series: [{ key: 'threads', color: 'violet' }], unit: 'count', w: 4, h: 6 },
    ]),
  },

  {
    id: 'keycloak-metrics-spi',
    name: 'Keycloak 11–21 (metrics SPI plugin)',
    description:
      'For Keycloak releases without useful built-in metrics, including every WildFly-based one: logins, failed logins, registrations, token refreshes, request rate, 5xx ratio and response time from the community keycloak-metrics-spi, plus JVM heap, CPU and GC.',
    category: 'application',
    driver: 'prometheus',
    requires:
      'the keycloak-metrics-spi jar in providers/ (deployments/ on WildFly), and the metrics-listener event listener on each realm for the login counters',
    // WildFly (11–16) mounts everything under /auth; the Quarkus distribution does not.
    // The page reports every realm whichever one is in the path.
    urlHint: 'http://<keycloak-host>:8080/auth/realms/master/metrics',
    urlTemplate: 'http://<keycloak-host>:8080/auth/realms/master/metrics',
    intervalSeconds: 30,
    slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      // the SPI's counters gained `_total` when it moved to simpleclient 0.10, so every
      // counter is matched by name pattern: one mapping reads an old jar and a new one
      requests: m({ expr: 'rate(keycloak_request_duration_count)', label: 'Requests/s', unit: 'ops' }),
      errors: m({ expr: 'rate({__name__=~"keycloak_response_errors(_total)?",code=~"5.."})', label: '5xx/s', unit: 'ops' }),
      client_errors: m({ expr: 'rate({__name__=~"keycloak_response_errors(_total)?",code=~"4.."})', label: '4xx/s', unit: 'ops' }),
      error_ratio: m({
        expr: 'ratio(rate({__name__=~"keycloak_response_errors(_total)?",code=~"5.."}), rate(keycloak_request_duration_count))',
        label: 'Error ratio',
        unit: 'percent',
      }),
      // the SPI's histogram is already in milliseconds
      latency: m({
        expr: 'mean(keycloak_request_duration)',
        label: 'Mean response time',
        unit: 'ms',
        description: 'Δ sum / Δ count between two scrapes — a mean, not a percentile',
      }),
      logins: m({ expr: 'rate({__name__=~"keycloak_logins(_total)?"})', label: 'Logins/s', unit: 'ops' }),
      login_failures: m({ expr: 'rate({__name__=~"keycloak_failed_login_attempts(_total)?"})', label: 'Failed logins/s', unit: 'ops' }),
      client_logins: m({ expr: 'rate({__name__=~"keycloak_client_logins(_total)?"})', label: 'Client logins/s', unit: 'ops' }),
      registrations: m({ expr: 'rate({__name__=~"keycloak_registrations(_total)?"})', label: 'Registrations/s', unit: 'ops' }),
      refresh_tokens: m({ expr: 'rate({__name__=~"keycloak_refresh_tokens(_total)?"})', label: 'Token refreshes/s', unit: 'ops' }),
      refresh_errors: m({ expr: 'rate({__name__=~"keycloak_refresh_tokens_errors(_total)?"})', label: 'Refresh failures/s', unit: 'ops' }),
      code_to_token: m({ expr: 'rate({__name__=~"keycloak_code_to_tokens(_total)?"})', label: 'Code exchanges/s', unit: 'ops' }),
      // simpleclient_hotspot, which the SPI registers
      heap: m({ expr: 'sum(jvm_memory_bytes_used{area="heap"})', label: 'Heap used', unit: 'bytes' }),
      heap_max: m({ expr: 'max(jvm_memory_bytes_max{area="heap"})', label: 'Heap max', unit: 'bytes', agg: 'last' }),
      memory: m({
        expr: 'ratio(sum(jvm_memory_bytes_used{area="heap"}), max(jvm_memory_bytes_max{area="heap"}))',
        label: 'Heap used %',
        unit: 'percent',
      }),
      cpu: m({
        expr: 'rate(process_cpu_seconds_total) * 100',
        label: 'Process CPU',
        unit: 'percent',
        description: 'CPU seconds per second — 100% is one full core, so a busy multi-core host reads above 100',
      }),
      threads: m({ expr: 'jvm_threads_current', label: 'Live threads', unit: 'count' }),
      gc_pause: m({ expr: 'mean(jvm_gc_collection_seconds) * 1000', label: 'Mean GC pause', unit: 'ms' }),
    },
    panels: flow([
      {
        id: 'logins',
        title: 'Logins',
        description: 'Needs the metrics-listener event listener on the realm — empty until it is enabled.',
        type: 'area',
        series: [
          { key: 'logins', label: 'succeeded', color: 'emerald' },
          { key: 'login_failures', label: 'failed', color: 'red' },
          { key: 'client_logins', label: 'client', color: 'sky' },
        ],
        unit: 'ops',
      },
      {
        id: 'tokens',
        title: 'Tokens',
        type: 'line',
        series: [
          { key: 'code_to_token', label: 'code exchanges', color: 'primary' },
          { key: 'refresh_tokens', label: 'refreshes', color: 'violet' },
          { key: 'refresh_errors', label: 'refresh failures', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'traffic',
        title: 'Requests',
        type: 'area',
        series: [
          { key: 'requests', label: 'all', color: 'primary' },
          { key: 'client_errors', label: '4xx', color: 'amber' },
          { key: 'errors', label: '5xx', color: 'red' },
        ],
        unit: 'ops',
      },
      {
        id: 'error_ratio',
        title: '5xx ratio',
        type: 'line',
        series: [{ key: 'error_ratio', color: 'red' }],
        unit: 'percent',
        min: 0,
        thresholds: [
          { value: 1, color: 'amber' },
          { value: 5, color: 'red' },
        ],
      },
      { id: 'latency', title: 'Response time', type: 'line', series: [{ key: 'latency', label: 'mean', color: 'violet' }], unit: 'ms' },
      {
        id: 'heap',
        title: 'Heap',
        type: 'area',
        series: [
          { key: 'heap', label: 'used', color: 'emerald' },
          { key: 'heap_max', label: 'max', color: 'slate' },
        ],
        unit: 'bytes',
      },
      {
        id: 'heap_pct',
        title: 'Heap used',
        type: 'gauge',
        series: [{ key: 'memory', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
        w: 4,
        h: 6,
      },
      { id: 'cpu', title: 'Process CPU', type: 'line', series: [{ key: 'cpu', color: 'sky' }], unit: 'percent', min: 0, w: 4, h: 6 },
      { id: 'registrations', title: 'Registrations', type: 'bar', series: [{ key: 'registrations', color: 'emerald' }], unit: 'ops', w: 4, h: 6 },
      { id: 'threads', title: 'Live threads', type: 'line', series: [{ key: 'threads', color: 'violet' }], unit: 'count', w: 6, h: 6 },
      { id: 'gc', title: 'GC pauses', type: 'bar', series: [{ key: 'gc_pause', label: 'mean pause', color: 'amber' }], unit: 'ms', w: 6, h: 6 },
    ]),
  },

  {
    id: 'kubernetes-workload',
    name: 'Kubernetes workload (cAdvisor + kube-state)',
    description:
      'Container CPU/memory, CFS throttling, restarts and replica health. Add a namespace/pod selector after applying to scope one workload.',
    category: 'infrastructure',
    driver: 'promql',
    requires: 'cAdvisor and kube-state-metrics scraped by Prometheus',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      cpu: m({
        expr: '100 * sum(rate(container_cpu_usage_seconds_total{container!=""}[5m]))',
        label: 'CPU cores (×100)',
        unit: 'percent',
      }),
      memory: m({ expr: 'sum(container_memory_working_set_bytes{container!=""})', label: 'Working set', unit: 'bytes' }),
      throttling: m({
        expr: 'sum(rate(container_cpu_cfs_throttled_seconds_total{container!=""}[5m]))',
        label: 'Throttled seconds/s',
        unit: 'ops',
      }),
      restarts: m({ expr: 'sum(kube_pod_container_status_restarts_total)', label: 'Restarts', unit: 'count' }),
      pods_ready: m({ expr: 'sum(kube_pod_status_ready{condition="true"})', label: 'Pods ready', unit: 'count' }),
      replicas_desired: m({ expr: 'sum(kube_deployment_spec_replicas)', label: 'Replicas desired', unit: 'count' }),
      replicas_available: m({ expr: 'sum(kube_deployment_status_replicas_available)', label: 'Replicas available', unit: 'count' }),
      oom_kills: m({ expr: 'sum(rate(container_oom_events_total[15m]))', label: 'OOM kills/s', unit: 'ops' }),
    },
    panels: flow([
      { id: 'cpu', title: 'Container CPU', type: 'area', series: [{ key: 'cpu', color: 'primary' }], unit: 'percent' },
      { id: 'memory', title: 'Working set memory', type: 'area', series: [{ key: 'memory', color: 'emerald' }], unit: 'bytes' },
      {
        id: 'replicas',
        title: 'Replicas',
        type: 'line',
        series: [
          { key: 'replicas_desired', label: 'desired', color: 'slate' },
          { key: 'replicas_available', label: 'available', color: 'primary' },
          { key: 'pods_ready', label: 'pods ready', color: 'emerald' },
        ],
        unit: 'count',
      },
      { id: 'throttle', title: 'CPU throttling', type: 'bar', series: [{ key: 'throttling', color: 'amber' }], unit: 'ops' },
      { id: 'restarts', title: 'Container restarts', type: 'stat', series: [{ key: 'restarts', color: 'red' }], unit: 'count', w: 6, h: 6 },
      { id: 'oom', title: 'OOM kills', type: 'bar', series: [{ key: 'oom_kills', color: 'red' }], unit: 'ops', w: 6, h: 6 },
    ]),
  },

  {
    id: 'rabbitmq-exporter',
    name: 'RabbitMQ',
    description: 'Queue depth, publish/deliver rates, consumers and connection counts.',
    category: 'messaging',
    driver: 'promql',
    requires: 'the built-in rabbitmq_prometheus plugin',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 30,
    slo: { p95LatencyMs: 1000, errorRatePct: 1, uptimePct: 99.9 },
    mapping: {
      queue_depth: m({ expr: 'sum(rabbitmq_queue_messages_ready)', label: 'Ready messages', unit: 'count' }),
      unacked: m({ expr: 'sum(rabbitmq_queue_messages_unacked)', label: 'Unacked messages', unit: 'count' }),
      published: m({ expr: 'sum(rate(rabbitmq_global_messages_received_total[5m]))', label: 'Published/s', unit: 'ops' }),
      delivered: m({ expr: 'sum(rate(rabbitmq_global_messages_delivered_total[5m]))', label: 'Delivered/s', unit: 'ops' }),
      consumers: m({ expr: 'sum(rabbitmq_queue_consumers)', label: 'Consumers', unit: 'count' }),
      connections: m({ expr: 'sum(rabbitmq_connections)', label: 'Connections', unit: 'count' }),
      unroutable: m({ expr: 'sum(rate(rabbitmq_global_messages_unroutable_dropped_total[5m]))', label: 'Unroutable/s', unit: 'ops' }),
    },
    panels: flow([
      {
        id: 'depth',
        title: 'Queue depth',
        type: 'area',
        stacked: true,
        series: [
          { key: 'queue_depth', label: 'ready', color: 'primary' },
          { key: 'unacked', label: 'unacked', color: 'amber' },
        ],
        unit: 'count',
      },
      {
        id: 'flow',
        title: 'Message flow',
        type: 'line',
        series: [
          { key: 'published', label: 'published', color: 'sky' },
          { key: 'delivered', label: 'delivered', color: 'emerald' },
        ],
        unit: 'ops',
      },
      { id: 'consumers', title: 'Consumers', type: 'stat', series: [{ key: 'consumers', color: 'violet' }], unit: 'count', w: 4, h: 6 },
      { id: 'connections', title: 'Connections', type: 'stat', series: [{ key: 'connections', color: 'sky' }], unit: 'count', w: 4, h: 6 },
      { id: 'unroutable', title: 'Unroutable messages', type: 'bar', series: [{ key: 'unroutable', color: 'red' }], unit: 'ops', w: 4, h: 6 },
    ]),
  },

  {
    id: 'blackbox-probe',
    name: 'Uptime probe (blackbox_exporter)',
    description: 'External probe success, response time, DNS resolution and TLS certificate expiry.',
    category: 'probe',
    driver: 'promql',
    requires: 'prometheus/blackbox_exporter with an http_2xx module',
    urlHint: 'https://prometheus.internal',
    intervalSeconds: 60,
    slo: { p95LatencyMs: 2000, errorRatePct: 1, uptimePct: 99.95 },
    mapping: {
      up: m({ expr: 'min(probe_success)', label: 'Probe success', unit: 'none' }),
      latency: m({ expr: 'avg(probe_duration_seconds) * 1000', label: 'Probe duration', unit: 'ms' }),
      dns_ms: m({ expr: 'avg(probe_dns_lookup_time_seconds) * 1000', label: 'DNS lookup', unit: 'ms' }),
      tls_ms: m({ expr: 'avg(probe_http_duration_seconds{phase="tls"}) * 1000', label: 'TLS handshake', unit: 'ms' }),
      status_code: m({ expr: 'max(probe_http_status_code)', label: 'HTTP status', unit: 'none' }),
      cert_expiry_days: m({
        expr: '(min(probe_ssl_earliest_cert_expiry) - time()) / 86400',
        label: 'Cert expiry',
        unit: 'none',
      }),
    },
    panels: flow([
      { id: 'up', title: 'Probe success', type: 'area', series: [{ key: 'up', color: 'emerald' }], min: 0, max: 1 },
      {
        id: 'duration',
        title: 'Probe duration',
        type: 'line',
        series: [
          { key: 'latency', label: 'total', color: 'primary' },
          { key: 'dns_ms', label: 'dns', color: 'sky' },
          { key: 'tls_ms', label: 'tls', color: 'violet' },
        ],
        unit: 'ms',
      },
      { id: 'status', title: 'HTTP status', type: 'stat', series: [{ key: 'status_code', color: 'slate' }], w: 6, h: 6 },
      {
        id: 'cert',
        title: 'Certificate expiry (days)',
        type: 'stat',
        series: [{ key: 'cert_expiry_days', color: 'amber' }],
        thresholds: [{ value: 14, color: 'red' }],
        w: 6,
        h: 6,
      },
    ]),
  },

  {
    id: 'elasticsearch-app-metrics',
    name: 'App metrics from Elasticsearch',
    description:
      'For services that already ship metric documents into Elasticsearch. Each metric averages one numeric field over the scrape interval — rename the fields to match your index.',
    category: 'logs',
    driver: 'elasticsearch',
    requires: 'an Elasticsearch data source with a numeric-field metrics index',
    urlHint: 'metrics-*',
    intervalSeconds: 60,
    slo: DEFAULT_SLO,
    mapping: {
      requests: m({ expr: 'request_count', label: 'Requests', unit: 'ops', agg: 'sum' }),
      errors: m({ expr: 'error_count', label: 'Errors', unit: 'ops', agg: 'sum' }),
      latency: m({ expr: 'response_time_ms', label: 'p95 latency', unit: 'ms', agg: 'p95' }),
      cpu: m({ expr: 'system.cpu.pct', label: 'CPU', unit: 'percent' }),
      memory: m({ expr: 'system.memory.pct', label: 'Memory', unit: 'percent' }),
    },
    panels: flow([
      {
        id: 'traffic',
        title: 'Traffic',
        type: 'line',
        series: [
          { key: 'requests', label: 'requests', color: 'primary' },
          { key: 'errors', label: 'errors', color: 'red' },
        ],
        unit: 'ops',
      },
      { id: 'latency', title: 'Latency', type: 'area', series: [{ key: 'latency', color: 'violet' }], unit: 'ms' },
      {
        id: 'cpu',
        title: 'CPU',
        type: 'area',
        series: [{ key: 'cpu', color: 'primary' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
      },
      {
        id: 'memory',
        title: 'Memory',
        type: 'area',
        series: [{ key: 'memory', color: 'emerald' }],
        unit: 'percent',
        min: 0,
        max: 100,
        thresholds: PCT_THRESHOLDS,
      },
    ]),
  },
]

export const OBSERVE_TEMPLATES: ReadonlyArray<ObserveTemplate> = TEMPLATE_LIST

export function findTemplate(id: string): ObserveTemplate | undefined {
  return TEMPLATE_LIST.find((t) => t.id === id)
}

/** The dashboard a template seeds — panels plus the provenance marker. */
export function templateDashboard(template: ObserveTemplate): DashboardConfig {
  return { panels: template.panels, defaultRange: '1h', refreshSeconds: null, templateId: template.id }
}

/**
 * Dashboard for a service created without one. An `http` check that kept the
 * default probe metrics gets the website-uptime panels, so "paste a URL, press
 * create" lands on a real dashboard instead of an empty grid. Anything else
 * starts empty — the UI generates a chart per metric until panels are saved.
 */
export function defaultDashboardForScrape(scrape: {
  type: ScrapeConfig['type']
  mapping: Record<string, unknown>
}): DashboardConfig | null {
  // PLAN_7 T4: a promoted service is created by one click, so it has to arrive with
  // panels — nobody who never opened the builder is going to open it now. Built from
  // whichever keys the discovery-chosen mapping actually collects rather than from a
  // fixed template, because a logs-only service maps fewer of them than a traced one.
  // a monitored model is created by one click too, and its default mapping uses the
  // same reserved keys — so it gets the same panels rather than an empty grid
  if (scrape.type === 'telemetry' || scrape.type === 'model') return telemetryDashboard(Object.keys(scrape.mapping))
  if (scrape.type !== 'http') return null
  const template = findTemplate('website-uptime')
  if (!template) return null
  const keys = new Set(Object.keys(scrape.mapping))
  const covered = template.panels.every((p) => p.series.every((s) => keys.has(s.key)))
  return covered ? templateDashboard(template) : null
}

/** Panels for a promoted telemetry service, one per mapped key that has a known shape. */
function telemetryDashboard(keys: string[]): DashboardConfig | null {
  const has = new Set(keys)
  const inputs: PanelInput[] = []
  if (has.has('requests')) {
    inputs.push({ id: 'throughput', title: 'Throughput', type: 'area', series: [{ key: 'requests', color: 'primary' }], unit: 'count' })
  }
  if (has.has('errors')) {
    inputs.push({ id: 'errors', title: 'Errors', type: 'bar', series: [{ key: 'errors', color: 'red' }], unit: 'count' })
  }
  if (has.has('latency')) {
    inputs.push({
      id: 'latency',
      title: 'Latency',
      description: 'p50 / p95 / p99 over the spans this service reports',
      type: 'line',
      series: [{ key: 'latency', color: 'violet' }],
      unit: 'ms',
      percentiles: true,
    })
  }
  if (has.has('error_rate')) {
    inputs.push({
      id: 'error_rate',
      title: 'Error log rate',
      type: 'area',
      series: [{ key: 'error_rate', color: 'amber' }],
      unit: 'percent',
      min: 0,
      thresholds: PCT_THRESHOLDS,
      w: 6,
      h: 6,
    })
  }
  const host = [
    ...(has.has('cpu') ? [{ key: 'cpu', label: 'CPU', color: 'sky' as PanelColor }] : []),
    ...(has.has('memory') ? [{ key: 'memory', label: 'Memory', color: 'emerald' as PanelColor }] : []),
  ]
  if (host.length) {
    inputs.push({ id: 'host', title: 'Resource usage', type: 'line', series: host, unit: 'percent', min: 0, max: 100, w: 6, h: 6 })
  }
  if (inputs.length === 0) return null
  return { panels: flow(inputs), defaultRange: '1h', refreshSeconds: 60, templateId: null }
}
