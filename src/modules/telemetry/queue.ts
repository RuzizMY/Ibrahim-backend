import type { Job } from 'bullmq'
import { pino } from 'pino'
import { config } from '../../config.js'
import { newId } from '../../lib/ids.js'
import { CAPPED_EXPONENTIAL } from '../../queue/backoff.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { recordDiscovery } from './discovery.js'
import { writeDlq } from './dlq.js'
import { enrichApplicationIdentity, enrichContainerNames } from './enrich.js'
import type { LogDocument, MetricDocument, TraceDocument } from './schemas.js'
import { bulkWrite, recordIngestMetrics, type TelemetrySignal } from './store.js'
import { publishTail } from './tail.js'

/**
 * PLAN_7 T0 — ingest → queue → Elasticsearch.
 *
 * The queue is the whole reason ingest cannot take the API down (§0, NFR 7.3): the
 * HTTP path does normalization and one `LPUSH`-equivalent, and an ES outage becomes a
 * growing queue plus a 429 at the door, never a 5xx on `/applications`.
 */

export type TelemetryDoc = LogDocument | TraceDocument | MetricDocument

const log = pino({ name: 'telemetry-queue', level: config.LOG_LEVEL })

// P1 — the capped-exponential retry type lives in src/queue/backoff.ts (every worker
// registers it); re-exported under the telemetry names.
export {
  CAPPED_EXPONENTIAL as TELEMETRY_BACKOFF_TYPE,
  cappedExponentialDelay as telemetryBackoffDelay,
  cappedExponentialStrategy as telemetryBackoffStrategy,
} from '../../queue/backoff.js'

/**
 * Split a request into jobs of at most TELEMETRY_BATCH_MAX_DOCS. One giant job would
 * hold a worker slot for the length of one bulk write and lose everything on a retry.
 */
export async function enqueueTelemetry(
  workspaceId: string,
  signal: TelemetrySignal,
  docs: TelemetryDoc[],
  /** O3b: a log retention tier stream; omitted for the default stream so old jobs and new look alike */
  stream?: string,
): Promise<number> {
  if (docs.length === 0) return 0
  // docs/CLICKHOUSE.md C1: every document gets its id HERE, before it is durable in the job, so a
  // retried job writes the same ids (a duplicate, not a second copy) and a `/logs?doc=<id>` link
  // made during the ES → ClickHouse dual write still resolves after the cutover. Not in the
  // normalizer, which stays a pure function of its input (JSON and protobuf must agree).
  docs = docs.map((doc) => (doc.id ? doc : { ...doc, id: newId() }))
  const queue = getQueue('telemetry-ingest')
  const enqueuedAt = new Date().toISOString()
  const jobs: Array<{ name: string; data: QueuePayloads['telemetry-ingest']; opts: Record<string, unknown> }> = []
  for (let i = 0; i < docs.length; i += config.TELEMETRY_BATCH_MAX_DOCS) {
    jobs.push({
      name: signal,
      data: {
        meta: { workspaceId, enqueuedAt },
        signal,
        docs: docs.slice(i, i + config.TELEMETRY_BATCH_MAX_DOCS),
        ...(stream ? { stream } : {}),
      },
      opts: {
        // the batch is already durable in Redis; retries exist to ride out an ES
        // outage, and the capped backoff is what stops a retry storm from being the
        // outage. Exhausted, the batch goes to the S3 DLQ (see processTelemetryIngest).
        attempts: config.TELEMETRY_JOB_ATTEMPTS,
        backoff: {
          type: CAPPED_EXPONENTIAL,
          delay: config.TELEMETRY_JOB_BACKOFF_MS,
          maxDelay: config.TELEMETRY_JOB_BACKOFF_MAX_MS,
        },
        // a job here CARRIES its documents (up to TELEMETRY_BATCH_MAX_DOCS of
        // them), so a kept job is megabytes, not a status row: a written batch is
        // dropped at once, and only a handful of failures stay to be looked at
        removeOnComplete: true,
        removeOnFail: { age: 24 * 3600, count: 50 },
      },
    })
  }
  await queue.addBulk(jobs as never)
  return docs.length
}

