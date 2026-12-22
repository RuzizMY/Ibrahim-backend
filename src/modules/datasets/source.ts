import { createHash } from 'node:crypto'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { resolveTimeToken } from '../analytics/sql.js'
import { parseTabularFile, type TabularData } from './files/index.js'
import { loadDriveRows } from './google-drive.js'
import { readObject } from './objects.js'
import type { DataTimeRange, DatasetSource } from './schemas.js'
import { loadUpload, readUploadBytes } from './uploads.js'

/**
 * PLAN_12 D0.2 — rows out of a source that has no connection.
 *
 * A connection dataset pushes its work into a database. A file one cannot: the
 * rows are a file, so somebody has to read it. This module is the only place
 * that happens, and it is bounded twice over — the file itself is capped
 * (`DATASET_FILE_MAX_ROWS`, refused rather than truncated) and the parse result
 * is cached, so a dashboard of twelve panels over one CSV parses it once.
 *
 * The cache is per process and TTL-bounded rather than ETag-checked: a HEAD per
 * panel would cost more than it saves, and `DATASET_FILE_CACHE_SECONDS` is the
 * honest statement of how stale a re-uploaded object may look.
 */

interface CacheEntry {
  data: TabularData
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()
let cachedRows = 0

function cacheKey(workspaceId: string, source: DatasetSource): string {
  return createHash('sha256').update(JSON.stringify({ workspaceId, source })).digest('hex')
}

function evict(key: string): void {
  const entry = cache.get(key)
  if (!entry) return
  cachedRows -= entry.data.rows.length
  cache.delete(key)
}

function remember(key: string, data: TabularData): void {
  if (config.DATASET_FILE_CACHE_SECONDS <= 0) return
  evict(key)
  // Insertion order is eviction order — the oldest parse goes first, which for
  // a dashboard's worth of panels is the file nobody is looking at any more.
  while (cachedRows + data.rows.length > config.DATASET_FILE_CACHE_MAX_ROWS && cache.size > 0) {
    evict(cache.keys().next().value as string)
  }
  if (data.rows.length > config.DATASET_FILE_CACHE_MAX_ROWS) return
  cache.set(key, { data, expiresAt: Date.now() + config.DATASET_FILE_CACHE_SECONDS * 1000 })
  cachedRows += data.rows.length
}

function recall(key: string): TabularData | null {
  const entry = cache.get(key)
  if (!entry) return null
  if (entry.expiresAt <= Date.now()) {
    evict(key)
    return null
  }
  return entry.data
}

/** Test seam and the answer to "a file dataset was edited": drop everything parsed. */
export function clearFileCache(): void {
  cache.clear()
  cachedRows = 0
}

/**
 * Every row of a file-backed dataset, typed. The whole file: aggregation
 * happens over it in `analytics/duck.ts`, and answering "revenue by month" from
 * a prefix of the file would be a wrong number, not a partial one.
 */
export async function loadFileRows(workspaceId: string, source: DatasetSource): Promise<TabularData> {
  if (source.kind === 'connection') {
    throw errors.internal('loadFileRows called with a connection source')
  }
  const key = cacheKey(workspaceId, source)
  const cached = recall(key)
  if (cached) return cached

  // Drive reads its own bytes: a native Google Sheet has none to read, so the
  // download-then-parse shape below cannot express it.
  if (source.kind === 'google_drive') {
    const data = await loadDriveRows(workspaceId, source)
    remember(key, data)
    return data
  }

  let body: Buffer
  if (source.kind === 'file') {
    const upload = await loadUpload(workspaceId, source.uploadRef)
    body = await readUploadBytes(upload)
  } else {
    body = (await readObject(source.provider, source.uri)).body
  }

  const data = await parseTabularFile(body, {
    format: source.format,
    sheet: source.sheet,
    delimiter: source.delimiter,
  })
  remember(key, data)
  return data
}

/**
 * The `{ field, from, to }` range a panel without a query model carries. On a
 * connection dataset the source applies it; over a file we apply it here, with
 * the same "a value that is not a time does not match" rule the analytics
 * executor uses. A row whose field is missing or unparseable is excluded — a
 * range asks a question about time, and a row that cannot answer it is not in
 * the answer.
 */
export function applyTimeRange(data: TabularData, range: DataTimeRange, now?: Date): TabularData {
  const from = range.from ? resolveTimeToken(range.from, now).getTime() : null
  const to = range.to ? resolveTimeToken(range.to, now).getTime() : null
  if (from === null && to === null) return data
  if (!data.fields.some((field) => field.key === range.field)) {
    throw errors.badRequest('unknown_field', `"${range.field}" is not a column of this dataset`)
  }
  const rows = data.rows.filter((row) => {
    const value = row[range.field]
    const time = value instanceof Date ? value.getTime() : Date.parse(String(value ?? ''))
    if (Number.isNaN(time)) return false
    if (from !== null && time < from) return false
    if (to !== null && time > to) return false
    return true
  })
  return { ...data, rows }
}
