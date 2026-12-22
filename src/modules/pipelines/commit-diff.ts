import type { CommitDiff, DiffFile } from './providers.js'

/**
 * What a commit (or a compare) changed, as the three git drivers report it, cut
 * to what a browser can render. The providers disagree on almost everything —
 * GitHub sends counts and per-file patches, GitLab sends patches and no counts,
 * Bitbucket sends counts on one route and one concatenated diff on another — so
 * each driver maps its own shape onto `DiffFile` and this file owns the rest.
 *
 * The caps are a refusal per file, never a silent cut: a patch dropped for size
 * stays in the list with `omitted` saying why, so "this file changed and we did
 * not draw it" never renders the same as "this file did not change".
 */

/** one file's patch above this is listed without it */
export const DIFF_PATCH_MAX_BYTES = 100_000
/** past this, later files are listed without their patches */
export const DIFF_TOTAL_MAX_BYTES = 1_000_000
/** files listed at all; the providers cap near here anyway */
export const DIFF_MAX_FILES = 300

/** `+`/`-` lines in a hunk body — GitLab sends no counts, so they are read off the patch */
export function countPatch(patch: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions++
    else if (line.startsWith('-')) deletions++
  }
  return { additions, deletions }
}

export function finishDiff(input: {
  base: string | null
  head: string
  url: string
  commits: number | null
  files: DiffFile[]
  /** the provider itself stopped listing files */
  providerTruncated: boolean
}): CommitDiff {
  let budget = DIFF_TOTAL_MAX_BYTES
  const files = input.files.slice(0, DIFF_MAX_FILES).map((file): DiffFile => {
    let { patch, omitted, additions, deletions } = file
    if (patch !== null && (additions === null || deletions === null)) {
      const counted = countPatch(patch)
      additions ??= counted.additions
      deletions ??= counted.deletions
    }
    if (patch !== null) {
      const bytes = Buffer.byteLength(patch)
      if (bytes > DIFF_PATCH_MAX_BYTES) {
        patch = null
        omitted = 'too_large'
      } else if (bytes > budget) {
        patch = null
        omitted = 'budget'
      } else {
        budget -= bytes
      }
    }
    return { ...file, patch, omitted, additions, deletions }
  })
  return {
    base: input.base,
    head: input.head,
    url: input.url,
    commits: input.commits,
    files,
    truncated: input.providerTruncated || input.files.length > DIFF_MAX_FILES,
  }
}

/**
 * Split one concatenated `git diff` (Bitbucket's /diff route) into per-file hunk
 * bodies keyed by path. The body starts at the first `@@`, which is what GitHub
 * and GitLab send per file; a `Binary files … differ` section maps to `binary`.
 */
export function splitUnifiedDiff(text: string): Map<string, { patch: string | null; binary: boolean }> {
  const out = new Map<string, { patch: string | null; binary: boolean }>()
  const sections = text.split(/^(?=diff --git )/m)
  for (const section of sections) {
    if (!section.startsWith('diff --git ')) continue
    const lines = section.split('\n')
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '')
    let path = header?.[2] ?? null
    let oldPath = header?.[1] ?? null
    const hunkStart = lines.findIndex((l) => l.startsWith('@@'))
    for (const line of lines.slice(1, hunkStart === -1 ? undefined : hunkStart)) {
      if (line.startsWith('+++ ')) path = line === '+++ /dev/null' ? path : line.replace(/^\+\+\+ (b\/)?/, '')
      if (line.startsWith('--- ')) oldPath = line === '--- /dev/null' ? oldPath : line.replace(/^--- (a\/)?/, '')
    }
    const binary = lines.some((l) => l.startsWith('Binary files '))
    const patch = hunkStart === -1 ? null : lines.slice(hunkStart).join('\n').replace(/\n+$/, '')
    const entry = { patch, binary }
    if (path) out.set(path, entry)
    if (oldPath && oldPath !== path && !out.has(oldPath)) out.set(oldPath, entry)
  }
  return out
}
