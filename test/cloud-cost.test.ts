import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import {
  deterministicSignals,
  enforceAnalysisInvariants,
  renderEvidence,
  type CostEvidence,
} from '../src/modules/cloud-accounts/cost-analyze.js'
import {
  assertDimension,
  awsCostBreakdown,
  costCapabilities,
  previousWindow,
  shapeGroups,
} from '../src/modules/cloud-accounts/cost-detail.js'
import { ProviderError, type CloudResource, type CostSeriesPoint } from '../src/modules/cloud-accounts/drivers.js'

/**
 * Cost detail + analysis. No database and no network: the AWS driver is pointed
 * at an in-process Cost Explorer mock (AWS_API_BASE) with static keys, and the
 * shaping, capability and validator logic is exercised directly.
 *
 * The validator tests are the point of the file — they are the safety for the
 * AI analysis, and every one of them asserts a REFUSAL rather than a rendering.
 */

// --- Cost Explorer mock ---------------------------------------------------

let ceServer: Server
let ceCalls: Array<{ target: string; body: any }> = []
const cePort = 59_991
let originalAwsBase: string

const money = (amount: number) => ({ Amount: String(amount), Unit: 'USD' })

function startCeMock(): Promise<void> {
  ceServer = createServer((req, res) => {
    const target = String(req.headers['x-amz-target'] ?? '')
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      ceCalls.push({ target, body })
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/x-amz-json-1.1' })
        res.end(JSON.stringify(payload))
      }
      if (target.endsWith('GetCostAndUsage')) {
        const groupKey = body.GroupBy?.[0]?.Key ?? 'SERVICE'
        const isTag = body.GroupBy?.[0]?.Type === 'TAG'
        // the comparison call asks MONTHLY for the earlier window
        const isPrevious = body.TimePeriod.Start < '2026-09-01'
        if (isTag) {
          return send(200, {
            ResultsByTime: [
              {
                TimePeriod: { Start: body.TimePeriod.Start, End: body.TimePeriod.End },
                Groups: [
                  { Keys: [`${groupKey}$prod`], Metrics: { UnblendedCost: money(80) } },
                  { Keys: [`${groupKey}$`], Metrics: { UnblendedCost: money(20) } },
                ],
              },
            ],
          })
        }
        if (isPrevious) {
          return send(200, {
            ResultsByTime: [
              {
                TimePeriod: { Start: body.TimePeriod.Start, End: body.TimePeriod.End },
                Groups: [
                  { Keys: ['Amazon Elastic Compute Cloud - Compute'], Metrics: { UnblendedCost: money(100) } },
                  { Keys: ['AWS Lambda'], Metrics: { UnblendedCost: money(10) } },
                ],
              },
            ],
          })
        }
        return send(200, {
          ResultsByTime: [
            {
              TimePeriod: { Start: '2026-09-01', End: '2026-09-02' },
              Groups: [
                { Keys: ['Amazon Elastic Compute Cloud - Compute'], Metrics: { UnblendedCost: money(60) } },
                { Keys: ['Amazon Simple Storage Service'], Metrics: { UnblendedCost: money(5) } },
                { Keys: ['AWS Key Management Service'], Metrics: { UnblendedCost: money(1) } },
              ],
            },
            {
              TimePeriod: { Start: '2026-09-02', End: '2026-09-03' },
              Groups: [
                { Keys: ['Amazon Elastic Compute Cloud - Compute'], Metrics: { UnblendedCost: money(90) } },
                { Keys: ['Amazon Simple Storage Service'], Metrics: { UnblendedCost: money(7) } },
              ],
            },
          ],
        })
      }
      if (target.endsWith('GetDimensionValues')) {
        return send(200, { DimensionValues: [{ Value: 'AWS Lambda' }, { Value: 'Amazon S3' }] })
      }
      return send(400, { __type: 'ValidationException', message: `unexpected target ${target}` })
    })
  })
  return new Promise((resolve) => ceServer.listen(cePort, '127.0.0.1', () => resolve()))
}

