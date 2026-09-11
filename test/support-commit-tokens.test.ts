import { describe, expect, it } from 'vitest'
import {
  hasCommitToken,
  parseCommitTokens,
  stripCommitTokens,
} from '../src/modules/support/commit-tokens.js'

/**
 * The commit-token grammar, on its own. No app, no database — these are the
 * functions every strip point and the auto-linker depend on, so they are worth
 * pinning independently of anything that has to boot.
 */

const PROJECT = '9f3a1c2e-4b7d-4a11-9c8e-2d5f60ab1234'
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const TOKEN = `[[commit:${PROJECT}:${SHA}]]`

describe('commit tokens', () => {
  it('answers the same way twice for the same input', () => {
    // The regression this whole two-constant design exists for: a shared /g regex
    // carries lastIndex between calls, so `.test()` would alternate true/false.
    const text = `fixed in ${TOKEN}`
    expect(hasCommitToken(text)).toBe(true)
    expect(hasCommitToken(text)).toBe(true)
    expect(hasCommitToken(text)).toBe(true)

    expect(parseCommitTokens(text)).toHaveLength(1)
    expect(parseCommitTokens(text)).toHaveLength(1)
  })

  it('parses in document order, deduped and capped', () => {
    const other = `[[commit:${PROJECT}:0000000]]`
    const refs = parseCommitTokens(`${other} then ${TOKEN} then ${other} again`)
    expect(refs.map((r) => r.sha)).toEqual(['0000000', SHA])
    expect(refs[0]!.targetId).toBe(`${PROJECT}:0000000`)

    const many = Array.from({ length: 25 }, (_, i) => `[[commit:${PROJECT}:${String(i).padStart(7, '0')}]]`).join(' ')
    expect(parseCommitTokens(many)).toHaveLength(10)
    expect(parseCommitTokens(many, 3)).toHaveLength(3)
  })

  it('strips the token and the hole it leaves', () => {
    expect(stripCommitTokens(`fixed in ${TOKEN} — see the runbook`)).toBe('fixed in — see the runbook')
    expect(stripCommitTokens(`shipped ${TOKEN}`)).toBe('shipped')
    expect(stripCommitTokens(`line one ${TOKEN}\nline two`)).toBe('line one\nline two')
    // no placeholder: "[reference removed]" would still tell the customer one exists
    expect(stripCommitTokens(TOKEN)).not.toContain('commit')
  })

  it('leaves prose that only looks like a token alone', () => {
    const prose = [
      '[[commit:not-a-uuid:zzzz]]',
      '[[commit]]',
      `[[commit:${PROJECT}]]`,
      SHA, // a bare sha is not a reference
      'see src/app and https://example.com and and/or',
    ].join(' ')
    expect(hasCommitToken(prose)).toBe(false)
    expect(parseCommitTokens(prose)).toEqual([])
    expect(stripCommitTokens(prose)).toBe(prose)
  })

  it('does not backtrack on a hostile body', () => {
    // fixed character classes only, so a long run of the opening delimiter is linear
    const hostile = '['.repeat(100_000)
    const started = Date.now()
    expect(stripCommitTokens(hostile)).toBe(hostile)
    expect(hasCommitToken(hostile)).toBe(false)
    expect(Date.now() - started).toBeLessThan(200)
  })
})
