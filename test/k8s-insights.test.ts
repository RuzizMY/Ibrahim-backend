import { describe, expect, it } from 'vitest'
import type { V1Node, V1Pod } from '@kubernetes/client-node'
import { forecastPool, linearFit, poolSamples, type DailyCapacity } from '../src/modules/k8s/capacity.js'
import { allocateCost, priceNodes } from '../src/modules/k8s/cost.js'
import { discoverWorkloads, mergeChanges, trafficFor } from '../src/modules/k8s/insights.js'
import { workloadOfPod, type NodeFact, type PodFact } from '../src/modules/k8s/nodepools.js'
import { createOwnerSchema, resolveOwner, type OwnerRow } from '../src/modules/k8s/ownership.js'
import type { ResourceSummary } from '../src/modules/k8s/schemas.js'
import type { Catalog } from '../src/modules/cloud/catalog.js'

/**
 * docs/KUBE.md phase 5 + data enhancements, judged over fixtures.
 *
 * What can lie here: a forecast drawn from two points or a flat line, an
 * unpriced machine counted as free, idle capacity billed to whoever happens to
 * run there, a namespace rule beating a workload rule, a pod matched to the
 * wrong workload, and a p95 summed across pods.
 */

const GI = 1024 ** 3

describe('workloadOfPod', () => {
  it('strips the pod-template-hash to find the Deployment', () => {
    expect(workloadOfPod({ kind: 'ReplicaSet', name: 'orders-7d9f8c6b5' }, { 'pod-template-hash': '7d9f8c6b5' })).toEqual({
      kind: 'deployments',
      name: 'orders',
    })
    // no hash label: reported as the ReplicaSet, never guessed
    expect(workloadOfPod({ kind: 'ReplicaSet', name: 'orders-7d9f8c6b5' }, {})).toEqual({ kind: 'replicasets', name: 'orders-7d9f8c6b5' })
    expect(workloadOfPod({ kind: 'StatefulSet', name: 'db' }, {})).toEqual({ kind: 'statefulsets', name: 'db' })
    expect(workloadOfPod(undefined, {})).toBeNull()
  })
})

// ---- capacity -------------------------------------------------------------------------------

const k8sNode = (name: string, pool: string, cpu: string, mem: string): V1Node =>
  ({
    metadata: { name, labels: { 'eks.amazonaws.com/nodegroup': pool } },
    status: { allocatable: { cpu, memory: mem } },
  }) as V1Node

const k8sPod = (node: string | undefined, cpu: string, mem: string, phase = 'Running'): V1Pod =>
  ({
    metadata: { name: `p-${Math.random()}` },
    spec: { nodeName: node, containers: [{ name: 'c', resources: { requests: { cpu, memory: mem } } }] },
    status: { phase },
  }) as V1Pod

describe('poolSamples', () => {
  it('sums allocatable and requests per pool, skipping finished pods', () => {
    const samples = poolSamples(
      [k8sNode('a', 'apps', '2', '8Gi'), k8sNode('b', 'apps', '2', '8Gi'), k8sNode('c', 'batch', '4', '16Gi')],
      [k8sPod('a', '500m', '1Gi'), k8sPod('b', '1', '2Gi'), k8sPod('c', '2', '4Gi', 'Succeeded'), k8sPod(undefined, '1', '1Gi', 'Pending')],
    )
    const apps = samples.find((s) => s.pool === 'apps')!
    expect(apps).toMatchObject({ nodes: 2, cpuAllocatable: 4, memoryAllocatable: 16 * GI, cpuRequested: 1.5, memoryRequested: 3 * GI })
    // the unplaced pending pod is pressure on the cluster, counted once
    expect(samples.reduce((n, s) => n + s.podsPending, 0)).toBe(1)
    expect(samples.find((s) => s.pool === 'batch')!.cpuRequested).toBe(0)
  })
})

const day = (i: number) => new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10)
const series = (cpuReq: (i: number) => number, n: number, over: Partial<DailyCapacity> = {}): DailyCapacity[] =>
  Array.from({ length: n }, (_, i) => ({
    day: day(i),
    pool: 'apps',
    nodes: 4,
    cpuAllocatable: 10,
    memoryAllocatable: 100,
    cpuRequestedPeak: cpuReq(i),
    memoryRequestedPeak: 10,
    podsPendingPeak: 0,
    ...over,
  }))

