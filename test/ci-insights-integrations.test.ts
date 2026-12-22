import type { FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'
import { conditionSchema } from '../src/modules/alerts/schemas.js'
import { flattenExecutions, jobHealth, type RunLike } from '../src/modules/ci-insights/analysis.js'
import { ciCheckValue } from '../src/modules/ci-insights/alerts.js'
import { jobCaseText } from '../src/modules/ci-insights/cases.js'
import { classifyPostError, PR_COMMENT_MARKER, prCommentBody } from '../src/modules/ci-insights/pr-comments.js'
import { parseGitEvent } from '../src/modules/pipelines/webhooks.js'
import { AppError } from '../src/lib/errors.js'

/**
 * docs/CI.md — the three seams out of CI health: a `ci` alert condition, the
 * build summary on a pull request, and a CI issue as a support case. What is
 * pinned is what each refuses to pretend: a rate over no runs is no answer, a
 * PR number is only ever the one the provider sent, and a token that cannot
 * write is called that.
 */

const T0 = Date.parse('2026-11-01T00:00:00Z')
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString()

let n = 0
function run(sha: string, minute: number, jobs: { id: string; status: string; minutes?: number }[], queueMinutes = 0): RunLike {
  n += 1
  const start = minute + queueMinutes
  return {
    id: `run-${n}`,
    projectId: 'p1',
    number: n,
    trigger: 'push',
    status: jobs.some((j) => j.status === 'error') ? 'error' : 'ready',
    commit: { sha, branch: 'main' },
    createdAt: iso(minute),
    startedAt: iso(start),
    finishedAt: iso(start + 10),
    durationMs: 10 * 60_000,
    jobs: jobs.map((j) => ({
      id: j.id,
      name: j.id,
      status: j.status,
      startedAt: iso(start),
      finishedAt: iso(start + (j.minutes ?? 5)),
      steps: [{ name: 'test', status: j.status }],
    })),
  }
}

const q = (over: Record<string, unknown>) =>
  conditionSchema.parse({ query: { kind: 'ci', ...over }, operator: '>', threshold: 0, evaluateEvery: '5m' }).query as Parameters<
    typeof ciCheckValue
  >[0]

describe('ci alert condition', () => {
  it('needs no data source, and refuses a job without its pipeline', () => {
    expect(() => q({ check: 'failures' })).not.toThrow()
    const bad = conditionSchema.safeParse({
      query: { kind: 'ci', check: 'failures', jobId: 'test' },
      operator: '>',
      threshold: 0,
      evaluateEvery: '5m',
    })
    expect(bad.success).toBe(false)
  })

  it('refuses a window past the 90 days CI health reads', () => {
    const bad = conditionSchema.safeParse({
      query: { kind: 'ci', check: 'failures', window: '2200h' },
      operator: '>',
      threshold: 0,
      evaluateEvery: '5m',
    })
    expect(bad.success).toBe(false)
  })

  it('counts failures (0 is an answer) and computes success rate in percent', () => {
    const execs = flattenExecutions([
      run('a', 0, [{ id: 'test', status: 'success' }, { id: 'lint', status: 'success' }]),
      run('b', 20, [{ id: 'test', status: 'error' }, { id: 'lint', status: 'success' }]),
    ])
    expect(ciCheckValue(q({ check: 'failures' }), execs, [])).toBe(1)
    expect(ciCheckValue(q({ check: 'failures', projectId: '00000000-0000-4000-8000-000000000001', jobId: 'lint' }), execs, [])).toBe(0)
    expect(ciCheckValue(q({ check: 'success-rate' }), execs, [])).toBe(75)
  })

  it('throws — no answer, never 0% — for a rate over a window with no runs', () => {
    expect(() => ciCheckValue(q({ check: 'success-rate' }), [], [])).toThrow(/no finished executions/)
    expect(() => ciCheckValue(q({ check: 'p95-queue' }), [], [])).toThrow()
    expect(() => ciCheckValue(q({ check: 'duration-regression' }), flattenExecutions([run('a', 0, [{ id: 't', status: 'success' }])]), [])).toThrow(
      /previous/,
    )
  })

  it('reads queue p95 in seconds, once per run', () => {
    const execs = flattenExecutions([run('a', 0, [{ id: 'x', status: 'success' }, { id: 'y', status: 'success' }], 2)])
    expect(ciCheckValue(q({ check: 'p95-queue' }), execs, [])).toBe(120)
  })

  it('measures duration regression against the previous window, in percent', () => {
    const prev = flattenExecutions([run('a', 0, [{ id: 't', status: 'success', minutes: 10 }])])
    const cur = flattenExecutions([run('b', 100, [{ id: 't', status: 'success', minutes: 15 }])])
    expect(ciCheckValue(q({ check: 'duration-regression' }), cur, prev)).toBe(50)
  })

  it('counts unhealthy jobs by the same verdict the jobs table shows', () => {
    const execs = flattenExecutions([
      run('a', 0, [{ id: 'test', status: 'error' }, { id: 'lint', status: 'success' }]),
      run('b', 20, [{ id: 'test', status: 'error' }, { id: 'lint', status: 'success' }]),
      run('c', 40, [{ id: 'test', status: 'error' }, { id: 'lint', status: 'success' }]),
    ])
    expect(jobHealth(execs, [], 0).find((r) => r.jobId === 'test')?.health).toBe('broken')
    expect(ciCheckValue(q({ check: 'unhealthy-jobs' }), execs, [])).toBe(1)
    expect(ciCheckValue(q({ check: 'unhealthy-jobs', health: ['flaky'] }), execs, [])).toBe(0)
  })
})

describe('PR summary comment', () => {
  it('carries the marker, the verdict, every line and a link back', () => {
    const body = prCommentBody({
      runNumber: 42,
      status: 'error',
      shortSha: 'abc1234',
      lines: [
        { tone: 'error', text: 'Build failed after 3m 2s — test failed.' },
        { tone: 'warn', text: 'Waited 45s for a runner before starting.' },
      ],
      buildUrl: 'https://ibrahim.example/apps/a1/pipeline?run=r1',
    })
    expect(body.startsWith(PR_COMMENT_MARKER)).toBe(true)
    expect(body).toContain('build #42 ❌ failed')
    expect(body).toContain('- ❌ Build failed after 3m 2s — test failed.')
    expect(body).toContain('- ⚠️ Waited 45s')
    expect(body).toContain('[Open build #42 in Ibrahim](https://ibrahim.example/apps/a1/pipeline?run=r1)')
    expect(body).toContain('`abc1234`')
  })

  it('calls a 401/403/404 on a write what it is — a token that cannot write', () => {
    const refusal = (status: number) => new AppError('git_provider_error', `github API responded ${status}`, 424, { status })
    expect(classifyPostError(refusal(403)).kind).toBe('permission')
    expect(classifyPostError(refusal(404)).kind).toBe('permission')
    expect(classifyPostError(refusal(422)).kind).toBe('provider')
    expect(classifyPostError(new Error('socket hang up')).kind).toBe('provider')
  })
})

describe('PR number from the webhook', () => {
  const req = (headers: Record<string, string>) => ({ headers }) as unknown as FastifyRequest

  it('github keeps pull_request.number', () => {
    const ev = parseGitEvent('github', req({ 'x-github-event': 'pull_request' }), {
      action: 'synchronize',
      pull_request: { number: 17, html_url: 'https://github.com/o/r/pull/17', title: 'Fix', head: { sha: 'f'.repeat(40), ref: 'fix' }, user: {} },
    })
    expect(ev?.commit.pr).toEqual({ number: 17, url: 'https://github.com/o/r/pull/17' })
  })

  it('gitlab keeps the per-project iid, not the global id', () => {
    const ev = parseGitEvent('gitlab', req({ 'x-gitlab-event': 'Merge Request Hook' }), {
      object_attributes: { action: 'update', id: 9001, iid: 4, url: 'https://gitlab.com/o/r/-/merge_requests/4', source_branch: 'fix', last_commit: { id: 'a'.repeat(40) } },
      user: {},
    })
    expect(ev?.commit.pr).toEqual({ number: 4, url: 'https://gitlab.com/o/r/-/merge_requests/4' })
  })

  it('bitbucket keeps pullrequest.id', () => {
    const ev = parseGitEvent('bitbucket', req({ 'x-event-key': 'pullrequest:updated' }), {
      pullrequest: { id: 8, title: 'Fix', source: { commit: { hash: 'b'.repeat(40) }, branch: { name: 'fix' } }, author: {}, links: { html: { href: 'https://bitbucket.org/o/r/pull-requests/8' } } },
    })
    expect(ev?.commit.pr?.number).toBe(8)
  })

  it('a push carries no PR, and a PR without a number is not given one', () => {
    const push = parseGitEvent('github', req({ 'x-github-event': 'push' }), { ref: 'refs/heads/main', head_commit: { id: 'c'.repeat(40), message: 'x', author: {} } })
    expect(push?.commit.pr).toBeUndefined()
    const noNumber = parseGitEvent('github', req({ 'x-github-event': 'pull_request' }), {
      action: 'opened',
      pull_request: { head: { sha: 'd'.repeat(40), ref: 'x' }, user: {} },
    })
    expect(noNumber?.commit.pr).toBeUndefined()
  })
})

describe('CI issue as a case', () => {
  it('writes the verdict and its evidence into the case, and a broken job is P2', () => {
    const execs = flattenExecutions([
      run('a', 0, [{ id: 'test', status: 'error' }]),
      run('b', 20, [{ id: 'test', status: 'error' }]),
      run('c', 40, [{ id: 'test', status: 'error' }]),
    ])
    const health = jobHealth(execs, [], 0)[0]!
    const text = jobCaseText({ projectName: 'shop', jobId: 'test', health, windowDays: 14, note: '' })
    expect(text.title).toBe('CI: test is broken (shop)')
    expect(text.priority).toBe('P2')
    expect(text.description).toContain('Failed its last 3 executions')
    expect(text.description.startsWith('Opened from CI health')).toBe(true)
  })

  it('says so when the job did not run in the window, rather than inventing a verdict', () => {
    const text = jobCaseText({ projectName: 'shop', jobId: 'deploy', health: null, windowDays: 7, note: 'Seen on Friday' })
    expect(text.description).toContain('No finished execution of this job in the last 7 days.')
    expect(text.description.startsWith('Seen on Friday')).toBe(true)
    expect(text.priority).toBe('P3')
  })
})
