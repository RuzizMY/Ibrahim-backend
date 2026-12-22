/**
 * End-to-end check of the Go telemetry worker (`cmd/worker`) against the things it has to
 * interoperate with: jobs added by the installed `bullmq`, a Node BullMQ Worker sharing
 * the queue, the TypeScript enrichment code, Postgres and Redis. Elasticsearch is a small
 * HTTP server in this file, so it can be made to fail, hang or reject on cue.
 *
 *   cd ibrahim-service
 *   NODE_ENV=test npx tsx --tsconfig tsconfig.runtime.json ibrahim-ingest-go/testdata/e2e-worker.ts
 *
 * LOCAL ONLY — it seeds (and removes) a workspace, a node and an application, and refuses
 * any non-localhost database. Jobs live under their own BullMQ prefix. The discovery
 * window is a global Redis key, so on a machine with a dev worker running, that worker's
 * pending observations are flushed by this run (written to the same table they were
 * headed for).
 *
 * Run it after upgrading `bullmq`: this is what proves the Go consumer still agrees with
 * the scripts a Node worker runs.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Queue, QueueEvents, Worker } from 'bullmq'
import { Redis } from 'ioredis'
import postgres from 'postgres'
import { v7 as uuidv7 } from 'uuid'
import { enrichApplicationIdentity, enrichContainerNames } from '../../src/modules/telemetry/enrich.js'
import { normalizeOtlpMetrics, normalizeOtlpTraces, normalizeRawLog } from '../../src/modules/telemetry/normalize.js'
import type { LogDocument, TraceDocument } from '../../src/modules/telemetry/schemas.js'
import { closeDb } from '../../src/db/index.js'

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://localhost:5432/ibrahim'
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379'
for (const url of [DATABASE_URL, REDIS_URL]) {
  const host = new URL(url).hostname
  if (host !== 'localhost' && host !== '127.0.0.1') throw new Error(`e2e is local-only; refusing to touch ${host}`)
}

const goDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const ES_PORT = 19200
const HEALTH_PORT = 13002
const PREFIX = `e2egow${Date.now()}`
const QUEUE = 'telemetry-ingest'

const sql = postgres(DATABASE_URL, { max: 2, onnotice: () => {} })
const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: null })
const connection = () => new Redis(REDIS_URL, { maxRetriesPerRequest: null })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let failures = 0
let checks = 0
function check(name: string, ok: boolean, detail?: unknown): void {
  checks++
  if (ok) return void console.log(`  ok   ${name}`)
  failures++
  console.log(`  FAIL ${name}${detail === undefined ? '' : `\n         ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}
const same = (name: string, got: unknown, want: unknown) => {
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)]
  check(name, g === w, g === w ? undefined : `got  ${g?.slice(0, 700)}\n         want ${w?.slice(0, 700)}`)
}
async function until(what: string, fn: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await fn()) return
    await sleep(25)
  }
  throw new Error(`timed out waiting for ${what}\n${procLog.slice(-1500)}`)
}

// ---- a stand-in Elasticsearch ---------------------------------------------------------------

interface Bulk {
  index: string
  docs: string[] // the document lines, verbatim
  at: number
}
const bulks: Bulk[] = []
/** what the next bulk requests to a telemetry index get; self-metrics are always accepted */
let esMode: 'ok' | 'unavailable' | 'hang' | 'slow' | 'reject-first' = 'ok'
let esSlowMs = 0
let esRequests = 0
const hanging = new Set<IncomingMessage>()