// ---- backpressure ------------------------------------------------------------------------

let depthCache = { value: 0, at: 0 }
const DEPTH_TTL_MS = 1_000

/**
 * Queue depth, cached for a second. Reading Redis once per ingest request would make
 * the backpressure check the most expensive thing in the hot path; a one-second-stale
 * depth is plenty when the threshold is tens of thousands of jobs.
 */
export async function telemetryQueueDepth(): Promise<number> {
  const now = Date.now()
  if (now - depthCache.at < DEPTH_TTL_MS) return depthCache.value
  const queue = getQueue('telemetry-ingest')
  const [waiting, delayed] = await Promise.all([queue.getWaitingCount(), queue.getDelayedCount()])
  depthCache = { value: waiting + delayed, at: now }
  return depthCache.value
}

export interface Backpressure {
  shed: boolean
  depth: number
  retryAfterSeconds: number
  /** present when the shed was for Redis memory rather than depth */
  memory?: RedisMemory
}

/**
 * The agent-side disk buffer (T1) is what makes shedding safe: a 429 tells a collector
 * to hold its chunk on disk and come back, which is strictly better than accepting a
 * batch we cannot write and dropping it silently.
 */
export async function checkBackpressure(): Promise<Backpressure> {
  const depth = await telemetryQueueDepth().catch(() => 0)
  if (depth >= config.TELEMETRY_QUEUE_MAX) return { shed: true, depth, retryAfterSeconds: 15 }
  // P1: depth counts jobs, not bytes — 50k jobs of 5k docs is far past any Redis.
  // Shed on memory too, before an OOM stalls every BullMQ queue on the instance. This reads
  // the QUEUE Redis (QUEUE_REDIS_URL) through the queue's own client — the backlog lives there.
  const memory = await redisMemoryPressure()
  return { shed: memory.over, depth, retryAfterSeconds: 15, ...(memory.over ? { memory } : {}) }
}

export interface RedisMemory {
  used: number
  limit: number
  over: boolean
}

let memoryCache: { value: RedisMemory; at: number } = { value: { used: 0, limit: 0, over: false }, at: 0 }
let memoryErrorLoggedAt = 0
const MEMORY_TTL_MS = 2_000

/** `used_memory` / `maxmemory` out of `INFO memory`. Exported for tests. */
export function parseRedisMemory(info: string): { used: number; max: number } {
  const field = (name: string): number => {
    const m = new RegExp(`^${name}:(\\d+)`, 'm').exec(info)
    return m ? Number(m[1]) : 0
  }
  return { used: field('used_memory'), max: field('maxmemory') }
}

/** Is Redis past the shedding line? `limit` 0 = no ceiling configured or discoverable. */
export function memoryVerdict(used: number, max: number): RedisMemory {
  const ratio = config.TELEMETRY_REDIS_MEMORY_SHED_RATIO
  const limit =
    max > 0 && ratio > 0 ? Math.floor(max * ratio) : max === 0 ? config.TELEMETRY_REDIS_MAX_BYTES : 0
  return { used, limit, over: limit > 0 && used >= limit }
}

/**
 * Cached ~2s like depth. A failure to read is NOT a reason to refuse ingest (that would
 * turn a Redis INFO hiccup into a 429 storm) — it is logged, throttled, and ignored.
 */
export async function redisMemoryPressure(): Promise<RedisMemory> {
  const now = Date.now()
  if (now - memoryCache.at < MEMORY_TTL_MS) return memoryCache.value
  try {
    const client = await getQueue('telemetry-ingest').client
    const { used, max } = parseRedisMemory(await (client as unknown as { info(section: string): Promise<string> }).info('memory'))
    memoryCache = { value: memoryVerdict(used, max), at: now }
    if (memoryCache.value.over) log.warn(memoryCache.value, 'telemetry ingest shedding: Redis memory past threshold')
  } catch (err) {
    memoryCache = { value: { used: 0, limit: 0, over: false }, at: now }
    if (now - memoryErrorLoggedAt > 60_000) {
      memoryErrorLoggedAt = now
      log.error({ err: (err as Error).message }, 'could not read Redis memory for backpressure — not shedding on memory')
    }
  }
  return memoryCache.value
}

