import { describe, expect, it } from 'vitest'
import type { RunLike } from '../src/modules/ci-insights/analysis.js'
import { prCommentBody } from '../src/modules/ci-insights/pr-comments.js'
import {
  combine,
  judgeBudget,
  judgeBuild,
  judgeIncidents,
  judgeLoad,
  judgeScan,
  judgeTests,
  type ShipCheck,
} from '../src/modules/ci-insights/ship-verdict.js'

/**
 * docs/CI_GAPS.md B2 — the verdict's whole value is which evidence moves it,
 * so the decisions pinned here are: a known flake warns instead of holding, an
 * unanswerable check never reads as a pass, a reporting-only scan never holds,
 * and a P1 on the destination holds a green build.
 */

const run = (over: Partial<RunLike> = {}): RunLike => ({
  id: 'r1',
  projectId: 'p1',
  number: 42,
  trigger: 'push',
  status: 'ready',
  commit: { sha: 'abc' },
  jobs: [],
  createdAt: '2026-11-08T10:00:00.000Z',
  startedAt: '2026-11-08T10:00:05.000Z',
  finishedAt: '2026-11-08T10:05:00.000Z',
  durationMs: 295_000,
  ...over,
})

const failedJob = (id: string) => ({ id, name: id, status: 'error', steps: [] })
const testsStep = (total: number, failed: number) => ({
  name: 'test',
  status: failed ? 'error' : 'success',
  tests: { total, passed: total - failed, failed, skipped: 0 },
})

describe('judgeBuild', () => {
  it('passes a green build and waits on a running one', () => {
    expect(judgeBuild(run(), new Map()).state).toBe('pass')
    expect(judgeBuild(run({ status: 'building' }), new Map()).state).toBe('running')
  })
  it('warns, not holds, when every failed job is a known flake', () => {
    const r = run({ status: 'error', jobs: [failedJob('e2e')] as RunLike['jobs'] })
    expect(judgeBuild(r, new Map([['e2e', 3]])).state).toBe('warn')
    expect(judgeBuild(r, new Map([['e2e', 1]])).state).toBe('fail')
  })
  it('holds when one of several failed jobs is not a known flake', () => {
    const r = run({ status: 'error', jobs: [failedJob('e2e'), failedJob('unit')] as RunLike['jobs'] })
    expect(judgeBuild(r, new Map([['e2e', 3]])).state).toBe('fail')
  })
  it('treats a canceled build as nothing to ship', () => {
    expect(judgeBuild(run({ status: 'canceled' }), new Map()).state).toBe('fail')
  })
})

describe('judgeTests', () => {
  const withTests = (total: number, failed: number) =>
    run({ jobs: [{ id: 't', name: 't', status: failed ? 'error' : 'success', steps: [testsStep(total, failed)] }] as RunLike['jobs'] })
  it('is unknown without a report, never a pass', () => {
    expect(judgeTests(run(), []).state).toBe('unknown')
  })
  it('passes a clean report', () => {
    expect(judgeTests(withTests(120, 0), []).state).toBe('pass')
  })
  it('warns when every failing case is a known flake', () => {
    expect(judgeTests(withTests(120, 2), [{ name: 'a', flaky: true }, { name: 'b', flaky: true }]).state).toBe('warn')
  })
  it('fails when a failing case is not a known flake', () => {
    const c = judgeTests(withTests(120, 2), [{ name: 'a', flaky: true }, { name: 'b', flaky: false }])
    expect(c.state).toBe('fail')
    expect(c.detail).toContain('1 more are known flakes')
  })
  it('cannot excuse a failure count with no case names', () => {
    expect(judgeTests(withTests(120, 3), [{ name: 'a', flaky: true }]).state).toBe('fail')
  })
})

describe('judgeScan', () => {
  const scan = (over: Partial<Parameters<typeof judgeScan>[1][number]> = {}) => ({
    kind: 'container',
    failOn: 'high',
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    ...over,
  })
  it('fails when a gate tripped', () => {
    expect(judgeScan(run(), [scan({ high: 1 })]).state).toBe('fail')
  })
  it('only warns for a reporting-only scan', () => {
    expect(judgeScan(run(), [scan({ failOn: 'none', critical: 2 })]).state).toBe('warn')
  })
  it('passes medium-only findings under a high gate', () => {
    expect(judgeScan(run(), [scan({ medium: 4 })]).state).toBe('pass')
  })
  it('is unknown with no scan', () => {
    expect(judgeScan(run(), []).state).toBe('unknown')
  })
})

