import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { branchKey, keepNextBuildCache, NEXT_CACHE_MARK, nextCacheRun } from '../src/modules/applications/next-cache.js'
import { DEP_CACHE_SEED_PATHS } from '../src/modules/pipelines/dockerhost.js'
import type { PipelineDef } from '../src/modules/pipelines/schemas.js'
import { deployRequestSchema } from '../src/modules/applications/schemas.js'

/**
 * applications/next-cache.ts — `.next/cache` linked into the project's cache
 * volume before `next build`. The shell is RUN against fixture checkouts, with a
 * fake `next build` that writes into `.next/cache` the way the real one does.
 */

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function fixture(sub: string, pkg: object) {
  const root = mkdtempSync(join(tmpdir(), 'next-cache-'))
  dirs.push(root)
  const repo = join(root, 'repo')
  const cache = join(root, 'cache')
  mkdirSync(join(repo, sub || '.'), { recursive: true })
  mkdirSync(cache)
  writeFileSync(join(repo, sub || '.', 'package.json'), JSON.stringify(pkg))
  return { repo, cache }
}

// what `next build` does to the cache: read what is there, add to it
const fakeBuild = `mkdir -p .next/cache && echo built >> .next/cache/log && wc -l < .next/cache/log | tr -d ' ' > .next/builds`

function run(script: string, cwd: string, env: Record<string, string> = {}) {
  return execFileSync('/bin/sh', ['-c', script], { cwd, encoding: 'utf8', env: { ...process.env, IBRAHIM_RUN_ID: 'r1', IBRAHIM_BRANCH: 'main', ...env } })
}
const builds = (repo: string, sub = 'web') => readFileSync(join(repo, sub, '.next', 'builds'), 'utf8').trim()
/** a new job container: a fresh checkout, the same volume */
const fresh = (repo: string, sub = 'web') => rmSync(join(repo, sub, '.next'), { recursive: true, force: true })

