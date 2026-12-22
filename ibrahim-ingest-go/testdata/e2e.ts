/**
 * End-to-end check of the Go ingest against the real things it has to interoperate with:
 * a Node BullMQ Worker (the installed `bullmq`), the TypeScript normalizer, Postgres and
 * Redis. It builds and starts the Go binary itself.
 *
 *   cd ibrahim-service
 *   NODE_ENV=test npx tsx --tsconfig tsconfig.runtime.json ibrahim-ingest-go/testdata/e2e.ts
 *
 * LOCAL ONLY. It inserts (and removes) a workspace, tokens and a node, so it refuses to
 * run against anything but a localhost database. It uses its own BullMQ key prefix, so a
 * worker you have running never sees its jobs.
 *
 * Run it after upgrading `bullmq` (see README): this is what proves a job written by Go
 * is still a job the Node worker understands.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import * as grpc from '@grpc/grpc-js'
import { Queue, Worker, type Job } from 'bullmq'
import { Redis } from 'ioredis'
import postgres from 'postgres'
import { v7 as uuidv7 } from 'uuid'
import { normalizeOtlpLogs, normalizeOtlpMetrics, normalizeOtlpTraces, normalizeRawLog } from '../../src/modules/telemetry/normalize.js'
import { decodeOtlp, decodeOtlpResponse, decodeRetryDelaySeconds, encodeOtlpRequest, OTLP_SIGNALS } from '../../src/modules/telemetry/otlp-proto.js'
import { rawLogRecordSchema, type RawLogRecord } from '../../src/modules/telemetry/schemas.js'
import { seriesId } from '../../src/modules/telemetry/guards.js'

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://localhost:5432/ibrahim'
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379'
for (const url of [DATABASE_URL, REDIS_URL]) {
  const host = new URL(url).hostname
  if (host !== 'localhost' && host !== '127.0.0.1') throw new Error(`e2e is local-only; refusing to touch ${host}`)
}

const goDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const HTTP_PORT = 14318
const GRPC_PORT = 14317
const BASE = `http://127.0.0.1:${HTTP_PORT}`
const PREFIX = `e2ego${Date.now()}`

const sql = postgres(DATABASE_URL, { max: 2, onnotice: () => {} })
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let failures = 0
let checks = 0
function check(name: string, ok: boolean, detail?: unknown): void {
  checks++
  if (ok) return void console.log(`  ok   ${name}`)
  failures++
  console.log(`  FAIL ${name}${detail === undefined ? '' : `\n         ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}
/** key order is not part of a value that went through Redis' cjson */
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v
const same = (name: string, got: unknown, want: unknown) => {
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)]
  check(name, g === w, g === w ? undefined : `got  ${g?.slice(0, 600)}\n         want ${w?.slice(0, 600)}`)
}

// ---- fixtures -------------------------------------------------------------------------------

const ws = uuidv7()
const userId = uuidv7()
const nodeId = uuidv7()
const token = (prefix: string) => prefix + randomBytes(24).toString('base64url')
const agentToken = token('ibragent_')
const wsToken = token('ibr_')
const noScopeToken = token('ibr_')
const expiredToken = token('ibr_')
const revokedToken = token('ibr_')

async function seed(): Promise<void> {
  await sql`INSERT INTO ibrahim.workspaces (id, name, slug) VALUES (${ws}, 'e2e-go', ${'e2e-go-' + ws})`
  await sql`INSERT INTO ibrahim.users (id, email, name) VALUES (${userId}, ${`e2e-go-${userId}@example.invalid`}, 'e2e go')`
  await sql`INSERT INTO ibrahim.infra_nodes (id, workspace_id, name, agent_token_hash) VALUES (${nodeId}, ${ws}, 'e2e-go-node', ${sha256(agentToken)})`
  const tokens: Array<[string, string[], string | null, string | null]> = [
    [wsToken, ['ingest:telemetry', 'other'], null, null],
    [noScopeToken, ['read'], null, null],
    [expiredToken, ['ingest:telemetry'], new Date(Date.now() - 60_000).toISOString(), null],
    [revokedToken, ['ingest:telemetry'], null, new Date().toISOString()],
  ]
  for (const [raw, scopes, expiresAt, revokedAt] of tokens) {
    await sql`INSERT INTO ibrahim.api_tokens (id, workspace_id, user_id, name, token_hash, scopes, expires_at, revoked_at)
              VALUES (${uuidv7()}, ${ws}, ${userId}, 'e2e', ${sha256(raw)}, ${scopes}, ${expiresAt}, ${revokedAt})`
  }
}