describe('forecastPool', () => {
  it('fits the slope', () => {
    expect(linearFit([[0, 1], [1, 3], [2, 5]])).toMatchObject({ slope: 2, intercept: 1, r2: 1 })
    expect(linearFit([[1, 1]])).toBeNull()
  })

  it('projects days to full on a steady climb', () => {
    const f = forecastPool('apps', series((i) => 5 + 0.2 * i, 15))
    expect(f.limiting).toBe('cpu')
    expect(f.confidence).toBe('high')
    // latest 7.8 of 10 at +0.2/day → 11 days to reach 10, tight (8.5) in 4
    expect(f.cpu.daysToFull).toBe(11)
    expect(f.cpu.daysToTight).toBe(4)
    expect(f.sentence).toContain('full in about 11 days')
  })

  it('refuses a deadline from too little history', () => {
    const f = forecastPool('apps', series((i) => 5 + i, 2))
    expect(f.confidence).toBe('low')
    expect(f.cpu.daysToFull).toBeNull()
    expect(f.reason).toContain('at least 3')
  })

  it('calls a flat or noisy series what it is', () => {
    expect(forecastPool('apps', series(() => 6, 10)).sentence).toContain('not growing')
    const noisy = forecastPool('apps', series((i) => (i % 2 ? 2 : 8), 10))
    expect(noisy.confidence).toBe('low')
    expect(noisy.sentence).not.toContain('full in')
  })

  it('downgrades confidence when the pool resized', () => {
    const rows = series((i) => 5 + 0.2 * i, 15).map((r, i) => (i < 5 ? { ...r, nodes: 3 } : r))
    expect(forecastPool('apps', rows).confidence).toBe('medium')
  })
})

// ---- cost -----------------------------------------------------------------------------------

const node = (name: string, over: Partial<NodeFact> = {}): NodeFact => ({
  name,
  labels: {
    'eks.amazonaws.com/nodegroup': 'apps',
    'node.kubernetes.io/instance-type': 'm5.large',
    'topology.kubernetes.io/zone': 'us-east-1a',
  },
  taints: [],
  ready: true,
  notReadyReason: null,
  cordoned: false,
  kubeletVersion: 'v1.34.1',
  cpuAllocatable: 2,
  memAllocatable: 8 * GI,
  podCapacity: 29,
  createdAt: null,
  ...over,
})

const pod = (name: string, nodeName: string, cpu: number, mem: number, workload: PodFact['workload'], ns = 'shop'): PodFact => ({
  namespace: ns,
  name,
  node: nodeName,
  cpuRequest: cpu,
  memRequest: mem,
  owner: 'ReplicaSet',
  mirror: false,
  workload,
})

const catalog = {
  kind: 'ec2',
  source: 'test',
  fetchedAt: '2026-11-01T00:00:00Z',
  sourceLastModified: null,
  regions: ['us-east-1'],
  variants: ['linux'],
  skus: [{ type: 'm5.large', prices: { 'us-east-1': { linux: { onDemand: 0.1, commit1y: null, commit3y: null, spot: 0.03 } } } }],
} as unknown as Catalog

describe('priceNodes', () => {
  it('prices from the catalogue, spot by capacity type, and names what it cannot price', () => {
    const prices = priceNodes(
      [
        node('a'),
        node('b', { labels: { ...node('b').labels, 'eks.amazonaws.com/capacityType': 'SPOT' } }),
        node('c', { labels: { 'node.kubernetes.io/instance-type': 'x9.huge', 'topology.kubernetes.io/zone': 'us-east-1a' } }),
      ],
      { provider: 'aws', clusterRegion: 'us-east-1', rate: null, catalog },
    )
    expect(prices.map((p) => p.hourly)).toEqual([0.1, 0.03, null])
    expect(prices[2]!.unpricedReason).toContain('x9.huge')
  })

  it('lets an operator rate price every node, and says on-prem has no list price', () => {
    const rated = priceNodes([node('a')], { provider: 'onprem', clusterRegion: '', rate: { costPerCoreHour: 0.02, costPerGibHour: 0.005, currency: 'EUR' }, catalog: null })
    expect(rated[0]).toMatchObject({ hourly: 2 * 0.02 + 8 * 0.005, source: 'rate' })
    const none = priceNodes([node('a')], { provider: 'onprem', clusterRegion: '', rate: null, catalog: null })
    expect(none[0]!.hourly).toBeNull()
  })
})

