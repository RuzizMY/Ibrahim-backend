import type { FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'
import { pipelineToYaml, readPipelineSource } from '../src/modules/applications/pipeline-source.js'
import { compareBaseFor, matchesGlob, pathFilterFor, pathFilterVerdict } from '../src/modules/pipelines/path-filters.js'
import { normalizePipelineDef, upstreamJobs } from '../src/modules/pipelines/schemas.js'
import { parseGitEvent, supersedes } from '../src/modules/pipelines/webhooks.js'
import { attachScript, persistScript, runWorkspaceFor, workspacePrepareScript } from '../src/modules/pipelines/workspaces.js'

/**
 * docs/CI_GAPS.md phase 1 — G3 cancel superseded builds, G4 path filters, G12
 * workspaces between jobs (G1's cache lives in pipelines-depcache.test.ts).
 * The guarantees pinned here are the conservative ones: a build is skipped only
 * when we KNOW it is irrelevant, and a build that ships is never superseded.
 */

const commit = (over: Record<string, unknown> = {}) =>
  ({ sha: 'abc1234', shortSha: 'abc1234', message: '', author: 'a', authorAvatar: null, branch: 'feature', ...over }) as never

describe('G4 — path globs', () => {
  it.each([
    ['src/**', 'src/a/b.ts', true],
    ['src/**', 'src', false],
    ['**/*.md', 'README.md', true],
    ['**/*.md', 'docs/guide/intro.md', true],
    ['docs/', 'docs/a/b.png', true],
    ['*.md', 'docs/README.md', false],
    ['apps/web/**', 'apps/api/main.ts', false],
    ['package?.json', 'packageX.json', true],
    ['/src/**', 'src/x.ts', true],
    ['a.b/**', 'aXb/c', false],
  ])('%s vs %s → %s', (pattern, path, expected) => {
    expect(matchesGlob(pattern, path)).toBe(expected)
  })
})

describe('G4 — path filter verdict', () => {
  const only = { paths: ['apps/web/**'] }
  const ignore = { pathsIgnore: ['**/*.md', 'docs/**'] }

  it('builds whenever the changed-file list is unknown or empty', () => {
    expect(pathFilterVerdict(only, null)).toBeNull()
    expect(pathFilterVerdict(only, [])).toBeNull()
  })

  it('`paths` skips only when nothing matches', () => {
    expect(pathFilterVerdict(only, ['apps/web/page.tsx', 'apps/api/x.ts'])).toBeNull()
    expect(pathFilterVerdict(only, ['apps/api/x.ts'])).toMatch(/no changed file matches/)
  })

  it('`pathsIgnore` skips only when every file is ignored', () => {
    expect(pathFilterVerdict(ignore, ['README.md', 'docs/a.png'])).toMatch(/every changed file/)
    expect(pathFilterVerdict(ignore, ['README.md', 'src/main.ts'])).toBeNull()
  })

  it('applies to push and pull request, never to tag, manual or schedule', () => {
    const def = normalizePipelineDef({
      on: { push: { branches: ['main'], paths: ['src/**'] }, pull_request: { 'paths-ignore': ['docs/**'] } },
      jobs: { build: { steps: [{ run: 'true' }] } },
    })
    expect(pathFilterFor(def, 'push')).toEqual({ paths: ['src/**'], pathsIgnore: undefined })
    expect(pathFilterFor(def, 'pr')).toEqual({ paths: undefined, pathsIgnore: ['docs/**'] })
    for (const trigger of ['tag', 'manual', 'schedule']) expect(pathFilterFor(def, trigger)).toBeNull()
  })

  it('refuses `paths` and `pathsIgnore` together', () => {
    expect(() =>
      normalizePipelineDef({ triggers: { push: { paths: ['a/**'], pathsIgnore: ['b/**'] } }, jobs: [{ id: 'x', steps: [{ run: 'true' }] }] }),
    ).toThrow(/not both/)
  })

  it('measures against what the webhook said, else the default branch for a new branch', () => {
    expect(compareBaseFor(commit({ compareBase: 'deadbeef' }), 'push', 'main')).toBe('deadbeef')
    expect(compareBaseFor(commit(), 'push', 'main')).toBe('main')
    // a brand-new default branch has nothing to be compared with — it builds
    expect(compareBaseFor(commit({ branch: 'main' }), 'push', 'main')).toBeNull()
    expect(compareBaseFor(commit(), 'pr', 'main')).toBeNull()
  })
})

describe('G4 — compare base from the webhook', () => {
  const req = (headers: Record<string, string>) => ({ headers }) as unknown as FastifyRequest

  it('github push keeps `before`, but not the all-zero sha of a new branch', () => {
    const push = (before: string) =>
      parseGitEvent('github', req({ 'x-github-event': 'push' }), {
        ref: 'refs/heads/feature',
        before,
        head_commit: { id: 'b'.repeat(40), message: 'm', author: { name: 'a' } },
      })
    expect(push('a'.repeat(40))?.commit.compareBase).toBe('a'.repeat(40))
    expect(push('0'.repeat(40))?.commit.compareBase).toBeUndefined()
  })

  it('pull requests compare against the branch they merge into', () => {
    const gh = parseGitEvent('github', req({ 'x-github-event': 'pull_request' }), {
      action: 'opened',
      pull_request: { number: 4, head: { sha: 'c'.repeat(40), ref: 'feature' }, base: { ref: 'develop' } },
    })
    expect(gh?.commit.compareBase).toBe('develop')
    const gl = parseGitEvent('gitlab', req({ 'x-gitlab-event': 'Merge Request Hook' }), {
      object_attributes: { action: 'open', iid: 2, source_branch: 'feature', target_branch: 'main', last_commit: { id: 'd'.repeat(40) } },
    })
    expect(gl?.commit.compareBase).toBe('main')
  })
})

describe('G3 — superseding', () => {
  const project = { autoCancelSuperseded: true, defaultBranch: 'main' }
  const rule = { pattern: 'staging', environment: 'staging', autoDeploy: true } as never

  it('supersedes pull requests and pushes to a branch that deploys nowhere', () => {
    expect(supersedes('pr', 'feature', project, undefined)).toBe(true)
    expect(supersedes('push', 'feature', project, undefined)).toBe(true)
  })

  it('keeps every build of a branch that ships, and of the default branch', () => {
    expect(supersedes('push', 'staging', project, rule)).toBe(false)
    expect(supersedes('push', 'main', project, undefined)).toBe(false)
    expect(supersedes('tag', 'v1.0.0', project, undefined)).toBe(false)
  })

  it('does nothing when the project turned it off', () => {
    expect(supersedes('pr', 'feature', { ...project, autoCancelSuperseded: false }, undefined)).toBe(false)
  })
})

describe('G12 — workspaces between jobs', () => {
  const def = normalizePipelineDef({
    jobs: {
      deps: { persist: ['node_modules'], steps: [{ run: 'npm ci' }] },
      build: { needs: 'deps', attach: true, persist: ['dist/', 'node_modules'], steps: [{ run: 'npm run build' }] },
      e2e: { needs: 'build', attach: true, steps: [{ run: 'npm run e2e' }] },
      lint: { steps: [{ run: 'npm run lint' }] },
    },
  })
  const job = (id: string) => def.jobs.find((j) => j.id === id)!

  it('walks every job upstream, nearest first', () => {
    expect(upstreamJobs(def, 'e2e')).toEqual(['build', 'deps'])
    expect(upstreamJobs(def, 'lint')).toEqual([])
  })

  it('attaches farthest first, so the nearer job’s copy of a path wins', () => {
    const attach = attachScript(def, job('e2e'))!
    expect(attach.from).toEqual(['deps', 'build'])
    expect(attach.script.indexOf("'/ibrahim-run/deps/.'")).toBeLessThan(attach.script.indexOf("'/ibrahim-run/build/.'"))
    expect(attachScript(def, job('lint'))).toBeNull()
  })

  it('fails a job whose persisted path is missing, and replaces a stale copy', () => {
    const script = persistScript(job('build'))!
    expect(script).toContain("if [ ! -e '/workspace/dist' ]")
    expect(script).toContain("rm -rf '/ibrahim-run/build/dist'")
    expect(script.startsWith('set -e')).toBe(true)
    expect(persistScript(job('e2e'))).toBeNull()
    expect(workspacePrepareScript(job('e2e'))).toBeNull()
  })

  it('makes a volume only when some job persists', () => {
    expect(runWorkspaceFor(def, 'r1')?.bind).toBe('ibrahim-run-r1:/ibrahim-run')
    expect(runWorkspaceFor(normalizePipelineDef({ jobs: [{ id: 'a', steps: [{ run: 'true' }] }] }), 'r1')).toBeNull()
  })

  it('refuses an attach with nothing upstream to attach', () => {
    expect(() =>
      normalizePipelineDef({ jobs: { a: { steps: [{ run: 'true' }] }, b: { needs: 'a', attach: true, steps: [{ run: 'true' }] } } }),
    ).toThrow(/no job it needs persists/)
  })

  it.each(['../secrets', '/etc', 'a/../../b', 'dist; rm -rf /', "it's", './dist'])('refuses the path %s', (path) => {
    expect(() => normalizePipelineDef({ jobs: [{ id: 'a', persist: [path], steps: [{ run: 'true' }] }] })).toThrow()
  })
})

describe('phase 1 in the YAML tier', () => {
  it('round-trips path filters and workspaces, and does not warn about them', () => {
    const text = `triggers:
  push:
    branches: [main]
    paths: ["apps/web/**"]
  pullRequest:
    pathsIgnore: ["docs/**"]
jobs:
  build:
    persist: [dist]
    steps:
      - run: npm run build
  e2e:
    needs: build
    attach: true
    steps:
      - run: npm run e2e
`
    const parsed = readPipelineSource(text)
    expect(parsed.warnings).toEqual([])
    const again = readPipelineSource(pipelineToYaml(parsed.definition))
    expect(again.definition).toEqual(parsed.definition)
    expect(pipelineToYaml(parsed.definition)).not.toContain('attach: false')
  })
})
