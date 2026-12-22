import { escapeRegExp, type PipelineDef } from './schemas.js'
import type { GitProviderDriver } from './providers.js'
import type { CommitRef } from './service.js'

/**
 * docs/CI_GAPS.md G4 — skip a push or pull-request build when nothing it cares
 * about changed.
 *
 * The one rule everything here follows: **a build is skipped only when we KNOW
 * it should be.** The changed-file list comes from the provider's compare API;
 * when that list is missing, truncated, or the call fails, the build runs. A
 * skipped build nobody needed costs a few minutes; a skipped build somebody
 * needed is a release that silently never happened.
 *
 * The list is read through the same `getCommitDiff` the commit-diff sheet
 * uses, rather than the webhook's own file lists: GitLab and GitHub cap those
 * at a number of commits, Bitbucket sends none, and a pull-request event
 * carries no files at all — one source for every provider and both triggers.
 */

/** `*` inside one path segment, `**` across any number (including none), `?` one character. */
export function globToRegExp(pattern: string): RegExp {
  // a trailing slash means "this folder": `docs/` ≡ `docs/**`
  const glob = pattern.endsWith('/') ? `${pattern}**` : pattern
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === '*' && glob[i + 1] === '*') {
      // `**/` matches zero or more whole segments; a bare `**` matches anything
      if (glob[i + 2] === '/') {
        out += '(?:[^/]*/)*'
        i += 2
      } else {
        out += '.*'
        i += 1
      }
    } else if (ch === '*') {
      out += '[^/]*'
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += escapeRegExp(ch)
    }
  }
  return new RegExp(`^${out}$`)
}

export const matchesGlob = (pattern: string, path: string): boolean => globToRegExp(pattern.replace(/^\/+/, '')).test(path)

export interface PathFilter {
  paths?: string[]
  pathsIgnore?: string[]
}

/** The filter for this trigger, or null when the definition sets none. */
export function pathFilterFor(def: PipelineDef, trigger: string): PathFilter | null {
  const source = trigger === 'push' ? def.triggers.push : trigger === 'pr' ? def.triggers.pullRequest : undefined
  if (!source) return null
  const { paths, pathsIgnore } = source as PathFilter
  if (!paths?.length && !pathsIgnore?.length) return null
  return { paths, pathsIgnore }
}

/**
 * Null = build. A string = the reason to skip. `files` is the complete list of
 * changed paths, or null when it is not known to be complete.
 */
export function pathFilterVerdict(filter: PathFilter, files: string[] | null): string | null {
  if (files === null) return null
  // a commit that changes nothing (an empty merge, a mode-only change the
  // provider leaves out) is not evidence that nothing relevant changed
  if (files.length === 0) return null
  if (filter.paths?.length) {
    const hit = files.some((f) => filter.paths!.some((p) => matchesGlob(p, f)))
    return hit ? null : `no changed file matches \`paths\` (${filter.paths.join(', ')})`
  }
  if (filter.pathsIgnore?.length) {
    const kept = files.some((f) => !filter.pathsIgnore!.some((p) => matchesGlob(p, f)))
    return kept ? null : `every changed file matches \`pathsIgnore\` (${filter.pathsIgnore.join(', ')})`
  }
  return null
}

/**
 * What this commit's changes are measured against: the commit the push moved
 * the branch from, the branch a pull request merges into, or — for a brand-new
 * branch — the default branch. Null when there is nothing sensible to compare
 * with (a new default branch, a manual run).
 */
export function compareBaseFor(commit: CommitRef, trigger: string, defaultBranch: string): string | null {
  if (commit.compareBase) return commit.compareBase
  if (trigger === 'push' && commit.branch && commit.branch !== defaultBranch) return defaultBranch
  return null
}

/** The complete changed-file list, or null when it cannot be had in full. */
export async function changedFiles(
  driver: GitProviderDriver,
  repo: string,
  commit: CommitRef,
  base: string,
): Promise<{ files: string[] | null; note: string | null }> {
  if (!driver.getCommitDiff) return { files: null, note: 'this git provider cannot list changed files' }
  try {
    const diff = await driver.getCommitDiff(repo, commit.sha, base)
    if (diff.truncated) return { files: null, note: `more files changed than the provider lists (${diff.files.length}+)` }
    // a rename touches both names — moving a file out of `docs/` changes `docs/`
    const files = new Set<string>()
    for (const f of diff.files) {
      files.add(f.path)
      if (f.previousPath) files.add(f.previousPath)
    }
    return { files: [...files], note: null }
  } catch (err) {
    return { files: null, note: `could not list changed files: ${(err as Error).message}` }
  }
}