describe('allocateCost', () => {
  it('bills requests, keeps the rest idle, and never counts an unpriced node as free', () => {
    const nodes = [node('a'), node('b')]
    const prices = [
      { node: 'a', pool: 'apps', hourly: 0.1, source: 'catalog' as const, instanceType: 'm5.large', region: 'us-east-1', capacityType: 'on-demand' as const },
      { node: 'b', pool: 'apps', hourly: null, source: null, instanceType: null, region: null, capacityType: null, unpricedReason: 'x' },
    ]
    const cost = allocateCost(
      nodes,
      [
        // half the CPU and a quarter of the memory of node a → ½·½ + ½·¼ = 37.5%
        pod('o-1', 'a', 1, 2 * GI, { kind: 'deployments', name: 'orders' }),
        pod('o-2', 'b', 1, 2 * GI, { kind: 'deployments', name: 'orders' }),
      ],
      prices,
    )
    const orders = cost.workloads.find((w) => w.key === 'deployments/shop/orders')!
    expect(orders.hourly).toBeCloseTo(0.0375, 4)
    expect(orders.pods).toBe(1)
    expect(cost.podsUnpriced).toBe(1)
    expect(cost.unpriced).toEqual([{ node: 'b', pool: 'apps', reason: 'x' }])
    const pool = cost.pools[0]!
    expect(pool.monthly).toBeCloseTo(73, 1)
    expect(pool.idleMonthly).toBeCloseTo(73 * 0.625, 1)
    expect(pool.unpricedNodes).toBe(1)
    expect(cost.namespaces[0]).toMatchObject({ key: 'shop' })
  })

  it('scales down rather than bill more than a node costs', () => {
    const cost = allocateCost(
      [node('a')],
      [pod('x', 'a', 3, 16 * GI, null), pod('y', 'a', 1, 0, null)],
      [{ node: 'a', pool: 'apps', hourly: 1, source: 'rate', instanceType: null, region: null, capacityType: null }],
    )
    expect(cost.workloads.reduce((s, w) => s + w.hourly, 0)).toBeCloseTo(1, 3)
    expect(cost.idleMonthly).toBe(0)
  })
})

// ---- ownership ------------------------------------------------------------------------------

const rule = (over: Partial<OwnerRow>): OwnerRow =>
  ({
    id: Math.random().toString(),
    workspaceId: 'w',
    clusterId: null,
    namespace: 'shop',
    kind: null,
    name: null,
    team: 'shop-team',
    ownerUserId: null,
    contact: '',
    escalation: [],
    runbookUrl: null,
    notes: '',
    createdBy: null,
    updatedBy: null,
    createdAt: '',
    updatedAt: '',
    ...over,
  }) as OwnerRow

describe('resolveOwner', () => {
  const target = { clusterId: 'c1', namespace: 'shop', kind: 'deployments', name: 'orders', labels: { team: 'from-label' } }

  it('picks the most specific rule', () => {
    const rules = [
      rule({ team: 'ns-any' }),
      rule({ team: 'ns-here', clusterId: 'c1' }),
      rule({ team: 'wl-any', kind: 'deployments', name: 'orders' }),
      rule({ team: 'other-cluster', clusterId: 'c2', kind: 'deployments', name: 'orders' }),
    ]
    expect(resolveOwner(rules, target)).toMatchObject({ team: 'wl-any', source: 'workload', anyCluster: true })
    expect(resolveOwner(rules.slice(0, 2), target)).toMatchObject({ team: 'ns-here', source: 'namespace', anyCluster: false })
  })

  it('falls back to labels, and says so', () => {
    expect(resolveOwner([rule({ namespace: 'other' })], target)).toMatchObject({ source: 'label', team: 'from-label', ruleId: null })
    expect(resolveOwner([], { ...target, labels: {} })).toBeNull()
  })

  it('validates the rule shape', () => {
    expect(createOwnerSchema.safeParse({ namespace: 'shop', kind: 'deployments', team: 't' }).success).toBe(false)
    expect(createOwnerSchema.safeParse({ namespace: 'shop' }).success).toBe(false)
    expect(
      createOwnerSchema.safeParse({
        namespace: 'shop',
        team: 't',
        escalation: [
          { afterMinutes: 30, channel: 'slack', contact: '#a' },
          { afterMinutes: 5, channel: 'phone', contact: '+1' },
        ],
      }).success,
    ).toBe(false)
    expect(createOwnerSchema.safeParse({ namespace: 'shop', team: 't', runbookUrl: 'javascript:alert(1)' }).success).toBe(false)
    expect(createOwnerSchema.parse({ namespace: 'shop', kind: 'deployments', name: 'orders', contact: 'a@b.c' }).kind).toBe('deployments')
  })
})

