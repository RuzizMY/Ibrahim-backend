/**
 * Generates `golden.json`: inputs plus what the TypeScript ingest path makes of them.
 * The Go tests (`internal/telemetry/golden_test.go`, `internal/otlp`, `internal/jsv`)
 * replay the inputs and must reproduce every output byte for byte.
 *
 * Re-run after changing anything under `src/modules/telemetry/` that ingest uses, then
 * `go test ./...` — a diff is a behaviour the Go port no longer shares:
 *
 *   cd ibrahim-service
 *   TZ=UTC NODE_ENV=test npx tsx --tsconfig tsconfig.runtime.json ibrahim-ingest-go/testdata/gen-golden.ts
 *
 * TZ=UTC is part of the contract: a timestamp with no offset is local time, and the Go
 * tests pin the same zone.
 */
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  boundAttributes,
  normalizeOtlpLogs,
  normalizeOtlpMetrics,
  normalizeOtlpTraces,
  normalizeRawLog,
  normalizeSeverity,
  type IngestContext,
} from '../../src/modules/telemetry/normalize.js'
import { rawLogRecordSchema, type RawLogRecord } from '../../src/modules/telemetry/schemas.js'
import { applyDropLabels, compileDropRules, globToRegExp, seriesId } from '../../src/modules/telemetry/guards.js'
import { sampleDirectTraces, stampAgentSampleRate, traceHash } from '../../src/modules/telemetry/sampling.js'
import { decodeOtlp, encodeOtlpRequest, encodeOtlpResponse } from '../../src/modules/telemetry/otlp-proto.js'

if (process.env.TZ !== 'UTC') throw new Error('run with TZ=UTC')

const NOW = Date.parse('2026-08-18T04:11:02.481Z')
const WS = '0191a3c2-7b1e-7c3a-9f00-000000000001'
const NODE = '0191a3c2-7b1e-7c3a-9f00-0000000000aa'
const agent: IngestContext = { workspaceId: WS, nodeId: NODE, receivedAt: NOW }
const direct: IngestContext = { workspaceId: WS, nodeId: null, receivedAt: NOW }

// ---- deterministic randomness ---------------------------------------------------------------

let seed = 0x1b2a3c4d
function rnd(): number {
  seed |= 0
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
/** GOLDEN_RANDOM / GOLDEN_OUT: a bigger throwaway corpus for a soak run (see README) */
const RANDOM_RAW = Number(process.env.GOLDEN_RANDOM ?? 250)
const RANDOM_OTLP = Math.max(40, Math.floor(RANDOM_RAW / 6))
const int = (n: number) => Math.floor(rnd() * n)
const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!
const maybe = (p: number) => rnd() < p

// ---- the routes' own body handling (not exported from ingest-routes.ts) ---------------------

function ndjsonRecords(raw: string): unknown[] {
  const out: unknown[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      out.push(JSON.parse(trimmed))
    } catch {
      /* skipped */
    }
  }
  return out
}
function asRecords(body: unknown): unknown[] {
  if (Array.isArray(body)) return body
  if (body && typeof body === 'object') {
    const records = (body as { records?: unknown }).records
    if (Array.isArray(records)) return records
    return [body]
  }
  if (typeof body === 'string') return ndjsonRecords(body)
  return []
}
function rawDocs(body: unknown, ctx: IngestContext) {
  const records = asRecords(body)
  const docs = []
  for (const record of records) {
    const parsed = rawLogRecordSchema.safeParse(record)
    if (!parsed.success) continue
    docs.push(normalizeRawLog(parsed.data as RawLogRecord, ctx))
  }
  return { docs, received: records.length }
}
function countSpans(body: any): number {
  let total = 0
  if (!Array.isArray(body?.resourceSpans)) return 0
  for (const r of body.resourceSpans) {
    if (!Array.isArray(r?.scopeSpans)) continue
    for (const s of r.scopeSpans) if (Array.isArray(s?.spans)) total += s.spans.length
  }
  return total
}

// ---- value pools ----------------------------------------------------------------------------

const HEX32 = '5b8efff798038103d269b633813fc60c'
const HEX16 = 'eee19b7ec3c1b174'
const B64_16 = Buffer.from(HEX32, 'hex').toString('base64')
const B64_8 = Buffer.from(HEX16, 'hex').toString('base64')
const UUID = '7d9f1c1e-3a52-4b7e-9d1a-2f3c4b5a6d7e'
const sec = Math.floor(NOW / 1000)
const nanos = (ms: number) => `${BigInt(ms) * 1_000_000n}`