async function cleanup(): Promise<void> {
  await sql`DELETE FROM ibrahim.telemetry_sampling WHERE workspace_id = ${ws}`
  await sql`DELETE FROM ibrahim.telemetry_drop_labels WHERE workspace_id = ${ws}`
  await sql`DELETE FROM ibrahim.workspace_limits WHERE workspace_id = ${ws}`
  await sql`DELETE FROM ibrahim.api_tokens WHERE workspace_id = ${ws}`
  await sql`DELETE FROM ibrahim.infra_nodes WHERE id = ${nodeId}`
  await sql`DELETE FROM ibrahim.users WHERE id = ${userId}`
  await sql`DELETE FROM ibrahim.workspaces WHERE id = ${ws}`
  for (const pattern of [`${PREFIX}:*`, `tel:*:${ws}:*`]) {
    const keys = await redis.keys(pattern)
    if (keys.length) await redis.del(...keys)
  }
}

// ---- the Go process -------------------------------------------------------------------------

let proc: ChildProcess | null = null
let procLog = ''

async function startIngest(env: Record<string, string> = {}): Promise<void> {
  await stopIngest()
  procLog = ''
  proc = spawn(join(goDir, 'bin/ibrahim-ingest'), [], {
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      DATABASE_URL,
      REDIS_URL,
      ES_URL: 'http://127.0.0.1:9', // nothing listens: event emission must stay best-effort
      INGEST_PORT: String(HTTP_PORT),
      INGEST_GRPC_PORT: String(GRPC_PORT),
      BULLMQ_PREFIX: PREFIX,
      TELEMETRY_LIMITS_CACHE_MS: '0',
      LOG_LEVEL: 'debug',
      ...env,
    },
  })
  proc.stdout?.on('data', (d) => (procLog += d))
  proc.stderr?.on('data', (d) => (procLog += d))
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return
    } catch {
      /* not up yet */
    }
    await sleep(50)
  }
  throw new Error(`ingest did not start:\n${procLog}`)
}

async function stopIngest(): Promise<void> {
  if (!proc) return
  const done = new Promise((r) => proc!.once('exit', r))
  proc.kill('SIGTERM')
  await done
  proc = null
}

// ---- clients --------------------------------------------------------------------------------

const post = (path: string, body: string | Buffer, headers: Record<string, string> = {}, auth: string | null = agentToken) =>
  fetch(BASE + path, { method: 'POST', body, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } })
const postJson = (path: string, body: unknown, auth: string | null = agentToken, headers: Record<string, string> = {}) =>
  post(path, JSON.stringify(body), { 'content-type': 'application/json', ...headers }, auth)

const grpcClient = new grpc.Client(`127.0.0.1:${GRPC_PORT}`, grpc.credentials.createInsecure())
const raw = (b: Buffer) => b
function grpcExport(signal: 'logs' | 'traces' | 'metrics', bytes: Buffer, auth: string | null = agentToken, gzip = false) {
  return new Promise<{ code: number; details: string; body: Buffer | null; metadata: grpc.Metadata | null }>((resolve) => {
    const md = new grpc.Metadata()
    if (auth) md.set('authorization', `Bearer ${auth}`)
    const options = gzip ? { 'grpc.default_compression_algorithm': 2 } : {}
    const client = gzip ? new grpc.Client(`127.0.0.1:${GRPC_PORT}`, grpc.credentials.createInsecure(), options) : grpcClient
    client.makeUnaryRequest(OTLP_SIGNALS[signal].grpcPath, raw, raw, bytes, md, (err, res) => {
      if (gzip) client.close()
      resolve(err ? { code: err.code, details: err.details, body: null, metadata: err.metadata } : { code: 0, details: '', body: res ?? null, metadata: null })
    })
  })
}

