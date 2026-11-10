import { telemetryReader, telemetryWriter, type Scope, type TelemetryFilter } from '../../telemetry-store/index.js'
import type { RetrievalMode } from './context.js'
import type { ToolRunRecord } from './executor.js'

/**
 * PLAN_9 N5 — assistant observability (§15).
 *
 * Everything lands in the shipped `ibrahim-metrics` datastream with the same
 * document shape `model.predict` already uses, so there is nothing new to
 * instrument, index or template: one more `kind`, aggregated on read.
 *
 * Writes are fire-and-forget. A turn must never fail because the event store is
 * down — that is the same rule §21/NFR 7.3 puts on every other metric writer.
 */

/** §15 names these three; the third arrives with N6's approval flow. */
export type AssistantMetricKind = 'assistant.message' | 'assistant.tool_call' | 'assistant.action_request'

export const ASSISTANT_SERVICE = 'ibrahim-assistant'

interface BaseMetric {
  workspaceId: string
  sessionId: string
  durationMs: number
  /** HTTP-shaped: <400 succeeded, >=400 failed. Keeps the `modelStats` error-rate agg reusable. */
  status: number
  error?: string | null
}

export interface MessageMetric extends BaseMetric {
  messageId?: string | null
  modelId: string
  mode: string
  provider: string
  tokensIn?: number | null
  tokensOut?: number | null
  toolCalls: number
  streamed: boolean
  aborted?: boolean
  /** how this turn retrieved documentation, so a "why is it vague?" question is answerable */
  retrieval: RetrievalMode
  retrievalDegraded: boolean
  contextChunks: number
}

export interface ToolCallMetric extends BaseMetric {
  messageId?: string | null
  toolName: string
  risk: string
  modelId: string
}

const write = (kind: AssistantMetricKind, resourceId: string, fields: Record<string, unknown>): void => {
  telemetryWriter.emit('metrics', {
    '@timestamp': new Date().toISOString(),
    kind,
    resourceType: 'assistant_session',
    resourceId,
    // §15 asks for this exact identity; ES maps the nested object as `service.name`
    service: { name: ASSISTANT_SERVICE },
    ...fields,
  })
}

/** One turn: what it cost, what it read, and whether it worked. */
export function recordAssistantMessage(metric: MessageMetric): void {
  const { sessionId, ...rest } = metric
  write('assistant.message', sessionId, { sessionId, ...rest })
}

/** One tool call. Emitted per call, so "most used tools" and per-tool failure rate are aggregations. */
export function recordAssistantToolCall(metric: ToolCallMetric): void {
  const { sessionId, ...rest } = metric
  write('assistant.tool_call', sessionId, { sessionId, ...rest })
}

export interface ActionRequestMetric extends BaseMetric {
  tool: string
  risk: string
  /** 'created' | 'approved' | 'rejected' | 'failed' — the approval-rate aggregation */
  decision: string
}

/** PLAN_9 N6 — the third `kind` §15 named: proposal, decision and outcome. */
export function recordActionRequest(metric: ActionRequestMetric): void {
  const { sessionId, ...rest } = metric
  write('assistant.action_request', sessionId, { sessionId, ...rest })
}

// ---- read side (§15 dashboards) ---------------------------------------------------

export interface AssistantStats {
  range: string
  interval: string
  turns: number
  errorRate: number
  p50LatencyMs: number
  p95LatencyMs: number
  tokensIn: number
  tokensOut: number
  toolCalls: number
  toolFailureRate: number
  /** requests per bucket — the "requests per hour" chart, whatever the bucket size is */
  series: Array<{ ts: string; turns: number; errors: number }>
  topTools: Array<{ name: string; calls: number; failures: number; p95Ms: number }>
  /** how turns retrieved documentation, so a degraded index shows up as a number */
  retrieval: Array<{ mode: string; turns: number }>
  models: Array<{ modelId: string; turns: number; p95Ms: number }>
  /** false when the event store could not be read — the numbers are zeros, not truth */
  available: boolean
}

const EMPTY_STATS = (range: string, interval: string): AssistantStats => ({
  range,
  interval,
  turns: 0,
  errorRate: 0,
  p50LatencyMs: 0,
  p95LatencyMs: 0,
  tokensIn: 0,
  tokensOut: 0,
  toolCalls: 0,
  toolFailureRate: 0,
  series: [],
  topTools: [],
  retrieval: [],
  models: [],
  available: false,
})

/** Bucket width that keeps a chart readable at each range rather than one fixed size. */
const INTERVALS: Record<string, string> = {
  '1h': '5m',
  '6h': '15m',
  '24h': '1h',
  '7d': '6h',
  '30d': '1d',
}

const rate = (part: number, total: number): number =>
  total > 0 ? Math.round((part / total) * 1000) / 1000 : 0

