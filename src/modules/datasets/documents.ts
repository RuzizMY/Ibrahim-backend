import { ObjectId } from 'mongodb'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import { resolveTimeToken } from '../analytics/sql.js'
import { queryProxy } from '../query-proxy/service.js'
import { interpolateEs, type Variables } from './interpolate.js'
import type { DatasetField } from './schemas.js'

/**
 * Rows out of a connection that has no SQL to compile to — a MongoDB
 * collection, or a JSON API behind a `bearer` connector.
 *
 * Both are read whole (bounded) and handed over as rows: a dataset run shows
 * them, and the analytics broker (`analytics/federate.ts`) joins and
 * aggregates them in DuckDB next to whatever the other side is. That is what
 * makes "which documents in Mongo have no row in MySQL" one query instead of a
 * script.
 *
 * The dataset's `query` is a JSON object for both, as it already is for
 * Elasticsearch, and variables interpolate the same structural way: a string
 * value that is exactly `"$name"` is replaced, a key never is.
 */

/** Connection types this module reads — every one of them goes to the broker. */
export const DOCUMENT_SOURCE_TYPES = ['mongodb', 'bearer']

export interface DocumentRows {
  rows: Array<Record<string, unknown>>
  /** more existed than the caller's ceiling — NOT set when the query's own `limit` was the bound */
  truncated: boolean
  elapsedMs: number
}

export interface DocumentReadOptions {
  /** the caller's ceiling; one row past it is what `truncated` reports */
  maxRows: number
  now?: Date
}

// ── MongoDB ─────────────────────────────────────────────────────────────────

const mongoQuerySchema = z
  .object({
    collection: z.string().min(1).max(255),
    filter: z.record(z.unknown()).optional(),
    projection: z.record(z.unknown()).optional(),
    sort: z.record(z.unknown()).optional(),
    /** the author's own bound — "the newest 500" — as opposed to the platform's ceiling */
    limit: z.number().int().min(1).optional(),
    /** an aggregation instead of a find; `filter`/`projection`/`sort` then belong inside it */
    pipeline: z.array(z.record(z.unknown())).max(50).optional(),
  })
  .strict()
  .refine((q) => !q.pipeline || (!q.filter && !q.projection && !q.sort), {
    message: 'a pipeline carries its own $match/$project/$sort — do not also send filter, projection or sort',
  })

export type MongoDatasetQuery = z.infer<typeof mongoQuerySchema>

function parseJsonQuery(query: string, shape: string): unknown {
  try {
    return JSON.parse(query)
  } catch {
    throw errors.badRequest('invalid_query', `query must be a JSON object ${shape}`)
  }
}

export function parseMongoDatasetQuery(query: string): MongoDatasetQuery {
  const parsed = mongoQuerySchema.safeParse(parseJsonQuery(query, '{ collection, filter? } for mongodb sources'))
  if (!parsed.success) {
    throw errors.badRequest('invalid_query', `mongodb query: ${parsed.error.issues[0]?.message ?? 'invalid'}`, {
      expected: '{ collection, filter?, projection?, sort?, limit? } or { collection, pipeline }',
    })
  }
  return parsed.data
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)

/**
 * JSON has no date and no ObjectId, and a Mongo filter is useless without
 * them. The two Extended JSON wrappers that matter are revived here:
 * `{ "$date": … }` and `{ "$oid": … }`. `$date` also takes the relative tokens
 * the rest of the platform speaks (`now-3d`), so "created in the last three
 * days" is a saved query rather than a date somebody has to keep editing.
 */
