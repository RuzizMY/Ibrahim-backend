import { describe, expect, it } from 'vitest'
import {
  flattenExecutions,
  jobHealth,
  kpis,
  quantile,
  runSummary,
  runnerReport,
  series,
  testReport,
  type RunLike,
} from '../src/modules/ci-insights/analysis.js'
import { autoRetryRefusal, forbiddenSteps } from '../src/modules/ci-insights/autoretry.js'
import { normalizePipelineDef } from '../src/modules/pipelines/schemas.js'

/**
 * docs/CI.md — CI health is computed from run rows, so the decisions worth
 * pinning are the classifications: what counts as flaky (evidence on the same
 * commit, never a guess), when a job is broken rather than flaky, that queue
 * time is counted per run and not per job, and which runs may be retried
 * without asking. No database: these are pure functions.
 */

const T0 = Date.parse('2026-11-01T00:00:00Z')
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()

let n = 0
function run(opts: {
  sha: string
  minute: number
  jobs: { id: string; status: string; minutes?: number; attempts?: number; host?: string }[]
  queueMinutes?: number
  status?: string
  projectId?: string
}): RunLike {
  n += 1
  const start = opts.minute + (opts.queueMinutes ?? 0)
  return {
    id: `run-${n}`,
    projectId: opts.projectId ?? 'p1',
    number: n,
    trigger: 'push',
    status: opts.status ?? (opts.jobs.some((j) => j.status === 'error') ? 'error' : 'ready'),
    commit: { sha: opts.sha, branch: 'main' },
    createdAt: iso(opts.minute),
    startedAt: iso(start),
    finishedAt: iso(start + 10),
    durationMs: 10 * 60_000,
    jobs: opts.jobs.map((j) => ({
      id: j.id,
      name: j.id,
      status: j.status,
      startedAt: iso(start),
      finishedAt: iso(start + (j.minutes ?? 5)),
      runner: j.host ? { host: j.host, label: 'node-20' } : undefined,
      steps: [{ name: 'test', status: j.status, ...(j.attempts ? { attempts: j.attempts } : {}) }],
    })),
  }
}

describe('flaky evidence', () => {
  it('marks a failure flaky only when the same commit also passed', () => {
    const execs = flattenExecutions([
      run({ sha: 'a', minute: 0, jobs: [{ id: 'unit', status: 'error' }] }),
      run({ sha: 'a', minute: 20, jobs: [{ id: 'unit', status: 'success' }] }),
      run({ sha: 'b', minute: 40, jobs: [{ id: 'unit', status: 'error' }] }),
    ])
    expect(execs.map((e) => e.flaky)).toEqual(['failed_then_passed', null, null])
  })

  it('a success after a step retry is passed_on_retry', () => {
    const [e] = flattenExecutions([run({ sha: 'a', minute: 0, jobs: [{ id: 'unit', status: 'success', attempts: 2 }] })])
    expect(e!.flaky).toBe('passed_on_retry')
    expect(e!.retriedSteps).toBe(1)
  })

  it('skipped and still-running jobs are not executions', () => {
    const r = run({ sha: 'a', minute: 0, jobs: [{ id: 'unit', status: 'success' }, { id: 'deploy', status: 'skipped' }] })
    expect(flattenExecutions([r]).map((e) => e.jobId)).toEqual(['unit'])
  })
})