const TIMESTAMPS: unknown[] = [
  '2026-08-18T04:11:02.481Z', '2026-08-18T04:10:00Z', '2026-08-18T04:11:02', '2026-08-18 04:11:02', '2026-08-18 04:11:02.123',
  '2026-08-18 04:11:02,481', '2026-08-18T12:11:02+08:00', '2026-08-18T04:11:02+0000', '2026-08-18 04:11:02 +0800',
  '2026-08-18T04:11:02.123456789Z', '2026-08-18', '2026-08', '2025-01-01T00:00:00Z', '2031-01-01T00:00:00Z', '1999-12-31T23:59:59.999Z',
  'Tue, 18 Aug 2026 04:11:02 GMT', '18 Aug 2026 04:11:02', 'Aug 18 2026 04:11:02', 'Tue Aug 18 04:11:02 2026', '2026/08/18 04:11:02',
  '2026-08-18 04:11:02.481 +0000 UTC', 'not a date', '', '18/Aug/2026:04:11:02 +0000', String(sec), String(NOW), String(NOW * 1000),
  nanos(NOW), sec, sec + 0.5, NOW, NOW - 3_600_000, NOW * 1000, NOW * 1e6, NOW + 90_000_000, NOW - 90_000_000, 0, -5, 1e30, 12345,
]
const SEVERITIES: unknown[] = [
  'info', 'INFO', 'Warn', 'warning', ' error ', 'ERR', 'fatal', 'critical', 'debug', 'trace', 'notice', 'SEVERITY_NUMBER_WARN2',
  'SEVERITY_NUMBER_ERROR', '17', '9', '0', '25', 'ERROR: boom', 'weird', '', 'emerg', 'panic', 'log', '3.5', 'severity_number_',
]
const BODIES: string[] = [
  'hello world', '', 'plain line with ERROR inside', '[warn] disk almost full', 'level=info msg="started"',
  '2026-08-18T04:11:02.481Z INFO started in 12ms', '[2026-08-18 04:11:02,481] DEBUG cache miss', '2026-08-18 04:11:02 WARNING slow query',
  '{"log":"2026-08-18T04:11:02Z error in handler\\n","stream":"stderr","time":"2026-08-18T04:11:02.5Z"}',
  '{"log":"all good\\n","stream":"stdout","time":"2026-08-18T04:11:01Z","attrs":{"tag":"x"}}',
  '{"log":"no stream"}',
  '{"MESSAGE":"unit started","PRIORITY":"6","_SYSTEMD_UNIT":"nginx.service","__REALTIME_TIMESTAMP":"1787026262481000"}',
  '{"MESSAGE":"oom","PRIORITY":2,"_PID":"1"}',
  '{"message":"user login","level":"warn","user":{"id":7,"tags":["a","b"]},"ts":1787026262,"trace_id":"' + HEX32 + '"}',
  '{"msg":"short","severity":"ERROR","@timestamp":"2026-08-18T04:11:00Z","service.name":"api","env":"prod","host.hostname":"h1","host.name":"h2"}',
  '{"event":"e","time":"2026-08-18 04:11:02","deployment.environment":"Staging-EU","ibrahim.app_id":"' + UUID + '","spanId":"' + B64_8 + '"}',
  '{"a":1}', '{"text":"t","lvl":"dbg","date":1787026262481}', '{broken json', '{"arr":[1,2,{"x":null}],"n":1.5e-7,"big":1e21,"neg":-0.0,"u":"\\u2028\\u00e9\\ud83d\\ude00"}',
  '<34>1 2026-08-18T04:11:02.481Z host1 app 1234 ID47 - the message', '<165>1 - - - - - [exampleSDID@32473 iut="3"] BOM message',
  '<13>1 2026-08-18T04:11:02Z h a - - - multi\nline', '<999>1 x', '<nope',
  '10.0.0.1 - bob [18/Aug/2026:04:11:02 +0000] "GET /x?y=1 HTTP/1.1" 200 512 "https://ref/" "curl/8.0"',
  '10.0.0.2 - - [18/Aug/2026:04:11:02 +0800] "POST /api HTTP/2.0" 503 - "-" "-"', '::1 - - [bad date] "GET / HTTP/1.1" 404 0',
  '2026-08-18T04:11:02.481Z stdout F the message', '2026-08-18T04:11:02.481Z stderr P partial line', '2026-08-18T04:11:02.481Z stderr F [info] fine',
  'ünïcödé ✓ 日本語 😀 line', 'tab\there "quoted" \\ back', '  leading and trailing  ', 'x'.repeat(300),
]
const ATTR_KEYS = [
  'service.name', 'service.version', 'host.name', 'host.hostname', 'container.name', 'container.image', 'container.image.name',
  'k8s.cluster.name', 'k8s.namespace.name', 'k8s.pod.name', 'k8s.container.name', 'deployment.environment', 'deployment.environment.name',
  'environment', 'env', 'ibrahim.app_id', 'ibrahim.appId', 'app.id', 'container.id', 'sourcePath', 'trace_id', 'traceId', 'span_id', 'spanId',
  'custom', 'http.method', 'count', 'flag', 'nested', 'list', 'rawSeverity', 'rawTimestamp', '_truncated', 'stream', '10', '2', '0', '01',
  'é', 'ibrahim.sampling.percent', 'ibrahim.sampling.slow_ms', 'scope.name', 'kind', 'service', 'host', 'user_id',
]
const ATTR_VALUES: unknown[] = [
  'api', 'prod', 'production', 'PRD', 'dev', 'stage', 'Custom Env', ' qa ', '', 'h1', UUID, 'not-a-uuid', HEX32, HEX16, B64_16, B64_8,
  '00000000000000000000000000000000', 'zz', 1, 0, -1, 1.5, 100, 50, true, false, null, { a: 1, b: [1, 2] }, [1, 'two', null], [],
  {}, 'docker://abcdef0123456789', '/var/lib/docker/containers/0123456789abcdef0123/0123456789abcdef0123-json.log', 'x'.repeat(40),
]
const bag = (n: number): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (let i = 0; i < n; i++) out[pick(ATTR_KEYS)] = pick(ATTR_VALUES)
  return out
}

// ---- raw log cases --------------------------------------------------------------------------

interface Case {
  name: string
  kind: 'raw' | 'logs' | 'traces' | 'metrics'
  ctx: IngestContext
  body: unknown
}
const cases: Case[] = []
const add = (kind: Case['kind'], name: string, body: unknown, ctx: IngestContext = agent) => cases.push({ kind, name, ctx, body })

const kube = {
  pod_name: 'api-7d9f-abcde', namespace_name: 'prod', container_name: 'api', container_image: 'registry/api:1.2.3',
  host: 'node-1', docker_id: 'containerd://0123456789abcdef', pod_id: 'pod-uid-1', container_hash: 'sha256:x',
  labels: { 'app.kubernetes.io/name': ' checkout ', app: 'ignored', env: 'stg', 'ibrahim.io/app-id': UUID, tier: 'web', n: 3 },
  annotations: { big: 'ignored' },
}

