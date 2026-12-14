/**
 * `.dockerignore` for the `docker-build` step.
 *
 * The runner streams the build context itself — the job container's workspace,
 * read with `getArchive` and sent to the Engine API — so nothing filtered it:
 * the daemon applies no `.dockerignore` to what it RECEIVES, the docker CLI
 * does that before sending, and we are the CLI here. A Next.js checkout as the
 * build job leaves it (`node_modules`, `.next/cache`, `.git`) crossed the link
 * to the Docker host at 1.5 GB a build while the image used a fraction of it.
 *
 * Semantics follow moby's patternmatcher, the one the docker CLI uses:
 *  - one pattern per line, `#` comments, blank lines skipped, whitespace trimmed;
 *  - a pattern is cleaned like a path (`./a//b` → `a/b`, leading `/` dropped);
 *  - `*` and `?` never cross `/`, `**` matches any number of directories;
 *  - `!` re-includes; the LAST matching pattern wins;
 *  - a pattern that matches a parent directory matches everything under it.
 * The Dockerfile and `.dockerignore` are always sent, as the CLI does.
 */

export interface IgnoreRule {
  re: RegExp
  /** `!pattern` — re-include what an earlier rule excluded */
  negate: boolean
}

/** `filepath.Clean` for a context-relative path: no leading `/`, no `.`, `..` resolved. */
export function cleanContextPath(path: string): string {
  const out: string[] = []
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') out.pop()
    else out.push(seg)
  }
  return out.join('/')
}

const REGEX_META = /[.+^${}()|\]\\]/

function patternToRegExp(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i++
        if (pattern[i + 1] === '/') {
          i++
          re += '(?:.*/)?'
        } else {
          re += '.*'
        }
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if (ch === '\\' && i + 1 < pattern.length) {
      i++
      re += `\\${pattern[i]}`
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end < 0) {
        re += '\\['
        continue
      }
      let cls = pattern.slice(i + 1, end)
      if (cls.startsWith('!')) cls = `^${cls.slice(1)}`
      re += `[${cls.replace(/\\/g, '\\\\')}]`
      i = end
    } else {
      re += REGEX_META.test(ch) ? `\\${ch}` : ch
    }
  }
  return new RegExp(`^${re}$`)
}

export function parseDockerignore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const negate = line.startsWith('!')
    if (negate) line = line.slice(1).trim()
    const pattern = cleanContextPath(line)
    if (!pattern) continue
    rules.push({ re: patternToRegExp(pattern), negate })
  }
  return rules
}

/** Is this context-relative path left out of the build context? */
export function isIgnored(rules: IgnoreRule[], path: string): boolean {
  const clean = cleanContextPath(path)
  if (!clean) return false
  const parts = clean.split('/')
  // the path itself and every directory above it, shortest first
  const candidates = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
  let ignored = false
  for (const rule of rules) {
    if (candidates.some((candidate) => rule.re.test(candidate))) ignored = !rule.negate
  }
  return ignored
}

/**
 * The keep-predicate the context stream applies, or null when there is nothing
 * to filter. `dockerfile` is the Dockerfile's path relative to the context.
 */
export function contextFilter(text: string | null, dockerfile: string): ((path: string) => boolean) | null {
  if (!text) return null
  const rules = parseDockerignore(text)
  if (rules.length === 0) return null
  const always = new Set([cleanContextPath(dockerfile), '.dockerignore'])
  return (path) => {
    const clean = cleanContextPath(path)
    return always.has(clean) || !isIgnored(rules, clean)
  }
}
