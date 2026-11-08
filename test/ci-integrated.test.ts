import { describe, expect, it } from 'vitest'
import type { RunLike } from '../src/modules/ci-insights/analysis.js'
import { costLines, manifestFootprint, monthlyOf, parseCpu, parseMemory } from '../src/modules/ci-insights/build-cost.js'
import { prCommentBody } from '../src/modules/ci-insights/pr-comments.js'
import { applyPatch, enforceChangeInvariants, suggest, withDiff } from '../src/modules/ci-insights/suggestions.js'
import { shippedFindings } from '../src/modules/ci-insights/what-shipped.js'
import { parseJUnitXml } from '../src/modules/pipelines/junit.js'
import { normalizePipelineDef } from '../src/modules/pipelines/schemas.js'
import { failureMatchesFile, isTestPath, planImpact, subjectStem } from '../src/modules/pipelines/test-impact.js'

/**
 * docs/CI_GAPS.md B1 · B3 · B4 · B5 — the four features that need the whole
 * platform behind the build. What is pinned is what each refuses to claim:
 * impact never drops a test, "what shipped" never names a cause, a cost is
 * never invented where a rate or a request is missing, and a suggestion can
 * never touch a step that ships.
 */

// ---- B1 test impact ---------------------------------------------------------------------

describe('B1 — test impact', () => {
  it('reads the subject of a test file across ecosystems', () => {
    expect(subjectStem('src/cart/cart.test.ts')).toBe('cart')
    expect(subjectStem('tests/test_cart.py')).toBe('cart')
    expect(subjectStem('pkg/cart_test.go')).toBe('cart')
    expect(subjectStem('src/test/java/com/acme/CartTest.java')).toBe('cart')
    expect(subjectStem('src/cart.ts')).toBe('cart')
    expect(isTestPath('src/__tests__/x.ts')).toBe(true)
    expect(isTestPath('src/cart.ts')).toBe(false)
  })

  it('matches a failure by file, or by classname when the tool wrote none', () => {
    expect(failureMatchesFile({ file: 'src/a.test.ts' }, 'src/a.test.ts')).toBe(true)
    expect(failureMatchesFile({ classname: 'com.acme.CartTest' }, 'src/test/java/com/acme/CartTest.java')).toBe(true)
    expect(failureMatchesFile({ classname: 'tests.test_cart.TestCart' }, 'tests/test_cart.py')).toBe(true)
    expect(failureMatchesFile({ classname: 'Other' }, 'src/a.test.ts')).toBe(false)
  })

  it('puts changed, covering and co-failing tests first and never drops one', () => {
    const tests = ['src/a.test.ts', 'src/cart.test.ts', 'src/checkout.test.ts', 'src/z.test.ts']
    const history = [
      { changedFiles: ['src/pricing.ts'], failures: [{ file: 'src/checkout.test.ts' }] },
      { changedFiles: ['src/pricing.ts', 'README.md'], failures: [{ file: 'src/checkout.test.ts' }] },
      // a run that did not touch pricing.ts teaches nothing about it
      { changedFiles: ['src/other.ts'], failures: [{ file: 'src/a.test.ts' }] },
    ]
    const plan = planImpact(tests, ['src/cart.ts', 'src/pricing.ts', 'src/z.test.ts'], history, new Map([['/app/src/pricing.ts', 900]]))
    expect(plan.ordered).toHaveLength(tests.length)
    expect(new Set(plan.ordered)).toEqual(new Set(tests))
    expect(plan.ordered[0]).toBe('src/z.test.ts') // changed itself
    expect(plan.impacted.map((i) => i.path)).toEqual(['src/z.test.ts', 'src/cart.test.ts', 'src/checkout.test.ts'])
    const checkout = plan.impacted.find((i) => i.path === 'src/checkout.test.ts')!
    expect(checkout.reasons).toEqual([{ kind: 'failed_with', file: 'src/pricing.ts', times: 2 }])
    expect(checkout.productionSpans).toBe(900)
    expect(plan.ordered.at(-1)).toBe('src/a.test.ts')
  })

  it('keeps the original order when the changed files are not known', () => {
    const plan = planImpact(['b', 'a'], null, [], null)
    expect(plan.ordered).toEqual(['b', 'a'])
    expect(plan.impacted).toEqual([])
    expect(plan.basis.changedFiles).toBeNull()
  })

  it('records the file of a failure and the skipped cases from JUnit', () => {
    const xml = `<testsuites><testsuite name="s" file="/workspace/src/cart.test.ts">
      <testcase name="adds" time="0.1"><failure message="boom"/></testcase>
      <testcase name="coupon" time="0"><skipped/></testcase>
    </testsuite></testsuites>`
    const out = parseJUnitXml(xml)
    expect(out.failures[0]!.file).toBe('src/cart.test.ts')
    expect(out.skippedCases).toEqual([{ name: 'coupon', classname: null, file: 'src/cart.test.ts' }])
  })
})