add('raw', 'single object', { log: 'hello' })
add('raw', 'records wrapper', { records: [{ message: 'a' }, { body: 'b', severity: 'warn' }, 5, null, 'str', [1]] })
add('raw', 'scalar bodies', 5)
add('raw', 'ndjson', '{"log":"one"}\n\n  {"message":"two","level":"error"}  \n{broken\n"just a string"\n[1,2]\n{"body":"three"}', direct)
add('raw', 'every body shape', BODIES.map((b) => ({ log: b })))
add('raw', 'every body as message, direct', BODIES.map((b, i) => ({ message: b, n: i })), direct)
add('raw', 'named formats', BODIES.flatMap((b) => ['json', 'docker', 'cri', 'journald', 'syslog', 'nginx', 'plain', 'auto'].map((f) => ({ log: b, ibr_format: f }))))
add('raw', 'timestamps', TIMESTAMPS.flatMap((t) => [{ log: 'x', '@timestamp': t }, { log: '2026-08-18T04:00:00Z in line', time: t }]))
add('raw', 'timestamp precedence', [
  { log: 'x', '@timestamp': '2026-08-18T04:00:00Z', timestamp: 1, time: 2, date: 3 },
  { log: 'x', timestamp: '2026-08-18T04:00:01Z', time: 2, date: 3 },
  { log: 'x', time: '2026-08-18T04:00:02Z', date: 3 },
  { log: 'x', date: sec },
])
add('raw', 'severities', SEVERITIES.flatMap((s) => [{ log: 'x', severity: s }, { log: 'has ERROR word', level: s }]))
add('raw', 'invalid records', [
  { log: null }, { log: 5 }, { body: {} }, { severity: 5, log: 'x' }, { source: 'nope', log: 'x' }, { ibr_format: 'xml', log: 'x' },
  { ibr_app_id: 'not-a-uuid', log: 'x' }, { ibr_source_id: 'x'.repeat(81), log: 'x' }, { trace_id: 'x'.repeat(65), log: 'x' },
  { span_id: 'x'.repeat(33), log: 'x' }, { '@timestamp': true, log: 'x' }, { time: null, log: 'x' }, { date: {}, log: 'x' },
  { sourcePath: 5, log: 'x' }, { ibr_service_name: 'é'.repeat(200), log: 'kept: 200 chars' }, { ibr_service_name: '😀'.repeat(101), log: 'dropped: 202 units' },
  { ibr_environment: 'e'.repeat(80), log: 'kept' }, {},
])
add('raw', 'collector binding', [
  { log: 'a', ibr_source_id: 'nginx-access', ibr_service_name: 'edge', ibr_environment: 'prod', ibr_app_id: UUID, ibr_format: 'plain', source: 'file', sourcePath: '/var/log/nginx/access.log' },
  { log: '{"message":"m","service.name":"from-line","environment":"dev"}', ibr_service_name: 'from-config', ibr_environment: 'Live' },
  { log: 'x', source: 'docker', sourcePath: '/var/lib/docker/containers/0123456789abcdef0123456789abcdef/0123-json.log' },
  { log: 'x', 'container.id': 'explicit', sourcePath: '/var/lib/docker/containers/0123456789abcdef/x.log' },
  { log: 'x', 'container.id': 0, attrs: 1 },
  { log: '{"sourcePath":"/from/line.log","message":"m"}' },
  { log: 'x', trace_id: HEX32, span_id: HEX16 }, { log: 'x', trace_id: HEX32.toUpperCase(), span_id: B64_8 }, { log: 'x', trace_id: B64_16, span_id: '0000000000000000' },
  { log: 'x', trace_id: 'short', span_id: '' }, { log: '{"msg":"m","traceId":"' + B64_16 + '","span_id":"' + HEX16 + '"}' },
])
add('raw', 'kubernetes', [
  { log: '2026-08-18T04:11:02.481Z stdout F hello', kubernetes: kube, source: 'kubernetes', stream: 'stdout' },
  { log: 'x', kubernetes: { ...kube, labels: {} }, ibr_service_name: 'cfg', ibr_environment: 'prod' },
  { log: 'x', kubernetes: { container_name: 'only-container' } },
  { log: '{"message":"m","service.name":"line-svc","host.name":"line-host","container.name":"line-ctr"}', kubernetes: kube },
  { log: 'x', kubernetes: 'nope' }, { log: 'x', kubernetes: null }, { log: 'x', kubernetes: [] },
  { log: 'x', kubernetes: { labels: { 'ibrahim.io/app_id': 'bad', 'k8s-app': 'dns', environment: '  ' }, docker_id: 5, pod_id: 7 } },
])
add('raw', 'journald top-level', [
  { MESSAGE: 'unit started', PRIORITY: '6', _SYSTEMD_UNIT: 'nginx.service', __REALTIME_TIMESTAMP: '1787026262481000', _HOSTNAME: 'h', source: 'journald', ibr_service_name: 'nginx' },
  { MESSAGE: 'crit', PRIORITY: 2 }, { MESSAGE: 'none' }, { MESSAGE: 'null prio', PRIORITY: null }, { MESSAGE: 'bad', PRIORITY: 'x', __REALTIME_TIMESTAMP: 'y' },
  { MESSAGE: 'frac', PRIORITY: 3.5 }, { MESSAGE: 'big', PRIORITY: 99 }, { MESSAGE: 'neg', PRIORITY: -4 }, { MESSAGE: 5 },
  { MESSAGE: 'with log too', log: 'the log wins' }, { MESSAGE: 'kube', kubernetes: kube, PRIORITY: '4' },
])
add('raw', 'identity and environment', [
  { log: 'x', 'host.hostname': 'first', 'host.name': 'second' }, { log: 'x', 'host.name': 'first', 'host.hostname': 'second' },
  { log: 'x', env: 'prod', environment: 'staging' }, { log: 'x', environment: 5, env: 'dev' }, { log: 'x', env: '   ' }, { log: 'x', env: 'PRD' },
  { log: 'x', 'deployment.environment': 'Blue', 'deployment.environment.name': 'green' },
  { log: 'x', 'app.id': UUID, 'ibrahim.app_id': 'bad' }, { log: 'x', 'service.name': 5 }, { log: 'x', 'service.name': '' },
  { log: 'x', a: null, b: '', c: 0, d: false, e: [], f: {} },
  { log: 'x', '10': 'ten', b: 1, '2': 'two', a: 2, '0': 'zero', '01': 'not an index' },
])
add('raw', 'attribute bounds', [
  { log: 'many', ...Object.fromEntries(Array.from({ length: 140 }, (_, i) => [`k${i}`, i])) },
  { log: 'way too many', ...Object.fromEntries(Array.from({ length: 260 }, (_, i) => [`k${i}`, `v${i}`])) },
  { log: 'long ascii', big: 'a'.repeat(9000) },
  { log: 'long multibyte', big: 'é'.repeat(4097), edge: 'a' + '日'.repeat(2731), emoji: '😀'.repeat(2049) },
  { log: 'exact', fits: 'a'.repeat(8192), over: 'a'.repeat(8193) },
  { log: 'object value', obj: { list: Array.from({ length: 2000 }, (_, i) => `item-${i}`) }, arr: Array.from({ length: 3000 }, (_, i) => i) },
  { log: 'has _truncated already', _truncated: ['old'], big: 'b'.repeat(9000) },
  { log: 'replacement char at cut', big: 'a'.repeat(8189) + '�' + 'zzzz' },
])