describe('job health', () => {
  it('fails on every commit → broken, never flaky', () => {
    const runs = [0, 20, 40, 60].map((m, i) => run({ sha: `s${i}`, minute: m, jobs: [{ id: 'unit', status: 'error' }] }))
    const [row] = jobHealth(flattenExecutions(runs), [], 0)
    expect(row!.health).toBe('broken')
  })

  it('two same-commit flips → flaky; one → possible_flake', () => {
    const two = flattenExecutions([
      run({ sha: 'a', minute: 0, jobs: [{ id: 'unit', status: 'error' }] }),
      run({ sha: 'a', minute: 10, jobs: [{ id: 'unit', status: 'success' }] }),
      run({ sha: 'b', minute: 20, jobs: [{ id: 'unit', status: 'error' }] }),
      run({ sha: 'b', minute: 30, jobs: [{ id: 'unit', status: 'success' }] }),
      run({ sha: 'c', minute: 40, jobs: [{ id: 'unit', status: 'success' }] }),
    ])
    expect(jobHealth(two, [], 0)[0]!.health).toBe('flaky')

    const one = flattenExecutions([
      run({ sha: 'a', minute: 0, jobs: [{ id: 'unit', status: 'error' }] }),
      run({ sha: 'a', minute: 10, jobs: [{ id: 'unit', status: 'success' }] }),
      run({ sha: 'c', minute: 40, jobs: [{ id: 'unit', status: 'success' }] }),
    ])
    expect(jobHealth(one, [], 0)[0]!.health).toBe('possible_flake')
  })

  it('fewer than 3 executions → insufficient', () => {
    const execs = flattenExecutions([run({ sha: 'a', minute: 0, jobs: [{ id: 'unit', status: 'success' }] })])
    expect(jobHealth(execs, [], 0)[0]!.health).toBe('insufficient')
  })

  it('a median 20%+ and 30s+ slower than the previous period is degraded and says by how much', () => {
    const prev = flattenExecutions([0, 10, 20].map((m, i) => run({ sha: `p${i}`, minute: m, jobs: [{ id: 'unit', status: 'success', minutes: 5 }] })))
    const cur = flattenExecutions([100, 110, 120].map((m, i) => run({ sha: `c${i}`, minute: m, jobs: [{ id: 'unit', status: 'success', minutes: 8 }] })))
    const [row] = jobHealth(cur, prev, 0)
    expect(row!.durationTrend).toBe('slower')
    expect(row!.health).toBe('degraded')
    expect(row!.reasons.join(' ')).toContain('3m 0s slower')
  })

  it('cost is null — not zero — until a rate is configured', () => {
    const execs = flattenExecutions([run({ sha: 'a', minute: 0, jobs: [{ id: 'unit', status: 'success', minutes: 10 }] })])
    expect(jobHealth(execs, [], 0)[0]!.estimatedCost).toBeNull()
    expect(jobHealth(execs, [], 0.5)[0]!.estimatedCost).toBe(5)
  })
})

describe('kpis + series', () => {
  it('counts queue time once per run, not once per job', () => {
    const execs = flattenExecutions([
      run({ sha: 'a', minute: 0, queueMinutes: 4, jobs: [{ id: 'a', status: 'success' }, { id: 'b', status: 'success' }, { id: 'c', status: 'success' }] }),
      run({ sha: 'b', minute: 30, queueMinutes: 0, jobs: [{ id: 'a', status: 'success' }] }),
    ])
    const k = kpis(execs, 0)
    expect(k.runs).toBe(2)
    expect(k.executions).toBe(4)
    expect(k.medianQueueMs).toBe(2 * 60_000) // median of [4m, 0], not of [4m, 4m, 4m, 0]
  })

  it('canceled executions do not count against the success rate', () => {
    const execs = flattenExecutions([
      run({ sha: 'a', minute: 0, jobs: [{ id: 'a', status: 'success' }] }),
      run({ sha: 'b', minute: 10, jobs: [{ id: 'a', status: 'canceled' }] }),
    ])
    expect(kpis(execs, 0).successRate).toBe(1)
  })

  it('buckets align to the window start so previous-period points line up', () => {
    const execs = flattenExecutions([run({ sha: 'a', minute: 90, jobs: [{ id: 'a', status: 'success' }] })])
    const s = series(execs, T0, T0 + 4 * 3_600_000, 3_600_000)
    expect(s).toHaveLength(4)
    expect(s.map((p) => p.executions)).toEqual([0, 1, 0, 0])
  })

  it('quantile interpolates', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(3) // round(2.5)
    expect(quantile([], 0.5)).toBeNull()
  })
})

