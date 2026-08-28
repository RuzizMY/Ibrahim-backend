import { config } from '../../../config.js'
import type { CollectorConfig, LogSource, TelemetryPlatform } from '../schemas.js'

/**
 * PLAN_7 T1 — collector config → fluent-bit .conf.
 *
 * Rendered SERVER-SIDE on purpose: the UI can then show exactly the file that will
 * run on the host (§T6 "Advanced" disclosure), and the agent's job stays "write these
 * bytes, validate, restart" rather than "hold a config language".
 *
 * Two deliberate omissions:
 *   - No `Parser`. Fluent Bit tails RAW lines and the plane's `parsers.ts` does the
 *     structuring, so docker/json/syslog/nginx detection has exactly one
 *     implementation instead of one per collector.
 *   - No credential. The agent token is referenced as `${IBRAHIM_AGENT_TOKEN}`, which
 *     Fluent Bit expands from the child process environment — so the token never
 *     lands in a file on disk or in this function's output.
 */

export interface RenderTarget {
  /** where the collector ships to — scheme/host/port/path split for the http output */
  ingestUrl: string
  stateDir: string
  configVersion: number
  /** T5: decides which inputs and filters are rendered at all */
  platform?: TelemetryPlatform
}

/**
 * PLAN_7 T5 — Kubernetes container logs.
 *
 * Everything about this input exists to make one filter work. Fluent Bit's
 * `kubernetes` filter reconstructs pod, namespace and container from the TAG, so the
 * tag has to carry the file path and `Kube_Tag_Prefix` has to name the part in front
 * of it. Get that pair wrong and the logs still arrive — with no `k8s.*` facets at
 * all, which is the failure this phase exists to avoid.
 */
const K8S_LOG_GLOB = '/var/log/containers/*.log'
const kubeTagPrefix = (source: LogSource): string => `ibr.${source.id}.var.log.containers.`

interface Endpoint {
  host: string
  port: number
  tls: boolean
  basePath: string
}

export function parseEndpoint(url: string): Endpoint {
  const u = new URL(url)
  const tls = u.protocol === 'https:'
  return {
    host: u.hostname,
    port: Number(u.port) || (tls ? 443 : 80),
    tls,
    basePath: u.pathname.replace(/\/$/, ''),
  }
}

/** `Key Value` pairs, skipping anything the source did not set. */
const kv = (pairs: Array<[string, string | number | undefined | null]>): string =>
  pairs
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `    ${k} ${v}`)
    .join('\n')

const tagOf = (source: LogSource): string => `ibr.${source.id}`
/** kubernetes tags carry the file path, so their match has to keep the wildcard */
const matchOf = (source: LogSource): string => (source.kind === 'kubernetes' ? `${tagOf(source)}.*` : tagOf(source))

function inputFor(source: LogSource, target: RenderTarget): string {
  const common: Array<[string, string | number | undefined | null]> = [
    ['Tag', tagOf(source)],
    // filesystem buffering is the whole point of running a collector at all: a plane
    // outage becomes a bounded on-disk backlog rather than lost lines (§T1 buffering)
    ['storage.type', 'filesystem'],
  ]

  switch (source.kind) {
    case 'file':
      return `[INPUT]
    Name tail
${kv([
  ...common,
  ['Path', source.path],
  ['Path_Key', 'sourcePath'],
  // the offset DB is what makes a collector restart resume instead of re-shipping
  ['DB', `${target.stateDir}/fluentbit/tail-${source.id}.db`],
  ['Mem_Buf_Limit', '16M'],
  ['Skip_Long_Lines', 'On'],
  ['Refresh_Interval', 10],
  ['multiline.parser', source.multiline ?? undefined],
])}`

    case 'journald':
      return `[INPUT]
    Name systemd
${kv([
  ...common,
  ['Systemd_Filter', source.unit ? `_SYSTEMD_UNIT=${source.unit}` : undefined],
  ['DB', `${target.stateDir}/fluentbit/journal-${source.id}.db`],
  ['Read_From_Tail', 'On'],
  ['Strip_Underscores', 'Off'],
])}`

    case 'kubernetes':
      return `[INPUT]
    Name tail
${kv([
  // the tag must end in the wildcard: the filter reads the path OUT of it
  ['Tag', `${tagOf(source)}.*`],
  ['storage.type', 'filesystem'],
  ['Path', source.path ?? K8S_LOG_GLOB],
  ['Path_Key', 'sourcePath'],
  // our own pod's stdout would otherwise become a log line about shipping log lines
  ['Exclude_Path', '*ibrahim-agent*'],
  ['DB', `${target.stateDir}/fluentbit/kube-${source.id}.db`],
  ['Mem_Buf_Limit', '32M'],
  ['Skip_Long_Lines', 'On'],
  ['Refresh_Interval', 10],
  // containerd splits a long line into `P` fragments; this is what stitches them
  ['multiline.parser', source.multiline ?? 'cri'],
])}

[FILTER]
    Name kubernetes
${kv([
  ['Match', `${tagOf(source)}.*`],
  ['Kube_Tag_Prefix', kubeTagPrefix(source)],
  // the plane parses the line (§T1) — merging here would give docker/CRI/json two
  // implementations, and this one cannot be tested without a cluster
  ['Merge_Log', 'Off'],
  ['Keep_Log', 'On'],
  ['Labels', 'On'],
  // annotations are unbounded free text on every record; labels are what identify a workload
  ['Annotations', 'Off'],
  ['K8S-Logging.Parser', 'Off'],
  // honours `fluentbit.io/exclude: true` on a pod — an opt-out the cluster owner
  // can apply without asking us to change their collector config
  ['K8S-Logging.Exclude', 'On'],
  ['Buffer_Size', '64k'],
])}`

    case 'docker':
      // Fluent Bit reads the json-file driver's files rather than the docker socket:
      // the socket is the agent's (container stats, actuation), and two readers on one
      // socket is how a stats poll starts competing with log delivery. Every container
      // on the host is tailed — per-container selection needs the `container.*`
      // metadata that T5's enrichment adds, so it is not offered here yet.
      return `[INPUT]
    Name tail
${kv([
  ...common,
  ['Path', '/var/lib/docker/containers/*/*-json.log'],
  ['Path_Key', 'sourcePath'],
  ['DB', `${target.stateDir}/fluentbit/docker-${source.id}.db`],
  ['Mem_Buf_Limit', '16M'],
  ['Skip_Long_Lines', 'On'],
])}`

    case 'windows_event':
      return `[INPUT]
    Name winlog
${kv([...common, ['Channels', source.unit], ['DB', `${target.stateDir}/fluentbit/winlog-${source.id}.db`]])}`
  }
}

