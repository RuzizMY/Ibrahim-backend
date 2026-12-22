import { AppError } from './errors.js'

/** Cursor = base64url of (createdAt, id) of the last item on the page (§3.1). */
export interface Cursor {
  createdAt: string
  id: string
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

export function decodeCursor(raw: string): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (typeof parsed.createdAt !== 'string' || typeof parsed.id !== 'string') throw new Error('shape')
    return parsed
  } catch {
    throw new AppError('invalid_cursor', 'Malformed pagination cursor', 400)
  }
}

export interface Page<T> {
  items: T[]
  nextCursor: string | null
}

/**
 * Build a page from rows fetched with `limit + 1`. Rows must carry createdAt + id
 * and be sorted (created_at, id) descending.
 */
export function toPage<T extends { id: string; createdAt: string | Date }>(rows: T[], limit: number): Page<T> {
  const items = rows.slice(0, limit)
  const last = items[items.length - 1]
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor({ id: last.id, createdAt: new Date(last.createdAt).toISOString() })
      : null
  return { items, nextCursor }
}

export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200
