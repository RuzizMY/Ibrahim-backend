import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { alertRules } from '../src/db/schema/alerts.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { closeAlertEvaluator, evaluateAlertRule } from '../src/modules/alerts/evaluator.js'
import { conditionSchema, type RuleEvalState } from '../src/modules/alerts/schemas.js'
import { closeQueues } from '../src/queue/index.js'
import {
  burnRate,
  burnRateThreshold,
  projectExhaustion,
  summarizeBudget,
} from '../src/modules/slos/service.js'

/**
 * P4 — SLO objects, error budgets and burn-rate alerts. The math is pure and always
 * runs; the routes need Postgres + Redis; the measured status and the alert evaluation
 * need Elasticsearch and are skipped when it is not reachable.
 */

describe('error budget math', () => {
  it('burn rate is the bad share over the allowed share', () => {
    // 99.9% allows 0.1% bad; 1.44% bad is 14.4× on budget
    expect(burnRate({ bad: 144, total: 10_000 }, 99.9)).toBeCloseTo(14.4, 6)
    expect(burnRate({ bad: 0, total: 10 }, 99)).toBe(0)
    // no traffic is no answer, not zero
    expect(burnRate({ bad: 0, total: 0 }, 99.9)).toBeNull()
    // a bad count above the total (a reset counter) never reads past 100% bad
    expect(burnRate({ bad: 50, total: 10 }, 90)).toBeCloseTo(10, 6)
  })

  it('derives the SRE workbook thresholds from the window', () => {
    expect(burnRateThreshold(2, 30, 3_600_000)).toBe(14.4)
    expect(burnRateThreshold(5, 30, 6 * 3_600_000)).toBe(6)
    expect(burnRateThreshold(10, 30, 72 * 3_600_000)).toBe(1)
    // a 7-day SLO pages on the same share of its budget, so at a lower rate
    expect(burnRateThreshold(2, 7, 3_600_000)).toBe(3.36)
  })

  it('summarizes the budget, including an exhausted one', () => {
    const half = summarizeBudget({ bad: 5, total: 10_000 }, 99.9)
    expect(half).toMatchObject({ sliPct: 99.95, consumedPct: 50, remainingPct: 50, status: 'healthy', allowedBadPct: 0.1 })
    expect(summarizeBudget({ bad: 8, total: 10_000 }, 99.9).status).toBe('at-risk')
    const broken = summarizeBudget({ bad: 20, total: 10_000 }, 99.9)
    expect(broken).toMatchObject({ consumedPct: 200, remainingPct: -100, status: 'exhausted' })
    expect(summarizeBudget({ bad: 0, total: 0 }, 99.9)).toMatchObject({ sliPct: null, remainingPct: null, status: 'no-data' })
  })

  it('projects exhaustion only while burning', () => {
    const now = Date.parse('2026-01-01T00:00:00Z')
    // half a 30d budget left at 1× lasts 15 days
    expect(projectExhaustion(50, 1, 30, now)).toBe('2026-01-16T00:00:00.000Z')
    expect(projectExhaustion(50, 0, 30, now)).toBeNull()
    expect(projectExhaustion(0, 5, 30, now)).toBeNull()
    expect(projectExhaustion(null, 5, 30, now)).toBeNull()
  })
})

describe('slo alert condition schema', () => {
  const base = { operator: '>', threshold: 14.4, evaluateEvery: '1m' }
  const query = { kind: 'slo', sloId: '00000000-0000-4000-8000-000000000000', check: 'burn-rate' }

  it('accepts a multi-window burn-rate rule without a data source', () => {
    const parsed = conditionSchema.safeParse({ ...base, query: { ...query, longWindow: '1h', shortWindow: '5m' } })
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true)
  })

  it('refuses a confirming window that is not shorter, a "<" burn rule and a window past retention', () => {
    expect(conditionSchema.safeParse({ ...base, query: { ...query, longWindow: '1h', shortWindow: '1h' } }).success).toBe(false)
    expect(conditionSchema.safeParse({ ...base, operator: '<', query: { ...query, longWindow: '1h' } }).success).toBe(false)
    expect(conditionSchema.safeParse({ ...base, query: { ...query, longWindow: '721h' } }).success).toBe(false)
  })

  it('allows budget-remaining with "<" and a warning band', () => {
    const parsed = conditionSchema.safeParse({
      operator: '<',
      threshold: 10,
      warning: { threshold: 25 },
      evaluateEvery: '5m',
      query: { ...query, check: 'budget-remaining' },
    })
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true)
  })
})

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let serviceId = ''

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