// ---- worker ------------------------------------------------------------------------------------

/** Bulk-flush worker. Throws on a whole-batch failure so BullMQ retries with backoff. */
export async function processTelemetryIngest(job: Job<QueuePayloads['telemetry-ingest']>): Promise<{
  indexed: number
  failed: number
}> {
  const { signal, docs, meta, stream } = job.data
  try {
    return await processBatch(job)
  } catch (err) {
    // P1: the last attempt's failure is the batch's last chance — dead-letter it to
    // object storage before BullMQ marks it failed (and eventually trims it)
    const attempts = Number(job.opts?.attempts ?? 1)
    if (job.attemptsMade + 1 >= attempts) {
      await writeDlq({
        header: {
          version: 1,
          kind: 'final',
          signal: signal as TelemetrySignal,
          workspaceId: meta.workspaceId,
          ...(stream ? { stream } : {}),
          jobId: String(job.id ?? ''),
          attemptsMade: job.attemptsMade + 1,
          enqueuedAt: meta.enqueuedAt,
          failedAt: new Date().toISOString(),
          error: (err as Error)?.message ?? String(err),
          count: docs.length,
        },
        docs,
      })
    }
    throw err
  }
}

async function processBatch(job: Job<QueuePayloads['telemetry-ingest']>): Promise<{
  indexed: number
  failed: number
}> {
  const { signal, docs, meta, stream } = job.data
  const started = Date.now()
  // T5: docker lines know their container ID and nothing else — the name lives in the
  // agent's heartbeat. Joined here, in the worker, so the HTTP path stays DB-free.
  if (signal === 'logs') await enrichContainerNames(docs as LogDocument[])
  // PLAN_6 × PLAN_7: bind logs and spans to their Application. Deployed workloads
  // arrive already stamped; this catches the docker stdout line, whose only clue is
  // the container name our deploy script gave it.
  if (signal === 'logs' || signal === 'traces') {
    await enrichApplicationIdentity(meta.workspaceId, docs as Array<LogDocument | TraceDocument>)
  }
  const result = await bulkWrite(signal as TelemetrySignal, docs as TelemetryDoc[], stream)
  // P1: per-document rejects are not retried (one bad doc must not condemn the batch)
  // but they are no longer only a log line — they go to the DLQ for inspection/replay
  if (result.rejected?.length) {
    await writeDlq({
      header: {
        version: 1,
        kind: 'rejected',
        signal: signal as TelemetrySignal,
        workspaceId: meta.workspaceId,
        ...(stream ? { stream } : {}),
        jobId: String(job.id ?? ''),
        attemptsMade: job.attemptsMade + 1,
        enqueuedAt: meta.enqueuedAt,
        failedAt: new Date().toISOString(),
        error: result.firstError ?? 'rejected',
        count: result.rejected.length,
        errors: result.rejected.map((r) => r.error),
      },
      docs: result.rejected.map((r) => r.doc),
    })
  }
  // T2 live tail — AFTER the durable write, so a watcher never sees a line that
  // then failed to land. Sampled and fire-and-forget (see tail.ts).
  if (signal === 'logs') publishTail(meta.workspaceId, docs as LogDocument[])
  // T4 service discovery — also after the write, and also fire-and-forget: what the
  // rollup records is what actually landed, and the window is rebuilt every interval
  recordDiscovery(meta.workspaceId, signal as TelemetrySignal, docs)
  recordIngestMetrics(
    meta.workspaceId,
    {
      documents: result.indexed,
      rejected: result.failed,
      batchSize: docs.length,
      bulkLatencyMs: Date.now() - started,
    },
    { signal },
  )
  return { indexed: result.indexed, failed: result.failed }
}
