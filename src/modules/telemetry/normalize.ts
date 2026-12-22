import { config } from '../../config.js'
import { parseLine } from './parsers.js'
import { rawLogRecordSchema } from './schemas.js'
import type {
  LogDocument,
  LogFormat,
  LogSourceKind,
  MetricDocument,
  RawLogRecord,
  Severity,
  TelemetryIdentity,
  TraceDocument,
} from './schemas.js'

/**
 * PLAN_7 T0 — any input shape → the §4 canonical document.
 *
 * Two invariants hold everywhere in this file:
 *   1. Tenant fields come from `ctx`, which the ingest route built from the
 *      authenticated credential. Whatever the payload said is dropped on the floor.
 *   2. Nothing is discarded for being unrecognised. Unknown keys land in
 *      `attributes`; an implausible timestamp is flagged `late`, not dropped.
 */

export interface IngestContext {
  workspaceId: string
  /** null for direct-OTLP applications that ship without an agent on the host */
  nodeId: string | null
  /** ingest wall clock — the reference point for skew and the fallback timestamp */
  receivedAt: number
}

// ---- severity --------------------------------------------------------------------------

const SEVERITY_ALIASES: Record<string, Severity> = {
  trace: 'TRACE', trace1: 'TRACE', verbose: 'TRACE', finest: 'TRACE', finer: 'TRACE',
  debug: 'DEBUG', dbg: 'DEBUG', fine: 'DEBUG',
  info: 'INFO', information: 'INFO', informational: 'INFO', notice: 'INFO', log: 'INFO', default: 'INFO',
  warn: 'WARN', warning: 'WARN',
  error: 'ERROR', err: 'ERROR', severe: 'ERROR', exception: 'ERROR',
  fatal: 'FATAL', critical: 'FATAL', crit: 'FATAL', alert: 'FATAL', emerg: 'FATAL', emergency: 'FATAL', panic: 'FATAL',
}

/** OTel severity number bands (1-4 TRACE … 21-24 FATAL). */
function severityFromNumber(n: number): Severity | null {
  if (!Number.isFinite(n) || n < 1) return null
  if (n <= 4) return 'TRACE'
  if (n <= 8) return 'DEBUG'
  if (n <= 12) return 'INFO'
  if (n <= 16) return 'WARN'
  if (n <= 20) return 'ERROR'
  return 'FATAL'
}

// ---- attribute bounds (DATADOG_IMPLT_2 O2) ----------------------------------------------------

/** Names what `boundAttributes` shortened or removed — never silently. */
export const TRUNCATED_KEY = '_truncated'
const MAX_TRUNCATED_NAMES = 64

/**
 * At most TELEMETRY_MAX_ATTRIBUTES keys and TELEMETRY_MAX_ATTRIBUTE_BYTES per value.
 * ES `flattened` already stops a mapping explosion; this bounds DOCUMENT size, which is
 * what one client with a 2 MB stack trace in an attribute would otherwise blow up.
 *
 * Deterministic and always on — it refuses nothing, so the counters-before-enforcement
 * rule does not apply. Keys past the cap are dropped in insertion order, an oversized
 * value is clipped at a UTF-8 boundary (an object/array becomes its clipped JSON), and
 * every affected key is listed in `_truncated`. An input needing no change is returned
 * as-is, without a copy.
 */
export function boundAttributes(attrs: Record<string, unknown>): Record<string, unknown> {
  const maxKeys = config.TELEMETRY_MAX_ATTRIBUTES
  const maxBytes = config.TELEMETRY_MAX_ATTRIBUTE_BYTES
  const keys = Object.keys(attrs)
  if (keys.length <= maxKeys && !keys.some((key) => oversize(attrs[key], maxBytes))) return attrs

  const out: Record<string, unknown> = {}
  const truncated: string[] = []
  let kept = 0
  for (const key of keys) {
    if (key === TRUNCATED_KEY) continue
    if (kept >= maxKeys) {
      truncated.push(key)
      continue
    }
    kept++
    const value = attrs[key]
    if (oversize(value, maxBytes)) {
      out[key] = clipUtf8(typeof value === 'string' ? value : JSON.stringify(value), maxBytes)
      truncated.push(key)
    } else {
      out[key] = value
    }
  }
  out[TRUNCATED_KEY] =
    truncated.length > MAX_TRUNCATED_NAMES
      ? [...truncated.slice(0, MAX_TRUNCATED_NAMES), `+${truncated.length - MAX_TRUNCATED_NAMES} more`]
      : truncated
  return out
}

