import { ObjectId } from 'mongodb'
import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import {
  deriveDocumentFields,
  documentToRow,
  extractRows,
  parseHttpDatasetQuery,
  parseMongoDatasetQuery,
  reviveMongoValues,
} from '../src/modules/datasets/documents.js'

/**
 * Document sources — a MongoDB collection or a JSON API as a dataset. The
 * reads themselves go through `query-proxy`; what is pinned here is the part
 * this module owns: what a stored query may say, and what a document becomes
 * on its way to being a row.
 */

const code = (fn: () => unknown): string => {
  try {
    fn()
  } catch (err) {
    return err instanceof AppError ? err.code : String(err)
  }
  return 'no error'
}

describe('a mongodb dataset query', () => {
  it('is a find or a pipeline, never both, and nothing else', () => {
    expect(parseMongoDatasetQuery('{"collection":"conversations","filter":{"status":"open"},"limit":50}')).toEqual({
      collection: 'conversations',
      filter: { status: 'open' },
      limit: 50,
    })
    expect(parseMongoDatasetQuery('{"collection":"c","pipeline":[{"$match":{}}]}').pipeline).toHaveLength(1)
    expect(code(() => parseMongoDatasetQuery('{"collection":"c","pipeline":[],"filter":{}}'))).toBe('invalid_query')
    expect(code(() => parseMongoDatasetQuery('{"filter":{}}'))).toBe('invalid_query')
    expect(code(() => parseMongoDatasetQuery('{"collection":"c","update":{}}'))).toBe('invalid_query')
    expect(code(() => parseMongoDatasetQuery('db.c.find()'))).toBe('invalid_query')
  })

  it('revives dates — relative ones too — and object ids, which JSON cannot carry', () => {
    const now = new Date('2026-10-09T12:00:00Z')
    const revived = reviveMongoValues(
      {
        createdAt: { $gte: { $date: 'now-3d' }, $lt: { $date: '2026-10-09T00:00:00Z' } },
        seenAt: { $date: 1_700_000_000_000 },
        owner: { $oid: '507f1f77bcf86cd799439011' },
        tags: { $in: ['a', 'b'] },
      },
      now,
    ) as Record<string, any>
    expect(revived.createdAt.$gte).toEqual(new Date('2026-10-06T12:00:00Z'))
    expect(revived.createdAt.$lt).toEqual(new Date('2026-10-09T00:00:00Z'))
    expect(revived.seenAt).toEqual(new Date(1_700_000_000_000))
    expect(revived.owner).toBeInstanceOf(ObjectId)
    expect(revived.tags).toEqual({ $in: ['a', 'b'] })
    expect(code(() => reviveMongoValues({ _id: { $oid: 'nope' } }))).toBe('invalid_query')
    expect(code(() => reviveMongoValues({ at: { $date: 'last tuesday' } }))).toBe('invalid_time')
  })

  it('turns a document into a row whose id matches the string the other system stored', () => {
    const at = new Date('2026-10-08T00:00:00Z')
    const row = documentToRow({
      _id: new ObjectId('507f1f77bcf86cd799439011'),
      title: 'Refund',
      createdAt: at,
      meta: { owner: new ObjectId('507f1f77bcf86cd799439012'), n: 2 },
      gone: undefined,
    })
    expect(row).toEqual({
      _id: '507f1f77bcf86cd799439011',
      title: 'Refund',
      createdAt: at,
      meta: { owner: '507f1f77bcf86cd799439012', n: 2 },
      gone: null,
    })
  })

  it('derives columns from every document seen, not only the first', () => {
    expect(deriveDocumentFields([{ _id: 'a', n: 1 }, { _id: 'b', n: 2, title: 'x' }, { _id: 'c', n: null }])).toEqual([
      { key: '_id', label: '_id', kind: 'dimension' },
      { key: 'n', label: 'n', kind: 'metric' },
      { key: 'title', label: 'title', kind: 'dimension' },
    ])
  })
})

describe('an http dataset query', () => {
  it('reads, and only reads', () => {
    expect(parseHttpDatasetQuery('{"path":"/v1/orders","rowsPath":"data.items"}')).toEqual({
      method: 'GET',
      path: '/v1/orders',
      rowsPath: 'data.items',
    })
    expect(parseHttpDatasetQuery('{"method":"POST","path":"/search","body":{"q":"x"}}').method).toBe('POST')
    expect(code(() => parseHttpDatasetQuery('{"method":"DELETE","path":"/v1/orders"}'))).toBe('invalid_query')
    expect(code(() => parseHttpDatasetQuery('{"path":"/x","rowsPath":"a..b"}'))).toBe('invalid_query')
  })

  it('finds the rows inside the response, or says where it looked', () => {
    expect(extractRows([{ id: 1 }, 2])).toEqual([{ id: 1 }, { value: 2 }])
    expect(extractRows({ data: { items: [{ id: 1 }] } }, 'data.items')).toEqual([{ id: 1 }])
    expect(code(() => extractRows({ data: [] }))).toBe('invalid_response')
    expect(code(() => extractRows({ data: {} }, 'data.items'))).toBe('invalid_response')
  })
})
