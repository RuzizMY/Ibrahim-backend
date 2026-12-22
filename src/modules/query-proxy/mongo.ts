import { ObjectId, type Document, type Sort } from 'mongodb'
import { errors } from '../../lib/errors.js'
import type { Config, Secrets } from '../data-sources/drivers.js'
import { getPool } from '../data-sources/pools.js'
import { DEFAULT_MAX_ROWS, MAX_ROWS_CAP, TIMEOUT_CAP_MS } from './sql.js'

/** Mongo proxy (§6.3) — find + aggregate, `$out`/`$merge` rejected. */

interface Source {
  id: string
  type: string
  config: Config
}

function mongoDb(source: Source, secrets: Secrets) {
  const pool = getPool(source.id, source.type, source.config, secrets)
  if (pool.kind !== 'mongodb') throw errors.badRequest('wrong_source_type', 'Endpoint requires a mongodb source')
  return pool.client.db(source.config.database || undefined)
}

export interface MongoFindRequest {
  collection: string
  filter?: Document
  projection?: Document
  sort?: Record<string, unknown>
  limit?: number
  skip?: number
}

export interface MongoResult {
  items: Document[]
  count: number
  truncated: boolean
  elapsedMs: number
}

export async function findMongo(source: Source, secrets: Secrets, req: MongoFindRequest): Promise<MongoResult> {
  const limit = Math.min(Math.max(1, req.limit ?? DEFAULT_MAX_ROWS), MAX_ROWS_CAP)
  const started = Date.now()
  const items = await mongoDb(source, secrets)
    .collection(req.collection)
    .find(req.filter ?? {}, {
      projection: req.projection,
      sort: req.sort as Sort | undefined,
      skip: req.skip,
      limit: limit + 1,
      maxTimeMS: TIMEOUT_CAP_MS,
    })
    .toArray()
  const truncated = items.length > limit
  const page = truncated ? items.slice(0, limit) : items
  return { items: page, count: page.length, truncated, elapsedMs: Date.now() - started }
}

/** Deep scan — `$out`/`$merge` can hide in sub-pipelines ($lookup, $facet, $unionWith). */
function findForbiddenStage(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenStage(item)
      if (hit) return hit
    }
    return null
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (key === '$out' || key === '$merge') return key
      const hit = findForbiddenStage(nested)
      if (hit) return hit
    }
  }
  return null
}

export interface MongoAggregateRequest {
  collection: string
  pipeline: Document[]
}

export async function aggregateMongo(source: Source, secrets: Secrets, req: MongoAggregateRequest): Promise<MongoResult> {
  const forbidden = findForbiddenStage(req.pipeline)
  if (forbidden) {
    throw errors.badRequest('forbidden_stage', `Aggregation stage ${forbidden} is not allowed through the proxy`)
  }
  const started = Date.now()
  const items = await mongoDb(source, secrets)
    .collection(req.collection)
    .aggregate([...req.pipeline, { $limit: MAX_ROWS_CAP + 1 }], { maxTimeMS: TIMEOUT_CAP_MS })
    .toArray()
  const truncated = items.length > MAX_ROWS_CAP
  const page = truncated ? items.slice(0, MAX_ROWS_CAP) : items
  return { items: page, count: page.length, truncated, elapsedMs: Date.now() - started }
}

/**
 * A bounded read for a SERVER-side caller — a dataset run, or a side of a
 * federated join — which may need more than a client is allowed to page
 * through. `maxRows` is therefore the caller's ceiling, never a request field,
 * and one document past it is fetched so `truncated` is an observation.
 */
export interface MongoScanRequest {
  collection: string
  filter?: Document
  projection?: Document
  sort?: Record<string, unknown>
  /** when present the read is an aggregation and the three above are ignored */
  pipeline?: Document[]
  maxRows: number
}

export async function scanMongo(source: Source, secrets: Secrets, req: MongoScanRequest): Promise<MongoResult> {
  const cap = Math.max(1, Math.floor(req.maxRows))
  const collection = mongoDb(source, secrets).collection(req.collection)
  const started = Date.now()
  let items: Document[]
  if (req.pipeline) {
    const forbidden = findForbiddenStage(req.pipeline)
    if (forbidden) {
      throw errors.badRequest('forbidden_stage', `Aggregation stage ${forbidden} is not allowed through the proxy`)
    }
    items = await collection.aggregate([...req.pipeline, { $limit: cap + 1 }], { maxTimeMS: TIMEOUT_CAP_MS }).toArray()
  } else {
    items = await collection
      .find(req.filter ?? {}, {
        projection: req.projection,
        sort: req.sort as Sort | undefined,
        limit: cap + 1,
        maxTimeMS: TIMEOUT_CAP_MS,
      })
      .toArray()
  }
  const truncated = items.length > cap
  const page = truncated ? items.slice(0, cap) : items
  return { items: page, count: page.length, truncated, elapsedMs: Date.now() - started }
}

/**
 * Single-document update (§6.3) — Compass-style inline edit. `set`/`unset` are
 * built into `$set`/`$unset` server-side; raw update operators are never accepted
 * from the client, so `$rename`, `$out`-in-pipeline, etc. are unreachable here.
 */
export interface MongoUpdateRequest {
  collection: string
  filter: Document
  set?: Document
  unset?: string[]
}

export interface MongoUpdateResult {
  matched: number
  modified: number
  elapsedMs: number
}

/** A 24-char hex `_id` is an ObjectId in wire JSON; coerce so the match hits. */
function coerceObjectId(filter: Document): Document {
  const id = filter._id
  if (typeof id === 'string' && /^[a-fA-F0-9]{24}$/.test(id)) {
    return { ...filter, _id: new ObjectId(id) }
  }
  return filter
}

/** Reject field names that would inject an operator or touch the immutable `_id`. */
function assertSettableFields(set: Document): void {
  for (const key of Object.keys(set)) {
    if (key.startsWith('$')) {
      throw errors.badRequest('invalid_field', `Field "${key}" may not start with "$"`)
    }
    if (key === '_id') {
      throw errors.badRequest('immutable_id', 'The _id field cannot be modified')
    }
  }
}

export async function updateMongo(source: Source, secrets: Secrets, req: MongoUpdateRequest): Promise<MongoUpdateResult> {
  if (!req.filter || Object.keys(req.filter).length === 0) {
    throw errors.badRequest('empty_filter', 'Update requires a filter (e.g. { _id })')
  }
  const hasSet = req.set && Object.keys(req.set).length > 0
  const hasUnset = req.unset && req.unset.length > 0
  if (!hasSet && !hasUnset) {
    throw errors.badRequest('empty_update', 'Update requires at least one set or unset field')
  }

  const update: Document = {}
  if (hasSet) {
    assertSettableFields(req.set!)
    update.$set = req.set
  }
  if (hasUnset) {
    update.$unset = Object.fromEntries(req.unset!.map((k) => [k, '']))
  }

  const started = Date.now()
  const res = await mongoDb(source, secrets)
    .collection(req.collection)
    .updateOne(coerceObjectId(req.filter), update, { maxTimeMS: TIMEOUT_CAP_MS })
  return { matched: res.matchedCount, modified: res.modifiedCount, elapsedMs: Date.now() - started }
}
