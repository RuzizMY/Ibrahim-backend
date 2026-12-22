import { pino } from 'pino'
import { config } from '../../config.js'
import { newId } from '../../lib/ids.js'
import type { BulkResult, Scope, Signal, TelemetryWriter, WriteOptions } from '../types.js'
import { esClient } from './client.js'
import { buildQuery } from './query.js'
import { LOG_INDEX, WRITE_INDEX } from './indices.js'

const log = pino({ name: 'telemetry-store', level: config.LOG_LEVEL })

/**
 * docs/CLICKHOUSE.md §6 on Elasticsearch. Every document is written with `create` and an
 * explicit `_id`: the document's own `id` (a UUIDv7 stamped at normalize time, so a retried
 * queue job writes the SAME ids) or a fresh one. The id is lifted out of the source, so what
 * ES stores — and what every reader gets back — is the document exactly as before C1.
 *
 * A `create` that meets its own id again (a job retried after a partial success, a DLQ replay)
 * is a 409 that means "already written", and is counted as written rather than rejected.
 */

function split(doc: Record<string, unknown>): { id: string; source: Record<string, unknown> } {
  const { id, ...source } = doc
  return { id: typeof id === 'string' && id ? id : newId(), source }
}

function indexFor(signal: Signal, stream: string | undefined): string {
  // O3b: a tier stream is only ever an `ibrahim-logs-*` name
  return signal === 'logs' && stream?.startsWith(`${LOG_INDEX}-`) ? stream : WRITE_INDEX[signal]
}

export const esWriter: TelemetryWriter = {
  async write(signal: Signal, docs: Array<Record<string, unknown>>, opts: WriteOptions = {}): Promise<BulkResult> {
    if (docs.length === 0) return { indexed: 0, failed: 0 }
    const index = indexFor(signal, opts.stream)
    const operations = docs.flatMap((doc) => {
      const { id, source } = split(doc)
      return [{ create: { _id: id } }, source]
    })
    const res = await esClient.bulk({ index, refresh: opts.visible ? 'wait_for' : false, operations })
    if (!res.errors) return { indexed: docs.length, failed: 0 }
    let failed = 0
    let firstError: string | undefined
    const rejected: NonNullable<BulkResult['rejected']> = []
    res.items.forEach((item, i) => {
      const error = item.create?.error
      if (!error) return
      // the same id again: this document is already in the store
      if (item.create?.status === 409 || error.type === 'version_conflict_engine_exception') return
      failed += 1
      const message = `${error.type}: ${error.reason ?? 'unknown'}`
      firstError ??= message
      // items come back in request order, one per action
      const doc = docs[i]
      if (doc) rejected.push({ doc, error: message })
    })
    if (failed) log.warn({ index, failed, firstError }, 'telemetry bulk write partially rejected')
    return { indexed: docs.length - failed, failed, firstError, ...(failed ? { rejected } : {}) }
  },

  emit(signal: 'metrics' | 'events', doc: Record<string, unknown>): void {
    const { id, source } = split(doc)
    void esClient
      .index({ index: WRITE_INDEX[signal], op_type: 'create', id, refresh: false, document: source })
      .catch((err: Error) => log.debug({ err: err.message, signal }, 'telemetry emit dropped'))
  },

  async purge(s: Omit<Scope, 'from' | 'to' | 'q'>, before: string): Promise<void> {
    const query = buildQuery({ workspaceId: s.workspaceId, filters: s.filters, anyOf: s.anyOf, tolerant: s.tolerant })
    ;(query.bool!.filter as unknown[]).push({ range: { '@timestamp': { lt: before } } })
    await esClient.deleteByQuery({
      index: WRITE_INDEX[s.signal],
      conflicts: 'proceed',
      wait_for_completion: false,
      query,
    })
  },
}