function oversize(value: unknown, maxBytes: number): boolean {
  // one UTF-16 unit is at most 3 UTF-8 bytes, so a short string needs no byte count
  if (typeof value === 'string') return value.length * 3 > maxBytes && Buffer.byteLength(value) > maxBytes
  if (value !== null && typeof value === 'object') {
    const json = JSON.stringify(value)
    return json !== undefined && json.length * 3 > maxBytes && Buffer.byteLength(json) > maxBytes
  }
  return false
}

function clipUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  // a cut through a multi-byte character decodes to U+FFFD — drop it rather than store it
  return buf.subarray(0, maxBytes).toString('utf8').replace(/�+$/, '')
}

/** Normalized once, at ingest. The raw value survives at `attributes.rawSeverity` (§4). */
export function normalizeSeverity(raw: unknown): Severity {
  if (typeof raw === 'number') return severityFromNumber(raw) ?? 'INFO'
  if (typeof raw !== 'string' || !raw) return 'INFO'
  // proto3 JSON writes the enum NAME (`SEVERITY_NUMBER_WARN2`); the band is the word after it
  const key = raw.trim().toLowerCase().replace(/^severity_number_/, '')
  if (SEVERITY_ALIASES[key]) return SEVERITY_ALIASES[key]
  const numeric = Number(key)
  if (Number.isFinite(numeric)) return severityFromNumber(numeric) ?? 'INFO'
  // "ERROR: connection refused" — take the leading word before giving up on INFO
  const lead = /^[a-z]+/.exec(key)?.[0]
  return (lead ? SEVERITY_ALIASES[lead] : undefined) ?? 'INFO'
}

// ---- environment -----------------------------------------------------------------------

const ENV_ALIASES: Record<string, string> = {
  prod: 'production', prd: 'production', live: 'production',
  dev: 'development', devel: 'development',
  stg: 'staging', stage: 'staging',
  test: 'testing', qa: 'qa',
}

/**
 * Common aliases are folded so `prod` and `production` are one facet. Anything else
 * is kept VERBATIM — the document is free text, and collapsing an unrecognised
 * environment to `other` here would lose the value before T4's enum widening
 * (PLAN_7_IMPLT §6 T4) can promote it.
 */
export function normalizeEnvironment(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (!value) return undefined
  return ENV_ALIASES[value.toLowerCase()] ?? value
}

// ---- timestamps -------------------------------------------------------------------------

/**
 * Accepts ISO strings, epoch seconds/millis/micros/nanos (magnitude decides), and
 * numeric strings. A value further from `now` than TELEMETRY_MAX_SKEW_MS is FLAGGED,
 * not dropped: a backfilled file is legitimate, and a clock-skewed host still wants
 * its lines. A far-FUTURE stamp is additionally clamped to ingest time, because
 * leaving it would push every "last 15 minutes" view past the real data.
 */
export function coerceTimestamp(raw: unknown, now: number): { iso: string; late?: boolean; raw?: string | number } {
  const ms = toMillis(raw)
  if (ms === null) return { iso: new Date(now).toISOString() }
  const skew = ms - now
  if (skew > config.TELEMETRY_MAX_SKEW_MS) {
    return { iso: new Date(now).toISOString(), late: true, raw: raw as string | number }
  }
  if (-skew > config.TELEMETRY_MAX_SKEW_MS) {
    return { iso: new Date(ms).toISOString(), late: true }
  }
  return { iso: new Date(ms).toISOString(), late: false }
}

function toMillis(raw: unknown): number | null {
  if (typeof raw === 'string') {
    if (/^\d+$/.test(raw)) return toMillis(Number(raw))
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : null
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null
  // magnitude decides the unit: seconds ≈ 1e9, millis ≈ 1e12, micros ≈ 1e15, nanos ≈ 1e18
  if (raw < 1e11) return Math.round(raw * 1000)
  if (raw < 1e14) return Math.round(raw)
  if (raw < 1e17) return Math.round(raw / 1000)
  return Math.round(raw / 1e6)
}

/** OTLP carries nanos as a string (int64 does not survive JSON). */
const nanosToMs = (value: unknown): number | null => {
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(BigInt(value) / 1_000_000n)
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value / 1e6)
  return null
}

