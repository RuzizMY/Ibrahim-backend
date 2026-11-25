import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { workspaces } from '../src/db/schema/auth.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { METRIC_INDEX } from '../src/modules/observe/service.js'
import { closeTelemetryGuards, readUsage } from '../src/modules/telemetry/guards.js'

/**
 * docs/CLICKHOUSE.md §13.3 — measure peak telemetry ingest before C3 sizes anything.
 *
 *   npm run telemetry:peak-ingest                 # last 30 days
 *   npm run telemetry:peak-ingest -- --days 14
 *
 * Records/s: the worker writes a `telemetry.ingest.documents` point per batch into
 * `ibrahim-metrics` (queue.ts → recordIngestMetrics), so the busiest MINUTE of the window,
 * divided by 60, is the sustained peak; a per-second peak inside that minute is not
 * recorded anywhere and is not invented here.
 *
 * Bytes/s: the O2 guards count decoded bytes per workspace per UTC day in Redis, not per
 * second. The figure printed is therefore peak records/s × that workspace's bytes-per-record
 * over the window — an ESTIMATE, labelled as one. Read-only: nothing is written.
 */

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const days = Number(arg('days') ?? 30)
if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error('--days must be 1..90')

interface MinuteAgg {
  per_minute: { buckets: Array<{ key_as_string: string; docs: { value: number | null } }> }
  peak: { value: number | null; keys: string[] }
}

const window = { range: { '@timestamp': { gte: `now-${days}d`, lte: 'now' } } }
const isIngest = { term: { metric: 'telemetry.ingest.documents' } }
const perMinute = {
  per_minute: { date_histogram: { field: '@timestamp', fixed_interval: '1m' }, aggs: { docs: { sum: { field: 'value' } } } },
  peak: { max_bucket: { buckets_path: 'per_minute>docs' } },
}

async function main(): Promise<void> {
  console.error(`reading ${METRIC_INDEX} on ${config.ES_URL}, last ${days} d…`)
  const res = await esClient.search({
    index: METRIC_INDEX,
    size: 0,
    query: { bool: { filter: [window, isIngest] } },
    aggs: {
      ...perMinute,
      by_signal: { terms: { field: 'labels.signal', size: 5 }, aggs: perMinute },
      by_workspace: { terms: { field: 'workspaceId', size: 5, order: { total: 'desc' } }, aggs: { total: { sum: { field: 'value' } }, ...perMinute } },
    },
  })
  const aggs = res.aggregations as unknown as MinuteAgg & {
    by_signal: { buckets: Array<{ key: string } & MinuteAgg> }
    by_workspace: { buckets: Array<{ key: string; total: { value: number } } & MinuteAgg> }
  }
  const perSec = (a: MinuteAgg) => ({ recordsPerSecond: Math.round((a.peak.value ?? 0) / 60), atMinute: a.peak.keys[0] ?? null })

  // bytes-per-record from the guards' daily counters, per workspace
  const ws = await db.select({ id: workspaces.id, name: workspaces.name }).from(workspaces)
  const names = new Map(ws.map((w) => [w.id, w.name]))
  let fleetBytes = 0
  let fleetRecords = 0
  const ratio = new Map<string, number>()
  for (const w of ws) {
    const usage = await readUsage(w.id, days)
    const bytes = usage.reduce((s, d) => s + d.bytes, 0)
    const records = usage.reduce((s, d) => s + d.signals.logs.records + d.signals.traces.records + d.signals.metrics.records, 0)
    fleetBytes += bytes
    fleetRecords += records
    if (records) ratio.set(w.id, bytes / records)
  }
  const fleetRatio = fleetRecords ? fleetBytes / fleetRecords : null
  const mbps = (rps: number, bpr: number | null | undefined) => (bpr == null ? null : Number(((rps * bpr) / 1e6).toFixed(3)))

  const deployment = perSec(aggs)
  const report = {
    window: { days, from: `now-${days}d`, to: 'now' },
    deployment: { ...deployment, estimatedMBPerSecond: mbps(deployment.recordsPerSecond, fleetRatio), bytesPerRecord: fleetRatio && Math.round(fleetRatio) },
    bySignal: aggs.by_signal.buckets.map((b) => ({ signal: b.key, ...perSec(b) })),
    topWorkspaces: aggs.by_workspace.buckets.map((b) => {
      const p = perSec(b)
      return { workspaceId: b.key, name: names.get(b.key) ?? null, totalRecords: b.total.value, ...p, estimatedMBPerSecond: mbps(p.recordsPerSecond, ratio.get(b.key)) }
    }),
  }
  console.log(JSON.stringify(report, null, 2))
  const top = report.topWorkspaces[0]
  console.error(
    `\n§7.4 line: deployment \`${deployment.recordsPerSecond} rec/s · ${report.deployment.estimatedMBPerSecond ?? '—'} MB/s (est.)\`; ` +
      `largest workspace \`${top?.recordsPerSecond ?? 0} rec/s · ${top?.estimatedMBPerSecond ?? '—'} MB/s (est.)\``,
  )
}

try {
  await main()
} finally {
  closeTelemetryGuards()
  await closeDb()
}