describe('nextCacheRun', () => {
  it('keeps .next/cache between two builds of one branch', () => {
    const { repo, cache } = fixture('web', { dependencies: { next: '15.5.0' } })
    const script = nextCacheRun(`cd web && ${fakeBuild}`, { root: cache, defaultBranch: 'main' })!
    expect(run(script, repo)).toMatch(/empty — this build fills it/)
    fresh(repo)
    expect(run(script, repo, { IBRAHIM_RUN_ID: 'r2' })).toMatch(/reusing this branch's last/)
    expect(builds(repo)).toBe('2')
    expect(readFileSync(join(cache, 'next', 'web', 'b-main'), 'utf8').trim()).toBe('v-r2')
    // the link is gone once the build is over; nothing dangles in the checkout
    expect(existsSync(join(repo, 'web', '.next', 'cache'))).toBe(false)
  })

  it('a new branch starts from the default branch, then keeps its own', () => {
    const { repo, cache } = fixture('web', { dependencies: { next: '15' } })
    const script = nextCacheRun(`cd web && ${fakeBuild}`, { root: cache, defaultBranch: 'main' })!
    run(script, repo)
    fresh(repo)
    expect(run(script, repo, { IBRAHIM_RUN_ID: 'r2', IBRAHIM_BRANCH: 'feature/login' })).toMatch(/starting from main's/)
    expect(builds(repo)).toBe('2')
    fresh(repo)
    expect(run(script, repo, { IBRAHIM_RUN_ID: 'r3', IBRAHIM_BRANCH: 'feature/login' })).toMatch(/reusing this branch's/)
    expect(builds(repo)).toBe('3')
    // main's cache never saw the feature branch's builds
    fresh(repo)
    run(script, repo, { IBRAHIM_RUN_ID: 'r4' })
    expect(builds(repo)).toBe('2')
    expect(existsSync(join(cache, 'next', 'web', 'b-feature_login'))).toBe(true)
  })

  it('two builds at once never write the same folder, and a failed one publishes nothing', () => {
    const { repo, cache } = fixture('web', { dependencies: { next: '15' } })
    const ok = nextCacheRun(`cd web && ${fakeBuild}`, { root: cache, defaultBranch: 'main' })!
    run(ok, repo)
    fresh(repo)
    // a build that sees the folder it is linked to, and fails after writing to it
    const peek = nextCacheRun(`cd web && readlink .next/cache > ../linked && echo junk >> .next/cache/log && exit 3`, { root: cache, defaultBranch: 'main' })!
    expect(() => run(peek, repo, { IBRAHIM_RUN_ID: 'r2' })).toThrow()
    expect(readFileSync(join(repo, 'linked'), 'utf8').trim()).toBe(join(cache, 'next', 'web', 'v-r2'))
    // its copy is gone, the published version untouched
    expect(existsSync(join(cache, 'next', 'web', 'v-r2'))).toBe(false)
    expect(readFileSync(join(cache, 'next', 'web', 'b-main'), 'utf8').trim()).toBe('v-r1')
    expect(readFileSync(join(cache, 'next', 'web', 'v-r1', 'log'), 'utf8')).not.toMatch(/junk/)
  })

  it('keeps the exit status of the build', () => {
    const { repo, cache } = fixture('web', { dependencies: { next: '15' } })
    try {
      run(nextCacheRun('cd web && exit 7', { root: cache })!, repo)
      expect.unreachable()
    } catch (e) {
      expect((e as { status: number }).status).toBe(7)
    }
  })

  it('sweeps a version no pointer names once it is old', () => {
    const { repo, cache } = fixture('web', { dependencies: { next: '15' } })
    const leftover = join(cache, 'next', 'web', 'v-killed')
    mkdirSync(leftover, { recursive: true })
    execFileSync('touch', ['-t', '202001010000', leftover])
    run(nextCacheRun(`cd web && ${fakeBuild}`, { root: cache })!, repo)
    expect(existsSync(leftover)).toBe(false)
    expect(existsSync(join(cache, 'next', 'web', 'v-r1'))).toBe(true)
  })

  it('a pull request starts from the read-only seed and leaves it alone', () => {
    const { repo, cache: seed } = fixture('web', { dependencies: { next: '15' } })
    run(nextCacheRun(`cd web && ${fakeBuild}`, { root: seed })!, repo)
    fresh(repo)
    const own = join(seed, '..', 'pr-own')
    mkdirSync(own)
    const out = run(nextCacheRun(`cd web && ${fakeBuild}`, { root: own, seed, defaultBranch: 'main' })!, repo, {
      IBRAHIM_RUN_ID: 'pr1',
      IBRAHIM_BRANCH: 'fix-typo',
    })
    expect(out).toMatch(/starting from main's/)
    expect(builds(repo)).toBe('2')
    expect(readFileSync(join(seed, 'next', 'web', 'b-main'), 'utf8').trim()).toBe('v-r1')
    expect(existsSync(join(seed, 'next', 'web', 'b-fix-typo'))).toBe(false)
  })

  it('a build without cache starts empty and its cache replaces the old one', () => {
    const { repo, cache } = fixture('web', { dependencies: { next: '15' } })
    run(nextCacheRun(`cd web && ${fakeBuild}`, { root: cache, defaultBranch: 'main' })!, repo)
    fresh(repo)
    const out = run(nextCacheRun(`cd web && ${fakeBuild}`, { root: cache, defaultBranch: 'main', fresh: true })!, repo, { IBRAHIM_RUN_ID: 'r2' })
    expect(out).toMatch(/not read — a build without cache/)
    expect(builds(repo)).toBe('1')
    expect(readFileSync(join(cache, 'next', 'web', 'b-main'), 'utf8').trim()).toBe('v-r2')
    fresh(repo)
    run(nextCacheRun(`cd web && ${fakeBuild}`, { root: cache, defaultBranch: 'main' })!, repo, { IBRAHIM_RUN_ID: 'r3' })
    expect(builds(repo)).toBe('2')
  })

  it('an app at the repository root uses its own key', () => {
    const { repo, cache } = fixture('', { devDependencies: { next: '15' } })
    run(nextCacheRun(fakeBuild, { root: cache })!, repo)
    expect(existsSync(join(cache, 'next', '_root', 'v-r1', 'log'))).toBe(true)
  })

  it('leaves a project that is not Next.js alone', () => {
    const { repo, cache } = fixture('api', { dependencies: { fastify: '5' } })
    const out = run(nextCacheRun(`cd api && ${fakeBuild}`, { root: cache })!, repo)
    expect(out).not.toMatch(/next build cache/)
    expect(lstatSync(join(repo, 'api', '.next', 'cache')).isSymbolicLink()).toBe(false)
    expect(existsSync(join(cache, 'next'))).toBe(false)
  })

  it('does nothing when the cache folder is missing (a non-root image)', () => {
    const { repo, cache } = fixture('web', { dependencies: { next: '15' } })
    rmSync(cache, { recursive: true })
    const out = run(nextCacheRun(`cd web && ${fakeBuild}`, { root: cache })!, repo)
    expect(out).not.toMatch(/next build cache/)
    expect(builds(repo)).toBe('1')
  })

  it('names branches the way the shell does', () => {
    expect(branchKey('feature/login page')).toBe('feature_login_page')
  })

  it('is applied once', () => {
    const once = nextCacheRun('cd web && npm run build')!
    expect(once).toContain(NEXT_CACHE_MARK)
    expect(nextCacheRun(once)).toBeNull()
  })
})

describe('keepNextBuildCache', () => {
  const def = (placement?: object): PipelineDef =>
    ({
      triggers: {},
      jobs: [
        {
          id: 'build',
          runsOn: 'node-22',
          ...(placement ? { placement } : {}),
          steps: [
            { id: 'i', name: 'Install', run: 'cd web && npm ci' },
            { id: 'b', name: 'Build', run: 'cd web && npm run build' },
          ],
        },
      ],
    }) as unknown as PipelineDef

  it('prefixes only the Build step', () => {
    const out = keepNextBuildCache(def())
    expect(out.jobs[0]!.steps[0]!.run).toBe('cd web && npm ci')
    expect(out.jobs[0]!.steps[1]!.run).toContain(NEXT_CACHE_MARK)
    expect(out.jobs[0]!.steps[1]!.run).toContain('\ncd web && npm run build\n')
  })

  it('leaves a job placed on the workspace’s own host alone', () => {
    const d = def({ labels: ['gpu'] })
    expect(keepNextBuildCache(d)).toBe(d)
  })

  it('a pull request’s seed copy does not take every branch’s Next.js cache', () => {
    expect(DEP_CACHE_SEED_PATHS).not.toContain('next')
  })
})

describe('deploy without cache, the request', () => {
  it('refuses noCache with a release — a release is already built', () => {
    const r = deployRequestSchema.safeParse({ releaseId: '00000000-0000-4000-8000-000000000000', noCache: true })
    expect(r.success).toBe(false)
    expect(deployRequestSchema.safeParse({ noCache: true }).success).toBe(true)
  })
})
