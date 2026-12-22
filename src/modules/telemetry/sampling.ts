import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { telemetrySampling } from '../../db/schema/workspace-limits.js'
import type { TraceDocument } from './schemas.js'

/**
 * DATADOG_IMPLT_2 O3c — trace sampling on the plane.
 *
 * Two senders, two answers:
 *   - **Direct OTLP** (a workspace token, `nodeId: null`) is sampled HERE, probabilistically
 *     by `hash(trace_id)`, so every ingest process makes the same call for every span of a
 *     trace and a kept trace arrives whole. A span with `status: error` is always kept.
 *     **Stated limit:** the plane cannot keep "the whole trace because one span was slow" —
 *     that needs every span buffered until the trace ends, and nothing here buffers. Tail
 *     sampling on an agent (render/otelcol.ts) is the answer for that.
 *   - **Agent-shipped** spans were already tail-sampled by the host's collector; sampling
 *     them again would multiply the rates, so they are only stamped (`stampAgentSampleRate`).
 *
 * `attributes.sample_rate` is the probability the span was kept, written only where it is
 * KNOWN, so a count can be re-weighted on read (Σ 1/sample_rate) without guessing.
 */

const log = pino({ name: 'telemetry-sampling', level: config.LOG_LEVEL })

export const SAMPLE_RATE_KEY = 'sample_rate'
/** stamped by the agent's `attributes/ibrahim-sampling` processor */
export const AGENT_PERCENT_KEY = 'ibrahim.sampling.percent'
export const AGENT_SLOW_KEY = 'ibrahim.sampling.slow_ms'

/**
 * FNV-1a over the trace id, scaled to [0, 1). A hash rather than the id's own leading bytes:
 * not every SDK generates random ids (X-Ray puts a timestamp first), and a time-shaped
 * prefix would sample by clock instead of by chance.
 */
export function traceHash(traceId: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < traceId.length; i++) {
    h ^= traceId.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0) / 0x1_0000_0000
}

export const traceKept = (traceId: string, percent: number): boolean =>
  percent >= 100 ? true : percent <= 0 ? false : traceHash(traceId) * 100 < percent

/** Returns the spans to store; `sampled` counts what was left out on purpose (not "dropped"). */
export function sampleDirectTraces(docs: TraceDocument[], percent: number): { docs: TraceDocument[]; sampled: number } {
  if (percent >= 100) return { docs, sampled: 0 }
  const rate = percent / 100
  const kept: TraceDocument[] = []
  for (const doc of docs) {
    if (doc.status === 'error') {
      doc.attributes[SAMPLE_RATE_KEY] = 1
      kept.push(doc)
    } else if (traceKept(doc.trace_id, percent)) {
      doc.attributes[SAMPLE_RATE_KEY] = rate
      kept.push(doc)
    }
  }
  return { docs: kept, sampled: docs.length - kept.length }
}

/**
 * An agent's collector keeps a trace if ANY policy matches and does not say which. A span
 * that is itself an error, or itself at least `slow_ms` long, proves its trace matched an
 * always-keep policy, so its rate is exactly 1. Every other span was kept at `percent` OR
 * at 1 — unknowable from one span — so it gets no `sample_rate` rather than a wrong one;
 * the policy attributes stay on it for whoever needs to reason about it.
 */
export function stampAgentSampleRate(docs: TraceDocument[]): void {
  for (const doc of docs) {
    const percent = Number(doc.attributes[AGENT_PERCENT_KEY])
    if (doc.attributes[AGENT_PERCENT_KEY] === undefined || !Number.isFinite(percent)) continue
    const slow = Number(doc.attributes[AGENT_SLOW_KEY])
    if (doc.status === 'error' || (slow > 0 && doc.durationMs >= slow)) doc.attributes[SAMPLE_RATE_KEY] = 1
  }
}

// ---- policy ------------------------------------------------------------------------------

const cache = new Map<string, { expires: number; percent: number | null }>()

/** The workspace's direct-OTLP keep percentage; `null` = no row, keep everything. */
export async function traceSamplePercent(workspaceId: string, opts: { fresh?: boolean } = {}): Promise<number | null> {
  const hit = cache.get(workspaceId)
  if (!opts.fresh && hit && hit.expires > Date.now()) return hit.percent
  try {
    const [row] = await db
      .select({ percent: telemetrySampling.tracePercent })
      .from(telemetrySampling)
      .where(eq(telemetrySampling.workspaceId, workspaceId))
      .limit(1)
    const percent = row ? row.percent : null
    cache.set(workspaceId, { expires: Date.now() + config.TELEMETRY_LIMITS_CACHE_MS, percent })
    return percent
  } catch (err) {
    // keep everything: a sampling lookup failing must never turn into data loss
    log.warn({ err: (err as Error).message, workspaceId }, 'sampling policy unavailable — keeping every span')
    return null
  }
}

/** This process only; others converge within TELEMETRY_LIMITS_CACHE_MS. */
export function invalidateTraceSampling(workspaceId?: string): void {
  if (workspaceId) cache.delete(workspaceId)
  else cache.clear()
}
