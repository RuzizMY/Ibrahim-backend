import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { createRedis } from '../../redis.js'
import type { LogDocument } from './schemas.js'

/**
 * PLAN_7 T2 — live tail.
 *
 * The tail is a VIEW, never the durable path. Documents reach Elasticsearch through
 * the queue whether anyone is watching or not; this publishes a *sampled* copy onto
 * the realtime hub for whoever has `/logs` open.
 *
 * That distinction is why the rate cap is safe: dropping tail lines under load costs
 * a watcher some scrollback, and the search behind it still returns everything.
 */

export const tailChannel = (workspaceId: string): string => `telemetry-logs:${workspaceId}`

/** Publishing runs in the worker, which has no Fastify instance to borrow Redis from. */
let publisher: Redis | null = null
const redis = (): Redis => (publisher ??= createRedis('telemetry-tail'))

/** workspaceId → { windowStart, sent } — a plain per-second budget, per tenant. */
const budgets = new Map<string, { windowStart: number; sent: number }>()

function take(workspaceId: string, now: number): boolean {
  let budget = budgets.get(workspaceId)
  if (!budget || now - budget.windowStart >= 1000) {
    budget = { windowStart: now, sent: 0 }
    budgets.set(workspaceId, budget)
  }
  if (budget.sent >= config.TELEMETRY_TAIL_MAX_PER_SECOND) return false
  budget.sent += 1
  return true
}

/** The tail payload is trimmed: a live view needs the line, not the whole document. */
const forTail = (doc: LogDocument) => ({
  '@timestamp': doc['@timestamp'],
  severity: doc.severity,
  body: doc.body,
  'service.name': doc['service.name'],
  'host.name': doc['host.name'],
  'container.name': doc['container.name'],
  environment: doc.environment,
  nodeId: doc.nodeId,
  trace_id: doc.trace_id ?? null,
  source: doc.source,
  sourceId: doc.sourceId,
})

/**
 * Fire-and-forget. A Redis hiccup must never fail the bulk write that already
 * succeeded — the durable copy is in Elasticsearch by the time this runs.
 */
export function publishTail(workspaceId: string, docs: LogDocument[]): void {
  if (config.TELEMETRY_TAIL_MAX_PER_SECOND <= 0 || docs.length === 0) return
  const now = Date.now()
  const channel = tailChannel(workspaceId)
  for (const doc of docs) {
    if (!take(workspaceId, now)) return // budget spent for this second — drop the rest
    void publishRealtimeEvent(redis(), channel, forTail(doc), 'log').catch(() => {})
  }
}

export function closeTelemetryTail(): void {
  publisher?.disconnect()
  publisher = null
  budgets.clear()
}