for (let i = 0; i < RANDOM_RAW; i++) {
  const record: Record<string, unknown> = { ...bag(int(9)) }
  record[pick(['log', 'message', 'body', 'log', 'log'])] = pick(BODIES)
  if (maybe(0.5)) record[pick(['@timestamp', 'timestamp', 'time', 'date'])] = pick(TIMESTAMPS.filter((t) => typeof t === 'string' || typeof t === 'number'))
  if (maybe(0.4)) record[pick(['severity', 'level'])] = pick(SEVERITIES)
  if (maybe(0.3)) record.ibr_format = pick(['auto', 'json', 'docker', 'cri', 'journald', 'syslog', 'nginx', 'plain'])
  if (maybe(0.2)) record.ibr_service_name = pick(['cfg-svc', ''])
  if (maybe(0.2)) record.ibr_environment = pick(['prod', 'Custom', ''])
  if (maybe(0.15)) record.ibr_app_id = UUID
  if (maybe(0.15)) record.kubernetes = maybe(0.7) ? kube : { labels: bag(3), container_name: 'c' }
  if (maybe(0.2)) record.trace_id = pick([HEX32, B64_16, 'bad', ''])
  if (maybe(0.2)) record.span_id = pick([HEX16, B64_8, 'bad'])
  if (maybe(0.1)) record.source = pick(['file', 'journald', 'docker', 'kubernetes', 'otlp', 'windows_event'])
  if (maybe(0.1)) record.sourcePath = pick(['/var/log/app.log', '/var/lib/docker/containers/aaaabbbbccccdddd/x-json.log'])
  add('raw', `random ${i}`, maybe(0.5) ? record : [record], maybe(0.5) ? agent : direct)
}

// ---- OTLP -----------------------------------------------------------------------------------

const kv = (key: string, value: unknown) => ({ key, value })
const any = (v: unknown): unknown => {
  if (typeof v === 'string') return { stringValue: v }
  if (typeof v === 'boolean') return { boolValue: v }
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: maybe(0.5) ? String(v) : v } : { doubleValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(any) } }
  if (v && typeof v === 'object') return { kvlistValue: { values: Object.entries(v).map(([k, x]) => kv(k, any(x))) } }
  return {}
}
const attrs = (o: Record<string, unknown>) => Object.entries(o).map(([k, v]) => kv(k, any(v)))
const resource = (o: Record<string, unknown>) => ({ attributes: attrs(o) })

