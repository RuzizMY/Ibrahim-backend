import { describe, expect, it } from 'vitest'
import {
  createArraySplitter,
  normalizeRegion,
  parseCatalog,
  projectEc2,
  projectRds,
  rdsVariantFor,
} from '../src/modules/cloud/catalog.js'
import { alternativesFor, filterInstances, networkRank } from '../src/modules/cloud/compare.js'
import { buildFindings, headlineFor, statusTone, type AccountOverview } from '../src/modules/cloud/overview.js'

/**
 * docs/CLOUD.md — the overview's plain-language findings and the Vantage
 * reference catalogue. No database, no network: the feed is a fixture in the
 * real feed's shape, and the findings are built from hand-written accounts.
 */

const ec2 = (type: string, vcpu: number, memory: number, onDemand: string, extra: Record<string, unknown> = {}) => ({
  instance_type: type,
  pretty_name: type.toUpperCase(),
  family: 'General purpose',
  vCPU: vcpu,
  memory,
  arch: ['x86_64'],
  GPU: 0,
  network_performance: 'Up to 10 Gigabit',
  generation: 'current',
  storage: null,
  pricing: {
    'ap-southeast-1': {
      linux: {
        ondemand: onDemand,
        reserved: { 'yrTerm1Standard.noUpfront': String(Number(onDemand) * 0.6), 'yrTerm3Standard.partialUpfront': String(Number(onDemand) * 0.4) },
        spot_avg: String(Number(onDemand) * 0.3),
      },
      mswin: { ondemand: String(Number(onDemand) * 2) },
    },
  },
  ...extra,
})

const FEED = JSON.stringify(
  [
    ec2('m5.xlarge', 4, 16, '0.24'),
    ec2('m5a.xlarge', 4, 16, '0.216'),
    ec2('m6g.xlarge', 4, 16, '0.188', { arch: ['arm64'] }),
    ec2('t3.xlarge', 4, 16, '0.2', { network_performance: 'Up to 5 Gigabit' }),
    ec2('m5.large', 2, 8, '0.12'),
    ec2('r5.large', 2, 16, '0.152'),
    ec2('m5.2xlarge', 8, 32, '0.48'),
    // a "{" and "}" and an escaped quote inside a string must not move the depth
    ec2('x9.weird', 4, 16, '0.5', { pretty_name: 'Odd {name} with \\"quotes\\" ]' }),
  ],
  null,
  1,
)

describe('catalog streaming', () => {
  it('splits a pretty-printed array into elements across arbitrary chunk boundaries', () => {
    for (const size of [1, 7, 64, 4096]) {
      const seen: string[] = []
      const splitter = createArraySplitter((raw) => seen.push((JSON.parse(raw) as { instance_type: string }).instance_type))
      for (let i = 0; i < FEED.length; i += size) splitter.push(FEED.slice(i, i + size))
      splitter.end()
      expect(seen).toHaveLength(8)
      expect(seen.at(-1)).toBe('x9.weird')
    }
  })

  it('refuses a truncated feed rather than serving part of it', () => {
    const splitter = createArraySplitter(() => {})
    splitter.push(FEED.slice(0, FEED.length - 40))
    expect(() => splitter.end()).toThrow(/mid-document/)
  })

  it('keeps only the specs and the prices a comparison shows', () => {
    const c = parseCatalog('ec2', FEED)
    expect(c.skus).toHaveLength(8)
    expect(c.regions).toEqual(['ap-southeast-1'])
    expect(c.variants).toEqual(['linux', 'windows'])
    const m5 = c.skus.find((s) => s.type === 'm5.xlarge')!
    expect(m5.prices['ap-southeast-1']!.linux).toMatchObject({ onDemand: 0.24, spot: expect.closeTo(0.072, 5) })
    expect(m5.prices['ap-southeast-1']!.windows!.commit1y).toBeNull()
    expect(c.skus.find((s) => s.type === 't3.xlarge')!.burstable).toBe(true)
  })

  it('drops an entry with no vCPU or memory instead of pricing nonsense', () => {
    expect(projectEc2({ instance_type: 'broken', vCPU: 0, memory: 4 })).toBeNull()
  })

  it('reads RDS engines by name and keeps Multi-AZ apart', () => {
    const sku = projectRds({
      instance_type: 'db.m5.large',
      vcpu: 2,
      memory: '8',
      currentGeneration: 'Yes',
      processorArchitecture: '64-bit',
      storage: 'EBS Only',
      pricing: {
        'us-east-1': {
          '14': { ondemand: 0.178 },
          PostgreSQL: { ondemand: 0.178, reserved: { 'yrTerm1Standard.noUpfront': 0.114 }, multi_az: { ondemand: 0.356 } },
        },
      },
    })!
    expect(Object.keys(sku.prices['us-east-1']!).sort()).toEqual(['PostgreSQL', 'PostgreSQL:multi_az'])
    expect(sku.storage).toBeNull()
  })
})