/**
 * NOTE on the `.keyword` suffixes below: these assistant fields are not in the
 * `ibrahim-metrics` index template, so Elasticsearch maps them dynamically as
 * `text` with a `keyword` subfield — and a terms aggregation only works on the
 * subfield. Adding them to the template would map them as bare `keyword` and
 * break these aggregations on the *existing* backing index, which keeps its
 * mapping until a rollover. If they are ever templated, drop the suffixes here.
 *
 * Turns and tool calls are read separately — they are different documents, and one read
 * would have to filter both apart in every measure anyway.
 *
 * Never throws: an unreachable event store degrades the panel to zeros with
 * `available: false`, exactly as `modelStats` degrades (§21 / NFR 7.3).
 */
export async function assistantStats(workspaceId: string, range = '24h'): Promise<AssistantStats> {
  const interval = INTERVALS[range] ?? '1h'
  // exact on `field` or `field.keyword`: these documents are dynamically mapped (see above)
  const scope = (kind: AssistantMetricKind): Scope => ({
    signal: 'metrics',
    workspaceId,
    tolerant: true,
    filters: [{ field: 'kind', op: 'eq', value: kind }],
    from: `now-${range}`,
  })
  const failed: TelemetryFilter[] = [{ field: 'status', op: 'gte', value: '400' }]
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0)

  try {
    const turnScope = scope('assistant.message')
    const toolScope = scope('assistant.tool_call')
    const [turns, retrieval, models, overTime, tools, byTool] = await Promise.all([
      telemetryReader.aggregate(turnScope, {
        measures: {
          p50: { fn: 'percentile', field: 'durationMs', p: 50 },
          p95: { fn: 'percentile', field: 'durationMs', p: 95 },
          errors: { fn: 'count', where: failed },
          tokensIn: { fn: 'sum', field: 'tokensIn' },
          tokensOut: { fn: 'sum', field: 'tokensOut' },
        },
      }),
      telemetryReader.aggregate(turnScope, { by: [{ kind: 'terms', field: 'retrieval.keyword', size: 5 }], measures: {} }),
      telemetryReader.aggregate(turnScope, {
        by: [{ kind: 'terms', field: 'modelId.keyword', size: 10 }],
        measures: { p95: { fn: 'percentile', field: 'durationMs', p: 95 } },
      }),
      telemetryReader.aggregate(turnScope, {
        by: [{ kind: 'time', every: interval, minCount: 0 }],
        measures: { errors: { fn: 'count', where: failed } },
      }),
      telemetryReader.aggregate(toolScope, { measures: { failures: { fn: 'count', where: failed } } }),
      telemetryReader.aggregate(toolScope, {
        by: [{ kind: 'terms', field: 'toolName.keyword', size: 20 }],
        measures: {
          failures: { fn: 'count', where: failed },
          p95: { fn: 'percentile', field: 'durationMs', p: 95 },
        },
      }),
    ])

    const t = turns.rows[0]
    const c = tools.rows[0]
    const turnTotal = t?.count ?? 0
    const toolTotal = c?.count ?? 0

    return {
      range,
      interval,
      turns: turnTotal,
      errorRate: rate(num(t?.values.errors), turnTotal),
      p50LatencyMs: Math.round(num(t?.values.p50)),
      p95LatencyMs: Math.round(num(t?.values.p95)),
      tokensIn: Math.round(num(t?.values.tokensIn)),
      tokensOut: Math.round(num(t?.values.tokensOut)),
      toolCalls: toolTotal,
      toolFailureRate: rate(num(c?.values.failures), toolTotal),
      series: overTime.rows.map((row) => ({
        ts: row.bucketAsString ?? '',
        turns: row.count,
        errors: num(row.values.errors),
      })),
      topTools: byTool.rows.map((row) => ({
        name: row.key['toolName.keyword'] ?? '',
        calls: row.count,
        failures: num(row.values.failures),
        p95Ms: Math.round(num(row.values.p95)),
      })),
      retrieval: retrieval.rows.map((row) => ({ mode: row.key['retrieval.keyword'] ?? '', turns: row.count })),
      models: models.rows.map((row) => ({
        modelId: row.key['modelId.keyword'] ?? '',
        turns: row.count,
        p95Ms: Math.round(num(row.values.p95)),
      })),
      available: true,
    }
  } catch {
    return EMPTY_STATS(range, interval)
  }
}

/** Emit the whole turn's tool timeline in one place — callers only hold the records. */
export function recordToolCalls(
  args: { workspaceId: string; sessionId: string; messageId?: string | null; modelId: string },
  records: ToolRunRecord[],
): void {
  for (const record of records) {
    recordAssistantToolCall({
      workspaceId: args.workspaceId,
      sessionId: args.sessionId,
      messageId: args.messageId ?? null,
      modelId: args.modelId,
      toolName: record.name,
      risk: record.risk,
      durationMs: record.durationMs,
      status: record.status === 'succeeded' ? 200 : 500,
      error: record.error ?? null,
    })
  }
}