add('logs', 'typical', {
  resourceLogs: [{
    resource: resource({ 'service.name': 'checkout', 'deployment.environment': 'prod', 'host.name': 'h1', region: 'ap-southeast-1' }),
    scopeLogs: [{
      scope: { name: 'my.logger', version: '1' },
      logRecords: [
        { timeUnixNano: nanos(NOW - 1000), severityNumber: 9, severityText: 'INFO', body: { stringValue: 'order placed' }, attributes: attrs({ 'order.id': 7 }), traceId: HEX32, spanId: HEX16 },
        { timeUnixNano: nanos(NOW - 2000), severityNumber: 17, body: { stringValue: '{"message":"json body","level":"debug","k":1}' }, traceId: B64_16, spanId: B64_8 },
        { observedTimeUnixNano: nanos(NOW - 3000), severityText: '', severityNumber: 13, body: { stringValue: 'empty text hides the number' } },
        { timeUnixNano: '0', observedTimeUnixNano: nanos(NOW - 5000), severityNumber: 'SEVERITY_NUMBER_ERROR', body: { intValue: '42' } },
        { timeUnixNano: NOW * 1e6, body: { kvlistValue: { values: [kv('a', any(1)), kv('b', any('x'))] } } },
        { body: { arrayValue: { values: [any('a'), any(2), any(true)] } } }, { body: { bytesValue: 'AQID' } }, { body: { doubleValue: 1.5 } }, { body: { boolValue: false } },
        {}, { body: {} }, { body: null }, { body: 'bare string' }, { body: { stringValue: '' } },
        { timeUnixNano: nanos(NOW + 90_000_000), body: { stringValue: 'future' } }, { timeUnixNano: nanos(NOW - 90_000_000), body: { stringValue: 'old' } },
        { body: { stringValue: 'attrs win over resource' }, attributes: attrs({ 'service.name': 'override', 'host.name': 'h2', env: 'dev' }) },
        { body: { stringValue: 'bad attrs' }, attributes: [null, 5, { key: 5 }, { key: 'novalue' }, { key: 'nested', value: { arrayValue: {} } }, { key: 'kv', value: { kvlistValue: {} } }, { key: 'odd', value: { other: 1 } }] },
      ],
    }, { logRecords: [{ body: { stringValue: 'no scope' } }] }, { scope: { name: '' } }],
  }, { scopeLogs: [{ logRecords: [{ body: { stringValue: 'no resource' }, severityText: 'warn' }] }] }, { resource: null }],
}, direct)
add('logs', 'not otlp', { nothing: true })
add('logs', 'not even an object', 'text body')
add('logs', 'pipeline sources', {
  resourceLogs: [{
    resource: resource({ 'host.name': 'node-1', 'deployment.environment': 'prod', team: 'core' }),
    scopeLogs: [{
      logRecords: [
        { timeUnixNano: nanos(NOW - 10), body: { stringValue: '10.0.0.1 - - [18/Aug/2026:04:11:02 +0000] "GET / HTTP/1.1" 500 12' }, attributes: attrs({ ibr_source_id: 'nginx', ibr_source_kind: 'file', ibr_service_name: 'edge', ibr_environment: 'prod', ibr_format: 'nginx', 'log.file.path': '/var/log/nginx/access.log', 'log.file.name': 'access.log' }) },
        { observedTimeUnixNano: nanos(NOW - 20), body: { stringValue: 'k8s line ERROR' }, attributes: attrs({ ibr_source_id: 'k8s', ibr_source_kind: 'kubernetes', 'k8s.namespace.name': 'prod', 'k8s.pod.name': 'api-1', 'k8s.container.name': 'api', 'k8s.pod.uid': 'uid', 'container.id': 'abc', 'container.image.name': 'img:1', 'k8s.node.name': 'n1', 'k8s.pod.label.app': 'checkout', 'k8s.pod.label.env': 'stg', 'k8s.pod.label.ibrahim.io/app-id': UUID, 'log.iostream': 'stderr', logtag: 'F', 'k8s.container.restart_count': '2', 'log.file.path': '/var/log/pods/x/0.log' }) },
        { timeUnixNano: nanos(NOW - 30), body: { kvlistValue: { values: [kv('MESSAGE', any('journal line')), kv('PRIORITY', any('3')), kv('_SYSTEMD_UNIT', any('sshd.service')), kv('__CURSOR', any('s=1')), kv('ibr_source_id', any('shadowed'))] } }, attributes: attrs({ ibr_source_id: 'journal', ibr_source_kind: 'journald', ibr_service_name: 'sshd' }) },
        { body: { stringValue: 'bad app id falls through' }, attributes: attrs({ ibr_source_id: 'x', ibr_app_id: 'nope', ibr_source_kind: 'file' }) },
        { body: { stringValue: 'bad kind falls through' }, attributes: attrs({ ibr_source_id: 'x', ibr_source_kind: 'tape' }) },
        { body: { stringValue: 'k8s keys but not a k8s source' }, attributes: attrs({ ibr_source_id: 'f', ibr_source_kind: 'file', 'k8s.pod.name': 'p', 'k8s.pod.label.app': 'a', ibr_service_name: 's' }) },
        { body: { arrayValue: { values: [any(1)] } }, attributes: attrs({ ibr_source_id: 'arr', ibr_source_kind: 'docker' }) },
        { timeUnixNano: '0', observedTimeUnixNano: '0', body: { stringValue: 'no time' }, attributes: attrs({ ibr_source_id: 'f', ibr_service_name: 's' }) },
      ],
    }],
  }],
})