const es = createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', async () => {
    const url = new URL(req.url ?? '/', 'http://x')
    const index = decodeURIComponent(url.pathname.split('/')[1] ?? '')
    const lines = Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean)
    const docs = lines.filter((_, i) => i % 2 === 1)
    const selfMetric = docs.length > 0 && docs.every((d) => d.includes('"serviceId":"telemetry-ingest"'))
    const mode = selfMetric ? 'ok' : esMode
    if (!selfMetric) esRequests++
    if (mode === 'unavailable') {
      res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"es is down"}')
      return
    }
    if (mode === 'hang') {
      hanging.add(req)
      return
    }
    if (mode === 'slow') await sleep(esSlowMs)
    bulks.push({ index, docs, at: Date.now() })
    res.writeHead(200, { 'content-type': 'application/json' })
    if (mode === 'reject-first') {
      res.end(JSON.stringify({ errors: true, items: [{ create: { error: { type: 'mapper_parsing_exception', reason: 'bad field' } } }] }))
    } else {
      res.end('{"errors":false}')
    }
  })
})
const telemetryBulks = () => bulks.filter((b) => !b.docs.every((d) => d.includes('"serviceId":"telemetry-ingest"')))

// ---- fixtures -------------------------------------------------------------------------------

const ws = uuidv7()
const nodeId = uuidv7()
const appId = uuidv7()
const CONTAINER = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

async function seed(): Promise<void> {
  await sql`INSERT INTO ibrahim.workspaces (id, name, slug) VALUES (${ws}, 'e2e-go-worker', ${'e2e-gow-' + ws})`
  const containers = [{ id: CONTAINER.slice(0, 12), name: 'checkout-api', image: 'registry/checkout:1.4' }, { id: 'ffffffffffff', name: '', image: '' }]
  await sql`INSERT INTO ibrahim.infra_nodes (id, workspace_id, name, containers) VALUES (${nodeId}, ${ws}, 'e2e-gow-node', ${sql.json(containers)})`
  await sql`INSERT INTO ibrahim.applications (id, workspace_id, slug, name) VALUES (${appId}, ${ws}, 'checkout-api', 'Checkout API')`
}

async function cleanup(): Promise<void> {
  await sql`DELETE FROM ibrahim.telemetry_services WHERE workspace_id = ${ws}`
  await sql`DELETE FROM ibrahim.applications WHERE id = ${appId}`
  await sql`DELETE FROM ibrahim.infra_nodes WHERE id = ${nodeId}`
  await sql`DELETE FROM ibrahim.workspaces WHERE id = ${ws}`
  for (const pattern of [`${PREFIX}:*`, `rt:stream:telemetry-logs:${ws}`]) {
    const keys = await redis.keys(pattern)
    if (keys.length) await redis.del(...keys)
  }
}

// ---- the Go process -------------------------------------------------------------------------

let proc: ChildProcess | null = null
let procLog = ''

async function startWorker(env: Record<string, string> = {}): Promise<void> {
  await stopWorker()
  procLog = ''
  proc = spawn(join(goDir, 'bin/ibrahim-telemetry-worker'), [], {
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      DATABASE_URL,
      REDIS_URL,
      ES_URL: `http://127.0.0.1:${ES_PORT}`,
      BULLMQ_PREFIX: PREFIX,
      TELEMETRY_WORKER_HEALTH_PORT: String(HEALTH_PORT),
      TELEMETRY_DISCOVERY_INTERVAL_MS: '5000',
      TELEMETRY_TAIL_MAX_PER_SECOND: '3',
      LOG_LEVEL: 'debug',
      ...env,
    },
  })
  proc.stdout?.on('data', (d) => (procLog += d))
  proc.stderr?.on('data', (d) => (procLog += d))
  await until('worker healthz', async () => {
    try {
      return (await fetch(`http://127.0.0.1:${HEALTH_PORT}/healthz`)).ok
    } catch {
      return false
    }
  })
}

async function stopWorker(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (!proc) return
  const done = new Promise((r) => proc!.once('exit', r))
  proc.kill(signal)
  await done
  proc = null
}

// ---- queue ----------------------------------------------------------------------------------

const queue = new Queue(QUEUE, { connection: redis, prefix: PREFIX })
const events = new QueueEvents(QUEUE, { connection: connection(), prefix: PREFIX })
const completed = new Map<string, unknown>()
const failed = new Map<string, string>()
const stalled: string[] = []
events.on('completed', ({ jobId, returnvalue }) => completed.set(jobId, typeof returnvalue === 'string' ? JSON.parse(returnvalue) : returnvalue))
events.on('failed', ({ jobId, failedReason }) => failed.set(jobId, failedReason))
events.on('stalled', ({ jobId }) => stalled.push(jobId))

