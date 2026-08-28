/**
 * Plan 18 (pages) — fractional index unit tests.
 *
 * Pure functions, no Postgres/Redis: this is the only suite in the repo that
 * runs with nothing up. It pins the two properties the block ordering rests on
 * (keys sort bytewise; inserts never renumber untouched siblings) and measures
 * where rebalancing actually becomes necessary.
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_KEY_LEN,
  byPosition,
  generateKeyBetween,
  generateNKeysBetween,
  isValidPosition,
  needsRebalance,
  rekeyGroup,
} from '../src/lib/fracindex.js'

const sorted = (a: string[]): boolean => a.every((v, i) => i === 0 || a[i - 1]! < v)

describe('fracindex', () => {
  it('generates a stable first key and keeps ordering across appends', () => {
    const first = generateKeyBetween(null, null)
    expect(first).toBe(generateKeyBetween(null, null))
    expect(isValidPosition(first)).toBe(true)

    const keys = [first]
    for (let i = 0; i < 100; i++) keys.push(generateKeyBetween(keys[keys.length - 1]!, null))
    expect(sorted(keys)).toBe(true)
    expect(keys.every(isValidPosition)).toBe(true)
  })

  it('generateNKeysBetween fills a bounded gap in order', () => {
    const [a, b] = [generateKeyBetween(null, null), generateKeyBetween(generateKeyBetween(null, null), null)]
    const mid = generateNKeysBetween(a, b, 20)
    expect(mid).toHaveLength(20)
    expect(sorted([a!, ...mid, b!])).toBe(true)
  })

  it('keeps an array sorted under 10000 random inserts', () => {
    // deterministic PRNG — Math.random would make a failure unreproducible
    let seed = 0x2f6e2b1
    const rand = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }

    const keys: string[] = [generateKeyBetween(null, null)!]
    for (let i = 0; i < 10_000; i++) {
      const at = rand(keys.length + 1)
      const left = at === 0 ? null : keys[at - 1]!
      const right = at === keys.length ? null : keys[at]!
      keys.splice(at, 0, generateKeyBetween(left, right)!)
    }

    expect(keys).toHaveLength(10_001)
    expect(sorted(keys)).toBe(true)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys.every(isValidPosition)).toBe(true)
  })

  it('worst case — always inserting at slot 1 — trips MAX_KEY_LEN in a bounded number of steps', () => {
    const a = generateKeyBetween(null, null)!
    let right = generateKeyBetween(a, null)!

    let steps = 0
    while (right.length <= MAX_KEY_LEN && steps < 500) {
      right = generateKeyBetween(a, right)!
      steps++
    }

    // This is what proves rebalancing is needed at all, and how soon: base-52
    // bisection buys ~log2(52) ≈ 5.7 inserts per extra character, so the
    // 40-char cap is ~229 adversarial inserts deep — i.e. a user hammering
    // "insert above" on the same block will eventually get there, and the
    // batch transaction has to re-key. Bounded, not unreachable.
    expect(steps).toBe(229)
    expect(right.length).toBeGreaterThan(MAX_KEY_LEN)
    expect(needsRebalance([a, right])).toBe(true)
  })

  it('needsRebalance flags duplicates as well as over-long keys', () => {
    expect(needsRebalance(['a0', 'a1'])).toBe(false)
    expect(needsRebalance(['a0', 'a0'])).toBe(true)
    expect(needsRebalance(['a0', 'a'.repeat(MAX_KEY_LEN + 1)])).toBe(true)
  })

  it('rekeyGroup produces short, ordered, valid keys', () => {
    expect(rekeyGroup(0)).toEqual([])
    const keys = rekeyGroup(500)
    expect(keys).toHaveLength(500)
    expect(sorted(keys)).toBe(true)
    expect(keys.every((k) => k.length <= MAX_KEY_LEN)).toBe(true)
    expect(keys.every(isValidPosition)).toBe(true)
  })

  it('rejects malformed positions', () => {
    expect(isValidPosition('')).toBe(false)
    expect(isValidPosition('a-0')).toBe(false)
    expect(isValidPosition('a 0')).toBe(false)
    expect(isValidPosition('a'.repeat(65))).toBe(false)
    expect(isValidPosition(null)).toBe(false)
    expect(isValidPosition(12)).toBe(false)
  })

  it('byPosition breaks ties on id so ordering is deterministic', () => {
    const rows = [
      { id: 'b', position: 'a1' },
      { id: 'a', position: 'a1' },
      { id: 'c', position: 'a0' },
    ]
    expect([...rows].sort(byPosition).map((r) => r.id)).toEqual(['c', 'a', 'b'])
  })
})