// ---- identity ---------------------------------------------------------------------------

/** Resource-attribute key → §4 document field. Keys not listed stay in `attributes`. */
const IDENTITY_FIELDS: Record<string, keyof TelemetryIdentity> = {
  'service.name': 'service.name',
  'service.version': 'service.version',
  'host.name': 'host.name',
  'host.hostname': 'host.name',
  'container.name': 'container.name',
  'container.image': 'container.image',
  'container.image.name': 'container.image',
  'k8s.cluster.name': 'k8s.cluster.name',
  'k8s.namespace.name': 'k8s.namespace.name',
  'k8s.pod.name': 'k8s.pod.name',
  'k8s.container.name': 'k8s.container.name',
}

/**
 * PLAN_7 T5 — Fluent Bit's `kubernetes` filter attaches its metadata as one nested
 * object, in ITS field names. This is the translation into the §4 identity block, and
 * it is the reason `/logs` has `k8s.*` facets at all.
 */
const KUBE_FIELDS: Record<string, keyof TelemetryIdentity> = {
  namespace_name: 'k8s.namespace.name',
  pod_name: 'k8s.pod.name',
  container_name: 'k8s.container.name',
  container_image: 'container.image',
  host: 'host.name',
}

/** Pod labels that name a workload, in the order a human would read them. */
const SERVICE_LABELS = ['ibrahim.io/service', 'app.kubernetes.io/name', 'app', 'k8s-app', 'app.kubernetes.io/instance']
/** Pod labels that name an environment. */
const ENV_LABELS = ['ibrahim.io/environment', 'environment', 'env', 'app.kubernetes.io/environment']
/**
 * PLAN_6 × PLAN_7 — the pod label the deploy path stamps on every workload an
 * Application owns. A stdout line has no resource attributes, so without this a
 * pod's logs could never be filtered by application; with it, `/logs`, the app's
 * own Logs tab and the trace view all narrow on the same `appId`.
 */
const APP_ID_LABELS = ['ibrahim.io/app-id', 'ibrahim.io/app_id']

export interface KubeMetadata {
  identity: TelemetryIdentity
  attributes: Record<string, unknown>
  /** derived from pod labels — used only when the collector config named nothing */
  serviceName?: string
  environment?: string
}

/**
 * Split the filter's `kubernetes` object into identity, attributes and the two
 * derived hints. Labels are kept (prefixed) rather than dropped: "which pods of this
 * release are erroring" is a label question, and losing them would make it
 * unanswerable. Annotations are not collected — unbounded free text on every record.
 */
export function fromKubernetesMetadata(raw: unknown): KubeMetadata | null {
  if (!raw || typeof raw !== 'object') return null
  const meta = raw as Record<string, unknown>
  const identity: TelemetryIdentity = {}
  const attributes: Record<string, unknown> = {}

  for (const [key, field] of Object.entries(KUBE_FIELDS)) {
    const value = meta[key]
    if (typeof value === 'string' && value) (identity as Record<string, unknown>)[field] = value
  }
  // the container is the same thing under both names; `container.name` is what the
  // shipped Docker facets already use, so a k8s user and a Docker user filter alike
  if (identity['k8s.container.name']) identity['container.name'] ??= identity['k8s.container.name']

  const containerId = meta.docker_id ?? meta.container_hash
  if (typeof containerId === 'string' && containerId) attributes['container.id'] = containerId.split('://').pop()
  if (typeof meta.pod_id === 'string') attributes['k8s.pod.uid'] = meta.pod_id

  const labels = meta.labels && typeof meta.labels === 'object' ? (meta.labels as Record<string, unknown>) : {}
  for (const [key, value] of Object.entries(labels)) {
    if (typeof value === 'string') attributes[`k8s.pod.label.${key}`] = value
  }

  const labelValue = (keys: string[]): string | undefined => {
    for (const key of keys) {
      const value = labels[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return undefined
  }

  const appId = labelValue(APP_ID_LABELS)
  // correlation, not authorization — an unparseable label narrows nothing, exactly
  // as an unparseable `ibrahim.app_id` attribute does in splitIdentity below
  if (appId && UUID_RE.test(appId)) identity.appId = appId

  return {
    identity,
    attributes,
    // a workload with no naming label is still a service — its container name is the
    // best answer available, and leaving it unnamed would hide it from T4 discovery
    serviceName: labelValue(SERVICE_LABELS) ?? identity['k8s.container.name'],
    environment: labelValue(ENV_LABELS),
  }
}

/** `/var/lib/docker/containers/<id>/<id>-json.log` — the id is in the path, not the line. */
export function containerIdFromPath(path: unknown): string | undefined {
  if (typeof path !== 'string') return undefined
  const match = /\/containers\/([0-9a-f]{12,64})\//.exec(path)
  return match?.[1]
}

const ENV_KEYS = ['deployment.environment', 'deployment.environment.name', 'environment', 'env']
const APP_ID_KEYS = ['ibrahim.app_id', 'ibrahim.appId', 'app.id']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Split a flat attribute bag into the §4 identity block and the leftovers. The
 * leftovers are returned rather than dropped — that is the whole contract.
 */
export function splitIdentity(attrs: Record<string, unknown>): {
  identity: TelemetryIdentity
  rest: Record<string, unknown>
} {
  const identity: TelemetryIdentity = {}
  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === '') continue
    const field = IDENTITY_FIELDS[key]
    if (field && typeof value === 'string') {
      // first writer wins: `host.name` should not be clobbered by `host.hostname`
      if (identity[field] === undefined) (identity as Record<string, unknown>)[field] = value
      continue
    }
    if (ENV_KEYS.includes(key)) {
      identity.environment ??= normalizeEnvironment(value)
      if (typeof value === 'string' && identity.environment !== value) rest.rawEnvironment = value
      continue
    }
    if (APP_ID_KEYS.includes(key)) {
      // correlation, not authorization — an unparseable value narrows nothing
      if (typeof value === 'string' && UUID_RE.test(value)) identity.appId ??= value
      continue
    }
    rest[key] = value
  }
  return { identity, rest }
}