const awsCfg = { region: 'us-east-1' }
const awsSecrets = { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' }

beforeAll(async () => {
  originalAwsBase = config.AWS_API_BASE
  // @ts-expect-error runtime override, restored in afterAll
  config.AWS_API_BASE = `http://127.0.0.1:${cePort}`
  await startCeMock()
})

afterAll(async () => {
  // @ts-expect-error runtime override
  config.AWS_API_BASE = originalAwsBase
  await new Promise<void>((resolve) => ceServer.close(() => resolve()))
})

// --- shaping --------------------------------------------------------------

describe('cost shaping', () => {
  it('takes the immediately preceding window of equal length', () => {
    expect(previousWindow({ from: '2026-09-01', to: '2026-10-01' })).toEqual({ from: '2026-08-02', to: '2026-09-01' })
    expect(previousWindow({ from: '2026-09-07', to: '2026-09-08' })).toEqual({ from: '2026-09-06', to: '2026-09-07' })
  })

  const series: CostSeriesPoint[] = [
    { start: 'd1', end: 'd2', groups: [{ key: 'ec2', cost: 60 }, { key: 's3', cost: 5 }, { key: 'kms', cost: 1 }] },
    { start: 'd2', end: 'd3', groups: [{ key: 'ec2', cost: 40 }, { key: 's3', cost: 5 }] },
  ]

  it('ranks groups by cost and reports each share of the total', () => {
    const out = shapeGroups(series, null, 10)
    expect(out.total).toBe(111)
    expect(out.items.map((i) => i.key)).toEqual(['ec2', 's3', 'kms'])
    expect(out.items[0]!.share).toBeCloseTo(100 / 111)
    expect(out.truncated).toBeNull()
  })

  it('folds the tail into a named remainder rather than dropping it', () => {
    const out = shapeGroups(series, null, 1)
    expect(out.items).toHaveLength(1)
    expect(out.truncated).toEqual({ count: 2, cost: 11 })
    // the total is still the whole bill, not the visible part of it
    expect(out.total).toBe(111)
  })

  it('reports a new line item as null change, never as an infinite rise', () => {
    const prev = new Map([['ec2', 50]])
    const out = shapeGroups(series, prev, 10)
    const ec2 = out.items.find((i) => i.key === 'ec2')!
    const s3 = out.items.find((i) => i.key === 's3')!
    expect(ec2.changePct).toBeCloseTo(100)
    expect(s3.prevCost).toBe(0)
    expect(s3.changePct).toBeNull()
  })
})

// --- capabilities ---------------------------------------------------------

describe('cost capabilities', () => {
  it('refuses a provider with no cost dimension API, with the reason', () => {
    expect(costCapabilities('gcp').breakdown).toBe(false)
    expect(() => assertDimension('gcp', 'service')).toThrow(ProviderError)
    expect(() => assertDimension('cloudflare', 'service')).toThrow(/no per-account billing API/i)
  })

  it('refuses a dimension the provider cannot express, naming the ones it can', () => {
    expect(() => assertDimension('digitalocean', 'region')).toThrow(/supported: service, usage_type, resource/)
    expect(() => assertDimension('azure', 'instance_type')).toThrow(/cannot group cost by "instance_type"/)
  })

  it('does not claim extras a provider cannot answer', () => {
    expect(costCapabilities('azure').extras.rightsizing).toBe(false)
    expect(costCapabilities('aws').extras.rightsizing).toBe(true)
  })
})

// --- AWS breakdown --------------------------------------------------------

describe('aws cost breakdown', () => {
  it('groups a window, compares it against the previous one and keeps the daily shape', async () => {
    ceCalls = []
    const report = await awsCostBreakdown(awsCfg, awsSecrets, {
      from: '2026-09-01',
      to: '2026-09-03',
      groupBy: 'service',
      granularity: 'DAILY',
      limit: 10,
      compare: true,
    })
    expect(report.total).toBe(163)
    expect(report.items[0]).toMatchObject({ key: 'Amazon Elastic Compute Cloud - Compute', cost: 150 })
    expect(report.items[0]!.prevCost).toBe(100)
    expect(report.items[0]!.changePct).toBeCloseTo(50)
    expect(report.prevTotal).toBe(110)
    // the daily shape survives: two points, not one summed window
    expect(report.series).toHaveLength(2)
    expect(ceCalls).toHaveLength(2)
    expect(ceCalls[0]!.body.Granularity).toBe('DAILY')
    // the comparison call is the cheap one — per-key totals only
    expect(ceCalls[1]!.body.Granularity).toBe('MONTHLY')
  })

  it('sends the drill as a Cost Explorer service filter', async () => {
    ceCalls = []
    await awsCostBreakdown(awsCfg, awsSecrets, {
      from: '2026-09-01',
      to: '2026-09-03',
      groupBy: 'usage_type',
      granularity: 'MONTHLY',
      service: 'Amazon Simple Storage Service',
      limit: 5,
      compare: false,
    })
    expect(ceCalls).toHaveLength(1)
    expect(ceCalls[0]!.body.GroupBy).toEqual([{ Type: 'DIMENSION', Key: 'USAGE_TYPE' }])
    expect(ceCalls[0]!.body.Filter).toEqual({
      Dimensions: { Key: 'SERVICE', Values: ['Amazon Simple Storage Service'], MatchOptions: ['EQUALS'] },
    })
  })

  it('reads a tag group as its value and names the untagged bucket', async () => {
    const report = await awsCostBreakdown(awsCfg, awsSecrets, {
      from: '2026-09-01',
      to: '2026-09-03',
      groupBy: 'tag',
      tagKey: 'env',
      granularity: 'MONTHLY',
      limit: 10,
      compare: false,
    })
    expect(report.items.map((i) => i.key)).toEqual(['prod', 'untagged (env)'])
  })

  it('refuses a tag grouping with no tag key', async () => {
    await expect(
      awsCostBreakdown(awsCfg, awsSecrets, {
        from: '2026-09-01',
        to: '2026-09-03',
        groupBy: 'tag',
        granularity: 'MONTHLY',
        limit: 10,
        compare: false,
      }),
    ).rejects.toThrow(/tag key/i)
  })
})

// --- deterministic signals ------------------------------------------------

const resource = (over: Partial<CloudResource> & { id: string }): CloudResource => ({
  type: 'compute',
  name: over.id,
  region: 'us-east-1',
  status: 'running',
  metadata: {},
  ...over,
})

describe('deterministic signals', () => {
  const resources: CloudResource[] = [
    resource({ id: 'i-running', status: 'running', metadata: { service: 'ec2', volumeIds: ['vol-1'] } }),
    resource({ id: 'i-stopped', status: 'stopped', metadata: { service: 'ec2', volumeIds: ['vol-2', 'vol-3'] } }),
    resource({ id: 'lb-empty', type: 'loadbalancer', metadata: { service: 'elbv2', targetGroups: [] } }),
    resource({
      id: 'lb-sick',
      type: 'loadbalancer',
      metadata: { service: 'elbv2', targetGroups: [{ health: [{ state: 'unhealthy' }, { state: 'draining' }] }] },
    }),
    resource({
      id: 'lb-ok',
      type: 'loadbalancer',
      metadata: { service: 'elbv2', targetGroups: [{ health: [{ state: 'healthy' }] }] },
    }),
    resource({ id: 'nat-1', type: 'network', metadata: { service: 'nat_gateway' } }),
  ]

  it('flags only what the enumeration can actually prove', () => {
    const signals = deterministicSignals(resources, [])
    const byId = new Map(signals.map((s) => [s.resourceId, s]))
    expect(byId.get('i-stopped')!.kind).toBe('stopped_instance')
    expect(byId.get('i-stopped')!.detail).toContain('2 EBS volume')
    expect(byId.get('lb-empty')!.kind).toBe('idle_load_balancer')
    expect(byId.get('lb-sick')!.kind).toBe('unhealthy_targets')
    expect(byId.get('nat-1')!.kind).toBe('nat_gateway')
    // a running instance and a healthy load balancer are not findings
    expect(byId.has('i-running')).toBe(false)
    expect(byId.has('lb-ok')).toBe(false)
  })

  it('prices a signal only from the provider’s own recommendation', () => {
    const signals = deterministicSignals(resources, [
      {
        resourceId: 'i-big',
        name: 'batch-runner',
        service: 'ec2',
        region: 'us-east-1',
        action: 'modify',
        currentType: 'm5.4xlarge',
        recommendedType: 'm5.xlarge',
        monthlyCost: 400,
        estimatedMonthlySaving: 300,
        currency: 'USD',
      },
    ])
    const priced = signals.find((s) => s.resourceId === 'i-big')!
    expect(priced.estimatedMonthlySaving).toBe(300)
    // everything the platform derived itself stays unpriced
    expect(signals.filter((s) => s.kind !== 'rightsizing').every((s) => s.estimatedMonthlySaving === null)).toBe(true)
  })
})

// --- the validator --------------------------------------------------------

const evidence = (): CostEvidence => ({
  provider: 'aws',
  period: { from: '2026-09-01', to: '2026-09-08' },
  previousPeriod: { from: '2026-08-25', to: '2026-09-01' },
  summary: {
    provider: 'aws',
    currency: 'USD',
    total: 165,
    items: [{ service: 'AmazonEC2', sku: 'AmazonEC2', cost: 150, currency: 'USD', unit: 'USD' }],
    period: { from: '2026-09-01', to: '2026-09-08' },
  },
  byService: {
    provider: 'aws',
    dimension: 'service',
    tagKey: null,
    granularity: 'MONTHLY',
    currency: 'USD',
    total: 165,
    prevTotal: 110,
    items: [
      { key: 'AmazonEC2', cost: 150, share: 0.909, prevCost: 100, changePct: 50 },
      { key: 'AmazonS3', cost: 15, share: 0.091, prevCost: 10, changePct: 50 },
    ],
    series: [],
    period: { from: '2026-09-01', to: '2026-09-08' },
    truncated: null,
    service: null,
  },
  daily: null,
  extras: null,
  signals: [
    {
      kind: 'rightsizing',
      resourceId: 'i-real',
      name: 'batch',
      region: 'us-east-1',
      service: 'ec2',
      detail: 'AWS recommends m5.4xlarge → m5.xlarge',
      estimatedMonthlySaving: 300,
      currency: 'USD',
    },
    {
      kind: 'stopped_instance',
      resourceId: 'i-stopped',
      name: 'old-worker',
      region: 'us-east-1',
      service: 'ec2',
      detail: 'stopped instance still holding 2 EBS volume(s)',
      estimatedMonthlySaving: null,
      currency: null,
    },
  ],
  gaps: ['credits and recommendations: access denied'],
})

const model = (over: Record<string, unknown>) => ({
  summary: 'EC2 dominates the bill.',
  drivers: [],
  findings: [],
  recommendations: [],
  ...over,
}) as any

describe('analysis invariants', () => {
  it('drops a driver naming a service that is not on the bill', () => {
    const out = enforceAnalysisInvariants(
      model({
        drivers: [
          { service: 'AmazonEC2', why: 'two more instances' },
          { service: 'Amazon Braket', why: 'quantum workloads' },
        ],
      }),
      evidence(),
      'test-model',
    )
    expect(out.drivers.map((d) => d.service)).toEqual(['AmazonEC2'])
    // the cost is read off the bill, never off the model
    expect(out.drivers[0]!.cost).toBe(150)
    expect(out.warnings.join(' ')).toMatch(/Amazon Braket/)
  })

  it('drops a finding pointing at a resource this account does not have', () => {
    const out = enforceAnalysisInvariants(
      model({
        findings: [
          { kind: 'idle', severity: 'high', title: 'ghost box', resourceId: 'i-invented', label: 'FACT', evidence: [], confidence: 0.9 },
          { kind: 'idle', severity: 'medium', title: 'stopped worker', resourceId: 'i-stopped', label: 'FACT', evidence: [], confidence: 0.8 },
        ],
      }),
      evidence(),
      'test-model',
    )
    expect(out.findings.map((f) => f.title)).toEqual(['stopped worker'])
    expect(out.warnings.join(' ')).toMatch(/i-invented/)
  })

  it('never lets the model claim a saving the provider did not state', () => {
    const out = enforceAnalysisInvariants(
      model({
        recommendations: [
          { title: 'Right-size batch', action: 'resize', effort: 'low', risk: 'none', steps: [], resourceId: 'i-real', savingBasis: 'provider_estimate', addresses: [] },
          { title: 'Move to IA', action: 'lifecycle', effort: 'low', risk: 'retrieval cost', steps: [], resourceId: 'i-stopped', savingBasis: 'provider_estimate', addresses: [] },
        ],
      }),
      evidence(),
      'test-model',
    )
    const [real, invented] = out.recommendations
    expect(real).toMatchObject({ savingBasis: 'provider_estimate', estimatedMonthlySaving: 300, currency: 'USD' })
    // the provider never priced this one, so it is reported as unpriced and said so
    expect(invented).toMatchObject({ savingBasis: 'not_priced', estimatedMonthlySaving: null, currency: null })
    expect(out.warnings.join(' ')).toMatch(/claimed a provider estimate that does not exist/)
  })

  it('sums only provider-priced savings, and carries the gaps forward', () => {
    const out = enforceAnalysisInvariants(model({}), evidence(), 'test-model')
    expect(out.pricedMonthlySaving).toEqual({ amount: 300, currency: 'USD', from: 1 })
    expect(out.gaps).toEqual(['credits and recommendations: access denied'])
  })
})

describe('rendered evidence', () => {
  it('states what could not be read, so the model cannot fill the hole', () => {
    const text = renderEvidence(evidence())
    expect(text).toMatch(/NOT AVAILABLE/)
    expect(text).toMatch(/credits and recommendations: access denied/)
    // resource ids are bracketed, which is what the validator matches against
    expect(text).toMatch(/\[i-stopped\]/)
    expect(text).toMatch(/\+50\.0% vs USD 100\.00/)
  })
})
