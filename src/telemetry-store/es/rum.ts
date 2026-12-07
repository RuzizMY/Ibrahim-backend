import { pino } from 'pino'
import { config } from '../../config.js'
import { esClient } from './client.js'
import { platformEsInUse } from '../modes.js'

const log = pino({ name: 'rum-store', level: config.LOG_LEVEL })

/**
 * docs/ANALYTICS.md §3 / §7.7 — real-user monitoring events live in their own data stream,
 * `ibrahim-rum`. Not a `Signal` of the routed store: RUM is Elasticsearch-only until a
 * ClickHouse table exists for it, so it gets this small writer instead of a fifth signal
 * every ClickHouse mode, table and cutover would then have to know about.
 *
 * Still inside `src/telemetry-store/`, so the "no other file imports a store client" rule
 * holds.
 */

export const RUM_INDEX = 'ibrahim-rum'
export const RUM_READ_INDEX = `${RUM_INDEX}*`

export interface RumBulkResult {
  indexed: number
  failed: number
  firstError?: string
}

/** Is there a store to write RUM into at all? False when every signal moved to ClickHouse. */
export const rumStoreAvailable = (): boolean => platformEsInUse()

export const rumStore = {
  /**
   * `create` with the document's own `_id` (derived from app + client event id at accept
   * time), so a retried queue job — or a beacon the browser sent twice that slipped past the
   * Redis dedup — is a 409 that means "already written", not a second copy.
   */
  async write(docs: Array<Record<string, unknown> & { _id: string }>): Promise<RumBulkResult> {
    if (docs.length === 0) return { indexed: 0, failed: 0 }
    const operations = docs.flatMap(({ _id, ...source }) => [{ create: { _id } }, source])
    const res = await esClient.bulk({ index: RUM_INDEX, refresh: false, operations })
    if (!res.errors) return { indexed: docs.length, failed: 0 }
    let failed = 0
    let firstError: string | undefined
    for (const item of res.items) {
      const error = item.create?.error
      if (!error) continue
      if (item.create?.status === 409 || error.type === 'version_conflict_engine_exception') continue
      failed += 1
      firstError ??= `${error.type}: ${error.reason ?? 'unknown'}`
    }
    if (failed) log.warn({ failed, firstError }, 'rum bulk write partially rejected')
    return { indexed: docs.length - failed, failed, firstError }
  },

  /**
   * §7.8 erasure: every event of one subject, across every backing index of the stream.
   * Synchronous (`wait_for_completion`) so the answer can say how many were removed; a
   * subject is one user or one session, never a range scan of the whole app. Snapshots
   * are not touched — they age out by SLM expiry, and the caller says so.
   */
  async erase(input: {
    workspaceId: string
    appId?: string
    userId?: string
    sessionId?: string
  }): Promise<{ deleted: number; failures: number }> {
    const filter: unknown[] = [{ term: { workspaceId: input.workspaceId } }]
    if (input.appId) filter.push({ term: { 'app.id': input.appId } })
    if (input.userId) filter.push({ term: { 'user.id': input.userId } })
    if (input.sessionId) filter.push({ term: { 'session.id': input.sessionId } })
    // a subject is required — refusing here too, so no caller can turn this into "erase the app"
    if (!input.userId && !input.sessionId) throw new Error('rum erase needs a userId or a sessionId')
    const res = await esClient.deleteByQuery(
      {
        index: RUM_READ_INDEX,
        conflicts: 'proceed',
        refresh: true,
        wait_for_completion: true,
        allow_no_indices: true,
        ignore_unavailable: true,
        query: { bool: { filter } },
      } as never,
      { ignore: [404] },
    )
    const body = res as unknown as { deleted?: number; failures?: unknown[] }
    return { deleted: body.deleted ?? 0, failures: body.failures?.length ?? 0 }
  },
}