describe('runners', () => {
  it('groups by host, compares to the fleet, and counts unrecorded runs instead of guessing', () => {
    const runs = [
      ...[0, 10, 20, 30].map((m, i) => run({ sha: `g${i}`, minute: m, jobs: [{ id: 'unit', status: 'success', minutes: 2, host: 'good' }] })),
      ...[0, 10, 20, 30].map((m, i) => run({ sha: `b${i}`, minute: m, jobs: [{ id: 'unit', status: i < 2 ? 'error' : 'success', minutes: 8, host: 'bad' }] })),
      run({ sha: 'x', minute: 40, jobs: [{ id: 'unit', status: 'success' }] }),
    ]
    const report = runnerReport(flattenExecutions(runs), 3_600_000, 0)
    expect(report.unattributed).toBe(1)
    const bad = report.runners.find((r) => r.host === 'bad')!
    expect(bad.health).toBe('degraded')
    expect(bad.vsFleet!).toBeGreaterThan(0)
    expect(report.runners[0]!.host).toBe('bad') // degraded first
  })
})

describe('tests', () => {
  it('a case is flaky when the same report on the same commit did not list it', () => {
    const shas: Record<string, string> = { r1: 'a', r2: 'a', r3: 'b' }
    const base = { projectId: 'p1', jobId: 'unit', stepName: 'report', createdAt: iso(0) }
    const { tests } = testReport(
      [
        { ...base, runId: 'r1', total: 10, failed: 1, failures: [{ name: 'adds', suite: 'math' }] },
        { ...base, runId: 'r2', total: 10, failed: 0, failures: [] },
        { ...base, runId: 'r3', total: 10, failed: 1, failures: [{ name: 'divides', suite: 'math' }] },
      ],
      (id) => shas[id] ?? null,
    )
    expect(tests.find((t) => t.name === 'adds')!.flaky).toBe(true)
    expect(tests.find((t) => t.name === 'divides')!.flaky).toBe(false)
  })
})

describe('run summary', () => {
  it('says "usual" only with 5+ green runs behind it', () => {
    const r = run({ sha: 'a', minute: 0, jobs: [{ id: 'unit', status: 'success' }] })
    r.durationMs = 15 * 60_000
    const base = { run: r, flakyHistory: new Map(), autoRetriedAs: null, autoRetryOf: null }
    expect(runSummary({ ...base, usualDurationsMs: [600_000, 600_000] }).some((l) => l.text.includes('usual'))).toBe(false)
    const lines = runSummary({ ...base, usualDurationsMs: Array(5).fill(600_000) })
    expect(lines.find((l) => l.text.includes('usual'))!.text).toContain('5m 0s slower')
  })
})

describe('auto-retry', () => {
  const def = normalizePipelineDef({
    jobs: [
      { id: 'unit', runsOn: 'node-20', steps: [{ uses: 'checkout' }, { name: 'test', run: 'npm test' }] },
      { id: 'ship', runsOn: 'node-20', needs: ['unit'], steps: [{ uses: 'deploy', with: { environment: 'production' } }] },
    ],
  })
  const states = (unit: string, ship: string) => [
    { id: 'unit', status: unit, steps: [{ status: unit }, { status: unit }] },
    { id: 'ship', status: ship, steps: [{ status: ship }] },
  ]
  const approved = new Map([['unit', { maxRetries: 1 }]])

  it('a job that deploys can never be approved', () => {
    expect(forbiddenSteps(def.jobs[1]!)).toEqual(['deploy'])
    expect(forbiddenSteps(def.jobs[0]!)).toEqual([])
  })

  it('retries only when every failed job is approved, and stops at the per-commit cap', () => {
    expect(autoRetryRefusal(def, states('error', 'skipped'), approved, 0)).toBeNull()
    expect(autoRetryRefusal(def, states('error', 'skipped'), new Map(), 0)).toContain('not approved')
    expect(autoRetryRefusal(def, states('error', 'skipped'), approved, 1)).toContain('already retried')
  })

  it('never retries a run in which something shipped', () => {
    expect(autoRetryRefusal(def, [states('error', 'success')[0]!, { id: 'ship', status: 'success', steps: [{ status: 'success' }] }], approved, 0)).toContain('already shipped')
  })
})