// ---- worker ---------------------------------------------------------------------------------

const jobs: Array<Job> = []
let worker: Worker | null = null
const connection = () => new Redis(REDIS_URL, { maxRetriesPerRequest: null })
function startWorker(): void {
  worker = new Worker('telemetry-ingest', async (job) => void jobs.push(job), { connection: connection(), prefix: PREFIX, concurrency: 1 })
}
/** The next n jobs the worker has not been asked about yet — and no more than n. */
let taken = 0
async function nextJobs(n: number): Promise<Job[]> {
  for (let i = 0; i < 100 && jobs.length < taken + n; i++) await sleep(50)
  if (jobs.length < taken + n) throw new Error(`expected ${n} job(s), got ${jobs.length - taken}\n${procLog.slice(-2000)}`)
  await sleep(50)
  if (jobs.length !== taken + n) throw new Error(`expected exactly ${n} job(s), got ${jobs.length - taken}`)
  taken += n
  return jobs.slice(taken - n, taken)
}

// ---- payloads -------------------------------------------------------------------------------

const now = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const nanos = (ms: number) => `${BigInt(ms) * 1_000_000n}`
const HEX32 = '5b8efff798038103d269b633813fc60c'
const HEX16 = 'eee19b7ec3c1b174'
const b64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64')
const agentCtx = { workspaceId: ws, nodeId, receivedAt: now }
const directCtx = { workspaceId: ws, nodeId: null, receivedAt: now }

const rawRecords = [
  { log: 'plain line with ERROR', '@timestamp': iso(now - 1000), ibr_source_id: 'app', ibr_service_name: 'svc', ibr_environment: 'prod' },
  { log: `{"message":"json","level":"warn","user":{"id":7},"trace_id":"${HEX32}"}`, time: iso(now - 2000) },
  { log: `10.0.0.1 - bob [18/Aug/2026:04:11:02 +0000] "GET /x HTTP/1.1" 502 12 "-" "curl/8"`, '@timestamp': now - 3000 },
  { MESSAGE: 'journal', PRIORITY: '3', _SYSTEMD_UNIT: 'x.service', '@timestamp': iso(now - 4000) },
  { log: 'ünïcödé 😀 "quoted" \\ line\n', '@timestamp': iso(now - 5000), kubernetes: { pod_name: 'p', namespace_name: 'ns', container_name: 'c', labels: { app: 'checkout', env: 'stg' } } },
]
const expectRaw = (records: unknown[], ctx: typeof agentCtx | typeof directCtx) =>
  records.flatMap((r) => {
    const parsed = rawLogRecordSchema.safeParse(JSON.parse(JSON.stringify(r)))
    return parsed.success ? [normalizeRawLog(parsed.data as RawLogRecord, ctx)] : []
  })

