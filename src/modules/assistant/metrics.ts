import { esClient, exactFilter } from '../../events/index.js'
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
  void esClient
    .index({
      index: 'ibrahim-metrics',
      op_type: 'create',
      document: {
        '@timestamp': new Date().toISOString(),
        kind,
        resourceType: 'assistant_session',
        resourceId,
        // §15 asks for this exact identity; ES maps the nested object as `service.name`
        service: { name: ASSISTANT_SERVICE },
        ...fields,
      },
    })
    .catch(() => {})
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

interface TermsAgg<T = Record<string, unknown>> {
  buckets?: Array<{ key: string; doc_count: number } & T>
}

/**
 * NOTE on the `.keyword` suffixes below: these assistant fields are not in the
 * `ibrahim-metrics` index template, so Elasticsearch maps them dynamically as
 * `text` with a `keyword` subfield — and a terms aggregation only works on the
 * subfield. Adding them to the template would map them as bare `keyword` and
 * break these aggregations on the *existing* backing index, which keeps its
 * mapping until a rollover. If they are ever templated, drop the suffixes here.
 *
 * One search per document kind — turns and tool calls are different documents, and
 * a single query would have to filter both apart in every sub-aggregation anyway.
 *
 * Never throws: an unreachable event store degrades the panel to zeros with
 * `available: false`, exactly as `modelStats` degrades (§21 / NFR 7.3).
 */
export async function assistantStats(workspaceId: string, range = '24h'): Promise<AssistantStats> {
  const interval = INTERVALS[range] ?? '1h'
  const scope = (kind: AssistantMetricKind): Record<string, unknown> => ({
    bool: {
      filter: [
        exactFilter('workspaceId', workspaceId),
        exactFilter('kind', kind),
        { range: { '@timestamp': { gte: `now-${range}` } } },
      ],
    },
  })

  try {
    const [turns, tools] = await Promise.all([
      esClient.search({
        index: 'ibrahim-metrics*',
        size: 0,
        track_total_hits: true,
        query: scope('assistant.message'),
        aggregations: {
          latency: { percentiles: { field: 'durationMs', percents: [50, 95] } },
          errors: { filter: { range: { status: { gte: 400 } } } },
          tokensIn: { sum: { field: 'tokensIn' } },
          tokensOut: { sum: { field: 'tokensOut' } },
          retrieval: { terms: { field: 'retrieval.keyword', size: 5 } },
          models: {
            terms: { field: 'modelId.keyword', size: 10 },
            aggregations: { p95: { percentiles: { field: 'durationMs', percents: [95] } } },
          },
          overTime: {
            date_histogram: { field: '@timestamp', fixed_interval: interval, min_doc_count: 0 },
            aggregations: { errors: { filter: { range: { status: { gte: 400 } } } } },
          },
        },
      }),
      esClient.search({
        index: 'ibrahim-metrics*',
        size: 0,
        track_total_hits: true,
        query: scope('assistant.tool_call'),
        aggregations: {
          failures: { filter: { range: { status: { gte: 400 } } } },
          byTool: {
            terms: { field: 'toolName.keyword', size: 20 },
            aggregations: {
              failures: { filter: { range: { status: { gte: 400 } } } },
              p95: { percentiles: { field: 'durationMs', percents: [95] } },
            },
          },
        },
      }),
    ])

    const totalOf = (res: { hits: { total?: number | { value?: number } } }): number =>
      typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)

    const turnTotal = totalOf(turns)
    const toolTotal = totalOf(tools)
    const t = turns.aggregations as
      | {
          latency?: { values?: Record<string, number | null> }
          errors?: { doc_count?: number }
          tokensIn?: { value?: number }
          tokensOut?: { value?: number }
          retrieval?: TermsAgg
          models?: TermsAgg<{ p95?: { values?: Record<string, number | null> } }>
          overTime?: { buckets?: Array<{ key_as_string?: string; doc_count: number; errors?: { doc_count?: number } }> }
        }
      | undefined
    const c = tools.aggregations as
      | {
          failures?: { doc_count?: number }
          byTool?: TermsAgg<{ failures?: { doc_count?: number }; p95?: { values?: Record<string, number | null> } }>
        }
      | undefined

    return {
      range,
      interval,
      turns: turnTotal,
      errorRate: rate(t?.errors?.doc_count ?? 0, turnTotal),
      p50LatencyMs: Math.round(t?.latency?.values?.['50.0'] ?? 0),
      p95LatencyMs: Math.round(t?.latency?.values?.['95.0'] ?? 0),
      tokensIn: Math.round(t?.tokensIn?.value ?? 0),
      tokensOut: Math.round(t?.tokensOut?.value ?? 0),
      toolCalls: toolTotal,
      toolFailureRate: rate(c?.failures?.doc_count ?? 0, toolTotal),
      series: (t?.overTime?.buckets ?? []).map((bucket) => ({
        ts: bucket.key_as_string ?? '',
        turns: bucket.doc_count,
        errors: bucket.errors?.doc_count ?? 0,
      })),
      topTools: (c?.byTool?.buckets ?? []).map((bucket) => ({
        name: bucket.key,
        calls: bucket.doc_count,
        failures: bucket.failures?.doc_count ?? 0,
        p95Ms: Math.round(bucket.p95?.values?.['95.0'] ?? 0),
      })),
      retrieval: (t?.retrieval?.buckets ?? []).map((bucket) => ({ mode: bucket.key, turns: bucket.doc_count })),
      models: (t?.models?.buckets ?? []).map((bucket) => ({
        modelId: bucket.key,
        turns: bucket.doc_count,
        p95Ms: Math.round(bucket.p95?.values?.['95.0'] ?? 0),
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