// ---- B3 what shipped --------------------------------------------------------------------

describe('B3 — what shipped', () => {
  const base = { skippedCases: [], skippedCount: 0, failingCount: 0, flakyJobs: [], autoRetriedFrom: null, testFiles: [], sourceFiles: [] }

  it('says nothing when the build did everything', () => {
    expect(shippedFindings({ ...base, jobs: [{ id: 't', name: 'test', status: 'success', steps: [{ name: 'npm test', status: 'success' }] }] })).toEqual([])
  })

  it('names skipped tests, retries, tolerated failures and auto-retries', () => {
    const findings = shippedFindings({
      ...base,
      jobs: [
        {
          id: 'test',
          name: 'test',
          status: 'success',
          steps: [
            { name: 'Unit tests', status: 'success', attempts: 2 },
            { name: 'Lint', status: 'error', tolerated: true },
          ],
        },
        { id: 'e2e', name: 'e2e', status: 'skipped', steps: [{ name: 'Run e2e tests', status: 'skipped' }] },
      ],
      skippedCases: [{ name: 'applies coupon', file: 'src/checkout.test.ts' }],
      skippedCount: 1,
      autoRetriedFrom: { number: 41, jobIds: ['test'] },
    })
    const kinds = findings.map((f) => f.kind)
    expect(kinds).toEqual(['skipped_tests', 'passed_on_retry', 'tolerated_failure', 'skipped_test_step', 'auto_retried'])
    expect(findings[0]!.text).toContain('`src/checkout.test.ts`')
    expect(findings.at(-1)!.text).toContain('build #41')
  })

  it('flags a deleted test, and source changed with no test beside it', () => {
    const findings = shippedFindings({ ...base, jobs: [], testFiles: [{ path: 'src/checkout.test.ts', status: 'removed' }], sourceFiles: ['src/checkout.ts'] })
    expect(findings.map((f) => f.kind)).toEqual(['tests_removed'])
    const untested = shippedFindings({ ...base, jobs: [], testFiles: [], sourceFiles: ['src/checkout.ts'] })
    expect(untested.map((f) => f.kind)).toEqual(['untested_change'])
    // an unread diff (null) is not "no test changed"
    expect(shippedFindings({ ...base, jobs: [], testFiles: null, sourceFiles: null })).toEqual([])
  })
})

// ---- B4 cost ----------------------------------------------------------------------------

describe('B4 — cost', () => {
  it('parses Kubernetes and compose quantities', () => {
    expect(parseCpu('500m')).toBe(0.5)
    expect(parseCpu('2')).toBe(2)
    expect(parseCpu(1.5)).toBe(1.5)
    expect(parseCpu('lots')).toBeNull()
    expect(parseMemory('512Mi')).toBe(512 * 1024 ** 2)
    expect(parseMemory('1Gi')).toBe(1024 ** 3)
    expect(parseMemory('1G')).toBe(1e9)
  })

  it('sums replicas × requests over workloads and compose services', () => {
    const k8s = `apiVersion: apps/v1
kind: Deployment
spec:
  replicas: 3
  template:
    spec:
      containers:
        - name: web
          resources: { requests: { cpu: 250m, memory: 256Mi } }
---
kind: Service
spec: {}`
    expect(manifestFootprint(k8s)).toEqual({ cpu: 0.75, memoryBytes: 3 * 256 * 1024 ** 2, workloads: 1 })
    const compose = `services:
  api:
    deploy:
      replicas: 2
      resources: { reservations: { cpus: "0.5", memory: 1G } }
  db:
    image: postgres`
    expect(manifestFootprint(compose)).toEqual({ cpu: 1, memoryBytes: 2e9, workloads: 1 })
    expect(manifestFootprint('kind: Deployment\nspec:\n  replicas: {{ .Values.replicas }}')).toBe('templated')
  })

  it('prices only with a rate, never invents one', () => {
    expect(monthlyOf(1, 1024 ** 3, null)).toBeNull()
    expect(monthlyOf(1, 1024 ** 3, { costPerCoreHour: 0.04, costPerGibHour: 0.005, currency: 'USD' })).toBe(32.85)
  })

  it('says what a change adds, and that an unpriced runtime is unpriced', () => {
    const lines = costLines({
      currency: 'USD',
      build: { minutes: 6, cost: 0.48, baseline: { medianMinutes: 4, runs: 10, branch: 'main' }, deltaPct: 50 },
      runtime: null,
      change: { files: [], delta: { cpu: 0.5, memoryGib: 0.5 }, monthly: 16.43, note: null },
    })
    expect(lines[0]).toEqual({ tone: 'warn', text: 'Build: 6 runner min ($0.48) — +50% vs the main median of 4 min over 10 builds' })
    expect(lines[1]!.text).toBe('Running it: this change adds +0.5 vCPU and +0.5 GiB of requests — about +$16.43/month')
    const runtime = costLines({
      currency: 'USD',
      build: { minutes: 3, cost: null, baseline: null, deltaPct: null },
      runtime: { environment: 'Production', instances: '2', perInstance: null, total: null, monthly: null, priced: 'none', note: null },
      change: null,
    })
    expect(runtime[1]!.text).toContain('requests not set on the platform')
  })

  it('rides the PR comment', () => {
    const body = prCommentBody({ runNumber: 3, status: 'ready', shortSha: 'abc', lines: [], buildUrl: 'x', cost: [{ tone: 'warn', text: 'Running it: adds 1 vCPU' }] })
    expect(body).toContain('**Cost**\n- ⚠️ Running it: adds 1 vCPU')
  })
})