// ---- plain log batch ---------------------------------------------------------------------

/**
 * `POST /telemetry/logs` — the Fluent Bit / bring-your-own-shipper path. The
 * `ibr_*` keys are stamped by the rendered collector config (T1) and bind a line
 * back to its configured source; everything else is parsed out of the message.
 */
export function normalizeRawLog(record: RawLogRecord, ctx: IngestContext): LogDocument {
  const {
    body, message, log, severity, level, source, sourcePath, trace_id, span_id,
    ibr_source_id, ibr_service_name, ibr_environment, ibr_app_id, ibr_format,
    '@timestamp': atTs, timestamp, time, date,
    ...extra
  } = record

  const rawBody = body ?? message ?? log ?? ''
  // a journald record carries its journal fields at the top level (Fluent Bit's `systemd`
  // input, and the A2 pipeline's journald receiver once unwrapped): the line is MESSAGE,
  // not `log`. Without this the document's body was empty and PRIORITY never became a severity.
  const journal = body === undefined && message === undefined && log === undefined && typeof extra.MESSAGE === 'string'
  const parsed = journal
    ? parseLine(JSON.stringify(extra), 'journald')
    : parseLine(rawBody, (ibr_format as LogFormat | undefined) ?? 'auto')
  // T5: the kubernetes filter's metadata is lifted out BEFORE the generic split, so
  // its own field names never leak into `attributes` as unmapped noise
  const { kubernetes, ...withoutKube } = extra as Record<string, unknown>
  const kube = fromKubernetesMetadata(kubernetes)
  const { identity, rest } = splitIdentity({ ...withoutKube, ...parsed.fields })
  if (kube) {
    Object.assign(identity, { ...kube.identity, ...identity })
    Object.assign(rest, kube.attributes)
  }
  const resolvedPath = sourcePath ?? (typeof rest.sourcePath === 'string' ? rest.sourcePath : undefined)
  const containerId = rest['container.id'] ?? containerIdFromPath(resolvedPath)
  if (containerId) rest['container.id'] = containerId

  const rawSeverity = severity ?? level ?? parsed.severity
  const ts = coerceTimestamp(atTs ?? timestamp ?? time ?? date ?? parsed.timestamp, ctx.receivedAt)

  return finishLog(
    {
      timestamp: ts,
      identity,
      attributes: rest,
      severity: normalizeSeverity(rawSeverity),
      rawSeverity,
      body: parsed.body || rawBody,
      source: (source as LogSourceKind | undefined) ?? 'file',
      sourceId: ibr_source_id,
      sourcePath: resolvedPath,
      // the collector config wins where it said something; on a kubernetes source it
      // deliberately says nothing about the service, because the pod's labels know
      serviceName: (ibr_service_name as string | undefined) ?? kube?.serviceName,
      // a pod label is MORE specific than the environment chosen at install time,
      // so it wins here — the reverse would label every pod on the node identically
      environment: kube?.environment ?? (ibr_environment as string | undefined),
      appId: ibr_app_id,
      traceId: normalizeId(trace_id, 32),
      spanId: normalizeId(span_id, 16),
    },
    ctx,
  )
}