export function reviveMongoValues(node: unknown, now?: Date): unknown {
  if (Array.isArray(node)) return node.map((item) => reviveMongoValues(item, now))
  if (!isPlainObject(node)) return node
  const keys = Object.keys(node)
  if (keys.length === 1 && keys[0] === '$date') {
    const value = node.$date
    if (typeof value === 'number') return new Date(value)
    if (typeof value === 'string') return resolveTimeToken(value, now)
    throw errors.badRequest('invalid_query', '$date takes an ISO instant, epoch milliseconds, or a relative token like now-3d')
  }
  if (keys.length === 1 && keys[0] === '$oid') {
    const value = node.$oid
    if (typeof value !== 'string' || !/^[a-fA-F0-9]{24}$/.test(value)) {
      throw errors.badRequest('invalid_query', '$oid takes a 24-character hex string')
    }
    return new ObjectId(value)
  }
  return Object.fromEntries(keys.map((key) => [key, reviveMongoValues(node[key], now)]))
}

/**
 * A document's values as a table can hold them. An ObjectId becomes its hex
 * string — the form the OTHER system stored it in, which is what a join key
 * has to match — and the remaining BSON scalars become their text. Nested
 * documents stay nested: flattening is a `$project`, the author's to write.
 */
function plainValue(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value
  if (Array.isArray(value)) return value.map(plainValue)
  if (typeof value !== 'object') return value
  const bson = (value as { _bsontype?: unknown })._bsontype
  if (typeof bson === 'string') {
    if (bson === 'ObjectId') return (value as ObjectId).toHexString()
    return String(value)
  }
  if (Buffer.isBuffer(value)) return value.toString('base64')
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, plainValue(nested)]))
}

/**
 * Variables for a Mongo query. Structural like every other kind — a string
 * that is exactly `"$name"` is replaced, a key never is — but an UNKNOWN name
 * is left alone instead of refused, because `"$title"` is also how an
 * aggregation names a field, and a pipeline is full of them.
 */
function interpolateMongo(node: unknown, variables: Variables): unknown {
  if (typeof node === 'string') {
    const match = /^\$([a-zA-Z_][a-zA-Z0-9_]*)$/.exec(node)
    return match && match[1]! in variables ? variables[match[1]!] : node
  }
  if (Array.isArray(node)) return node.map((item) => interpolateMongo(item, variables))
  if (isPlainObject(node)) {
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, interpolateMongo(value, variables)]))
  }
  return node
}

export const documentToRow = (doc: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(doc).map(([key, value]) => [key, plainValue(value)]))

export async function readMongoRows(
  workspaceId: string,
  sourceId: string,
  query: string,
  variables: Variables,
  opts: DocumentReadOptions,
): Promise<DocumentRows> {
  const parsed = reviveMongoValues(interpolateMongo(parseMongoDatasetQuery(query), variables), opts.now) as MongoDatasetQuery
  // The author's own limit is part of the question; the platform's ceiling is
  // not. Only running into the second one means rows went missing.
  const own = parsed.limit !== undefined && parsed.limit < opts.maxRows ? parsed.limit : null
  const res = await queryProxy.mongo.scan(workspaceId, sourceId, {
    collection: parsed.collection,
    filter: parsed.filter,
    projection: parsed.projection,
    sort: parsed.sort,
    pipeline: parsed.pipeline,
    maxRows: own ?? opts.maxRows,
  })
  return {
    rows: res.items.map((item) => documentToRow(item as Record<string, unknown>)),
    truncated: own === null && res.truncated,
    elapsedMs: res.elapsedMs,
  }
}

// ── HTTP (bearer) ───────────────────────────────────────────────────────────

const httpQuerySchema = z
  .object({
    /**
     * GET and POST only. A dataset is run by every viewer of every panel built
     * on it, on a timer — a PUT or a DELETE here would be a write nobody
     * pressed a button for.
     */
    method: z.enum(['GET', 'POST']).default('GET'),
    path: z.string().max(2048).default('/'),
    query: z.record(z.union([z.string().max(2000), z.number(), z.boolean()])).optional(),
    headers: z.record(z.string().max(4096)).optional(),
    body: z.unknown().optional(),
    /** dotted path to the array of rows inside the response — `data.items`; absent means the body IS the array */
    rowsPath: z.string().max(256).regex(/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/, 'expected a dotted path like data.items').optional(),
  })
  .strict()

export type HttpDatasetQuery = z.infer<typeof httpQuerySchema>

