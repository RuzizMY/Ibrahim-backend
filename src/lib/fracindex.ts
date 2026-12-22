import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing'

/**
 * Fractional indexing for sibling ordering (pages in the tree, blocks within a
 * page). Keys sort correctly under plain byte comparison, so ordering is a
 * `ORDER BY position` with no renumbering of untouched rows on insert.
 *
 * The frontend depends on the *same* npm package (`lib/fracindex.ts` there) —
 * two hand-written implementations that must agree byte-for-byte would be a
 * bug factory, and a client-minted key is validated and stored verbatim here.
 *
 * Default alphabet is BASE_52 (A-Z/a-z) with A-Z/a-z heads, e.g. "a0", "a0V",
 * "Zz" — always matching POSITION_RE.
 */

export { generateKeyBetween, generateNKeysBetween }

/**
 * Keys grow one character per "insert between the same two neighbours". Past
 * this length the sibling group is re-keyed from scratch inside the batch
 * transaction (§A2 rebalance).
 */
export const MAX_KEY_LEN = 40

/** Hard cap accepted from a client; anything longer is a bug or an attack. */
export const MAX_KEY_LEN_ACCEPTED = 64

export const POSITION_RE = /^[0-9A-Za-z]+$/

export function isValidPosition(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_KEY_LEN_ACCEPTED &&
    POSITION_RE.test(value)
  )
}

/** True when a sibling group needs re-keying: an over-long key or a duplicate. */
export function needsRebalance(positions: string[]): boolean {
  if (positions.some((p) => p.length > MAX_KEY_LEN)) return true
  return new Set(positions).size !== positions.length
}

/** Fresh, evenly spaced keys for a whole sibling group, in the given order. */
export function rekeyGroup(count: number): string[] {
  if (count === 0) return []
  return generateNKeysBetween(null, null, count)
}

/** Sort helper: positions compare bytewise, ties broken by id for determinism. */
export function byPosition<T extends { position: string; id: string }>(a: T, b: T): number {
  if (a.position === b.position) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  return a.position < b.position ? -1 : 1
}
