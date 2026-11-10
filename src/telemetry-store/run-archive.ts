import { gunzipSync, gzipSync } from 'node:zlib'
import { pino } from 'pino'
import { config } from '../config.js'
import { newId } from '../lib/ids.js'
import { getObjectBuffer, putObject, s3Configured, sanitizeSegment } from '../lib/storage.js'
import { esClient } from './es/client.js'
import { ARCHIVE_INDEX } from './es/indices.js'
import { platformEsInUse } from './modes.js'
import type { RunArchive, RunArchiveKind } from './types.js'

const log = pino({ name: 'run-archive', level: config.LOG_LEVEL })

/**
 * docs/CLICKHOUSE.md §4.5 — a finished run (workflow · pipeline · deployment) is ONE document
 * that is written once and read back whole by its pointer. That is an object, not telemetry, so
 * from C1 on it goes to object storage and the Postgres row keeps `s3:<key>`.
 *
 * `get` still reads the legacy `<index>/<_id>` pointers every run before C1 carries; those stop
 * resolving when ES is removed, which is why C9 copies them first (`telemetry:archive-runs-to-s3`).
 * Where object storage is not configured — or refuses the write — the archive goes to ES as
 * before rather than being lost.
 */

export const S3_PREFIX = 's3:'
/** a run's whole log; the runners already scrub and cap what they collect */
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024

function archiveKey(kind: RunArchiveKind, doc: Record<string, unknown>): string {
  const ws = sanitizeSegment(String(doc.workspaceId ?? 'unknown'))
  const day = String(doc['@timestamp'] ?? new Date().toISOString()).slice(0, 10)
  return `run-archives/${kind}/${ws}/${sanitizeSegment(day)}/${newId()}.json.gz`
}

/** a pointer this store did not write to object storage: `<index>/<_id>` in the platform ES */
export const isLegacyRef = (ref: string): boolean => !ref.startsWith(S3_PREFIX)

/**
 * docs/CLICKHOUSE.md C8/C9 — the object a LEGACY archive is copied to. Named by the row that
 * points at it, not by a fresh id, so the copy is idempotent: a run interrupted between the write
 * and the pointer swap writes the same key again instead of leaving an orphan beside it.
 */
export function legacyCopyKey(kind: RunArchiveKind, rowId: string, doc: Record<string, unknown>): string {
  const ws = sanitizeSegment(String(doc.workspaceId ?? 'unknown'))
  const day = String(doc['@timestamp'] ?? '').slice(0, 10) || 'undated'
  return `run-archives/${kind}/${ws}/${sanitizeSegment(day)}/legacy-${sanitizeSegment(rowId)}.json.gz`
}

/** Write `doc` at `key` exactly as `put` would; returns the pointer. */
export async function putArchiveAt(key: string, doc: Record<string, unknown>): Promise<string> {
  await putObject(key, gzipSync(Buffer.from(JSON.stringify(doc))), 'application/gzip')
  return `${S3_PREFIX}${key}`
}

async function putLegacy(kind: RunArchiveKind, doc: Record<string, unknown>): Promise<string | null> {
  const index = ARCHIVE_INDEX[kind]
  const res = await esClient.index({ index, op_type: 'create', document: doc })
  return `${index}/${res._id}`
}

export const runArchive: RunArchive = {
  async put(kind, doc) {
    if (s3Configured()) {
      const key = archiveKey(kind, doc)
      try {
        await putObject(key, gzipSync(Buffer.from(JSON.stringify(doc))), 'application/gzip')
        return `${S3_PREFIX}${key}`
      } catch (err) {
        log.warn({ err: (err as Error).message, kind }, 'run archive: object storage refused the write — archiving to the event store')
      }
    }
    if (!platformEsInUse()) {
      log.warn({ kind }, 'run archive drop: object storage is not configured (or refused) and TELEMETRY_STORE=clickhouse leaves no event store to fall back to')
      return null
    }
    try {
      return await putLegacy(kind, doc)
    } catch (err) {
      log.warn({ err: (err as Error).message, kind }, 'run archive drop: no store reachable')
      return null
    }
  },

  async get(ref) {
    if (ref.startsWith(S3_PREFIX)) {
      const buf = await getObjectBuffer(ref.slice(S3_PREFIX.length), MAX_ARCHIVE_BYTES)
      if (!buf) return null
      return JSON.parse(gunzipSync(buf).toString('utf8')) as Record<string, unknown>
    }
    const slash = ref.indexOf('/')
    if (slash <= 0) return null
    // a legacy ES pointer with no platform ES left: copy them first (`telemetry:archive-runs-to-s3`)
    if (!platformEsInUse()) return null
    const res = await esClient.get<Record<string, unknown>>({ index: ref.slice(0, slash), id: ref.slice(slash + 1) })
    return res._source ?? null
  },
}