add('traces', 'typical', {
  resourceSpans: [{
    resource: resource({ 'service.name': 'checkout', 'service.version': '1.2.3', env: 'prod', 'ibrahim.app_id': UUID }),
    scopeSpans: [{
      scope: { name: 'tracer' },
      spans: [
        { traceId: HEX32, spanId: HEX16, parentSpanId: 'aaaaaaaaaaaaaaaa', name: 'GET /cart', kind: 2, startTimeUnixNano: nanos(NOW - 250), endTimeUnixNano: nanos(NOW - 100), status: { code: 1 }, attributes: attrs({ 'http.method': 'GET', 'http.status_code': 200 }) },
        { traceId: B64_16, spanId: B64_8, name: 'db', kind: 'SPAN_KIND_CLIENT', startTimeUnixNano: nanos(NOW - 90), endTimeUnixNano: nanos(NOW - 95), status: { code: 'STATUS_CODE_ERROR', message: 'timeout' }, events: [{ name: 'exception', timeUnixNano: nanos(NOW - 92), attributes: attrs({ 'exception.type': 'Timeout' }) }, {}, { name: 5 }] },
        { traceId: HEX32, spanId: HEX16, kind: 9, status: { code: 2 } }, { traceId: HEX32, spanId: HEX16, kind: 'SPAN_KIND_', name: 7, status: 'x', events: [] },
        { traceId: HEX32, spanId: HEX16, kind: 1.5, startTimeUnixNano: nanos(NOW - 90_000_000), endTimeUnixNano: nanos(NOW) },
        { traceId: HEX32, spanId: HEX16, startTimeUnixNano: nanos(NOW + 90_000_000), endTimeUnixNano: nanos(NOW + 90_000_500), attributes: attrs({ 'ibrahim.sampling.percent': 10, 'ibrahim.sampling.slow_ms': 400 }) },
        { traceId: HEX32, spanId: HEX16, startTimeUnixNano: NOW * 1e6, endTimeUnixNano: (NOW + 500) * 1e6, attributes: attrs({ 'ibrahim.sampling.percent': '10', 'ibrahim.sampling.slow_ms': '400' }) },
        { traceId: HEX32 }, { spanId: HEX16 }, { traceId: '00000000000000000000000000000000', spanId: HEX16 }, { traceId: 'short', spanId: 'bad' }, {},
      ],
    }, { spans: [{ traceId: 'ffffffffffffffffffffffffffffffff', spanId: '1111111111111111', parentSpanId: '0000000000000000', name: 'no scope' }] }],
  }, {}],
}, direct)
for (let i = 0; i < RANDOM_OTLP; i++) {
  const spans = Array.from({ length: 1 + int(5) }, () => ({
    traceId: Array.from({ length: 32 }, () => pick('0123456789abcdef'.split(''))).join(''),
    spanId: Array.from({ length: 16 }, () => pick('0123456789abcdef'.split(''))).join(''),
    name: pick(['a', 'b', 'GET /x']), kind: pick([0, 1, 2, 3, 4, 5, 'SPAN_KIND_SERVER', undefined]),
    startTimeUnixNano: nanos(NOW - int(5000)), endTimeUnixNano: nanos(NOW - int(5000)),
    status: pick([undefined, {}, { code: 0 }, { code: 1 }, { code: 2, message: 'boom' }]),
    attributes: attrs(bag(int(7))),
  }))
  add('traces', `random ${i}`, { resourceSpans: [{ resource: resource(bag(int(6))), scopeSpans: [{ scope: maybe(0.5) ? { name: 's' } : undefined, spans }] }] }, maybe(0.5) ? agent : direct)
}

add('metrics', 'typical', {
  resourceMetrics: [{
    resource: resource({ 'service.name': 'checkout', env: 'prod', 'host.name': 'h1', region: 'ap', kind: 'shadowed' }),
    scopeMetrics: [{
      metrics: [
        { name: 'http.server.duration', gauge: { dataPoints: [{ timeUnixNano: nanos(NOW - 5), asDouble: 12.5, attributes: attrs({ route: '/cart', user_id: 'u1' }) }, { asInt: '7' }, { asInt: 3, attributes: attrs({ kind: 'point-wins', service: 'point-svc' }) }, { asDouble: 'NaN' }, {}] } },
        { name: 'requests', sum: { dataPoints: [{ asInt: '100', timeUnixNano: nanos(NOW - 90_000_000) }, { asDouble: 0 }, { asDouble: -0 }, { asDouble: 1e21 }, { asDouble: 1.5e-7 }] } },
        { name: 'latency', histogram: { dataPoints: [{ count: '12', sum: 340.5, timeUnixNano: nanos(NOW) }, { count: 3 }, { sum: 1 }, { count: 'x', sum: null }, {}] } },
        { name: 'exp', exponentialHistogram: { dataPoints: [{ count: '2', sum: 3 }] } }, { name: 'summ', summary: { dataPoints: [{ count: '5', sum: 9.25 }] } },
        { name: 'both', gauge: { dataPoints: [{ asInt: '1' }] }, sum: { dataPoints: [{ asInt: '2' }] }, histogram: { dataPoints: [{ count: 1, sum: 2 }] } },
        { name: '' }, { gauge: { dataPoints: [{ asInt: 1 }] } }, { name: 5 },
        { name: 'wide', gauge: { dataPoints: [{ asInt: 1, attributes: attrs(Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`l${i}`, `v${i}`]))) }] } },
      ],
    }, {}],
  }, { scopeMetrics: [{ metrics: [{ name: 'no.resource', gauge: { dataPoints: [{ asInt: '1' }] } }] }] }],
}, direct)
add('metrics', 'agent', { resourceMetrics: [{ resource: resource({ 'service.name': 'svc' }), scopeMetrics: [{ metrics: [{ name: 'm', gauge: { dataPoints: [{ asDouble: 1 }] } }] }] }] })
for (let i = 0; i < RANDOM_OTLP; i++) {
  const metrics = Array.from({ length: 1 + int(4) }, () => ({
    name: pick(['cpu', 'mem', 'http.server.duration', 'http.client.duration', 'queue.depth']),
    [pick(['gauge', 'sum'])]: { dataPoints: Array.from({ length: 1 + int(3) }, () => ({ [pick(['asInt', 'asDouble'])]: pick([1, 2.5, '9', 0]), timeUnixNano: nanos(NOW - int(1000)), attributes: attrs(bag(int(5))) })) },
  }))
  add('metrics', `random ${i}`, { resourceMetrics: [{ resource: resource(bag(int(6))), scopeMetrics: [{ metrics }] }] }, maybe(0.5) ? agent : direct)
}

// ---- run ------------------------------------------------------------------------------------

const RULES = compileDropRules([{ metric: 'http.server.*', label: 'user_id' }, { metric: 'c?u', label: 'custom' }, { metric: 'requests', label: 'kind' }])
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))

