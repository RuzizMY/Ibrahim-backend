import type { FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'
import { pipelineToYaml, readPipelineSource } from '../src/modules/applications/pipeline-source.js'
import { checkCondition, conditionHolds, parseCondition, type ConditionContext } from '../src/modules/pipelines/conditions.js'
import { debugRefusal, expiryReason, replayPlan } from '../src/modules/pipelines/debug.js'
import { checkVersionBody, expandWithVersions, lineDiff, stringInputs, type ResolvedVersion } from '../src/modules/pipelines/library.js'
import { normalizePipelineDef } from '../src/modules/pipelines/schemas.js'
import { parseGitEvent } from '../src/modules/pipelines/webhooks.js'

/**
 * docs/CI_GAPS.md phase 3 — G9 conditions, G8 step library, G7 debug a job.
 * The guarantees pinned here: a condition can never resurrect a shipping step
 * or switch off a gate; a library reference is checked on what it EXPANDS to;
 * and a debug session refuses forks, shipping steps and anything not failed.
 */

const ctx = (over: Partial<ConditionContext> = {}): ConditionContext => ({
  branch: 'main',
  tag: null,
  trigger: 'push',
  env: {},
  changedFiles: [],
  failed: false,
  ...over,
})

describe('G9 — the condition language', () => {
  it.each([
    ["branch == 'main'", {}, true],
    ["branch == 'release/*'", { branch: 'release/1.2' }, true],
    ["branch != 'main'", {}, false],
    ["tag != ''", { tag: 'v1', branch: null }, true],
    ["trigger == 'pull_request'", { trigger: 'pr' }, true],
    ["github.event_name == 'pull_request'", { trigger: 'pr' }, true],
    ["github.ref == 'refs/heads/main'", {}, true],
    ["github.ref == 'refs/tags/v1'", { tag: 'v1', branch: null }, true],
    ["env.DOCS == 'true'", { env: { DOCS: 'true' } }, true],
    ['env.MISSING', {}, false],
    ["changed('docs/**')", { changedFiles: ['docs/a.md'] }, true],
    ["changed('docs/**')", { changedFiles: ['src/a.ts'] }, false],
    ["changed('docs/**')", { changedFiles: null }, true],
    ["${{ branch == 'main' && !changed('docs/**') }}", { changedFiles: ['src/a.ts'] }, true],
    ["(branch == 'dev' || branch == 'main') && trigger == 'push'", {}, true],
  ] as const)('%s', (text, over, expected) => {
    expect(conditionHolds(text, ctx(over as Partial<ConditionContext>))).toBe(expected)
  })

  it('is ANDed with success() unless it names a status function', () => {
    expect(conditionHolds("branch == 'main'", ctx({ failed: true }))).toBe(false)
    expect(conditionHolds('failure()', ctx({ failed: true }))).toBe(true)
    expect(conditionHolds('failure()', ctx())).toBe(false)
    expect(conditionHolds("always() && branch == 'main'", ctx({ failed: true }))).toBe(true)
  })

  it('refuses anything outside the closed set, by name', () => {
    expect(() => parseCondition("contains(branch, 'x')")).toThrow(/unknown function contains/)
    expect(() => parseCondition('secrets.TOKEN')).toThrow(/unknown name "secrets.TOKEN"/)
    expect(() => parseCondition("branch == 'main")).toThrow(/unterminated/)
    expect(() => parseCondition('branch ==')).toThrow(/expected/)
    expect(() => parseCondition('1 + 2')).toThrow(/unexpected/)
    expect(() => parseCondition("success('x')")).toThrow(/no arguments/)
    expect(conditionHolds('nonsense(', ctx())).toBe(false)
  })

  it('lets a shipping step narrow by branch / tag / trigger only', () => {
    expect(checkCondition("branch == 'main'", 'shipping')).toBeNull()
    expect(checkCondition("tag != '' && trigger == 'tag'", 'shipping')).toBeNull()
    expect(checkCondition('always()', 'shipping')).toMatch(/cannot use always/)
    expect(checkCondition("failure() || branch == 'main'", 'shipping')).toMatch(/failure/)
    expect(checkCondition("env.SHIP == 'yes'", 'shipping')).toMatch(/env.SHIP/)
    expect(checkCondition("changed('src/**')", 'shipping')).toMatch(/changed/)
  })
})

describe('G9 — in the definition', () => {
  it('keeps `if: always()` as the shipped flag and any other condition as `if`', () => {
    const def = normalizePipelineDef({
      jobs: { t: { steps: [{ run: 'a', if: 'always()' }, { run: 'b', if: "branch == 'main'" }] } },
    })
    expect(def.jobs[0]!.steps[0]).toMatchObject({ always: true })
    expect(def.jobs[0]!.steps[0]!.if).toBeUndefined()
    expect(def.jobs[0]!.steps[1]!.if).toBe("branch == 'main'")
  })

  it('refuses a deploy that would run on failure, a conditional gate, and a bad expression', () => {
    expect(() => normalizePipelineDef({ jobs: { d: { steps: [{ uses: 'deploy', if: 'failure()' }] } } })).toThrow(/cannot use failure/)
    expect(() => normalizePipelineDef({ jobs: { s: { steps: [{ uses: 'scan', if: "branch == 'main'" }] } } })).toThrow(/cannot carry an `if`/)
    expect(() => normalizePipelineDef({ jobs: { t: { steps: [{ run: 'x', if: 'branch = main' }] } } })).toThrow(/invalid condition/)
    expect(() =>
      normalizePipelineDef({ jobs: { d: { if: 'failure()', steps: [{ uses: 'deploy' }] } } }),
    ).toThrow(/Job "d".*cannot use failure/)
    // narrowing a deploy is the point
    expect(normalizePipelineDef({ jobs: { d: { if: "branch == 'main'", steps: [{ uses: 'deploy' }] } } }).jobs[0]!.if).toBe("branch == 'main'")
  })

  it('round-trips through the YAML tier', () => {
    const def = normalizePipelineDef({
      jobs: { t: { steps: [{ run: 'x' }] }, notify: { needs: 't', if: 'failure()', steps: [{ run: 'echo', if: "env.X == '1'" }] } },
    })
    expect(readPipelineSource(pipelineToYaml(def)).definition).toEqual(def)
  })
})

const stepItem: ResolvedVersion = {
  kind: 'step',
  inputs: [
    { name: 'dir', type: 'string', required: true },
    { name: 'strict', type: 'boolean', required: false, default: false },
  ],
  definition: {
    steps: [
      { name: 'install', run: 'cd ${{ inputs.dir }} && npm ci', always: false, continueOnError: false },
      { name: 'lint', run: 'cd ${{ inputs.dir }} && npx eslint . --max-warnings=${{ inputs.strict }}', always: false, continueOnError: false },
    ],
  },
}
const jobItem: ResolvedVersion = {
  kind: 'job',
  inputs: [{ name: 'node', type: 'number', required: false, default: 20 }],
  definition: { job: { runsOn: 'node-${{ inputs.node }}', services: [], persist: [], steps: [{ run: 'npm test', always: false, continueOnError: false }] } as never },
}

describe('G8 — library expansion', () => {
  const versions = new Map<string, ResolvedVersion>([
    ['ws/lint-node@2', stepItem],
    ['ws/node-ci@1', jobItem],
  ])

  it('expands a library step in place, inputs substituted, the caller\'s controls laid over', () => {
    const def = normalizePipelineDef({
      jobs: {
        build: {
          steps: [{ uses: 'checkout' }, { uses: 'ws/lint-node@2', with: { dir: 'apps/web' }, env: { CI: '1' }, timeoutSeconds: 60 }],
        },
      },
    })
    const out = expandWithVersions(def, versions)
    expect(out.jobs[0]!.steps.map((s) => s.run ?? s.uses)).toEqual([
      'checkout',
      'cd apps/web && npm ci',
      'cd apps/web && npx eslint . --max-warnings=false',
    ])
    expect(out.jobs[0]!.steps[1]).toMatchObject({ env: { CI: '1' }, timeoutSeconds: 60 })
  })

  it('takes a job template\'s body and keeps the caller\'s id, needs and fan-out', () => {
    const def = normalizePipelineDef({
      jobs: {
        build: { steps: [{ run: 'true' }] },
        test: { uses: 'ws/node-ci@1', with: { node: '${{ matrix.node }}' }, needs: 'build', matrix: { node: [18, 20] } },
      },
    })
    const out = expandWithVersions(def, versions)
    const test = out.jobs.find((j) => j.id === 'test')!
    expect(test).toMatchObject({ runsOn: 'node-${{ matrix.node }}', needs: ['build'], matrix: { node: [18, 20] } })
    expect(test.steps[0]!.run).toBe('npm test')
  })

  it('checks the invariants on what the reference expands into', () => {
    const shipping: ResolvedVersion = { kind: 'step', inputs: [], definition: { steps: [{ uses: 'deploy', always: false, continueOnError: false }] } }
    const def = normalizePipelineDef({ jobs: { t: { matrix: { v: [1, 2] }, steps: [{ uses: 'ws/ship@1' }] } } })
    // the stored definition is fine — the reference hides the deploy
    expect(() => expandWithVersions(def, new Map([['ws/ship@1', shipping]]))).toThrow(/once per copy/)
  })

  it('refuses the wrong kind, unknown and missing inputs, and bad types', () => {
    const asJob = normalizePipelineDef({ jobs: { t: { uses: 'ws/lint-node@2' } } })
    expect(() => expandWithVersions(asJob, versions)).toThrow(/library step/)
    expect(() => stringInputs(stepItem.inputs, {}, 'ws/lint-node@2')).toThrow(/needs input "dir"/)
    expect(() => stringInputs(stepItem.inputs, { dir: 'x', bogus: 1 }, 'ws/lint-node@2')).toThrow(/no input "bogus"/)
    expect(() => stringInputs(jobItem.inputs, { node: 'twenty' }, 'ws/node-ci@1')).toThrow(/must be a number/)
    expect(stringInputs(jobItem.inputs, { node: '${{ matrix.node }}' }, 'ws/node-ci@1')).toEqual({ node: '${{ matrix.node }}' })
  })

  it('requires a pinned version and refuses steps beside a template', () => {
    expect(() => normalizePipelineDef({ jobs: { t: { steps: [{ uses: 'ws/lint-node' }] } } })).toThrow(/version is required/)
    expect(() => normalizePipelineDef({ jobs: { t: { uses: 'ws/node-ci@1', steps: [{ run: 'x' }] } } })).toThrow(/cannot also list steps/)
    expect(() => normalizePipelineDef({ jobs: { t: {} } })).toThrow(/at least one step/)
  })
})

describe('G8 — publishing a version', () => {
  const body = (definition: unknown, inputs: unknown[] = []) => ({ inputs, definition, changelog: '' }) as never

  it('refuses nesting, undeclared inputs, kind mismatch and an invalid result', () => {
    expect(() => checkVersionBody('step', body({ steps: [{ uses: 'ws/other@1' }] }))).toThrow(/cannot use another/)
    expect(() => checkVersionBody('step', body({ steps: [{ run: 'echo ${{ inputs.x }}' }] }))).toThrow(/inputs.x/)
    expect(() => checkVersionBody('job', body({ steps: [{ run: 'x' }] }))).toThrow(/job template/)
    expect(() =>
      checkVersionBody('step', body({ steps: [{ uses: 'deploy', continueOnError: true }] })),
    ).toThrow()
    expect(() =>
      checkVersionBody('step', body({ steps: [{ run: 'echo ${{ inputs.x }}', always: false, continueOnError: false }] }, [{ name: 'x', type: 'number', required: false, default: 'no' }])),
    ).toThrow(/default is not/)
    expect(() =>
      checkVersionBody('step', body({ steps: [{ run: 'echo ${{ inputs.x }}', always: false, continueOnError: false }] }, [{ name: 'x', type: 'string', required: true }])),
    ).not.toThrow()
  })

  it('diffs two versions line by line', () => {
    expect(lineDiff('a\nb\nc', 'a\nc\nd')).toEqual([
      { op: ' ', text: 'a' },
      { op: '-', text: 'b' },
      { op: ' ', text: 'c' },
      { op: '+', text: 'd' },
    ])
  })
})

describe('G7 — debug a failed job', () => {
  const failedRun = (over: Record<string, unknown> = {}) => ({
    status: 'error' as const,
    trigger: 'push' as const,
    commit: { sha: 'abc', branch: 'main' },
    jobs: [
      { id: 'build', status: 'success', steps: [{ name: 'x', status: 'success' }] },
      {
        id: 'test',
        name: 'Test',
        status: 'error',
        steps: [
          { name: 'checkout', status: 'success' },
          { name: 'lint', status: 'error', tolerated: true },
          { name: 'unit', status: 'error' },
          { name: 'report', status: 'skipped' },
        ],
      },
    ],
    ...over,
  })

  it('lands on the first failure that actually failed the job', () => {
    expect(debugRefusal(failedRun(), 'test')).toEqual({ failingIndex: 2, failingName: 'unit', jobName: 'Test' })
  })

  it('refuses what is not a failure', () => {
    expect(debugRefusal(failedRun({ status: 'ready' }), 'test')).toMatchObject({ code: 'debug_run_not_failed' })
    expect(debugRefusal(failedRun(), 'build')).toMatchObject({ code: 'debug_job_not_failed' })
    expect(debugRefusal(failedRun(), 'nope')).toMatchObject({ code: 'debug_job_unknown' })
  })

  it('refuses a pull request unless it is known not to be a fork', () => {
    expect(debugRefusal(failedRun({ trigger: 'pr', commit: { sha: 'a', fork: true } }), 'test')).toMatchObject({ code: 'debug_fork' })
    expect(debugRefusal(failedRun({ trigger: 'pr', commit: { sha: 'a' } }), 'test')).toMatchObject({ code: 'debug_fork' })
    expect(debugRefusal(failedRun({ trigger: 'pr', commit: { sha: 'a', fork: false } }), 'test')).toHaveProperty('failingIndex')
  })

  it('replays only what stays inside the container', () => {
    expect(replayPlan({ uses: 'checkout' } as never)).toBe('checkout')
    expect(replayPlan({ run: 'npm ci' } as never)).toBe('shell')
    expect(replayPlan({ uses: 'install' } as never)).toBe('shell')
    for (const uses of ['upload-artifact', 'docker-build', 'docker-push', 'deploy', 'scan', 'http-test', 'test-split']) {
      expect(replayPlan({ uses } as never)).toBe('skip')
    }
  })

  it('ends at the total limit, and at the idle limit only when nobody is attached', () => {
    const now = Date.now()
    const fresh = { expiresAt: new Date(now + 60_000).toISOString(), lastActivityAt: new Date(now - 31 * 60_000).toISOString() }
    expect(expiryReason(fresh, now, false)).toMatch(/idle/)
    expect(expiryReason(fresh, now, true)).toBeNull()
    expect(expiryReason({ ...fresh, expiresAt: new Date(now - 1).toISOString() }, now, true)).toMatch(/limit/)
  })

  it('stamps whether a pull request comes from a fork', () => {
    const req = (event: string) => ({ headers: { 'x-github-event': event } }) as unknown as FastifyRequest
    const pr = (head: unknown) => ({
      action: 'opened',
      pull_request: { number: 1, head: { sha: 'abc', ref: 'f', repo: head }, base: { ref: 'main', repo: { full_name: 'acme/web' } } },
    })
    expect(parseGitEvent('github', req('pull_request'), pr({ full_name: 'acme/web' }))!.commit.fork).toBe(false)
    expect(parseGitEvent('github', req('pull_request'), pr({ full_name: 'mallory/web' }))!.commit.fork).toBe(true)
    expect(parseGitEvent('github', req('pull_request'), pr(null))!.commit.fork).toBe(true)
  })
})