describe('judgeLoad', () => {
  const lr = (p95: number | null, over: Record<string, unknown> = {}) => ({ id: 'l', testName: 'checkout', status: 'completed', thresholds: [], p95, ...over })
  it('warns on a p95 regression against the previous release', () => {
    const c = judgeLoad(lr(240), lr(180), { reason: null, version: 'v2' })
    expect(c.state).toBe('warn')
    expect(c.detail).toContain('+33%')
  })
  it('passes within the regression margin', () => {
    expect(judgeLoad(lr(190), lr(180), { reason: null, version: 'v2' }).state).toBe('pass')
  })
  it('fails a breached threshold', () => {
    expect(judgeLoad(lr(100, { thresholds: [{ ok: false }] }), null, { reason: null, version: 'v2' }).state).toBe('fail')
  })
  it('is unknown, with the reason, when nothing tested this release', () => {
    const c = judgeLoad(null, null, { reason: 'v2 has not been deployed yet', version: 'v2' })
    expect(c).toMatchObject({ state: 'unknown', detail: 'v2 has not been deployed yet' })
  })
})

describe('judgeIncidents + judgeBudget', () => {
  it('holds on a P1, warns on a P3', () => {
    const inc = (priority: string) => ({ id: 'c', number: 7, title: 'API down', priority, severity: 'high' })
    expect(judgeIncidents([inc('P1')], 'Production').state).toBe('fail')
    expect(judgeIncidents([inc('P3')], 'Production').state).toBe('warn')
    expect(judgeIncidents([], 'Production').state).toBe('pass')
    expect(judgeIncidents(null, 'Production').state).toBe('unknown')
  })
  it('holds on an exhausted budget, warns at risk, falls back to the service target', () => {
    const b = (status: 'healthy' | 'at-risk' | 'exhausted' | 'no-data', remainingPct: number | null) => ({ sloId: 's', serviceId: 'svc', name: 'avail', status, remainingPct })
    expect(judgeBudget([b('exhausted', -4)], null).state).toBe('fail')
    expect(judgeBudget([b('at-risk', 12)], null).state).toBe('warn')
    expect(judgeBudget([b('healthy', 80)], null).state).toBe('pass')
    expect(judgeBudget(null, { serviceId: 'x', name: 'web', burning: true }).state).toBe('warn')
    expect(judgeBudget(null, null).state).toBe('unknown')
  })
})

describe('combine', () => {
  const c = (id: ShipCheck['id'], state: ShipCheck['state']): ShipCheck => ({ id, label: id, state, detail: `${id} detail`, link: null })
  it('ships only when nothing warns or fails, and names what was not checked', () => {
    const v = combine({ number: 1 }, [c('build', 'pass'), c('tests', 'pass'), c('load_test', 'unknown')])
    expect(v.verdict).toBe('ship')
    expect(v.unchecked).toEqual(['load_test'])
    expect(v.headline).toContain('Not checked')
  })
  it('never calls a green build with no test report "ship"', () => {
    const v = combine({ number: 1 }, [c('build', 'pass'), c('tests', 'unknown')])
    expect(v.verdict).toBe('caution')
    expect(v.headline).toContain('only means it compiled')
  })
  it('holds over caution, and waits on a running build', () => {
    expect(combine({ number: 1 }, [c('build', 'pass'), c('scan', 'warn'), c('incidents', 'fail')]).verdict).toBe('hold')
    expect(combine({ number: 1 }, [c('build', 'pass'), c('scan', 'warn')]).verdict).toBe('caution')
    expect(combine({ number: 1 }, [c('build', 'running'), c('incidents', 'fail')]).verdict).toBe('pending')
  })
})

describe('PR comment', () => {
  it('leads with the verdict and lists the checks only when one is not a pass', () => {
    const base = { runNumber: 3, status: 'ready', shortSha: 'abc1234', lines: [], buildUrl: 'https://x/b' }
    const pass: ShipCheck = { id: 'build', label: 'Build', state: 'pass', detail: 'Build #3 passed', link: null }
    const clean = prCommentBody({ ...base, verdict: { verdict: 'ship', headline: 'Safe to ship — build all clear.', checks: [pass] } })
    expect(clean).toContain('**Safe to ship?** 🟢 Safe to ship')
    expect(clean).not.toContain('<details>')
    const held = prCommentBody({
      ...base,
      verdict: { verdict: 'hold', headline: 'Hold — x.', checks: [pass, { ...pass, id: 'incidents', label: 'Incidents', state: 'fail', detail: 'P1 open' }] },
    })
    expect(held).toContain('❌ **Incidents** — P1 open')
    expect(prCommentBody(base)).not.toContain('Safe to ship?')
  })
})
