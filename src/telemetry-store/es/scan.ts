import { esClient } from './client.js'
import { METRIC_INDEX } from './indices.js'

/**
 * docs/CLICKHOUSE.md §7.3 — the Elasticsearch side of `telemetry:backfill-metrics`. Reads
 * `ibrahim-metrics` in `@timestamp` order with a point-in-time and `search_after`, one page at a
 * time, so a 90-day scroll holds no server-side cursor longer than one keep-alive.
 *
 * Resume does not depend on the PIT: a PIT expires, and its `_shard_doc` tiebreaker means nothing
 * to the next one. The caller's cursor is `{ ts, idsAtTs }` — the last timestamp fully handed
 * over and the ids already handed over AT that timestamp — so a fresh PIT restarts at `ts`
 * inclusive and skips exactly those ids. ES documents in a data stream are append-only, so the
 * set at one millisecond cannot change between runs.
 */

export interface ScanCursor {
  /** epoch millis of the last document handed over */
  ts: number
  /** `_id`s already handed over whose timestamp is exactly `ts` */
  idsAtTs: string[]
}

export interface ScanHit {
  _id: string
  /** epoch millis, from the sort value — not re-parsed from the source */
  ts: number
  source: Record<string, unknown>
}

export interface ScanOptions {
  /** inclusive lower bound, epoch millis */
  from: number
  /** exclusive upper bound, epoch millis — the dual-write start T */
  to: number
  pageSize: number
  after?: ScanCursor | null
  keepAlive?: string
  index?: string
}

export async function* scanMetricPages(opts: ScanOptions): AsyncGenerator<ScanHit[]> {
  const index = opts.index ?? METRIC_INDEX
  const keepAlive = opts.keepAlive ?? '2m'
  const start = opts.after ? Math.max(opts.after.ts, opts.from) : opts.from
  const skip = new Set(opts.after?.idsAtTs ?? [])
  const skipAt = opts.after?.ts
  let pit = (await esClient.openPointInTime({ index, keep_alive: keepAlive, ignore_unavailable: true })).id
  let searchAfter: unknown[] | undefined
  try {
    for (;;) {
      const res = await esClient.search<Record<string, unknown>>({
        size: opts.pageSize,
        pit: { id: pit, keep_alive: keepAlive },
        query: { range: { '@timestamp': { gte: start, lt: opts.to, format: 'epoch_millis' } } },
        sort: [{ '@timestamp': { order: 'asc', format: 'epoch_millis' } }, { _shard_doc: 'asc' }],
        track_total_hits: false,
        ...(searchAfter ? { search_after: searchAfter as never } : {}),
      })
      if (res.pit_id) pit = res.pit_id
      const hits = res.hits.hits
      if (hits.length === 0) return
      searchAfter = hits[hits.length - 1]!.sort as unknown[]
      const page: ScanHit[] = []
      for (const h of hits) {
        const ts = Number((h.sort as unknown[])[0])
        if (ts === skipAt && skip.has(h._id!)) continue
        page.push({ _id: h._id!, ts, source: (h._source ?? {}) as Record<string, unknown> })
      }
      if (page.length) yield page
      if (hits.length < opts.pageSize) return
    }
  } finally {
    await esClient.closePointInTime({ id: pit }).catch(() => undefined)
  }
}

/** Documents per UTC day in `[from, to)` — the ES half of the backfill verification. */
export async function metricDayCounts(from: number, to: number, index = METRIC_INDEX): Promise<Map<string, number>> {
  const res = await esClient.search({
    index,
    size: 0,
    ignore_unavailable: true,
    query: { range: { '@timestamp': { gte: from, lt: to, format: 'epoch_millis' } } },
    aggs: { days: { date_histogram: { field: '@timestamp', calendar_interval: '1d', time_zone: 'UTC', format: 'yyyy-MM-dd', min_doc_count: 1 } } },
  })
  const buckets = (res.aggregations as { days?: { buckets: Array<{ key_as_string: string; doc_count: number }> } } | undefined)?.days?.buckets ?? []
  return new Map(buckets.map((b) => [b.key_as_string, b.doc_count]))
}
