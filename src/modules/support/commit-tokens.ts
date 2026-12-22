/**
 * Commit references inside case text.
 *
 * A staff member picks a commit and the editor writes a token into the body:
 *
 *   [[commit:<projectId>:<sha>]]
 *
 * The token is the durable part — it round-trips a `text` column, a JSON body and
 * an email untouched, and it is not HTML so no sanitizer eats it. Everything
 * rendered beside it comes from the `support_case_links` row the server writes
 * when it finds the token, which is why the two halves must agree on the grammar.
 *
 * The frontend mirror is `lib/support/commit-token.ts` in the web repo.
 */

/**
 * One occurrence, stateless — safe for `.test()` and `.exec()`.
 *
 * There are deliberately TWO constants rather than one `/g` regex: a global
 * regex carries `lastIndex` across calls, so a shared one used with `.test()`
 * alternates true/false on the same input.
 */
export const COMMIT_TOKEN =
  /\[\[commit:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{7,64})\]\]/i

/** All occurrences — for `.replace()` and `.matchAll()` only. */
export const COMMIT_TOKEN_G = new RegExp(COMMIT_TOKEN.source, 'gi')

export interface CommitRefToken {
  projectId: string
  sha: string
  /** `projectId:sha` — byte-identical to the link row's targetId */
  targetId: string
}

export const hasCommitToken = (text: string): boolean => COMMIT_TOKEN.test(text)

/**
 * Every distinct commit named in the text, in document order.
 *
 * Capped because each one costs a provider round trip on the write path, and a
 * note naming more than a handful of commits is a changelog, not a reference.
 */
export function parseCommitTokens(text: string, max = 10): CommitRefToken[] {
  const seen = new Set<string>()
  const out: CommitRefToken[] = []
  for (const m of text.matchAll(COMMIT_TOKEN_G)) {
    const projectId = m[1]!.toLowerCase()
    const sha = m[2]!.toLowerCase()
    const targetId = `${projectId}:${sha}`
    if (seen.has(targetId)) continue
    seen.add(targetId)
    out.push({ projectId, sha, targetId })
    if (out.length >= max) break
  }
  return out
}

/**
 * Remove every token, and the hole it leaves.
 *
 * Deliberately leaves NO placeholder: telling a customer "[internal reference
 * removed]" still tells them one exists. The whitespace passes collapse the run
 * of spaces the removal leaves mid-sentence and any it leaves at end of line.
 */
export const stripCommitTokens = (text: string): string =>
  text.replace(COMMIT_TOKEN_G, '').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '')