/** the options `enqueueTelemetry` (queue.ts) puts on every job */
const JOB_OPTS = { attempts: 6, backoff: { type: 'exponential', delay: 2_000 }, removeOnComplete: true, removeOnFail: { age: 24 * 3600, count: 50 } }
const enqueue = async (signal: string, docs: unknown[], opts: Record<string, unknown> = JOB_OPTS, stream?: string) => {
  const job = await queue.add(signal, { meta: { workspaceId: ws, enqueuedAt: new Date().toISOString() }, signal, docs, ...(stream ? { stream } : {}) }, opts)
  return job.id!
}

// ---- documents ------------------------------------------------------------------------------

const now = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const nanos = (ms: number) => `${BigInt(ms) * 1_000_000n}`
const agentCtx = { workspaceId: ws, nodeId, receivedAt: now }
const directCtx = { workspaceId: ws, nodeId: null, receivedAt: now }
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))

const logDocs = (): LogDocument[] => [
  // a docker json-file line: knows its container id (from the path) and nothing else
  normalizeRawLog({ log: 'order placed', '@timestamp': iso(now - 1000), source: 'docker', sourcePath: `/var/lib/docker/containers/${CONTAINER}/${CONTAINER}-json.log` }, agentCtx),
  // already named by its collector config; still has no appId
  normalizeRawLog({ log: 'ünïcödé 😀 "q" \\ line', '@timestamp': iso(now - 2000), ibr_service_name: 'checkout-api', ibr_environment: 'prod' }, agentCtx),
  // an unknown container on the same node, and a service no application claims
  normalizeRawLog({ log: 'x', '@timestamp': iso(now - 3000), 'container.id': 'eeeeeeeeeeee', ibr_service_name: 'unclaimed' }, agentCtx),
  normalizeRawLog({ log: 'no identity at all', '@timestamp': iso(now - 4000) }, directCtx),
]
const traceDocs = (): TraceDocument[] =>
  normalizeOtlpTraces({
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }, { key: 'deployment.environment', value: { stringValue: 'prod' } }] },
      scopeSpans: [{ spans: [{ traceId: '5b8efff798038103d269b633813fc60c', spanId: 'eee19b7ec3c1b174', name: 'GET /cart', kind: 2, startTimeUnixNano: nanos(now - 500), endTimeUnixNano: nanos(now - 100) }] }],
    }],
  }, directCtx)
const metricDocs = () =>
  normalizeOtlpMetrics({
    resourceMetrics: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }, { key: 'env', value: { stringValue: 'prod' } }] },
      scopeMetrics: [{ metrics: [{ name: 'http.server.duration', gauge: { dataPoints: [{ timeUnixNano: nanos(now - 100), asDouble: 12.5 }] } }] }],
    }],
  }, agentCtx)

/** what the TypeScript worker would send to Elasticsearch for these documents */
async function expectLines(signal: 'logs' | 'traces' | 'metrics', docs: unknown[]): Promise<string[]> {
  const copy = clone(docs) as Array<LogDocument | TraceDocument>
  if (signal === 'logs') await enrichContainerNames(copy as LogDocument[])
  if (signal === 'logs' || signal === 'traces') await enrichApplicationIdentity(ws, copy)
  return copy.map((d) => JSON.stringify(d))
}