// ---- insights -------------------------------------------------------------------------------

const res = (kind: string, name: string, over: Partial<ResourceSummary> = {}): ResourceSummary => ({
  kind,
  apiVersion: 'v1',
  name,
  namespace: 'shop',
  uid: name,
  resourceVersion: '1',
  status: 'Running',
  createdAt: '2026-11-07T10:00:00Z',
  labels: {},
  ownerReferences: [],
  detail: {},
  ...over,
})
const own = (kind: string, name: string) => [{ kind, name, uid: name, controller: true }]
const APP = '0190a3e4-1111-7000-8000-000000000001'

describe('discoverWorkloads', () => {
  it('groups pods under their workload and reads the app identity off them', () => {
    const ws = discoverWorkloads({
      deployments: [res('deployments', 'orders')],
      cronjobs: [res('cronjobs', 'nightly')],
      jobs: [res('jobs', 'nightly-1', { ownerReferences: own('CronJob', 'nightly') })],
      replicasets: [
        res('replicasets', 'orders-new', { ownerReferences: own('Deployment', 'orders'), createdAt: '2026-11-07T11:00:00Z', detail: { revision: '8', replicas: 2 } }),
        res('replicasets', 'orders-old', { ownerReferences: own('Deployment', 'orders'), detail: { revision: '7', replicas: 0 } }),
      ],
      pods: [
        res('pods', 'orders-new-a', { ownerReferences: own('ReplicaSet', 'orders-new'), labels: { 'ibrahim.io/app-id': APP, 'ibrahim.io/environment': 'production' } }),
        res('pods', 'nightly-1-x', { ownerReferences: own('Job', 'nightly-1') }),
        res('pods', 'stray', { labels: { 'ibrahim.io/app-id': 'not-a-uuid' } }),
      ],
    })
    expect(ws.map((w) => w.key).sort()).toEqual(['cronjobs/shop/nightly', 'deployments/shop/orders'])
    const orders = ws.find((w) => w.name === 'orders')!
    expect(orders).toMatchObject({ pods: ['orders-new-a'], appId: APP, environmentSlot: 'production', revision: '8', rolloutAt: '2026-11-07T11:00:00Z' })
    expect(ws.find((w) => w.name === 'nightly')!.pods).toEqual(['nightly-1-x'])
  })
})

describe('trafficFor', () => {
  const b = (key: string, n: number, errors: number, p95: number) => ({ key, doc_count: n, errors: { doc_count: errors }, p95: { values: { '95.0': p95 } } })

  it('sums requests across pods but takes the slowest copy for p95', () => {
    const t = trafficFor({ pods: ['a', 'b', 'c'], appId: APP }, new Map([['a', b('a', 300, 3, 120)], ['b', b('b', 150, 0, 480)]]), new Map())
    expect(t).toEqual({ windowMinutes: 15, requests: 450, requestsPerMinute: 30, errorRatePct: 0.7, p95Ms: 480, basis: 'pods' })
  })

  it('falls back to the app id, and returns null when nothing matched', () => {
    expect(trafficFor({ pods: ['a'], appId: APP }, new Map(), new Map([[APP, b(APP, 60, 6, 90)]]))).toMatchObject({ basis: 'application', errorRatePct: 10 })
    expect(trafficFor({ pods: ['a'], appId: null }, new Map(), new Map())).toBeNull()
  })
})

describe('mergeChanges', () => {
  it('keeps the window, newest first', () => {
    const since = Date.parse('2026-11-07T00:00:00Z')
    const out = mergeChanges(
      [
        { at: '2026-11-06T23:00:00Z', source: 'build', text: 'old' },
        { at: '2026-11-07T09:00:00Z', source: 'rollout', text: 'b' },
        { at: '2026-11-07T10:00:00Z', source: 'deployment', text: 'a' },
        { at: '', source: 'autoscale', text: 'no time' },
      ],
      since,
    )
    expect(out.map((e) => e.text)).toEqual(['a', 'b'])
  })
})