/**
 * The `ibr_*` keys are the binding between a line and the source an operator
 * configured. Ingest trusts them for correlation only — service name, environment and
 * app id narrow a search and can never widen one across tenants (§4).
 */
function filterFor(source: LogSource): string {
  return `[FILTER]
    Name record_modifier
    Match ${matchOf(source)}
${kv([
  ['Record', `ibr_source_id ${source.id}`],
  // omitted for kubernetes/docker: the service is a property of each record there
  // (pod labels, container name), and one name per node would label every pod alike
  ['Record', source.serviceName ? `ibr_service_name ${source.serviceName}` : undefined],
  ['Record', `ibr_environment ${source.environment}`],
  ['Record', `ibr_format ${source.format}`],
  ['Record', source.appId ? `ibr_app_id ${source.appId}` : undefined],
  ['Record', `source ${source.kind}`],
])}`
}

export function renderFluentBit(cfg: CollectorConfig, target: RenderTarget): string | null {
  if (cfg.sources.length === 0) return null
  const endpoint = parseEndpoint(target.ingestUrl)
  const resourceRecords = Object.entries(cfg.resource)
    .map(([k, v]) => `    Record ${k} ${v}`)
    .join('\n')

  return `# Generated by Ibrahim — PLAN_7 T1. Config version ${target.configVersion}.
# Do not edit: the agent overwrites this file whenever the plane's desired hash changes.

[SERVICE]
    Flush 5
    Daemon Off
    Log_Level info
    # the agent scrapes this for records-shipped / records-dropped on every heartbeat
    HTTP_Server On
    HTTP_Listen 127.0.0.1
    HTTP_Port 2020
    storage.path ${target.stateDir}/fluentbit/
    storage.sync normal
    storage.checksum off
    storage.backlog.mem_limit 32M
    storage.max_chunks_up 128

${cfg.sources.map((s) => inputFor(s, target)).join('\n\n')}

${cfg.sources.map(filterFor).join('\n\n')}
${
  resourceRecords
    ? `
[FILTER]
    Name record_modifier
    Match ibr.*
${resourceRecords}
`
    : ''
}
[OUTPUT]
    Name http
    Match ibr.*
    Host ${endpoint.host}
    Port ${endpoint.port}
    URI ${endpoint.basePath}/telemetry/logs
    Format json
    Json_date_key @timestamp
    Json_date_format iso8601
    tls ${endpoint.tls ? 'On' : 'Off'}
    compress gzip
    # expanded by the agent's child environment — the token is never written to disk
    Header Authorization Bearer \${IBRAHIM_AGENT_TOKEN}
    # bounded: a week-long outage drops the OLDEST chunk, it never fills the root volume
    storage.total_limit_size ${config.TELEMETRY_BUFFER_LIMIT}
    Retry_Limit 10
`
}
