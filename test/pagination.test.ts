import { describe, expect, it } from 'vitest'
import { decodeCursor, encodeCursor, toPage } from '../src/lib/pagination.js'
import { AppError } from '../src/lib/errors.js'

describe('pagination', () => {
  it('round-trips a cursor', () => {
    const cursor = { createdAt: '2026-07-04T00:00:00.000Z', id: 'abc' }
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor)
  })

  it('rejects malformed cursors with invalid_cursor', () => {
    expect(() => decodeCursor('not-base64-json')).toThrowError(AppError)
    try {
      decodeCursor('####')
    } catch (err) {
      expect((err as AppError).code).toBe('invalid_cursor')
    }
  })

  it('emits nextCursor only when more rows exist', () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({
      id: `id-${i}`,
      createdAt: '2026-07-04T00:00:00.000Z',
    }))
    const full = toPage(rows, 2)
    expect(full.items).toHaveLength(2)
    expect(full.nextCursor).not.toBeNull()
    expect(decodeCursor(full.nextCursor!).id).toBe('id-1')

    const lastPage = toPage(rows, 3)
    expect(lastPage.items).toHaveLength(3)
    expect(lastPage.nextCursor).toBeNull()
  })
})
