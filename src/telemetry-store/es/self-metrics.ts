import { config } from '../../config.js'
import { clickhouseWriter } from '../clickhouse/writer.js'
import { writeModes } from '../modes.js'
import { esWriter } from './writer.js'

/**
 * docs/CLICKHOUSE.md §5.5 — one point per query IQL refused. In lint mode ES ran it anyway; in
 * strict mode (C7) it was a 400, and `labels.mode` says which: C7's "≥ 14 d of strict with no
 * unexpected refusals" is read from the `strict` points, so a refusal is counted in both modes. The page
 * that issued it asks three times (search, histogram, facets) and re-asks on every refresh, so
 * the same (workspace, signal, reason, query) counts once a minute: the number answers "how many
 * queries still need rewriting", not "how often was the page open".
 */
const IQL_REPEAT_MS = 60_000
const iqlSeen = new Map<string, number>()

export function recordIqlUnsupported(workspaceId: string, signal: string, reason: string, q: string): void {
  const key = `${workspaceId}\u0000${signal}\u0000${reason}\u0000${q}`
  const now = Date.now()
  const last = iqlSeen.get(key)
  if (last !== undefined && now - last < IQL_REPEAT_MS) return
  if (iqlSeen.size > 5_000) iqlSeen.clear()
  iqlSeen.set(key, now)
  const doc = {
    '@timestamp': new Date(now).toISOString(),
    workspaceId,
    serviceId: 'telemetry-query',
    metric: 'telemetry.iql.unsupported',
    value: 1,
    labels: { kind: 'iql', signal, reason, mode: config.TELEMETRY_IQL_STRICT ? 'strict' : 'lint' },
  }
  // follows the metrics store, so a ClickHouse-only deployment never dials ES for its own counters
  const where = writeModes().metrics
  if (where !== 'clickhouse') esWriter.emit('metrics', doc)
  if (where !== 'es') clickhouseWriter.emit('metrics', doc)
}