describe('slo routes', () => {
  beforeAll(async () => {
    app = await buildApp()
    await app.ready()
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `t${run}-sloowner@example.com`, password: 'correct-horse-battery', name: 'sloowner' },
    })
    expect(res.statusCode, res.body).toBe(201)
    const cookie = res.headers['set-cookie'] as string
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
    owner = { cookie, userId: me.json().user.id, workspaceId: me.json().workspaces[0].id }

    const svc = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/services',
        payload: {
          name: `slo-svc-${run}`,
          env: 'production',
          scrape: {
            type: 'prometheus',
            url: 'http://127.0.0.1:9/metrics',
            intervalSeconds: 60,
            mapping: {
              requests: { expr: 'http_requests_total', unit: 'count', agg: 'sum' },
              errors: { expr: 'http_errors_total', unit: 'count', agg: 'sum' },
              latency: { expr: 'http_latency_p95', unit: 'ms', agg: 'p95' },
            },
          },
          slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
          enabled: false,
        },
      }),
    )
    expect(svc.statusCode, svc.body).toBe(201)
    serviceId = svc.json().id
  }, 30_000)

  afterAll(async () => {
    await app?.close()
    closeAlertEvaluator()
    await closeQueues()
    await closeDb()
  })

  const createSlo = (payload: Record<string, unknown>) =>
    app.inject(asOwner({ method: 'POST', url: '/api/v1/slos', payload: { serviceId, ...payload } }))

  it('creates, reads, lists and patches an SLO', async () => {
    const res = await createSlo({ name: `checkout-avail-${run}`, sli: { type: 'ratio' }, objectivePct: 99.9 })
    expect(res.statusCode, res.body).toBe(201)
    const slo = res.json()
    expect(slo).toMatchObject({ windowDays: 30, sli: { type: 'ratio', bad: 'errors', total: 'requests' } })

    const list = await app.inject(asOwner({ method: 'GET', url: `/api/v1/slos?serviceId=${serviceId}` }))
    expect(list.json().items.map((s: { id: string }) => s.id)).toContain(slo.id)

    const dup = await createSlo({ name: `checkout-avail-${run}`, sli: { type: 'ratio' }, objectivePct: 99 })
    expect(dup.statusCode).toBe(409)

    const patched = await app.inject(asOwner({ method: 'PATCH', url: `/api/v1/slos/${slo.id}`, payload: { objectivePct: 99.5 } }))
    expect(patched.statusCode, patched.body).toBe(200)
    expect(patched.json().objectivePct).toBe(99.5)
  })

  it('refuses an SLI over a metric the service does not map, and a bad window', async () => {
    const res = await createSlo({ name: `bad-${run}`, sli: { type: 'ratio', bad: 'nope' }, objectivePct: 99 })
    expect(res.statusCode).toBe(400)
    expect(res.json().error?.code ?? res.json().code).toBe('unknown_metric')
    const window = await createSlo({ name: `win-${run}`, sli: { type: 'ratio' }, objectivePct: 99, windowDays: 90 })
    expect(window.statusCode).toBe(400)
  })

  it('creates the recommended burn-rate rules once, rescales them, and blocks the delete', async () => {
    const res = await createSlo({ name: `latency-${run}`, sli: { type: 'latency', thresholdMs: 300 }, objectivePct: 99 })
    expect(res.statusCode, res.body).toBe(201)
    const slo = res.json()

    const first = await app.inject(asOwner({ method: 'POST', url: `/api/v1/slos/${slo.id}/alerts`, payload: {} }))
    expect(first.statusCode, first.body).toBe(201)
    expect(first.json().created.map((r: { tier: string }) => r.tier).sort()).toEqual(['fast', 'slow', 'ticket'])

    const again = await app.inject(asOwner({ method: 'POST', url: `/api/v1/slos/${slo.id}/alerts`, payload: {} }))
    expect(again.statusCode).toBe(200)
    expect(again.json()).toMatchObject({ created: [] })
    expect(again.json().skipped).toHaveLength(3)

    const fastId = first.json().created.find((r: { tier: string }) => r.tier === 'fast').id
    const [fast] = await db.select().from(alertRules).where(eq(alertRules.id, fastId))
    expect(fast!.condition).toMatchObject({
      operator: '>',
      threshold: 14.4,
      query: { kind: 'slo', sloId: slo.id, check: 'burn-rate', longWindow: '1h', shortWindow: '5m' },
    })
    expect(fast!.labels).toMatchObject({ sloId: slo.id, sloTier: 'fast', serviceId })

    const rescaled = await app.inject(asOwner({ method: 'PATCH', url: `/api/v1/slos/${slo.id}`, payload: { windowDays: 7 } }))
    expect(rescaled.statusCode, rescaled.body).toBe(200)
    const [after] = await db.select().from(alertRules).where(eq(alertRules.id, fastId))
    expect((after!.condition as { threshold: number }).threshold).toBe(3.36)

    const del = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/slos/${slo.id}` }))
    expect(del.statusCode).toBe(409)
    for (const rule of first.json().created) {
      const r = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/alert-rules/${rule.id}` }))
      expect(r.statusCode, r.body).toBe(204)
    }
    const ok = await app.inject(asOwner({ method: 'DELETE', url: `/api/v1/slos/${slo.id}` }))
    expect(ok.statusCode).toBe(204)
  })

  it('refuses an alert rule over an SLO in no workspace of the caller', async () => {
    const res = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/alert-rules',
        payload: {
          name: `ghost-slo-${run}`,
          severity: 'critical',
          condition: {
            query: { kind: 'slo', sloId: '00000000-0000-4000-8000-000000000000', check: 'burn-rate', longWindow: '1h' },
            operator: '>',
            threshold: 14.4,
            evaluateEvery: '1m',
          },
        },
      }),
    )
    expect(res.statusCode).toBe(404)
  })

  describe('measured against ibrahim-metrics', () => {
    let esUp = false

    beforeAll(async () => {
      esUp = await fetch(`${config.ES_URL}/_cluster/health`)
        .then((r) => r.ok)
        .catch(() => false)
      if (!esUp) return
      await bootstrapEventStore()
      await fetch(`${config.ES_URL}/ibrahim-metrics/_rollover`, { method: 'POST' }).catch(() => {})
    })

    async function writePoints(svc: string, points: Array<{ metric: string; value: number; agoMs: number }>): Promise<void> {
      const now = Date.now()
      const operations = points.flatMap((p) => [
        { create: {} },
        { '@timestamp': new Date(now - p.agoMs).toISOString(), workspaceId: owner.workspaceId, serviceId: svc, metric: p.metric, value: p.value },
      ])
      const res = await esClient.bulk({ index: 'ibrahim-metrics', refresh: 'wait_for', operations })
      expect(res.errors).toBe(false)
    }

    it('reports the budget and fires a burn-rate rule while both windows burn', async () => {
      if (!esUp) return
      // a fresh service so other suites' points cannot leak into the counts
      const svc = await app.inject(
        asOwner({
          method: 'POST',
          url: '/api/v1/services',
          payload: {
            name: `slo-measured-${run}`,
            env: 'production',
            scrape: {
              type: 'prometheus',
              url: 'http://127.0.0.1:9/metrics',
              intervalSeconds: 60,
              mapping: { requests: 'http_requests_total', errors: 'http_errors_total' },
            },
            slo: { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 },
            enabled: false,
          },
        }),
      )
      const measuredService = svc.json().id as string
      // 2% bad in the last minutes against a 99.9% objective: 20× burn
      await writePoints(measuredService, [
        { metric: 'requests', value: 1000, agoMs: 60_000 },
        { metric: 'errors', value: 20, agoMs: 60_000 },
      ])
      const created = await app.inject(
        asOwner({
          method: 'POST',
          url: '/api/v1/slos',
          payload: { serviceId: measuredService, name: `measured-${run}`, sli: { type: 'ratio' }, objectivePct: 99.9 },
        }),
      )
      const slo = created.json()

      const status = await app.inject(asOwner({ method: 'GET', url: `/api/v1/slos/${slo.id}/status` }))
      expect(status.statusCode, status.body).toBe(200)
      expect(status.json().burnRates['5m']).toBeCloseTo(20, 4)
      expect(status.json().budget).toMatchObject({ consumedPct: 2000, status: 'exhausted' })

      const history = await app.inject(asOwner({ method: 'GET', url: `/api/v1/slos/${slo.id}/history?buckets=10` }))
      expect(history.statusCode, history.body).toBe(200)
      expect(history.json().buckets.at(-1).remainingPct).toBe(-1900)

      const alerts = await app.inject(asOwner({ method: 'POST', url: `/api/v1/slos/${slo.id}/alerts`, payload: { tiers: ['fast'] } }))
      const ruleId = alerts.json().created[0].id as string
      await evaluateAlertRule(ruleId)
      const [rule] = await db.select().from(alertRules).where(eq(alertRules.id, ruleId))
      const state = rule!.evalState as RuleEvalState
      expect(state.lastError ?? null).toBeNull()
      expect(state.lastValue).toBeCloseTo(20, 4)
      expect(state.status).toBe('firing')
    })
  })
})
