import type { Job } from 'bullmq'
import { config } from '../../config.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { recordDiscovery } from './discovery.js'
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
        // restart, and the backoff is what stops a retry storm from being the outage
        attempts: 6,
        backoff: { type: 'exponential', delay: 2_000 },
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
}

/**
 * The agent-side disk buffer (T1) is what makes shedding safe: a 429 tells a collector
 * to hold its chunk on disk and come back, which is strictly better than accepting a
 * batch we cannot write and dropping it silently.
 */
export async function checkBackpressure(): Promise<Backpressure> {
  const depth = await telemetryQueueDepth().catch(() => 0)
  return { shed: depth >= config.TELEMETRY_QUEUE_MAX, depth, retryAfterSeconds: 15 }
}

// ---- worker ------------------------------------------------------------------------------------

/** Bulk-flush worker. Throws on a whole-batch failure so BullMQ retries with backoff. */
export async function processTelemetryIngest(job: Job<QueuePayloads['telemetry-ingest']>): Promise<{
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