describe('identifiers', () => {
  it('turns an availability zone into its region', () => {
    expect(normalizeRegion('ap-southeast-1a')).toBe('ap-southeast-1')
    expect(normalizeRegion('us-gov-west-1b')).toBe('us-gov-west-1')
    expect(normalizeRegion('eu-west-2')).toBe('eu-west-2')
    expect(normalizeRegion(null)).toBeNull()
  })

  it('maps a DescribeDBInstances engine onto the feed', () => {
    expect(rdsVariantFor('postgres', true)).toBe('PostgreSQL:multi_az')
    expect(rdsVariantFor('aurora-postgresql', true)).toBe('Aurora PostgreSQL')
    expect(rdsVariantFor('sqlserver-se')).toBe('SQL Server')
    expect(rdsVariantFor('neptune')).toBeNull()
  })

  it('ranks network tiers so only a slower one is a trade-off', () => {
    expect(networkRank('Up to 12.5 Gigabit')).toBe(12.5)
    expect(networkRank('Low to Moderate')).toBeLessThan(networkRank('High')!)
    expect(networkRank('mystery')).toBeNull()
  })
})

describe('comparison', () => {
  const c = parseCatalog('ec2', FEED)

  it('filters and sorts by list price in one region', () => {
    const { items, total } = filterInstances(c, { region: 'ap-southeast-1', variant: 'linux', minVcpu: 4, maxVcpu: 4, limit: 2 })
    expect(total).toBe(5)
    expect(items.map((r) => r.type)).toEqual(['m6g.xlarge', 't3.xlarge'])
    expect(items[0]!.monthlyOnDemand).toBeCloseTo(137.24, 2)
  })

  it('excludes types with no price in the region rather than showing them free', () => {
    expect(filterInstances(c, { region: 'eu-west-1', variant: 'linux', limit: 10 }).total).toBe(0)
  })

  it('offers only equal-or-bigger types without observed usage, fewest trade-offs first', () => {
    const r = alternativesFor(c, 'm5.xlarge', 'ap-southeast-1', 'linux')!
    expect(r.alternatives.every((a) => a.relation === 'equivalent')).toBe(true)
    expect(r.alternatives.map((a) => a.row.type)).toEqual(['m5a.xlarge', 'm6g.xlarge', 't3.xlarge'])
    expect(r.alternatives[1]!.tradeoffs.join(' ')).toMatch(/arm64/)
    expect(r.alternatives[2]!.tradeoffs.join(' ')).toMatch(/Burstable.*|Slower network/)
    expect(r.notes.join(' ')).toMatch(/no observed CPU usage/)
    expect(r.purchaseOptions.map((o) => o.option)).toEqual([
      'On-demand',
      '1-year standard reserved, no upfront',
      '3-year standard reserved, partial upfront',
      'Spot (Vantage average)',
    ])
  })

  it('offers a smaller size only when observed usage says it fits, with head-room', () => {
    const quiet = alternativesFor(c, 'm5.xlarge', 'ap-southeast-1', 'linux', { cpuPeakPct: 20 })!
    expect(quiet.alternatives.some((a) => a.row.type === 'r5.large' && a.relation === 'smaller')).toBe(true)
    // memory not observed → the current 16 GiB is kept, so m5.large (8 GiB) never qualifies
    expect(quiet.alternatives.some((a) => a.row.type === 'm5.large')).toBe(false)
    const busy = alternativesFor(c, 'm5.xlarge', 'ap-southeast-1', 'linux', { cpuPeakPct: 70 })!
    expect(busy.alternatives.some((a) => a.relation === 'smaller')).toBe(false)
  })

  it('says why nothing can be priced instead of returning an empty list silently', () => {
    const r = alternativesFor(c, 'm5.xlarge', 'eu-west-1', 'linux')!
    expect(r.alternatives).toEqual([])
    expect(r.notes[0]).toMatch(/no linux list price in eu-west-1/)
    expect(alternativesFor(c, 'nope.large', 'ap-southeast-1', 'linux')).toBeNull()
  })
})

// --- overview ---------------------------------------------------------------

