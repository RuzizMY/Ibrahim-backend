import type { Job } from 'bullmq'
import { config } from '../../config.js'
import { CAPPED_EXPONENTIAL } from '../../queue/backoff.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { rumStore } from '../../telemetry-store/index.js'
import type { RumDocument } from './schemas.js'

/**
 * docs/ANALYTICS.md §7.5 step 7 — ingest → queue → `ibrahim-rum`. The browser's request is
 * answered the moment the batch is durable in Redis; Elasticsearch is only ever touched by
 * this worker.
 */

export async function enqueueRum(workspaceId: string, docs: RumDocument[]): Promise<void> {
  if (!docs.length) return
  const enqueuedAt = new Date().toISOString()
  // a RUM batch is at most 200 events, so one job per request
  await getQueue('rum-ingest').add(
    'rum',
    { meta: { workspaceId, enqueuedAt }, docs } as QueuePayloads['rum-ingest'],
    {
      attempts: config.TELEMETRY_JOB_ATTEMPTS,
      backoff: { type: CAPPED_EXPONENTIAL, delay: config.TELEMETRY_JOB_BACKOFF_MS, maxDelay: config.TELEMETRY_JOB_BACKOFF_MAX_MS },
      removeOnComplete: true,
      removeOnFail: { age: 24 * 3600, count: 50 },
    } as never,
  )
}

/** Throws on a whole-batch failure so BullMQ retries; per-document rejects are counted. */
export async function processRumIngest(job: Job<QueuePayloads['rum-ingest']>): Promise<{ indexed: number; failed: number }> {
  const docs = job.data.docs as RumDocument[]
  const res = await rumStore.write(docs as unknown as Array<Record<string, unknown> & { _id: string }>)
  return { indexed: res.indexed, failed: res.failed }
}
