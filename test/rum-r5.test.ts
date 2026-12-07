import { describe, expect, it } from 'vitest'
import { conditionSchema } from '../src/modules/alerts/schemas.js'
import { canaryAnalysisSchema } from '../src/modules/deployments/schemas.js'
import { rumCheckValue } from '../src/modules/rum/alerts.js'
import { beaconBatch, beaconSessionId } from '../src/modules/rum/beacon-bridge.js'
import { judgeRumCanary } from '../src/modules/rum/canary.js'
import { normalizeBatch } from '../src/modules/rum/normalize.js'
import { NoAnswerError } from '../src/modules/telemetry/alerts.js'
import { ASSISTANT_TOOLS } from '../src/modules/assistant/tools.js'
import { SCOPE_RECIPES } from '../src/modules/assistant/scope.js'
import { toolModule } from '../src/modules/assistant/tool-modules.js'
import type { RumHealth } from '../src/telemetry-store/index.js'

/** docs/ANALYTICS.md R5 — the integrations: alert kind, canary signal, assistant tools, beacon bridge. */

const APP = '6a0f0b6e-1c1d-4e2f-9a3b-4c5d6e7f8091'

const health = (over: Partial<RumHealth> = {}): RumHealth => ({
  sessions: 100,
  sessionsWithError: 2,
  pageViews: 300,
  errors: 3,
  vitals: {},
  ...over,
})

