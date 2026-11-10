import { describe, expect, it } from 'vitest'
import { compareValue } from '../src/modules/alerts/service.js'
import { shadowAlertState, stateOf, type AlertShadowDeps } from '../src/modules/alerts/store-shadow.js'
import type { AlertCondition } from '../src/modules/alerts/schemas.js'
import { NoAnswerError } from '../src/modules/telemetry/alerts.js'
import type { TelemetryReader } from '../src/telemetry-store/types.js'

/**
 * docs/CLICKHOUSE.md C7 — "log alert rules evaluated on both during shadow; zero state
 * disagreements". The replay is pure orchestration over two readers, so both are fakes here; the
 * aggregate itself is covered by the reader suites.
 */

const RULE = { id: 'rule-1', workspaceId: 'ws1' }

const logsCond = (o: Partial<AlertCondition> = {}): AlertCondition =>
  ({
    query: { kind: 'logs', q: 'severity:error', window: '5m', agg: 'count' },
    operator: '>',
    threshold: 20,
    warning: { threshold: 10 },
    ...o,
  }) as unknown as AlertCondition

const tracesRate: AlertCondition = {
  query: { kind: 'traces', window: '5m', check: 'error-rate', spanKind: 'server' },
  operator: '>',
  threshold: 5,
} as unknown as AlertCondition

/** a reader whose every aggregate answers `count` matching docs (and `v` for a measure) */
const readerAnswering = (count: number, v: number | null = null): TelemetryReader =>
  ({ aggregate: async () => ({ rows: count || v !== null ? [{ key: {}, count, values: { v } }] : [], timedOut: false, partial: false }) }) as unknown as TelemetryReader

const failing = (err: Error): TelemetryReader => ({ aggregate: async () => Promise.reject(err) }) as unknown as TelemetryReader

function run(condition: AlertCondition, primary: Parameters<typeof shadowAlertState>[2], ch: TelemetryReader | null) {
  const points: Array<Record<string, unknown>> = []
  return new Promise<{ outcome?: string; es?: string; ch?: string | null; points: typeof points }>((resolve) => {
    const deps: AlertShadowDeps = {
      target: () => ch,
      emit: (doc) => points.push(doc),
      defer: (fn) => fn(),
      onCompared: (r) => resolve({ ...r, points }),
    }
    shadowAlertState(RULE, condition, primary, compareValue, deps)
    // nothing compared (not a shadowed telemetry rule): resolve on the next turn
    setTimeout(() => resolve({ points }), 20)
  })
}

describe('stateOf', () => {
  it('applies the rule: firing past the threshold, warning in the band, ok below, no_answer for NoAnswerError', () => {
    expect(stateOf({ value: 25 }, logsCond(), compareValue)).toBe('firing')
    expect(stateOf({ value: 15 }, logsCond(), compareValue)).toBe('warning')
    expect(stateOf({ value: 5 }, logsCond(), compareValue)).toBe('ok')
    expect(stateOf({ error: new NoAnswerError('no spans') }, logsCond(), compareValue)).toBe('no_answer')
    expect(stateOf({ error: new Error('es down') }, logsCond(), compareValue)).toBe('error')
  })
})

describe('shadowAlertState', () => {
  it('agrees when both stores land on the same side of the threshold, even with different counts', async () => {
    const r = await run(logsCond(), { value: 25 }, readerAnswering(24))
    expect(r).toMatchObject({ outcome: 'agree', es: 'firing', ch: 'firing' })
    expect(r.points[0]).toMatchObject({
      workspaceId: 'ws1',
      metric: 'telemetry.store.alert_shadow',
      labels: { signal: 'logs', outcome: 'agree', ruleId: 'rule-1', es: 'firing', ch: 'firing' },
    })
  })

  it('disagrees when a count inside the primitive tolerance crosses the threshold', async () => {
    // 21 vs 20 is within §7.2's ±2 — the primitive shadow would call it a match; the rule would not
    expect(await run(logsCond(), { value: 21 }, readerAnswering(20))).toMatchObject({ outcome: 'disagree', es: 'firing', ch: 'warning' })
  })

  it('compares "no answer" as a state on traces rules', async () => {
    expect(await run(tracesRate, { error: new NoAnswerError('no spans matched') }, readerAnswering(0))).toMatchObject({ outcome: 'agree', es: 'no_answer', ch: 'no_answer' })
    expect(await run(tracesRate, { error: new NoAnswerError('no spans matched') }, readerAnswering(100, 2))).toMatchObject({ outcome: 'disagree', ch: 'ok' })
    // 7 errors of 100 spans = 7 % > 5 %
    expect(await run(tracesRate, { value: 7 }, readerAnswering(100, 7))).toMatchObject({ outcome: 'agree', es: 'firing' })
  })

  it('a ClickHouse failure is ch_error, a query only ClickHouse refused is skipped', async () => {
    expect(await run(logsCond(), { value: 5 }, failing(new Error('socket hang up')))).toMatchObject({ outcome: 'ch_error', ch: null })
    const refused = Object.assign(new Error('regex is not supported'), { statusCode: 400, code: 'invalid_query' })
    expect(await run(logsCond(), { value: 5 }, failing(refused))).toMatchObject({ outcome: 'skipped' })
  })

  it('does nothing outside shadow, for other kinds, and when ES itself failed', async () => {
    expect((await run(logsCond(), { value: 25 }, null)).points).toEqual([])
    const metric = { query: { kind: 'metric' }, operator: '>', threshold: 1 } as unknown as AlertCondition
    expect((await run(metric, { value: 25 }, readerAnswering(1))).points).toEqual([])
    expect((await run(logsCond(), { error: new Error('es down') }, readerAnswering(1))).points).toEqual([])
  })

  it('never throws into the evaluator, and defers the replay by default', () => {
    let called = false
    const ch = { aggregate: async () => ((called = true), { rows: [], timedOut: false, partial: false }) } as unknown as TelemetryReader
    expect(() => shadowAlertState(RULE, logsCond(), { value: 1 }, compareValue, { target: () => ch, emit: () => {} })).not.toThrow()
    expect(called).toBe(false)
  })
})