const kv = (key: string, value: unknown) => ({ key, value })
const otlpLogs = (ids: (hex: string) => string) => ({
  resourceLogs: [{
    resource: { attributes: [kv('service.name', { stringValue: 'checkout' }), kv('deployment.environment', { stringValue: 'prod' })] },
    scopeLogs: [{
      scope: { name: 'logger' },
      logRecords: [
        { timeUnixNano: nanos(now - 1000), severityNumber: 17, severityText: 'ERROR', body: { stringValue: 'boom' }, traceId: ids(HEX32), spanId: ids(HEX16), attributes: [kv('n', { intValue: '7' })] },
        { timeUnixNano: nanos(now - 2000), severityNumber: 9, body: { stringValue: '{"message":"structured","k":1.5}' } },
      ],
    }],
  }],
})
const otlpTraces = (ids: (hex: string) => string) => ({
  resourceSpans: [{
    resource: { attributes: [kv('service.name', { stringValue: 'checkout' })] },
    scopeSpans: [{
      spans: [
        { traceId: ids(HEX32), spanId: ids(HEX16), name: 'ok span', kind: 2, startTimeUnixNano: nanos(now - 500), endTimeUnixNano: nanos(now - 100), status: { code: 1 } },
        { traceId: ids(HEX32), spanId: ids('1111111111111111'), parentSpanId: ids(HEX16), name: 'error span', kind: 3, startTimeUnixNano: nanos(now - 400), endTimeUnixNano: nanos(now - 300), status: { code: 2, message: 'x' } },
        { traceId: ids(HEX32), name: 'no span id', startTimeUnixNano: nanos(now - 400), endTimeUnixNano: nanos(now - 300) },
      ],
    }],
  }],
})
const otlpMetrics = {
  resourceMetrics: [{
    resource: { attributes: [kv('service.name', { stringValue: 'checkout' })] },
    scopeMetrics: [{
      metrics: [
        { name: 'http.server.duration', gauge: { dataPoints: [{ timeUnixNano: nanos(now - 100), asDouble: 12.5, attributes: [kv('route', { stringValue: '/cart' }), kv('user_id', { stringValue: 'u-1' })] }] } },
        { name: 'requests', sum: { dataPoints: [{ timeUnixNano: nanos(now - 100), asInt: '3', attributes: [kv('user_id', { stringValue: 'u-2' })] }] } },
      ],
    }],
  }],
}