const rule = (query: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  conditionSchema.safeParse({ query: { kind: 'rum', appId: APP, ...query }, operator: '>', threshold: 5, evaluateEvery: '1m', ...extra })

describe('rum alert condition', () => {
  it('needs no data source but does need the application', () => {
    expect(rule({ check: 'error-rate' }).success).toBe(true)
    expect(conditionSchema.safeParse({ query: { kind: 'rum', check: 'errors' }, operator: '>', threshold: 0, evaluateEvery: '1m' }).success).toBe(false)
  })

  it('refuses a window past a day, and allows a warning (it has a scale)', () => {
    expect(rule({ check: 'errors', window: '48h' }).success).toBe(false)
    expect(rule({ check: 'error-rate' }, { warning: { threshold: 2 } }).success).toBe(true)
  })

  it('error-rate is a percentage of sessions and refuses a thin window rather than reading it as 0%', () => {
    const q = { check: 'error-rate' as const, vital: 'LCP' as const, minSessions: 20 }
    expect(rumCheckValue(q, health({ sessions: 200, sessionsWithError: 10 }), null)).toBe(5)
    expect(() => rumCheckValue(q, health({ sessions: 3, sessionsWithError: 3 }), null)).toThrow(NoAnswerError)
    expect(() => rumCheckValue(q, health({ sessions: 0, sessionsWithError: 0 }), null)).toThrow(/no real-user sessions/)
  })

  it('errors counts events and 0 is an answer', () => {
    const q = { check: 'errors' as const, vital: 'LCP' as const, minSessions: 20 }
    expect(rumCheckValue(q, health({ errors: 0, sessions: 0 }), null)).toBe(0)
  })

  it('vital-p75 reads the named vital and refuses a window without samples', () => {
    const q = { check: 'vital-p75' as const, vital: 'INP' as const, minSessions: 20 }
    expect(rumCheckValue(q, health({ vitals: { INP: { p75: 240, samples: 40 } } }), null)).toBe(240)
    expect(() => rumCheckValue(q, health({ vitals: { INP: { p75: null, samples: 0 } } }), null)).toThrow(NoAnswerError)
  })

  it('sessions-drop is positive when traffic fell, and needs a previous window to have fallen from', () => {
    const q = { check: 'sessions-drop' as const, vital: 'LCP' as const, minSessions: 20 }
    expect(rumCheckValue(q, health({ sessions: 40 }), health({ sessions: 100 }))).toBe(60)
    expect(rumCheckValue(q, health({ sessions: 150 }), health({ sessions: 100 }))).toBe(-50)
    expect(() => rumCheckValue(q, health({ sessions: 10 }), health({ sessions: 0 }))).toThrow(NoAnswerError)
  })
})

describe('rum canary signal', () => {
  const cfg = canaryAnalysisSchema.parse({ rum: {} }).rum!

  it('defaults: 5% error ceiling, 20 sessions, no comparisons', () => {
    expect(cfg).toMatchObject({ maxErrorRatePct: 5, minSessions: 20, maxErrorRateIncreasePct: null, maxInpP75Ms: null })
  })

  it('is inconclusive below the session floor — never a pass, never a hold', () => {
    const v = judgeRumCanary(health({ sessions: 4, sessionsWithError: 4 }), null, cfg)
    expect(v.outcome).toBe('inconclusive')
    expect(v.reason).toMatch(/only 4/)
  })

  it('fails on the absolute error ceiling', () => {
    const v = judgeRumCanary(health({ sessions: 100, sessionsWithError: 12 }), null, cfg, ['1.2.0'])
    expect(v.outcome).toBe('fail')
    expect(v.checks[0]).toMatchObject({ name: 'real-user error rate', value: 12, limit: 5, ok: false })
  })

  it('compares against the other versions live in the same window', () => {
    const c = { ...cfg, maxErrorRatePct: 50, maxErrorRateIncreasePct: 2, maxInpIncreasePct: 25 }
    const canary = health({ sessions: 100, sessionsWithError: 8, vitals: { INP: { p75: 200, samples: 50 } } })
    expect(judgeRumCanary(canary, health({ sessions: 500, sessionsWithError: 10 }), c).outcome).toBe('fail') // 8% vs 2%
    const slower = health({ sessions: 100, sessionsWithError: 2, vitals: { INP: { p75: 400, samples: 50 } } })
    const stable = health({ sessions: 500, sessionsWithError: 10, vitals: { INP: { p75: 200, samples: 500 } } })
    const v = judgeRumCanary(slower, stable, c)
    expect(v.outcome).toBe('fail')
    expect(v.reason).toMatch(/INP p75 400ms is 100% over/)
  })

  it('skips comparisons when the stable side is too thin, and passes on the ceilings alone', () => {
    const c = { ...cfg, maxErrorRateIncreasePct: 1 }
    const v = judgeRumCanary(health({ sessions: 100, sessionsWithError: 3 }), health({ sessions: 5, sessionsWithError: 0 }), c)
    expect(v.outcome).toBe('pass')
    expect(v.checks.map((x) => x.name)).toEqual(['real-user error rate'])
  })

  it('stays optional: an analysis without it parses as before', () => {
    expect(canaryAnalysisSchema.parse({}).rum).toBeUndefined()
  })
})

describe('legacy beacon bridge', () => {
  it('derives the session from app + TRUNCATED ip + ua + day, so neighbours on a /24 share it and days do not', () => {
    const day = Date.parse('2026-12-07T10:00:00Z')
    const a = beaconSessionId(APP, '203.0.113.7', 'UA', day)
    expect(a).toMatch(/^beacon-[0-9a-f]{32}$/)
    expect(beaconSessionId(APP, '203.0.113.99', 'UA', day)).toBe(a)
    expect(beaconSessionId(APP, '203.0.113.7', 'UA', day + 86_400_000)).not.toBe(a)
    expect(beaconSessionId('other-app', '203.0.113.7', 'UA', day)).not.toBe(a)
  })

  it('becomes one scrubbed page_view through the RUM normalizer', () => {
    const now = Date.parse('2026-12-07T10:00:00Z')
    const batch = beaconBatch({ path: '/users/12345/reset?token=abc&utm_source=x', referrer: 'https://google.com/search?q=me' }, beaconSessionId(APP, '1.2.3.4', 'UA', now), now)
    const { docs, invalid } = normalizeBatch(batch, {
      workspaceId: 'w',
      appId: APP,
      originHost: 'shop.example',
      ua: { device: 'desktop', browser: 'chrome', browserVersion: null, os: 'mac' },
      country: null,
      queryAllowList: ['utm_*'],
      receivedAt: now,
    })
    expect(invalid).toBe(0)
    expect(docs).toHaveLength(1)
    expect(docs[0]!.event.type).toBe('page_view')
    expect(docs[0]!.page?.path).toBe('/users/:id/reset')
    expect(docs[0]!.page?.query ?? '').not.toContain('token')
    expect(docs[0]!.page?.referrer).toBe('google.com')
  })
})

describe('rum assistant tools', () => {
  it('registers three reads under the apps module and offers them in the application scope', () => {
    for (const name of ['searchRumSessions', 'getRumSession', 'getRumVitals']) {
      const tool = ASSISTANT_TOOLS.find((t) => t.name === name)
      expect(tool?.risk).toBe('read')
      expect(toolModule(name)).toBe('apps')
      expect(SCOPE_RECIPES.application.tools).toContain(name)
    }
  })

  it('has no replay tool', () => {
    expect(ASSISTANT_TOOLS.some((t) => /replay/i.test(t.name))).toBe(false)
  })
})