const normalized = cases.map((c) => {
  // the body goes through JSON first: that is how it reaches the route, and it is what the Go side reads
  const body = clone(c.body)
  let out: { docs: unknown[]; received: number }
  const extra: Record<string, unknown> = {}
  if (c.kind === 'raw') out = rawDocs(body, c.ctx)
  else if (c.kind === 'logs') {
    const docs = normalizeOtlpLogs(body, c.ctx)
    out = { docs, received: docs.length }
  } else if (c.kind === 'traces') {
    const docs = normalizeOtlpTraces(body, c.ctx)
    out = { docs, received: countSpans(body) }
    const sampled = sampleDirectTraces(clone(docs), 37)
    extra.sampled37 = JSON.stringify(sampled)
    const stamped = clone(docs)
    stampAgentSampleRate(stamped)
    extra.stamped = JSON.stringify(stamped)
  } else {
    const docs = normalizeOtlpMetrics(body, c.ctx)
    out = { docs, received: docs.length }
    extra.series = docs.map((d) => seriesId(d.metric, d.labels))
    const dropped = clone(docs)
    extra.removed = applyDropLabels(dropped, RULES)
    extra.afterDrop = JSON.stringify(dropped)
  }
  return { name: `${c.kind}/${c.name}`, kind: c.kind, ctx: c.ctx, body: JSON.stringify(body), want: JSON.stringify(out), ...extra }
})

// OTLP protobuf: bytes as protobufjs encodes them → the object protobufjs decodes them to
const b64ids = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(b64ids)
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, (k === 'traceId' || k === 'spanId' || k === 'parentSpanId') && typeof x === 'string' && /^[0-9a-f]+$/i.test(x) ? Buffer.from(x, 'hex').toString('base64') : b64ids(x)]))
  }
  return v
}
const protoCases: Array<{ name: string; signal: 'logs' | 'traces' | 'metrics'; bytes: string; want: string; docs: string }> = []
const SIGNAL_OF = { logs: 'logs', traces: 'traces', metrics: 'metrics' } as const
for (const c of cases) {
  if (c.kind === 'raw') continue
  const signal = SIGNAL_OF[c.kind]
  let bytes: Buffer
  try {
    bytes = encodeOtlpRequest(signal, b64ids(clone(c.body)) as Record<string, unknown>)
  } catch {
    continue // hand-built malformed JSON that protobufjs cannot express as a message
  }
  const decoded = decodeOtlp(signal, bytes)
  const docs =
    signal === 'logs' ? normalizeOtlpLogs(decoded, c.ctx) : signal === 'traces' ? normalizeOtlpTraces(decoded, c.ctx) : normalizeOtlpMetrics(decoded, c.ctx)
  protoCases.push({ name: `${c.kind}/${c.name}`, signal, bytes: bytes.toString('base64'), want: JSON.stringify(decoded), docs: JSON.stringify(docs) })
}
// wire-level cases protobufjs's own encoder never emits
const wire = (hex: string) => Buffer.from(hex.replace(/\s+/g, ''), 'hex')
const wireCases: Array<[string, 'logs' | 'traces' | 'metrics', Buffer]> = [
  ['empty', 'logs', Buffer.alloc(0)],
  // resource_logs{ scope_logs{ log_records{ time_unix_nano=0 (explicit), severity_number=0, body{string_value=""}, flags=0 } } }
  ['explicit zeros', 'logs', wire('0a 18 12 16 12 14 09 0000000000000000 10 00 2a 02 0a 00 45 00000000')],
  // unknown field 99 (varint) beside a known one, and an invalid UTF-8 string body
  ['unknown field and bad utf8', 'logs', wire('0a 0d 12 0b 12 09 2a 04 0a 02 ff41 98 06 01')],
]
for (const [name, signal, bytes] of wireCases) {
  protoCases.push({ name: `wire/${name}`, signal, bytes: bytes.toString('base64'), want: JSON.stringify(decodeOtlp(signal, bytes)), docs: '' })
}
const protoInvalid = [wire('0a ff'), wire('0a 05 01'), wire('ff ff ff ff ff ff ff ff ff ff ff'), wire('0f')].map((b) => {
  let ok = true
  try {
    decodeOtlp('logs', b)
  } catch {
    ok = false
  }
  return { bytes: b.toString('base64'), ok }
})
const responses = (['logs', 'traces', 'metrics'] as const).flatMap((signal) =>
  [0, 1, 3, 300, 70000].map((rejected) => ({ signal, rejected, bytes: encodeOtlpResponse(signal, rejected).toString('base64') })),
)

// ---- small functions ------------------------------------------------------------------------