// ---- the run --------------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('building…')
  execFileSync('go', ['build', '-o', 'bin/ibrahim-telemetry-worker', './cmd/worker'], { cwd: goDir, stdio: 'inherit' })
  await new Promise<void>((r) => es.listen(ES_PORT, '127.0.0.1', r))
  await seed()
  await events.waitUntilReady()

  console.log('\nbulk write')
  // enqueued BEFORE the worker exists: it must pick up what is already waiting
  const logs = logDocs()
  const logJob = await enqueue('logs', logs)
  await startWorker()
  same('healthz', await (await fetch(`http://127.0.0.1:${HEALTH_PORT}/healthz`)).json(), { status: 'ok', role: 'telemetry', db: true })
  await until('log job', () => completed.has(logJob))
  same('return value', completed.get(logJob), { indexed: 4, failed: 0 })
  let [bulk] = telemetryBulks()
  same('logs go to ibrahim-logs', bulk!.index, 'ibrahim-logs')
  const wantLogs = await expectLines('logs', logs)
  same('documents are what the TypeScript worker would write (container + application enrichment)', bulk!.docs, wantLogs)
  const enriched = JSON.parse(bulk!.docs[0]!)
  same('docker line got its name, image, app and service', [enriched['container.name'], enriched['container.image'], enriched.appId, enriched['service.name']], ['checkout-api', 'registry/checkout:1.4', appId, 'checkout-api'])
  check('job removed on completion', (await queue.getJob(logJob)) === undefined)

  const traces = traceDocs()
  const metrics = metricDocs()
  const tierJob = await enqueue('logs', [logs[3]], JOB_OPTS, 'ibrahim-logs-7d')
  const traceJob = await enqueue('traces', traces)
  const metricJob = await enqueue('metrics', metrics)
  await until('three jobs', () => completed.has(tierJob) && completed.has(traceJob) && completed.has(metricJob))
  const byIndex = (index: string) => telemetryBulks().filter((b) => b.index === index)
  same('retention tier stream is honoured', byIndex('ibrahim-logs-7d').map((b) => b.docs), [await expectLines('logs', [logs[3]])])
  same('traces go to ibrahim-traces, with the application bound', byIndex('ibrahim-traces').map((b) => b.docs), [await expectLines('traces', traces)])
  same('metrics go to ibrahim-metrics untouched', byIndex('ibrahim-metrics').map((b) => b.docs), [metrics.map((d) => JSON.stringify(d))])
  const hostile = await enqueue('logs', [logs[3]], JOB_OPTS, 'some-other-index')
  await until('hostile stream job', () => completed.has(hostile))
  check('a stream that is not an ibrahim-logs tier is ignored', telemetryBulks().at(-1)!.index === 'ibrahim-logs')

  await until('self metrics', () => bulks.filter((b) => b.docs[0]?.includes('"serviceId":"telemetry-ingest"')).length >= 5)
  const self = bulks.find((b) => b.docs[0]?.includes('"serviceId":"telemetry-ingest"'))!
  const points = self.docs.map((d) => JSON.parse(d))
  same('self-observability points', [self.index, points.map((p) => p.metric), points[0].workspaceId, points[0].labels, points[0].value, points[2].value],
    ['ibrahim-metrics', ['telemetry.ingest.documents', 'telemetry.ingest.rejected', 'telemetry.ingest.batchSize', 'telemetry.ingest.bulkLatencyMs'], ws, { kind: 'ingest', signal: 'logs' }, 4, 4])

  console.log('\nlive tail')
  const stream = await redis.xrange(`rt:stream:telemetry-logs:${ws}`, '-', '+')
  check('tail is capped at TELEMETRY_TAIL_MAX_PER_SECOND per batch', stream.length >= 3 && stream.length <= 6, stream.length)
  const first = Object.fromEntries([[stream[0]![1][0], stream[0]![1][1]], [stream[0]![1][2], stream[0]![1][3]]])
  const d = JSON.parse(wantLogs[0]!)
  same('tail entry is the trimmed line', [first.type, JSON.parse(first.data!)], ['log', {
    '@timestamp': d['@timestamp'], severity: d.severity, body: d.body, 'service.name': d['service.name'], 'container.name': d['container.name'],
    nodeId: d.nodeId, trace_id: null, source: d.source,
  }])
  const sub = connection()
  const heard: string[] = []
  await sub.subscribe(`rt:chan:telemetry-logs:${ws}`)
  sub.on('message', (_c, m) => heard.push(m))
  await sleep(1100) // a fresh one-second budget
  const tailJob = await enqueue('logs', [logs[1]])
  await until('tail publish', () => heard.length >= 1 && completed.has(tailJob))
  const live = JSON.parse(heard[0]!)
  check('published live with the stream id as the event id', live.type === 'log' && /^\d+-\d+$/.test(live.id) && JSON.parse(live.data).body === logs[1]!.body, live)
  sub.disconnect()

  console.log('\nservice discovery')
  await until('discovery flush', async () => (await sql`SELECT 1 FROM ibrahim.telemetry_services WHERE workspace_id = ${ws}`).length >= 2, 12_000)
  const rows = await sql`SELECT name, environment, signals, node_ids, first_seen_at, last_seen_at FROM ibrahim.telemetry_services WHERE workspace_id = ${ws} ORDER BY name, environment`
  same('detected services', rows.map((r) => [r.name, r.environment, Object.keys(r.signals).sort(), r.node_ids]), [
    // the docker line had no environment; the named line and the spans said prod
    ['checkout-api', 'production', ['logs', 'metrics', 'traces'], [nodeId]],
    ['checkout-api', 'unknown', ['logs'], [nodeId]],
    ['unclaimed', 'unknown', ['logs'], [nodeId]],
  ])
  check('signal timestamps are ISO instants', rows.every((r) => Object.values(r.signals as Record<string, string>).every((at) => iso(Date.parse(at)) === at)))
  const firstSeen = rows[0]!.first_seen_at as Date
  const lastSeen = rows[0]!.last_seen_at as Date
  await sleep(5200) // past the per-process suppression window
  const again = await enqueue('logs', [logs[1]])
  await until('second observation', () => completed.has(again))
  await until('second flush', async () => ((await sql`SELECT last_seen_at FROM ibrahim.telemetry_services WHERE workspace_id = ${ws} AND name = 'checkout-api' AND environment = 'production'`)[0]!.last_seen_at as Date) > lastSeen, 12_000)
  const [after] = await sql`SELECT first_seen_at, signals FROM ibrahim.telemetry_services WHERE workspace_id = ${ws} AND name = 'checkout-api' AND environment = 'production'`
  check('a later window refreshes last_seen, keeps first_seen and the other signals', (after!.first_seen_at as Date).getTime() === firstSeen.getTime() && Object.keys(after!.signals).length === 3, after)

  console.log('\npartial rejection')
  esMode = 'reject-first'
  const partial = await enqueue('logs', logs)
  await until('partial job', () => completed.has(partial))
  same('per-document rejections are counted, not retried', completed.get(partial), { indexed: 3, failed: 1 })
  esMode = 'ok'

  console.log('\nretry with backoff')
  esMode = 'unavailable'
  esRequests = 0
  const retryOpts = { ...JOB_OPTS, attempts: 4, backoff: { type: 'exponential', delay: 300 } }
  const retried = await enqueue('logs', [logs[3]], retryOpts)
  await until('first failure', () => esRequests >= 1)
  await until('job delayed', async () => (await queue.getJob(retried))?.attemptsMade === 1)
  let job = (await queue.getJob(retried))!
  same('failed attempt is delayed with exponential backoff, reason and stack kept', [await job.getState(), job.delay, job.failedReason.includes('503'), job.stacktrace.length], ['delayed', 300, true, 1])
  await until('second failure', () => esRequests >= 2)
  await until('second delay', async () => (await queue.getJob(retried))?.attemptsMade === 2)
  same('second delay doubles', (await queue.getJob(retried))!.delay, 600)
  esMode = 'ok'
  await until('retried job completes', () => completed.has(retried), 5000)
  check('retried job wrote once and is gone', esRequests === 3 && (await queue.getJob(retried)) === undefined, esRequests)

  console.log('\nretries exhausted')
  esMode = 'unavailable'
  const doomed = await enqueue('logs', [logs[3]], { ...JOB_OPTS, attempts: 2, backoff: { type: 'fixed', delay: 100 } })
  await until('final failure', () => failed.has(doomed) && failed.get(doomed) !== undefined, 5000)
  await until('job in failed set', async () => (await (await queue.getJob(doomed))?.getState()) === 'failed')
  job = (await queue.getJob(doomed))!
  same('job is kept as failed with both attempts recorded', [job.attemptsMade, job.stacktrace.length, job.failedReason.includes('503'), typeof job.finishedOn], [2, 2, true, 'number'])
  esMode = 'ok'

  console.log('\nlock renewal')
  await startWorker({ BULLMQ_LOCK_DURATION_MS: '1000', BULLMQ_STALLED_INTERVAL_MS: '1000' })
  esMode = 'slow'
  esSlowMs = 3500
  const before = telemetryBulks().length
  const stalledBefore = stalled.length
  const long = await enqueue('logs', [logs[3]])
  await until('long job', () => completed.has(long), 8000)
  check('a job longer than three lock durations is written once and never stalls', telemetryBulks().length === before + 1 && stalled.length === stalledBefore, [telemetryBulks().length - before, stalled.slice(stalledBefore)])
  esMode = 'ok'

  console.log('\nstalled recovery')
  esMode = 'hang'
  const orphan = await enqueue('logs', [logs[3]])
  await until('orphan active', async () => (await (await queue.getJob(orphan))?.getState()) === 'active')
  await stopWorker('SIGKILL') // dies holding the lock
  for (const req of hanging) req.destroy()
  hanging.clear()
  esMode = 'ok'
  await startWorker({ BULLMQ_LOCK_DURATION_MS: '1000', BULLMQ_STALLED_INTERVAL_MS: '1000' })
  await until('orphan recovered', () => completed.has(orphan), 10_000)
  check('a job whose worker was killed is detected as stalled and completed by the next worker', stalled.includes(orphan), stalled)

  console.log('\ngraceful shutdown')
  esMode = 'slow'
  esSlowMs = 1200
  const inFlight = await enqueue('logs', [logs[3]])
  await until('in-flight active', async () => (await (await queue.getJob(inFlight))?.getState()) === 'active')
  await stopWorker('SIGTERM')
  check('SIGTERM waits for the job in hand', completed.has(inFlight) || (await until('late event', () => completed.has(inFlight), 1000).then(() => true, () => false)))
  esMode = 'ok'

  console.log('\nsharing the queue with a Node worker')
  await startWorker()
  const byNode = new Set<string>()
  const node = new Worker(QUEUE, async (j) => { byNode.add(j.id!); await sleep(5); return { indexed: 1, failed: 0 } }, { connection: connection(), prefix: PREFIX, concurrency: 5 })
  const mark = telemetryBulks().length
  const ids: string[] = []
  const total = 300
  await queue.addBulk(Array.from({ length: total }, (_, i) => ({ name: 'logs', data: { meta: { workspaceId: ws, enqueuedAt: iso(Date.now()) }, signal: 'logs', docs: [{ ...logs[3], body: `shared ${i}` }] }, opts: JOB_OPTS }))).then((js) => ids.push(...js.map((j) => j.id!)))
  await until('all shared jobs', () => ids.every((id) => completed.has(id)), 20_000)
  const byGo = telemetryBulks().slice(mark).map((b) => JSON.parse(b.docs[0]!).body as string)
  check('every job was processed exactly once across both workers', byNode.size + byGo.length === total && new Set(byGo).size === byGo.length, { node: byNode.size, go: byGo.length })
  check('both workers took a share', byNode.size > 0 && byGo.length > 0, { node: byNode.size, go: byGo.length })
  same('queue is empty afterwards', await queue.getJobCounts('waiting', 'active', 'delayed', 'completed'), { waiting: 0, active: 0, delayed: 0, completed: 0, paused: 0 })
  await node.close()
}

try {
  await main()
} catch (err) {
  failures++
  console.error('\ne2e aborted:', err)
  console.error(procLog.slice(-3000))
} finally {
  await stopWorker()
  for (const req of hanging) req.destroy()
  es.close()
  await events.close()
  await queue.close().catch(() => {})
  await cleanup().catch((err) => console.error('cleanup failed', err))
  await sql.end({ timeout: 5 })
  await closeDb().catch(() => {})
  redis.disconnect()
}
console.log(failures ? `\n${failures} of ${checks} checks FAILED` : `\nall ${checks} checks passed`)
process.exit(failures ? 1 : 0)
