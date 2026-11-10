/**
 * docs/CLICKHOUSE.md C3 — a local throughput check of the ClickHouse writer: N log rows in
 * TELEMETRY_BATCH_MAX_DOCS-sized batches, CONCURRENCY batches in flight (the worker's shape).
 * It is NOT the §7.4 gate (2× the measured peak through the real worker in `dual`); it tells
 * you whether the writer alone is anywhere near it. Writes into CLICKHOUSE_DATABASE.
 *
 *   npx tsx scripts/clickhouse-write-bench.ts --rows 200000 --batch 5000 --concurrency 4
 */
import { parseArgs } from 'node:util'
import { newId } from '../src/lib/ids.js'
import { bootstrapTelemetryStore } from '../src/clickhouse/bootstrap.js'
import { closeClickHouse } from '../src/lib/clickhouse.js'
import { clickhouseWriter } from '../src/telemetry-store/clickhouse/writer.js'

const { values } = parseArgs({
  options: { rows: { type: 'string', default: '200000' }, batch: { type: 'string', default: '5000' }, concurrency: { type: 'string', default: '4' } },
})
const rows = Number(values.rows)
const batch = Number(values.batch)
const concurrency = Number(values.concurrency)

const doc = (i: number) => ({
  id: newId(),
  '@timestamp': new Date(Date.now() - (i % 3_600_000)).toISOString(),
  workspaceId: `bench_ws_${i % 5}`,
  nodeId: `node-${i % 20}`,
  'service.name': `svc-${i % 30}`,
  severity: ['INFO', 'WARN', 'ERROR'][i % 3],
  body: `request ${i} handled in ${i % 997}ms user_id=${i % 10_000} connection refused`,
  source: 'otlp',
  attributes: { http: { status_code: 200 + (i % 4) * 100, route: `/r/${i % 50}` } },
})

await bootstrapTelemetryStore()
const started = Date.now()
let next = 0
let bytes = 0
async function lane(): Promise<void> {
  while (next < rows) {
    const from = next
    next += batch
    const docs = Array.from({ length: Math.min(batch, rows - from) }, (_, k) => doc(from + k))
    bytes += Buffer.byteLength(JSON.stringify(docs))
    await clickhouseWriter.write('logs', docs)
  }
}
await Promise.all(Array.from({ length: concurrency }, lane))
const s = (Date.now() - started) / 1000
console.log(JSON.stringify({ rows, batch, concurrency, seconds: s, rowsPerSecond: Math.round(rows / s), mbPerSecond: +(bytes / s / 1e6).toFixed(1) }))
await closeClickHouse()