// ---- OTLP -----------------------------------------------------------------------------------

/** OTLP `AnyValue` → a plain JS value. */
function anyValue(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v
  const o = v as Record<string, unknown>
  if ('stringValue' in o) return o.stringValue
  if ('boolValue' in o) return o.boolValue
  if ('intValue' in o) return typeof o.intValue === 'string' ? Number(o.intValue) : o.intValue
  if ('doubleValue' in o) return o.doubleValue
  if ('bytesValue' in o) return o.bytesValue
  if ('arrayValue' in o) return ((o.arrayValue as { values?: unknown[] })?.values ?? []).map(anyValue)
  if ('kvlistValue' in o) return attributeBag((o.kvlistValue as { values?: unknown[] })?.values)
  return v
}

/** OTLP `KeyValue[]` → a flat record. */
function attributeBag(list: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!Array.isArray(list)) return out
  for (const entry of list) {
    const kv = entry as { key?: unknown; value?: unknown }
    if (typeof kv?.key !== 'string') continue
    out[kv.key] = anyValue(kv.value)
  }
  return out
}

/**
 * OTLP/JSON is specified to carry ids as hex, but proto-JSON emitters send base64.
 * Both are accepted and stored as lowercase hex so a log and a span always join.
 */
export function normalizeId(value: unknown, hexLength: number): string | null {
  if (typeof value !== 'string' || !value) return null
  const hex = /^[0-9a-fA-F]+$/.test(value) && value.length === hexLength ? value.toLowerCase() : null
  if (hex) return /^0+$/.test(hex) ? null : hex
  try {
    const decoded = Buffer.from(value, 'base64').toString('hex')
    if (decoded.length !== hexLength || /^0+$/.test(decoded)) return null
    return decoded
  } catch {
    return null
  }
}

export function normalizeOtlpLogs(payload: unknown, ctx: IngestContext): LogDocument[] {
  const docs: LogDocument[] = []
  const resourceLogs = (payload as { resourceLogs?: unknown[] })?.resourceLogs
  if (!Array.isArray(resourceLogs)) return docs
  for (const rl of resourceLogs) {
    const entry = rl as { resource?: { attributes?: unknown }; scopeLogs?: unknown[] }
    const resource = attributeBag(entry.resource?.attributes)
    for (const sl of entry.scopeLogs ?? []) {
      const scope = sl as { scope?: { name?: string }; logRecords?: unknown[] }
      for (const lr of scope.logRecords ?? []) {
        const record = lr as Record<string, unknown>
        const attrs = attributeBag(record.attributes)
        // DATADOG_IMPLT_2 A2 — a line the agent's pipeline tailed for a configured source. It
        // is turned back into the record Fluent Bit would have POSTed and normalized by the
        // same function, so a host on the pipeline and a host on Fluent Bit index the same
        // document. The `ibr_*` keys are trusted exactly as far as they are on that route:
        // correlation only, never tenancy. A record that route would refuse (a malformed
        // `ibr_app_id`) is not dropped here — it falls through and is kept as a plain OTLP log.
        if (typeof attrs.ibr_source_id === 'string') {
          const fromSource = rawLogRecordSchema.safeParse(rawRecordFromPipeline(resource, attrs, record))
          if (fromSource.success) {
            docs.push(normalizeRawLog(fromSource.data as RawLogRecord, ctx))
            continue
          }
        }
        const { identity, rest } = splitIdentity({ ...resource, ...attrs })
        const bodyValue = anyValue(record.body)
        const bodyText = typeof bodyValue === 'string' ? bodyValue : JSON.stringify(bodyValue ?? '')
        // an OTel SDK that ships a JSON string body still deserves its fields extracted
        const parsed = parseLine(bodyText, 'auto')
        Object.assign(rest, parsed.fields)
        const millis = nanosToMs(record.timeUnixNano) ?? nanosToMs(record.observedTimeUnixNano)
        const rawSeverity = (record.severityText as string | undefined) ?? (record.severityNumber as number | undefined)
        if (scope.scope?.name) rest['scope.name'] = scope.scope.name

        docs.push(
          finishLog(
            {
              timestamp: coerceTimestamp(millis, ctx.receivedAt),
              identity,
              attributes: rest,
              severity: normalizeSeverity(rawSeverity ?? parsed.severity),
              rawSeverity,
              body: parsed.body || bodyText,
              source: 'otlp',
              traceId: normalizeId(record.traceId, 32),
              spanId: normalizeId(record.spanId, 16),
            },
            ctx,
          ),
        )
      }
    }
  }
  return docs
}