// ---- the run --------------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('building…')
  execFileSync('go', ['build', '-o', 'bin/ibrahim-ingest', './cmd/ingest'], { cwd: goDir, stdio: 'inherit' })
  await seed()
  await startIngest()
  startWorker()

  console.log('\nhealth')
  same('GET /healthz', await (await fetch(`${BASE}/healthz`)).json(), { ok: true })
  const ready = await fetch(`${BASE}/readyz`)
  same('GET /readyz', [ready.status, await ready.json()], [200, { ready: true, checks: { db: true, queueDepth: 0, saturated: false } }])
  const missing = await fetch(`${BASE}/api/v1/nope?x=1`)
  same('unknown route', [missing.status, await missing.json()], [404, { error: { code: 'not_found', message: 'Route GET /api/v1/nope?x=1 not found' } }])
  check('GET on a POST route is 404', (await fetch(`${BASE}/v1/logs`)).status === 404)

  console.log('\ncredentials')
  const denied: Array<[string, string | null, number, string, string]> = [
    ['no credential', null, 401, 'unauthorized', 'Ingest credential required'],
    ['unknown agent token', 'ibragent_nope', 401, 'unauthorized', 'Invalid agent token'],
    ['unknown api token', 'ibr_nope', 401, 'unauthorized', 'Invalid token'],
    ['revoked api token', revokedToken, 401, 'unauthorized', 'Invalid token'],
    ['expired api token', expiredToken, 401, 'unauthorized', 'Token expired'],
    ['token without the scope', noScopeToken, 403, 'insufficient_role', 'Token missing scope ingest:telemetry'],
    ['unrecognised credential', 'sk_other', 401, 'unauthorized', 'Unrecognised ingest credential'],
  ]
  for (const [name, auth, status, code, message] of denied) {
    const res = await postJson('/api/v1/telemetry/logs', [{ log: 'x' }], auth)
    same(name, [res.status, await res.json()], [status, { error: { code, message } }])
  }
  const grpcDenied = await grpcExport('logs', encodeOtlpRequest('logs', otlpLogs(b64)), null)
  same('gRPC without a credential', [grpcDenied.code, grpcDenied.details], [grpc.status.UNAUTHENTICATED, 'Ingest credential required'])
  const grpcForbidden = await grpcExport('logs', encodeOtlpRequest('logs', otlpLogs(b64)), noScopeToken)
  check('gRPC without the scope is PERMISSION_DENIED', grpcForbidden.code === grpc.status.PERMISSION_DENIED)

  console.log('\nplain log batch')
  let res = await postJson('/api/v1/telemetry/logs', [...rawRecords, { log: 5 }, 'junk'])
  same('JSON array → 202 with counts', [res.status, await res.json()], [202, { accepted: 5, dropped: 2 }])
  let [job] = await nextJobs(1)
  same('job name', job!.name, 'logs')
  same('job opts', sorted(job!.opts), sorted({ attempts: 6, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true, removeOnFail: { age: 86400, count: 50 } }))
  same('job meta + signal', [job!.data.meta.workspaceId, job!.data.signal, 'stream' in job!.data], [ws, 'logs', false])
  check('job enqueuedAt is an ISO instant', iso(Date.parse(job!.data.meta.enqueuedAt)) === job!.data.meta.enqueuedAt)
  same('documents match the TypeScript normalizer (agent token)', job!.data.docs, expectRaw(rawRecords, agentCtx))

  res = await post('/api/v1/telemetry/logs', rawRecords.map((r) => JSON.stringify(r)).join('\n') + '\n{broken\n', { 'content-type': 'application/x-ndjson' }, wsToken)
  same('NDJSON → 202', [res.status, await res.json()], [202, { accepted: 5, dropped: 0 }])
  ;[job] = await nextJobs(1)
  same('documents match (workspace token, nodeId null)', job!.data.docs, expectRaw(rawRecords, directCtx))

  const gz = gzipSync(JSON.stringify({ records: rawRecords }))
  res = await post('/api/v1/telemetry/logs', gz, { 'content-type': 'application/json; charset=utf-8', 'content-encoding': 'gzip' })
  same('gzip + { records } → 202', [res.status, await res.json()], [202, { accepted: 5, dropped: 0 }])
  ;[job] = await nextJobs(1)
  same('documents match (gzip)', job!.data.docs, expectRaw(rawRecords, agentCtx))

  console.log('\nbody handling')
  res = await post('/api/v1/telemetry/logs', '{nope', { 'content-type': 'application/json' })
  check('malformed JSON → 400 bad_request', res.status === 400 && (await res.json()).error.code === 'bad_request')
  res = await post('/api/v1/telemetry/logs', '', { 'content-type': 'application/json' })
  check('empty JSON body → 400', res.status === 400)
  res = await post('/api/v1/telemetry/logs', '<x/>', { 'content-type': 'application/xml' })
  check('unsupported media type → 415', res.status === 415 && (await res.json()).error.code === 'bad_request')
  res = await post('/api/v1/telemetry/logs', Buffer.from('not gzip'), { 'content-type': 'application/json', 'content-encoding': 'gzip' })
  check('corrupt gzip → 400', res.status === 400)
  res = await post('/v1/logs', Buffer.from('ffffffff', 'hex'), { 'content-type': 'application/x-protobuf' })
  const invalid = await res.json()
  check('invalid protobuf → 400 invalid_protobuf', res.status === 400 && invalid.error.code === 'invalid_protobuf' && invalid.error.message === 'Body is not a valid ExportLogsServiceRequest' && typeof invalid.error.details.reason === 'string', invalid)
  res = await post('/v1/logs', Buffer.from('ffffffff', 'hex'), { 'content-type': 'application/x-protobuf' }, 'ibr_nope')
  check('invalid protobuf from an unknown caller is 401, not 400 (auth before decode)', res.status === 401)

  console.log('\nOTLP/HTTP')
  res = await postJson('/api/v1/otlp/v1/logs', otlpLogs((h) => h))
  same('JSON logs → 202', [res.status, await res.json()], [202, { accepted: 2, dropped: 0 }])
  ;[job] = await nextJobs(1)
  same('documents match (OTLP JSON logs)', job!.data.docs, normalizeOtlpLogs(otlpLogs((h) => h), agentCtx))

  res = await postJson('/v1/traces', otlpTraces((h) => h), wsToken)
  same('JSON traces at the root path → 202, one span unshaped', [res.status, await res.json()], [202, { accepted: 2, dropped: 1 }])
  ;[job] = await nextJobs(1)
  same('documents match (OTLP JSON traces)', job!.data.docs, normalizeOtlpTraces(otlpTraces((h) => h), directCtx))

  let bytes = encodeOtlpRequest('logs', otlpLogs(b64))
  res = await post('/v1/logs', bytes, { 'content-type': 'application/x-protobuf' })
  same('protobuf logs → 200, empty body', [res.status, res.headers.get('content-type'), (await res.arrayBuffer()).byteLength], [200, 'application/x-protobuf', 0])
  ;[job] = await nextJobs(1)
  same('documents match (OTLP protobuf logs)', job!.data.docs, normalizeOtlpLogs(decodeOtlp('logs', bytes), agentCtx))

  bytes = encodeOtlpRequest('traces', otlpTraces(b64))
  res = await post('/api/v1/otlp/v1/traces', gzipSync(bytes), { 'content-type': 'application/x-protobuf', 'content-encoding': 'gzip' })
  const partial = decodeOtlpResponse('traces', new Uint8Array(await res.arrayBuffer()))
  same('protobuf traces (gzip) → partial_success', [res.status, partial], [200, { partialSuccess: { rejectedSpans: '1', errorMessage: '1 record(s) could not be shaped into a document (a span needs both a trace id and a span id)' } }])
  ;[job] = await nextJobs(1)
  same('documents match (OTLP protobuf traces)', job!.data.docs, normalizeOtlpTraces(decodeOtlp('traces', bytes), agentCtx))

  console.log('\nOTLP/gRPC')
  bytes = encodeOtlpRequest('logs', otlpLogs(b64))
  let call = await grpcExport('logs', bytes)
  same('logs export → OK, empty response', [call.code, call.body?.length], [0, 0])
  ;[job] = await nextJobs(1)
  same('documents match (gRPC logs)', job!.data.docs, normalizeOtlpLogs(decodeOtlp('logs', bytes), agentCtx))
  bytes = encodeOtlpRequest('traces', otlpTraces(b64))
  call = await grpcExport('traces', bytes, wsToken, true)
  same('traces export (gzip) → partial_success', [call.code, decodeOtlpResponse('traces', call.body!).partialSuccess?.rejectedSpans], [0, '1'])
  ;[job] = await nextJobs(1)
  same('documents match (gRPC traces)', job!.data.docs, normalizeOtlpTraces(decodeOtlp('traces', bytes), directCtx))
  call = await grpcExport('logs', Buffer.from('ffffffff', 'hex'))
  same('malformed message → INVALID_ARGUMENT', [call.code, call.details], [grpc.status.INVALID_ARGUMENT, 'Body is not a valid ExportLogsServiceRequest'])

  console.log('\nworkspace policy (limits row, drop rules, sampling)')
  await sql`INSERT INTO ibrahim.workspace_limits (id, workspace_id, log_retention_tier) VALUES (${uuidv7()}, ${ws}, '7d')`
  await sql`INSERT INTO ibrahim.telemetry_drop_labels (id, workspace_id, metric_pattern, label_key) VALUES (${uuidv7()}, ${ws}, 'http.server.*', 'user_id')`
  await sql`INSERT INTO ibrahim.telemetry_sampling (id, workspace_id, trace_percent) VALUES (${uuidv7()}, ${ws}, 0)`

  res = await postJson('/api/v1/telemetry/logs', [rawRecords[0]])
  await res.json()
  ;[job] = await nextJobs(1)
  same('log retention tier travels with the job', job!.data.stream, 'ibrahim-logs-7d')

  res = await postJson('/v1/traces', otlpTraces((h) => h), wsToken)
  same('direct traces at 0% keep only the error span', [res.status, await res.json()], [202, { accepted: 1, dropped: 1, sampled: 1 }])
  ;[job] = await nextJobs(1)
  same('kept span is stamped sample_rate 1', [job!.data.docs.length, job!.data.docs[0].name, job!.data.docs[0].attributes.sample_rate], [1, 'error span', 1])
  res = await postJson('/v1/traces', otlpTraces((h) => h), agentToken)
  same('agent traces are never sampled on the plane', [res.status, await res.json()], [202, { accepted: 2, dropped: 1 }])
  await nextJobs(1)

  res = await postJson('/v1/metrics', otlpMetrics, wsToken)
  same('metrics → 202', [res.status, await res.json()], [202, { accepted: 2, dropped: 0 }])
  ;[job] = await nextJobs(1)
  const wantMetrics = normalizeOtlpMetrics(otlpMetrics, directCtx)
  delete (wantMetrics[0]!.labels as Record<string, unknown>).user_id
  same('drop rule stripped the label on the matching metric only', job!.data.docs, wantMetrics)
  const day = iso(Date.now()).slice(0, 10).replace(/-/g, '')
  const card = `tel:card:${ws}:${day}`
  same('cardinality keys', [
    (await redis.smembers(`${card}:metrics`)).sort(), await redis.pfcount(`${card}:all`), (await redis.smembers(`${card}:l:requests`)).sort(),
    await redis.lrange(`${card}:s:requests:user_id`, 0, -1), await redis.ttl(`${card}:all`) > 0,
  ], [['http.server.duration', 'requests'], 2, ['kind', 'service', 'user_id'], ['u-2'], true])
  // the same series recorded by the TypeScript side must not move the estimate
  await redis.pfadd(`${card}:all`, ...wantMetrics.map((d) => seriesId(d.metric, d.labels)))
  same('series ids are the ids guards.ts computes', await redis.pfcount(`${card}:all`), 2)

  const usage = await redis.hgetall(`tel:usage:${ws}:${day}`)
  check('usage counters written', Number(usage['logs:records']) === 22 && Number(usage['traces:records']) === 9 && Number(usage['metrics:records']) === 2 && Number(usage.bytes) > 0, usage)
  check('gzip is metered by decoded size', Number(usage['logs:bytes']) > gz.length, usage)

  console.log('\nBullMQ interop')
  await sleep(200)
  same('completed jobs are removed (removeOnComplete), nothing failed', await new Queue('telemetry-ingest', { connection: redis, prefix: PREFIX }).getJobCounts('completed', 'failed', 'active', 'waiting'), { completed: 0, failed: 0, active: 0, waiting: 0, paused: 0 })
  const probe = new Queue('telemetry-ingest-node', { connection: redis, prefix: PREFIX })
  const nodeJob = await probe.add('logs', { x: 1 }, { attempts: 6, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: true, removeOnFail: { age: 86400, count: 50 } })
  await worker!.pause()
  await (await postJson('/api/v1/telemetry/logs', [rawRecords[0]])).json()
  const [waiting] = await redis.lrange(`${PREFIX}:telemetry-ingest:wait`, 0, -1)
  const goHash = await redis.hgetall(`${PREFIX}:telemetry-ingest:${waiting}`)
  const nodeHash = await redis.hgetall(`${PREFIX}:telemetry-ingest-node:${nodeJob.id}`)
  same('job hash has the fields BullMQ itself writes', Object.keys(goHash).sort(), Object.keys(nodeHash).sort())
  same('job opts are stored as BullMQ stores them', sorted(JSON.parse(goHash.opts!)), sorted(JSON.parse(nodeHash.opts!)))
  same('events stream', (await redis.xrevrange(`${PREFIX}:telemetry-ingest:events`, '+', '-', 'COUNT', 2)).map((e) => e[1][1]).sort(), ['added', 'waiting'])
  worker!.resume()
  await nextJobs(1)

  console.log('\nbatch splitting')
  await startIngest({ TELEMETRY_BATCH_MAX_DOCS: '100' })
  const many = Array.from({ length: 250 }, (_, i) => ({ log: `line ${i}`, '@timestamp': iso(now - i) }))
  res = await postJson('/api/v1/telemetry/logs', many)
  same('250 records → 202', [res.status, await res.json()], [202, { accepted: 250, dropped: 0 }])
  const split = await nextJobs(3)
  same('three jobs of 100/100/50, in order', split.map((j) => [j.data.docs.length, j.data.docs[0].body]), [[100, 'line 0'], [100, 'line 100'], [50, 'line 200']])

  console.log('\nenforced limits')
  await sql`UPDATE ibrahim.workspace_limits SET telemetry_records_per_second = 5 WHERE workspace_id = ${ws}`
  await redis.del(`tel:rl:${ws}:logs:records`, `tel:rl:${ws}:logs:bytes`)
  await startIngest({ TELEMETRY_ENFORCE_LIMITS: '1', TELEMETRY_RATE_BURST_SECONDS: '1' })
  res = await postJson('/api/v1/telemetry/logs', many.slice(0, 5))
  check('a batch inside the bucket is admitted', res.status === 202)
  await nextJobs(1)
  res = await postJson('/api/v1/telemetry/logs', many.slice(0, 5))
  const limited = await res.json()
  check('the next one is 429 ingest_rate_limited with Retry-After', res.status === 429 && limited.error.code === 'ingest_rate_limited' && Number(res.headers.get('retry-after')) >= 1 && /^Ingest rate limit for logs reached — retry in \d+s$/.test(limited.error.message), [res.status, res.headers.get('retry-after'), limited])
  call = await grpcExport('logs', encodeOtlpRequest('logs', otlpLogs(b64)))
  check('gRPC answers RESOURCE_EXHAUSTED with a RetryInfo detail', call.code === grpc.status.RESOURCE_EXHAUSTED && (decodeRetryDelaySeconds(call.metadata!.get('grpc-status-details-bin')[0] as Buffer) ?? 0) >= 1, [call.code, call.details])
  check('the refusal was counted', Number((await redis.hgetall(`tel:usage:${ws}:${day}`))['refused:ingest_rate_limited:logs']) >= 1)
  res = await postJson('/v1/metrics', otlpMetrics)
  check('another signal of the same workspace is unaffected', res.status === 202)
  await nextJobs(1)

  console.log('\nshedding')
  await worker!.close()
  worker = null
  await startIngest({ TELEMETRY_QUEUE_MAX: '100' })
  const backlog = new Queue('telemetry-ingest', { connection: redis, prefix: PREFIX })
  await backlog.addBulk(Array.from({ length: 100 }, () => ({ name: 'logs', data: {} })))
  await sleep(1100) // the depth is cached for a second
  res = await postJson('/api/v1/telemetry/logs', [rawRecords[0]])
  same('queue at the ceiling → 429 ingest_overloaded', [res.status, res.headers.get('retry-after'), await res.json()], [429, '15', { error: { code: 'ingest_overloaded', message: 'Ingest queue is saturated — retry shortly' } }])
  res = await post('/v1/logs', encodeOtlpRequest('logs', otlpLogs(b64)), { 'content-type': 'application/x-protobuf' })
  check('protobuf gets the same 429', res.status === 429 && res.headers.get('retry-after') === '15')
  call = await grpcExport('logs', encodeOtlpRequest('logs', otlpLogs(b64)))
  same('gRPC → UNAVAILABLE', [call.code, call.details], [grpc.status.UNAVAILABLE, 'Ingest queue is saturated — retry shortly'])
  const saturated = await fetch(`${BASE}/readyz`)
  same('readyz stays 200 and says so', [saturated.status, (await saturated.json()).checks], [200, { db: true, queueDepth: 100, saturated: true }])
  same('nothing was enqueued while shedding', await backlog.getWaitingCount(), 100)
}

try {
  await main()
} catch (err) {
  failures++
  console.error('\ne2e aborted:', err)
  console.error(procLog.slice(-3000))
} finally {
  await stopIngest()
  await worker?.close()
  grpcClient.close()
  await cleanup().catch((err) => console.error('cleanup failed', err))
  await sql.end({ timeout: 5 })
  redis.disconnect()
}
console.log(failures ? `\n${failures} of ${checks} checks FAILED` : `\nall ${checks} checks passed`)
process.exit(failures ? 1 : 0)
