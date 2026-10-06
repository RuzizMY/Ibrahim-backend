import { closeQueues, getQueue } from '../src/queue/index.js'
import { QUEUE_NAMES } from '../src/queue/types.js'

/**
 * Drop finished jobs that were kept before queues had a retention bound.
 *
 *   npm run queue:clean            # dry run — counts per queue
 *   npm run queue:clean -- --apply # deletes completed + failed jobs
 *
 * Only `completed` and `failed` are touched. Waiting, delayed and active jobs —
 * work that has not happened yet — are left alone, and so are the schedulers.
 */

const apply = process.argv.includes('--apply')
const BATCH = 5_000

let total = 0
for (const name of QUEUE_NAMES) {
  const queue = getQueue(name)
  const counts = await queue.getJobCounts('completed', 'failed', 'waiting', 'delayed', 'active')
  const finished = (counts.completed ?? 0) + (counts.failed ?? 0)
  total += finished
  console.log(
    `${name.padEnd(28)} completed ${counts.completed ?? 0}  failed ${counts.failed ?? 0}  ` +
      `(kept: waiting ${counts.waiting ?? 0}, delayed ${counts.delayed ?? 0}, active ${counts.active ?? 0})`,
  )
  if (!apply || finished === 0) continue
  for (const state of ['completed', 'failed'] as const) {
    // clean() removes at most `limit` per call
    while ((await queue.clean(0, BATCH, state)).length > 0) {
      /* next batch */
    }
  }
}

console.log(apply ? `\nremoved ${total} finished jobs` : `\n${total} finished jobs would be removed — re-run with --apply`)
await closeQueues()
process.exit(0)