/**
 * The collector's names for what Fluent Bit's `kubernetes` filter calls these. Folded back
 * into a `kubernetes` object so `fromKubernetesMetadata` — service from pod labels, environment
 * label, app id label, `container.name` — runs unchanged on both shapes.
 */
const KUBE_FROM_PIPELINE: Record<string, string> = {
  'k8s.namespace.name': 'namespace_name',
  'k8s.pod.name': 'pod_name',
  'k8s.container.name': 'container_name',
  'k8s.pod.uid': 'pod_id',
  'container.id': 'docker_id',
  'container.image.name': 'container_image',
  'k8s.node.name': 'host',
}
/** `render/pipeline.ts` extracts every pod label under this prefix */
const POD_LABEL_PREFIX = 'k8s.pod.label.'

/**
 * An A2 pipeline log record (resource + attributes + body) → the raw record Fluent Bit's
 * rendered config produces for the same line. Exported for the parity test.
 */
export function rawRecordFromPipeline(
  resource: Record<string, unknown>,
  attrs: Record<string, unknown>,
  record: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const kube: Record<string, unknown> = {}
  const labels: Record<string, unknown> = {}
  const isKube = attrs.ibr_source_kind === 'kubernetes'

  // resource first, record attributes over it — the static resource block and the source
  // binding both land at the record's top level, as `record_modifier` put them
  for (const [key, value] of Object.entries({ ...resource, ...attrs })) {
    if (isKube && key in KUBE_FROM_PIPELINE) {
      kube[KUBE_FROM_PIPELINE[key]!] = value
      continue
    }
    if (isKube && key.startsWith(POD_LABEL_PREFIX)) {
      labels[key.slice(POD_LABEL_PREFIX.length)] = value
      continue
    }
    switch (key) {
      case 'ibr_source_kind':
        out.source = value
        break
      case 'log.file.path':
        out.sourcePath = value
        break
      // Fluent Bit's `cri`/`docker` multiline parsers name these `stream` and `_p`
      case 'log.iostream':
        out.stream = value
        break
      case 'logtag':
        out._p = value
        break
      // path-derived bookkeeping Fluent Bit never had
      case 'log.file.name':
      case 'k8s.container.restart_count':
        break
      default:
        out[key] = value
    }
  }
  if (Object.keys(kube).length || Object.keys(labels).length) {
    out.kubernetes = { ...kube, ...(Object.keys(labels).length ? { labels } : {}) }
  }

  const body = anyValue(record.body)
  if (typeof body === 'string') {
    out.log = body
  } else if (body && typeof body === 'object' && !Array.isArray(body)) {
    // journald / Windows event: the receiver's body is the record's field map. `__CURSOR` and
    // the other double-underscore journal addresses are not fields Fluent Bit ever emitted.
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (!key.startsWith('__') && !(key in out)) out[key] = value
    }
  }

  const millis = nanosToMs(record.timeUnixNano) || nanosToMs(record.observedTimeUnixNano)
  // Fluent Bit's `Json_date_key @timestamp`: the time the collector assigned the record
  if (millis) out['@timestamp'] = millis
  return out
}

const SPAN_KINDS = ['unspecified', 'internal', 'server', 'client', 'producer', 'consumer'] as const

function spanKind(value: unknown): string {
  if (typeof value === 'number') return SPAN_KINDS[value] ?? 'unspecified'
  if (typeof value === 'string') return value.replace(/^SPAN_KIND_/, '').toLowerCase() || 'unspecified'
  return 'unspecified'
}

