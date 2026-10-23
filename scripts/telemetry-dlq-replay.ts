import { closeQueues } from '../src/queue/index.js'
import { config } from '../src/config.js'
import { listDlqObjects, replayDlqObject, type Enqueue } from '../src/modules/telemetry/dlq.js'
import { enqueueTelemetry } from '../src/modules/telemetry/queue.js'

/**
 * P1 — replay dead-lettered telemetry batches back through the ingest queue.
 *
 *   npm run telemetry:dlq-replay -- --date 2026-10-23                # dry run, every signal
 *   npm run telemetry:dlq-replay -- --signal logs --date 2026-10-23 --apply
 *   npm run telemetry:dlq-replay -- --prefix logs/2026-10-23/<workspaceId>/ --apply --delete
 *   npm run telemetry:dlq-replay -- --kind rejected --limit 10 --apply
 *
 * Objects live at `<TELEMETRY_DLQ_PREFIX>/<signal>/<yyyy-mm-dd>/<workspace>/…ndjson.gz`.
 * Without --apply nothing is enqueued or moved. With --apply each object is re-enqueued
 * and then moved to `<TELEMETRY_DLQ_PREFIX>-replayed/…` (or deleted with --delete) —
 * only after its enqueue succeeded. `--kind rejected` / `--kind final` filters on the
 * object name. Rejected documents ES refused for a mapping reason will be refused again;
 * check the `errors` in the object header before replaying those.
 */

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const apply = process.argv.includes('--apply')
const remove = process.argv.includes('--delete') ? 'delete' : 'move'
const limit = Number(arg('limit') ?? Infinity)
const kind = arg('kind')

let prefix = arg('prefix') ?? ''
if (!prefix) {
  const signal = arg('signal')
  const date = arg('date')
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--date must be YYYY-MM-DD')
  if (date && !signal) {
    // date without signal: walk each signal under that day
    prefix = ''
  } else {
    prefix = [signal, date, arg('workspace')].filter(Boolean).join('/')
    if (prefix) prefix += '/'
  }
}

const date = arg('date')
const signals = arg('prefix') || arg('signal') || !date ? [prefix] : ['logs', 'traces', 'metrics'].map((s) => `${s}/${date}/`)

let keys: string[] = []
for (const p of signals) keys.push(...(await listDlqObjects(p)))
if (kind === 'rejected') keys = keys.filter((k) => k.endsWith('-rejected.ndjson.gz'))
if (kind === 'final') keys = keys.filter((k) => !k.endsWith('-rejected.ndjson.gz'))
keys = keys.slice(0, limit)

console.log(`${keys.length} DLQ object(s) under ${config.TELEMETRY_DLQ_PREFIX}/${signals.join(', ')}`)
let docs = 0
let failed = 0
for (const key of keys) {
  try {
    const out = await replayDlqObject(key, enqueueTelemetry as unknown as Enqueue, { remove, dryRun: !apply })
    docs += out.docs
    console.log(
      `${apply ? 'replayed' : 'would replay'} ${out.docs} ${out.header.signal} doc(s) ws=${out.header.workspaceId} ` +
        `kind=${out.header.kind} error="${out.header.error}"  ${key}`,
    )
  } catch (err) {
    failed += 1
    console.error(`FAILED ${key}: ${(err as Error).message}`)
  }
}
console.log(
  apply
    ? `\nreplayed ${docs} document(s) from ${keys.length - failed} object(s); ${failed} failed`
    : `\n${docs} document(s) would be replayed — re-run with --apply`,
)
await closeQueues()
process.exit(failed ? 1 : 0)