const DATES = [
  ...TIMESTAMPS.filter((t): t is string => typeof t === 'string' && !/^\d+$/.test(t)),
  '2026-08-18T04:11:02Z', '2026-08-18T04:11', '2026', '2026-08-18 04:11', '2026-08-18T04:11:02.1Z', '2026-08-18T04:11:02.12+08:00',
  '2026-08-18T04:11:02-0530', '2026-08-18t04:11:02z', '2026-08-18T04:11:02 Z', '2026-08-18 04:11:02Z', '2026-08-18 04:11:02 Z', '2026-08-18 04:11:02 UTC',
  '2026-08-18 04:11:02 GMT', '2026-08-18T04:11:02 UTC', '2026-08-18T04:11:02UTC', 'Tue, 18 Aug 2026 04:11:02 +0000', 'Tue, 18 Aug 2026 04:11:02 +0800',
  'Tue, 18 Aug 2026 04:11:02', 'Aug 18, 2026 04:11:02', 'Tue Aug 18 2026 04:11:02 GMT+0800 (Malaysia Time)', 'Tue Aug 18 2026 04:11:02 GMT+0000 (Coordinated Universal Time)',
  '08/18/2026 04:11:02', '2026-08-18T24:00:00Z', '2026-08-18T24:00:01Z', '2026-13-18T04:11:02Z', '2026-02-30T04:11:02Z', '2026-08-32T04:11:02Z',
  '2026-08-18T04:11:60Z', '2026-08-18T04:60:00Z', '2026-08-18T25:00:00Z', '+002026-08-18T04:11:02Z', '-000001-01-01T00:00:00Z', '20260818T041102Z',
  '2026-08-18T04:11:02.481+08', '2026-8-18T04:11:02Z', '2026-08-18T4:11:02Z', '  2026-08-18T04:11:02Z  ', '2026-08-18T04:11:02Z junk', 'abc',
  '2026-08-18T04:11:02.4816Z', '2026-08-18T04:11:02.9999Z', '2026-08-18T04:11:02+08:00:00', '2026-08-18T04:11:02.Z', '0001-01-01T00:00:00Z',
  '9999-12-31T23:59:59.999Z', '2026-08-18T04:11:02.481 +0800', 'Aug 18 2026', '2026-08-18T', '2026-08-18T04:11:02.481-07:00', 'Mon Jan  2 15:04:05 2006',
  '2026-08-18T04:11:02.481z', '2026-08-18T04:11:02+8:00', '2026-W33', '2026-230', '2026-08-18T04:11:02.481Z[UTC]', '2026-08-18T04:11:02+00:00',
  '2026-08-18 04:11:02+0800', '2026-08-18 04:11:02 +08:00', '2026-08-18 04:11:02.481', '2026-08-18T04:11:02.481', '2026-08 04:11', '2026T04:11',
  '2026-08-18 04:11:02.481 +0800 UTC', '2026-08-18 04:11:02.481 +0000 GMT', '2 Jan 2006 15:04:05 GMT', '18 Aug 2026 04:11:02 +0800', '18 Aug 2026',
  '2026/8/18 4:11:02', '8/18/2026', '2026/08/18', '2026-08-18T04:11:02+2400', '2026-08-18T04:11:02+0060', '2026-08-18 04:11:02.5 GMT', '1970-01-01T00:00:00Z',
]
const dates = [...new Set(DATES)].map((s) => {
  const v = Date.parse(s)
  return { in: s, ms: Number.isNaN(v) ? null : v }
})

const SEV_IN: unknown[] = [...SEVERITIES, 1, 4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24, 99, 0, -1, 1.5, null, true, {}, [], 'TRACE2', 'fine', 'Informational', '0x11', '1e1', ' 13 ']
const severities = SEV_IN.map((v) => ({ in: JSON.stringify(v), want: normalizeSeverity(v) }))

const NUMBERS = [0, -0, 1, -1, 1.5, 0.1, 1e21, 1e20, 123456789012345680000, 1e-7, 1.5e-7, 0.000001, 0.0000012345, 1e300, -1e-300, 5e-324, 2 ** 53, 2 ** 53 + 2, 100, 1e6, 0.30000000000000004, 1787026262481, 3.14159e25, 9.999999999999999e20, 1 / 3]
const numbers = NUMBERS.map((n) => ({ in: JSON.stringify(n), want: String(n), json: JSON.stringify([n]) }))

const SERIES: Array<[string, Record<string, unknown>]> = [
  ['cpu', {}], ['cpu', { a: '1' }], ['cpu', { b: '2', a: '1' }], ['cpu', { a: '1', b: '2' }], ['m', { n: 1, f: 1.5, t: true, z: null, o: { k: [1] }, arr: [] }],
  ['m', { long: 'x'.repeat(300) }], ['m', { emoji: '😀'.repeat(200) }], ['é', { é: 'é', '日本': '語' }], ['m', { '\u{1F600}': 'astral', '￿': 'bmp-high', a: 'ascii' }],
]
const series = SERIES.map(([metric, labels]) => ({ metric, labels: JSON.stringify(labels), want: seriesId(metric, labels) }))

const HASH_IDS = [HEX32, 'ffffffffffffffffffffffffffffffff', '00000000000000000000000000000001', 'a', '', 'abcdef0123456789abcdef0123456789']
const hashes = HASH_IDS.map((id) => ({ id, want: JSON.stringify(traceHash(id)) }))

const GLOBS: Array<[string, string]> = [
  ['http.server.*', 'http.server.duration'], ['http.server.*', 'httpXserver.duration'], ['c?u', 'cpu'], ['c?u', 'cppu'], ['*', ''], ['*', 'anything'],
  ['a.b', 'axb'], ['a-b/c:d', 'a-b/c:d'], ['a*z', 'a\nz'], ['?', 'é'], ['x*', 'xy.z'], ['*.count', 'latency.count'], ['*.count', 'latency.sum'],
]
const globs = GLOBS.map(([glob, name]) => ({ glob, name, want: globToRegExp(glob).test(name) }))

const BOUND: Array<Record<string, unknown>> = [
  {}, { a: 1 }, { a: 'x'.repeat(8193) }, Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`k${i}`, i])),
  Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i}`, 'x'.repeat(i > 200 ? 9000 : 1)])),
]
const bounds = BOUND.map((b) => ({ in: JSON.stringify(b), want: JSON.stringify(boundAttributes(clone(b))) }))

const here = dirname(fileURLToPath(import.meta.url))
writeFileSync(
  process.env.GOLDEN_OUT ?? join(here, 'golden.json'),
  JSON.stringify({ now: NOW, normalized, proto: protoCases, protoInvalid, responses, dates, severities, numbers, series, hashes, globs, bounds }, null, 1) + '\n',
)
console.log(`golden.json: ${normalized.length} normalize cases, ${protoCases.length} protobuf cases, ${dates.length} dates`)
process.exit(0)