// ---- B5 suggestions ---------------------------------------------------------------------

const def = normalizePipelineDef({
  triggers: { push: { branches: ['main'] } },
  jobs: [
    { id: 'test', runsOn: 'node-20', steps: [{ uses: 'checkout' }, { name: 'Unit tests', run: 'npm test' }] },
    { id: 'ship', runsOn: 'node-20', needs: ['test'], steps: [{ uses: 'deploy', with: { environment: 'production' } }] },
  ],
})

let n = 0
function run(sha: string, status: string, failingStep: number | null, opts: { files?: string[]; minutes?: number } = {}): RunLike {
  n++
  const start = new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString()
  const end = new Date(Date.parse(start) + (opts.minutes ?? 5) * 60_000).toISOString()
  return {
    id: `r${n}`,
    projectId: 'p',
    number: n,
    trigger: 'push',
    status: status === 'error' ? 'error' : 'ready',
    commit: { sha, branch: 'main', ...(opts.files ? { changedFiles: opts.files } : {}) } as RunLike['commit'],
    jobs: [
      {
        id: 'test',
        name: 'test',
        status,
        startedAt: start,
        finishedAt: end,
        steps: [
          { name: 'checkout', status: 'success', startedAt: start, finishedAt: start },
          { name: 'Unit tests', status: failingStep === 1 ? 'error' : 'success', startedAt: start, finishedAt: end },
        ],
      },
    ],
    createdAt: start,
    startedAt: start,
    finishedAt: end,
    durationMs: null,
  }
}

describe('B5 — pipeline suggestions', () => {
  it('suggests retrying a step that fails then passes on one commit, with a diff', () => {
    const runs = [run('a', 'error', 1), run('a', 'success', null), run('b', 'error', 1), run('b', 'success', null)]
    const items = suggest(def, runs).map((s) => withDiff(def, s))
    const retry = items.find((s) => s.kind === 'retry_flaky_step')!
    expect(retry.patch).toEqual({ op: 'step_retry', jobId: 'test', stepIndex: 1, attempts: 2, backoffSeconds: 10 })
    expect(retry.savesMinutes).toBe(10)
    expect(retry.diff!.filter((l) => l.op === '+').map((l) => l.text.trim())).toContain('attempts: 2')
  })

  it('suggests ignoring documentation-only pushes from the recorded file lists', () => {
    const runs = [1, 2, 3].map(() => run(`d${n}`, 'success', null, { files: ['README.md', 'docs/x.md'] }))
    runs.push(run('c', 'success', null, { files: ['src/a.ts'] }))
    const s = suggest(def, runs).find((x) => x.kind === 'ignore_docs_pushes')!
    expect(s.patch).toEqual({ op: 'push_paths_ignore', patterns: ['**/*.md', 'docs/**'] })
    const next = enforceChangeInvariants(def, applyPatch(def, s.patch!))
    expect((next.triggers.push as { pathsIgnore?: string[] }).pathsIgnore).toEqual(['**/*.md', 'docs/**'])
  })

  it('refuses any change beyond the movable fields, and never touches a shipping step', () => {
    const changedRun = JSON.parse(JSON.stringify(def))
    changedRun.jobs[0].steps[1].run = 'npm test || true'
    expect(() => enforceChangeInvariants(def, changedRun)).toThrow(/changes what step 2/)
    const retryDeploy = JSON.parse(JSON.stringify(def))
    retryDeploy.jobs[1].steps[0].timeoutSeconds = 60
    expect(() => enforceChangeInvariants(def, retryDeploy)).toThrow(/ships or gates/)
    const newTrigger = JSON.parse(JSON.stringify(def))
    newTrigger.triggers.manual = false
    expect(() => enforceChangeInvariants(def, newTrigger)).toThrow(/trigger other than push/)
  })

  it('never offers a retry on a deploy, even when it is the flaky step', () => {
    const shipDef = normalizePipelineDef({ jobs: [{ id: 'test', runsOn: 'node-20', steps: [{ uses: 'checkout' }, { uses: 'deploy', with: { environment: 'production' } }] }] })
    const runs = [run('a', 'error', 1), run('a', 'success', null), run('b', 'error', 1), run('b', 'success', null)]
    expect(suggest(shipDef, runs).filter((s) => s.kind === 'retry_flaky_step')).toEqual([])
  })
})