function spanStatus(value: unknown): { status: TraceDocument['status']; message?: string } {
  const s = (value ?? {}) as { code?: unknown; message?: unknown }
  const code = typeof s.code === 'number' ? s.code : typeof s.code === 'string' ? s.code : 0
  const status: TraceDocument['status'] =
    code === 2 || code === 'STATUS_CODE_ERROR' ? 'error' : code === 1 || code === 'STATUS_CODE_OK' ? 'ok' : 'unset'
  return { status, message: typeof s.message === 'string' && s.message ? s.message : undefined }
}

export function normalizeOtlpTraces(payload: unknown, ctx: IngestContext): TraceDocument[] {
  const docs: TraceDocument[] = []
  const resourceSpans = (payload as { resourceSpans?: unknown[] })?.resourceSpans
  if (!Array.isArray(resourceSpans)) return docs
  for (const rs of resourceSpans) {
    const entry = rs as { resource?: { attributes?: unknown }; scopeSpans?: unknown[] }
    const resource = attributeBag(entry.resource?.attributes)
    for (const ss of entry.scopeSpans ?? []) {
      const scope = ss as { scope?: { name?: string }; spans?: unknown[] }
      for (const sp of scope.spans ?? []) {
        const span = sp as Record<string, unknown>
        const traceId = normalizeId(span.traceId, 32)
        const spanId = normalizeId(span.spanId, 16)
        // a span without both ids cannot be assembled into a trace — nothing downstream
        // could ever find it, so this is the one place a record is genuinely dropped
        if (!traceId || !spanId) continue
        const { identity, rest } = splitIdentity({ ...resource, ...attributeBag(span.attributes) })
        if (scope.scope?.name) rest['scope.name'] = scope.scope.name
        const startMs = nanosToMs(span.startTimeUnixNano) ?? ctx.receivedAt
        const endMs = nanosToMs(span.endTimeUnixNano) ?? startMs
        const ts = coerceTimestamp(startMs, ctx.receivedAt)
        const { status, message } = spanStatus(span.status)
        const events = Array.isArray(span.events)
          ? (span.events as Array<Record<string, unknown>>).map((e) => ({
              name: e.name,
              timeUnixNano: e.timeUnixNano,
              attributes: attributeBag(e.attributes),
            }))
          : undefined

        docs.push({
          '@timestamp': ts.iso,
          workspaceId: ctx.workspaceId,
          nodeId: ctx.nodeId,
          ...identity,
          trace_id: traceId,
          span_id: spanId,
          parent_span_id: normalizeId(span.parentSpanId, 16),
          name: typeof span.name === 'string' ? span.name : '',
          kind: spanKind(span.kind),
          startTime: new Date(startMs).toISOString(),
          endTime: new Date(endMs).toISOString(),
          durationMs: Math.max(0, endMs - startMs),
          status,
          ...(message ? { statusMessage: message } : {}),
          ...(events?.length ? { events } : {}),
          ...(ts.late ? { late: true } : {}),
          attributes: boundAttributes(ts.raw !== undefined ? { ...rest, rawTimestamp: ts.raw } : rest),
        })
      }
    }
  }
  return docs
}

/**
 * OTel metric points are mapped ONTO the shipped `ibrahim-metrics` shape (D2) so every
 * chart, range helper and observe panel keeps working. `serviceId` is the enrolled node
 * for agent-shipped metrics and the reporting service name for direct-OTLP applications
 * — T4's discovery rollup is what turns the latter into a first-class service id.
 */