const account = (over: Partial<AccountOverview> = {}): AccountOverview => ({
  id: 'acc-1',
  name: 'AWS production',
  provider: 'aws',
  status: 'connected',
  statusMessage: null,
  lastCheckedAt: new Date().toISOString(),
  inventory: { state: 'ok', error: null, readAt: new Date().toISOString(), total: 3, unfilteredTotal: 3, byType: { compute: 3 }, healthy: 3, problems: [] },
  cost: { state: 'ok', error: null, currency: 'USD', total: 1200, period: { from: '2026-11-01', to: '2026-11-05' }, forecast: 4000, budgets: [] },
  signals: [],
  gaps: [],
  ...over,
})

describe('overview findings', () => {
  it('classifies provider status words', () => {
    expect(statusTone('running')).toBe('ok')
    expect(statusTone('InService')).toBe('ok')
    expect(statusTone('stopped')).toBe('warn')
    expect(statusTone('storage_full')).toBe('error')
    expect(statusTone('something-new')).toBe('unknown')
  })

  it('reads healthy when nothing needs attention', () => {
    const accounts = [account()]
    const findings = buildFindings(accounts)
    expect(findings).toEqual([])
    expect(headlineFor(accounts, findings)).toEqual({ state: 'healthy', text: 'All 3 resources across 1 account look normal.' })
  })

  it('turns a budget forecast, a failing resource and an idle balancer into plain sentences with evidence', () => {
    const accounts = [
      account({
        inventory: {
          state: 'ok',
          error: null,
          readAt: new Date().toISOString(),
          total: 4,
          unfilteredTotal: 4,
          byType: { database: 1, compute: 3 },
          healthy: 3,
          problems: [{ id: 'db-1', name: 'orders-db', type: 'database', region: 'ap-southeast-1a', status: 'storage-full', tone: 'error', service: 'rds' }],
        },
        cost: {
          state: 'ok',
          error: null,
          currency: 'USD',
          total: 900,
          period: { from: '2026-11-01', to: '2026-11-05' },
          forecast: 2600,
          budgets: [{ name: 'monthly', type: 'COST', timeUnit: 'MONTHLY', limit: 2000, actual: 900, forecast: 2600, currency: 'USD' }],
        },
        signals: [
          { kind: 'idle_load_balancer', resourceId: 'lb-1', name: 'old-alb', region: 'ap-southeast-1', service: 'elbv2', detail: 'load balancer with no target group', estimatedMonthlySaving: null, currency: null },
        ],
      }),
    ]
    const findings = buildFindings(accounts)
    expect(findings.map((f) => f.area)).toEqual(['reliability', 'optimisation', 'cost'])
    expect(findings[0]!.title).toBe('orders-db is reporting "storage-full".')
    expect(findings[0]!.evidence).toContain('db-1')
    expect(findings.find((f) => f.area === 'cost')!.title).toBe('Budget "monthly" is forecast to be exceeded by USD 600.')
    const opt = findings.find((f) => f.area === 'optimisation')!
    expect(opt.source).toBe('inventory rule')
    expect(opt.title).toBe('old-alb is a load balancer with nothing behind it.')
    expect(opt.fingerprint).toBe('signal:acc-1:idle_load_balancer:lb-1')
    expect(findings.find((f) => f.area === 'cost')!.fingerprint).toBe('budget:acc-1:monthly:2026-11')
    expect(headlineFor(accounts, findings).text).toBe('1 reliability issue, 1 cost change to review and 1 optimisation lead.')
  })

  it('reports an unreadable account as a connection problem, and its missing spend as missing — not zero', () => {
    const accounts = [
      account({
        status: 'error',
        statusMessage: 'invalid key',
        inventory: { state: 'error', error: 'AuthFailure', readAt: null, total: 0, unfilteredTotal: 0, byType: {}, healthy: 0, problems: [] },
        cost: { state: 'error', error: 'AccessDenied', currency: null, total: null, period: { from: 'a', to: 'b' }, forecast: null, budgets: [] },
      }),
    ]
    const findings = buildFindings(accounts)
    expect(findings[0]).toMatchObject({ area: 'connection', severity: 'error' })
    expect(findings.find((f) => f.area === 'cost')!.detail).toBe('This is missing data, not zero spend.')
    expect(headlineFor(accounts, findings).state).toBe('unknown')
  })

  it('flags a credential nobody has re-tested', () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString()
    const findings = buildFindings([account({ lastCheckedAt: old })])
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ area: 'freshness', severity: 'info' })
  })
})
