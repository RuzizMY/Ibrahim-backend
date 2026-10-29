import { afterEach, describe, expect, it, vi } from 'vitest'
import { DIFF_PATCH_MAX_BYTES, countPatch, finishDiff, splitUnifiedDiff } from '../src/modules/pipelines/commit-diff.js'
import { getGitDriver } from '../src/modules/pipelines/providers.js'

/**
 * Commit diffs on the app page: each provider's shape mapped onto one `DiffFile`,
 * and a patch dropped for size is listed with the reason rather than vanishing.
 */
describe('commit diff', () => {
  afterEach(() => vi.unstubAllGlobals())

  const route = (handler: (url: string) => unknown) => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(String(url))
      const body = handler(String(url))
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 })
    })
    return calls
  }

  it('counts + and - lines but not the file headers', () => {
    expect(countPatch('--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n+more\n ctx')).toEqual({ additions: 2, deletions: 1 })
  })

  it('names an oversized patch instead of dropping the file', () => {
    const big = '@@ -1 +1 @@\n+' + 'x'.repeat(DIFF_PATCH_MAX_BYTES)
    const diff = finishDiff({
      base: null,
      head: 'abc1234',
      url: '',
      commits: null,
      providerTruncated: false,
      files: [{ path: 'big.txt', previousPath: null, status: 'modified', additions: null, deletions: null, patch: big, omitted: null }],
    })
    expect(diff.files[0]).toMatchObject({ path: 'big.txt', patch: null, omitted: 'too_large', additions: 1, deletions: 0 })
  })

  it('splits a concatenated diff into per-file hunks', () => {
    const text = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1..2 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
      'diff --git a/new.ts b/new.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.ts',
      '@@ -0,0 +1 @@',
      '+hi',
      '',
    ].join('\n')
    const parts = splitUnifiedDiff(text)
    expect(parts.get('src/a.ts')).toEqual({ patch: '@@ -1 +1 @@\n-a\n+b', binary: false })
    expect(parts.get('logo.png')).toEqual({ patch: null, binary: true })
    expect(parts.get('new.ts')?.patch).toBe('@@ -0,0 +1 @@\n+hi')
  })

  it('github: a single commit, a compare, and patches the API would not inline', async () => {
    const calls = route(() => ({
      html_url: 'https://github.com/acme/web/compare/aaa...bbb',
      ahead_by: 3,
      files: [
        { filename: 'a.ts', status: 'modified', additions: 1, deletions: 1, changes: 2, patch: '@@ -1 +1 @@\n-a\n+b' },
        { filename: 'huge.json', status: 'modified', additions: 9000, deletions: 0, changes: 9000 },
        { filename: 'logo.png', status: 'added', additions: 0, deletions: 0, changes: 0 },
        { filename: 'b.ts', previous_filename: 'old-b.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0 },
      ],
    }))
    const driver = getGitDriver('github', 't')
    const diff = await driver.getCommitDiff!('acme/web', 'bbbbbbb', 'aaaaaaa')
    expect(calls[0]).toContain('/repos/acme/web/compare/aaaaaaa...bbbbbbb')
    expect(diff.commits).toBe(3)
    expect(diff.files.map((f) => [f.path, f.status, f.omitted])).toEqual([
      ['a.ts', 'modified', null],
      ['huge.json', 'modified', 'too_large'],
      ['logo.png', 'added', 'binary'],
      ['b.ts', 'renamed', null],
    ])
    expect(diff.files[3]!.previousPath).toBe('old-b.ts')

    await driver.getCommitDiff!('acme/web', 'bbbbbbb')
    expect(calls[1]).toContain('/repos/acme/web/commits/bbbbbbb')
  })

  it('gitlab: counts come from the patch, flags from the diff entry', async () => {
    route(() => [
      { old_path: 'a.ts', new_path: 'a.ts', diff: '@@ -1 +1,2 @@\n-a\n+b\n+c\n' },
      { old_path: 'x', new_path: 'y', renamed_file: true, diff: '' },
      { old_path: 'gen.js', new_path: 'gen.js', diff: '', too_large: true },
    ])
    const diff = await getGitDriver('gitlab', 't').getCommitDiff!('acme/web', 'abc1234')
    expect(diff.files[0]).toMatchObject({ additions: 2, deletions: 1, patch: '@@ -1 +1,2 @@\n-a\n+b\n+c' })
    expect(diff.files[1]).toMatchObject({ status: 'renamed', previousPath: 'x', patch: null, omitted: null })
    expect(diff.files[2]).toMatchObject({ omitted: 'too_large' })
  })

  it('bitbucket: diffstat gives the list, the raw diff the hunks, spec is head..base', async () => {
    const calls = route((url) =>
      url.includes('/diffstat/')
        ? { values: [{ status: 'modified', lines_added: 1, lines_removed: 1, old: { path: 'a.ts' }, new: { path: 'a.ts' } }] }
        : 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n',
    )
    const diff = await getGitDriver('bitbucket', 't').getCommitDiff!('acme/web', 'bbbbbbb', 'aaaaaaa')
    expect(calls.some((c) => c.includes('/diffstat/bbbbbbb..aaaaaaa'))).toBe(true)
    expect(diff.files[0]).toMatchObject({ path: 'a.ts', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' })
  })
})