export function normalizeOtlpMetrics(payload: unknown, ctx: IngestContext): MetricDocument[] {
  const docs: MetricDocument[] = []
  const resourceMetrics = (payload as { resourceMetrics?: unknown[] })?.resourceMetrics
  if (!Array.isArray(resourceMetrics)) return docs

  for (const rm of resourceMetrics) {
    const entry = rm as { resource?: { attributes?: unknown }; scopeMetrics?: unknown[] }
    const resource = attributeBag(entry.resource?.attributes)
    const { identity, rest } = splitIdentity(resource)
    const serviceId = ctx.nodeId ?? identity['service.name'] ?? 'otlp'
    const baseLabels: Record<string, unknown> = {
      ...rest,
      kind: 'otlp',
      ...(identity['service.name'] ? { service: identity['service.name'] } : {}),
      ...(identity.environment ? { environment: identity.environment } : {}),
      ...(identity['host.name'] ? { host: identity['host.name'] } : {}),
    }

    for (const sm of entry.scopeMetrics ?? []) {
      for (const metric of ((sm as { metrics?: unknown[] }).metrics ?? []) as Array<Record<string, unknown>>) {
        const name = typeof metric.name === 'string' ? metric.name : null
        if (!name) continue
        const gauge = (metric.gauge ?? metric.sum) as { dataPoints?: unknown[] } | undefined
        for (const dp of gauge?.dataPoints ?? []) {
          const point = dp as Record<string, unknown>
          const value = pointValue(point)
          if (value === null) continue
          docs.push(metricDoc(ctx, serviceId, name, value, baseLabels, point))
        }
        // a histogram has no single value: count and sum are what the shipped
        // MetricPoint consumers can actually chart, so both are emitted by name
        const buckets = (metric.histogram ?? metric.exponentialHistogram ?? metric.summary) as
          | { dataPoints?: unknown[] }
          | undefined
        for (const dp of buckets?.dataPoints ?? []) {
          const point = dp as Record<string, unknown>
          const count = Number(point.count)
          const sum = Number(point.sum)
          if (Number.isFinite(count)) docs.push(metricDoc(ctx, serviceId, `${name}.count`, count, baseLabels, point))
          if (Number.isFinite(sum)) docs.push(metricDoc(ctx, serviceId, `${name}.sum`, sum, baseLabels, point))
        }
      }
    }
  }
  return docs
}

function pointValue(point: Record<string, unknown>): number | null {
  if (typeof point.asDouble === 'number') return point.asDouble
  if (typeof point.asInt === 'string') return Number(point.asInt)
  if (typeof point.asInt === 'number') return point.asInt
  return null
}

function metricDoc(
  ctx: IngestContext,
  serviceId: string,
  metric: string,
  value: number,
  baseLabels: Record<string, unknown>,
  point: Record<string, unknown>,
): MetricDocument {
  const ts = coerceTimestamp(nanosToMs(point.timeUnixNano), ctx.receivedAt)
  return {
    '@timestamp': ts.iso,
    workspaceId: ctx.workspaceId,
    serviceId,
    metric,
    value,
    labels: boundAttributes({ ...baseLabels, ...attributeBag(point.attributes) }),
  }
}

// ---- shared log finisher ---------------------------------------------------------------------

interface LogParts {
  timestamp: { iso: string; late?: boolean; raw?: string | number }
  identity: TelemetryIdentity
  attributes: Record<string, unknown>
  severity: Severity
  rawSeverity?: unknown
  body: string
  source: LogSourceKind
  sourceId?: string
  sourcePath?: string
  serviceName?: string
  environment?: string
  appId?: string
  traceId?: string | null
  spanId?: string | null
}

/**
 * The single place tenant fields are written. Collector-config values (`ibr_*`) win
 * over anything parsed out of the line: the operator who configured the source is a
 * better authority on its service name than a log format guess.
 */
function finishLog(parts: LogParts, ctx: IngestContext): LogDocument {
  const attributes = { ...parts.attributes }
  if (parts.rawSeverity !== undefined && parts.rawSeverity !== null) attributes.rawSeverity = parts.rawSeverity
  if (parts.timestamp.raw !== undefined) attributes.rawTimestamp = parts.timestamp.raw
  delete attributes.sourcePath

  const environment = normalizeEnvironment(parts.environment) ?? parts.identity.environment
  const trace = parts.traceId ?? normalizeId(attributes.trace_id ?? attributes.traceId, 32)
  const span = parts.spanId ?? normalizeId(attributes.span_id ?? attributes.spanId, 16)

  return {
    '@timestamp': parts.timestamp.iso,
    workspaceId: ctx.workspaceId,
    nodeId: ctx.nodeId,
    ...parts.identity,
    ...(parts.serviceName ? { 'service.name': parts.serviceName } : {}),
    ...(environment ? { environment } : {}),
    ...(parts.appId ? { appId: parts.appId } : {}),
    ...(trace ? { trace_id: trace } : {}),
    ...(span ? { span_id: span } : {}),
    severity: parts.severity,
    body: parts.body,
    source: parts.source,
    ...(parts.sourceId ? { sourceId: parts.sourceId } : {}),
    ...(parts.sourcePath ? { sourcePath: parts.sourcePath } : {}),
    ...(parts.timestamp.late ? { late: true } : {}),
    attributes: boundAttributes(attributes),
  }
}