export function parseHttpDatasetQuery(query: string): HttpDatasetQuery {
  const parsed = httpQuerySchema.safeParse(parseJsonQuery(query, '{ path, rowsPath? } for bearer (HTTP) sources'))
  if (!parsed.success) {
    throw errors.badRequest('invalid_query', `http query: ${parsed.error.issues[0]?.message ?? 'invalid'}`, {
      expected: '{ method?, path, query?, headers?, body?, rowsPath? }',
    })
  }
  return parsed.data
}

/** The array of rows inside a JSON response, or a refusal that says where it looked. */
export function extractRows(body: unknown, rowsPath?: string): Array<Record<string, unknown>> {
  let node: unknown = body
  for (const segment of rowsPath ? rowsPath.split('.') : []) {
    node = isPlainObject(node) ? node[segment] : undefined
  }
  if (!Array.isArray(node)) {
    throw errors.badRequest(
      'invalid_response',
      rowsPath
        ? `the response has no array at "${rowsPath}"`
        : 'the response is not a JSON array — set rowsPath to where the rows are (for example "data.items")',
    )
  }
  return node.map((item) => (isPlainObject(item) ? item : { value: item }))
}

export async function readHttpRows(
  workspaceId: string,
  sourceId: string,
  query: string,
  variables: Variables,
  opts: DocumentReadOptions,
): Promise<DocumentRows> {
  const parsed = httpQuerySchema.parse(interpolateEs(parseHttpDatasetQuery(query), variables))
  const res = await queryProxy.http.request(workspaceId, sourceId, {
    method: parsed.method,
    path: parsed.path,
    headers: parsed.headers,
    query: parsed.query ? Object.fromEntries(Object.entries(parsed.query).map(([key, value]) => [key, String(value)])) : undefined,
    body: parsed.body,
  })
  if (res.status >= 400) {
    throw errors.badRequest('query_failed', `the API answered ${res.status} ${res.statusText}`.trim())
  }
  // A body cut at the proxy's byte cap is not parseable, and half a response
  // is not a smaller table — it is a wrong one.
  if (res.truncated) {
    throw errors.badRequest('response_too_large', 'the API response is larger than the proxy reads — page it, or narrow the request')
  }
  const all = extractRows(res.body, parsed.rowsPath)
  const truncated = all.length > opts.maxRows
  return { rows: truncated ? all.slice(0, opts.maxRows) : all, truncated, elapsedMs: res.elapsedMs }
}

// ── shared ──────────────────────────────────────────────────────────────────

/** How many rows are looked at to decide a document source's columns. */
const FIELD_SAMPLE_ROWS = 200

/**
 * Documents do not share a shape, so the columns are the union of the keys
 * seen, and a column is a metric only when every value seen in it is a number.
 */
export function deriveDocumentFields(rows: Array<Record<string, unknown>>): DatasetField[] {
  const seen = new Map<string, { present: number; numeric: number }>()
  for (const row of rows.slice(0, FIELD_SAMPLE_ROWS)) {
    for (const [key, value] of Object.entries(row)) {
      const entry = seen.get(key) ?? { present: 0, numeric: 0 }
      if (value !== null && value !== undefined) {
        entry.present += 1
        if (typeof value === 'number') entry.numeric += 1
      }
      seen.set(key, entry)
    }
  }
  return [...seen].map(([key, entry]) => ({
    key,
    label: key,
    kind: entry.present > 0 && entry.numeric === entry.present ? 'metric' : 'dimension',
  }))
}

export async function readDocumentRows(
  workspaceId: string,
  source: { id: string; type: string },
  query: string,
  variables: Variables,
  opts: DocumentReadOptions,
): Promise<DocumentRows> {
  if (source.type === 'mongodb') return readMongoRows(workspaceId, source.id, query, variables, opts)
  if (source.type === 'bearer') return readHttpRows(workspaceId, source.id, query, variables, opts)
  throw errors.internal(`readDocumentRows called with a ${source.type} source`)
}
