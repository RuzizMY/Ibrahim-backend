import { describe, expect, it } from 'vitest'
import {
  capacityTypeOf,
  derivePools,
  derivePreflight,
  detectDistribution,
  minorOf,
  parseCpu,
  parseMemory,
  podRequests,
  poolOf,
  upgradeRunbook,
  type NodeFact,
  type PodFact,
  type PoolFacts,
} from '../src/modules/k8s/nodepools.js'

/**
 * KUBERNETES.md §13 + §12 preflight — judged over fixture facts.
 *
 * What can lie here: a pool reported as having room because the pods could
 * not be read, usage standing in for requests, a node guessed into a pool it
 * never named, and an upgrade called safe when a drain would block forever.
 */

const GI = 1024 ** 3
const ok = <T>(value: T) => ({ ok: true as const, value })
const failed = (error: string) => ({ ok: false as const, error })

const node = (name: string, over: Partial<NodeFact> = {}): NodeFact => ({
  name,
  labels: { 'eks.amazonaws.com/nodegroup': 'apps', 'node.kubernetes.io/instance-type': 'm5.large', 'topology.kubernetes.io/zone': 'us-east-1a' },
  taints: [],
  ready: true,
  notReadyReason: null,
  cordoned: false,
  kubeletVersion: 'v1.34.1',
  cpuAllocatable: 2,
  memAllocatable: 8 * GI,
  podCapacity: 29,
  createdAt: '2026-09-01T00:00:00.000Z',
  ...over,
})

const pod = (nodeName: string, cpu: number, memGi: number, over: Partial<PodFact> = {}): PodFact => ({
  namespace: 'default',
  name: `p-${nodeName}-${cpu}`,
  node: nodeName,
  cpuRequest: cpu,
  memRequest: memGi * GI,
  owner: 'ReplicaSet',
  mirror: false,
  ...over,
})

const facts = (over: Partial<PoolFacts> = {}): PoolFacts => ({
  version: ok({ gitVersion: 'v1.34.1', minor: 34 }),
  nodes: ok([node('a'), node('b', { labels: { ...node('b').labels, 'topology.kubernetes.io/zone': 'us-east-1b' } })]),
  pods: ok([pod('a', 0.8, 3), pod('b', 0.8, 3)]),
  podsTruncated: false,
  usage: null,
  pdbs: ok([]),
  ...over,
})

const codes = (f: PoolFacts) => derivePools(f).pools.flatMap((p) => p.findings.map((x) => x.code))

describe('quantities', () => {
  it('cpu: cores, millicores and the nanocores metrics-server reports', () => {
    expect(parseCpu('4')).toBe(4)
    expect(parseCpu('3800m')).toBeCloseTo(3.8)
    expect(parseCpu('250000000n')).toBeCloseTo(0.25)
    expect(parseCpu('garbage')).toBe(0)
  })

  it('memory: binary and decimal suffixes', () => {
    expect(parseMemory('16305980Ki')).toBe(16305980 * 1024)
    expect(parseMemory('2Gi')).toBe(2 * GI)
    expect(parseMemory('128M')).toBe(128e6)
    expect(parseMemory(undefined)).toBe(0)
  })

  it('a pod reserves the larger of its containers summed and its biggest init container', () => {
    const r = podRequests({
      containers: [{ resources: { requests: { cpu: '100m', memory: '100Mi' } } }, { resources: { requests: { cpu: '200m' } } }],
      initContainers: [{ resources: { requests: { cpu: '1', memory: '50Mi' } } }],
    })
    expect(r.cpu).toBe(1)
    expect(r.memory).toBe(100 * 1024 ** 2)
  })

  it('minorOf reads through distribution suffixes', () => {
    expect(minorOf('v1.34.1+k3s1')).toBe(34)
    expect(minorOf('v1.33.4-eks-99d6cc0')).toBe(33)
    expect(minorOf('')).toBeNull()
  })
})

describe('grouping', () => {
  it('a pool is the label the provider stamped', () => {
    expect(poolOf({ 'eks.amazonaws.com/nodegroup': 'apps' })).toEqual({ name: 'apps', source: 'eks' })
    expect(poolOf({ 'cloud.google.com/gke-nodepool': 'default-pool' })).toEqual({ name: 'default-pool', source: 'gke' })
    expect(poolOf({ 'kubernetes.azure.com/agentpool': 'np1' })).toEqual({ name: 'np1', source: 'aks' })
    expect(poolOf({ 'doks.digitalocean.com/node-pool': 'pool-x' })).toEqual({ name: 'pool-x', source: 'doks' })
    expect(poolOf({ 'karpenter.sh/nodepool': 'general' })).toEqual({ name: 'general', source: 'karpenter' })
  })

  it('no provider label: grouped by role, and otherwise said to be ungrouped — never guessed', () => {
    expect(poolOf({ 'node-role.kubernetes.io/control-plane': '' })).toEqual({ name: 'control-plane', source: 'role' })
    expect(poolOf({ 'node-role.kubernetes.io/worker': '' })).toEqual({ name: 'worker', source: 'role' })
    expect(poolOf({ 'node.kubernetes.io/instance-type': 'm5.large' })).toEqual({ name: 'ungrouped', source: 'none' })
  })

  it('capacity type is null when the node does not say — not defaulted to on-demand', () => {
    expect(capacityTypeOf({})).toBeNull()
    expect(capacityTypeOf({ 'eks.amazonaws.com/capacityType': 'SPOT' })).toBe('spot')
    expect(capacityTypeOf({ 'eks.amazonaws.com/capacityType': 'ON_DEMAND' })).toBe('on-demand')
    expect(capacityTypeOf({ 'cloud.google.com/gke-spot': 'true' })).toBe('spot')
  })
})

describe('derivePools', () => {
  it('sums allocatable and requests per pool, with types and zones', () => {
    const [pool] = derivePools(facts()).pools
    expect(pool).toMatchObject({ name: 'apps', source: 'eks', ready: 2, instanceTypes: ['m5.large'], zones: ['us-east-1a', 'us-east-1b'] })
    expect(pool!.cpu).toEqual({ allocatable: 4, requested: 1.6, used: null })
    expect(pool!.pods).toEqual({ count: 2, capacity: 58 })
    expect(pool!.findings).toEqual([])
  })

  it('pods unreadable: requests are null and no capacity finding is claimed', () => {
    const view = derivePools(facts({ pods: failed('pods is forbidden') }))
    expect(view.unread).toEqual([{ what: 'pods', error: 'pods is forbidden' }])
    expect(view.pools[0]!.cpu.requested).toBeNull()
    expect(view.pools[0]!.pods.count).toBeNull()
    expect(view.pools[0]!.findings.map((f) => f.code)).not.toContain('underutilized')
  })

  it('each node carries the pods the counts came from, with the status the pod map colours by', () => {
    const view = derivePools(
      facts({
        nodes: ok([node('a'), node('b')]),
        pods: ok([pod('a', 1, 1, { name: 'web', status: 'CrashLoopBackOff' }), pod('a', 1, 1, { name: 'db' })]),
      }),
    )
    const nodes = view.pools.flatMap((p) => p.nodes)
    const a = nodes.find((n) => n.name === 'a')!
    expect(a.pods.items).toHaveLength(a.pods.count!)
    expect(a.pods.items!.map((p) => p.status)).toEqual(['CrashLoopBackOff', 'Unknown'])
    expect(nodes.find((n) => n.name === 'b')!.pods.items).toEqual([])
  })

  it('pods unreadable: the pod list is null, not an empty (healthy-looking) one', () => {
    const view = derivePools(facts({ pods: failed('pods is forbidden') }))
    expect(view.pools.flatMap((p) => p.nodes).every((n) => n.pods.items === null)).toBe(true)
  })

  it('nodes unreadable: no pools, and the reason is named', () => {
    const view = derivePools(facts({ nodes: failed('nodes is forbidden') }))
    expect(view.pools).toEqual([])
    expect(view.unread.map((u) => u.what)).toContain('nodes')
  })

  it('overcommitted is requests, not usage: 95% requested is full at 10% used', () => {
    const f = facts({
      pods: ok([pod('a', 1.9, 3), pod('b', 1.9, 3)]),
      usage: ok([
        { name: 'a', cpu: 0.2, memory: GI },
        { name: 'b', cpu: 0.2, memory: GI },
      ]),
    })
    expect(codes(f)).toContain('overcommitted')
    expect(codes(f)).toContain('padded_requests')
  })

  it('underutilized says how many nodes the requests would fit on', () => {
    const f = facts({
      nodes: ok([node('a'), node('b'), node('c'), node('d')]),
      pods: ok([pod('a', 0.4, 2)]),
    })
    const finding = derivePools(f).pools[0]!.findings.find((x) => x.code === 'underutilized')
    expect(finding?.message).toContain('1 of its 4 nodes')
  })

  it('the control plane is never called underutilized', () => {
    const cp = { 'node-role.kubernetes.io/control-plane': '' }
    expect(codes(facts({ nodes: ok([node('a', { labels: cp }), node('b', { labels: cp })]), pods: ok([]) }))).not.toContain('underutilized')
  })

  it('a pool with no usable node is unschedulable; a leftover cordon is named', () => {
    expect(codes(facts({ nodes: ok([node('a', { cordoned: true }), node('b', { ready: false, notReadyReason: 'KubeletDown' })]) }))).toContain('unschedulable')
    expect(codes(facts({ nodes: ok([node('a', { cordoned: true }), node('b')]) }))).toContain('cordoned')
  })

  it('pod slots run out separately from cpu and memory', () => {
    const many = Array.from({ length: 28 }, (_, i) => pod('a', 0.01, 0.01, { name: `p${i}` }))
    expect(codes(facts({ nodes: ok([node('a')]), pods: ok(many) }))).toContain('pods_full')
  })

  it('kubelet skew: mixed, behind, three behind, and ahead', () => {
    expect(codes(facts({ nodes: ok([node('a'), node('b', { kubeletVersion: 'v1.33.2' })]) }))).toEqual(expect.arrayContaining(['mixed_versions', 'kubelet_behind']))
    const three = derivePools(facts({ nodes: ok([node('a', { kubeletVersion: 'v1.31.0' })]) })).pools[0]!.findings.find((f) => f.code === 'kubelet_behind')
    expect(three?.severity).toBe('error')
    expect(codes(facts({ nodes: ok([node('a', { kubeletVersion: 'v1.35.0' })]) }))).toContain('kubelet_ahead')
  })

  it('usage is summed only when every node of the pool reported', () => {
    const view = derivePools(facts({ usage: ok([{ name: 'a', cpu: 0.5, memory: GI }]) }))
    expect(view.metrics).toBe(true)
    expect(view.pools[0]!.cpu.used).toBeNull()
    expect(view.pools[0]!.nodes[0]!.cpu.used).toBe(0.5)
  })

  it('no metrics-server is less data, not an unread input', () => {
    const view = derivePools(facts())
    expect(view.metrics).toBe(false)
    expect(view.unread).toEqual([])
  })

  it('only taints every node carries are the pool\'s', () => {
    const t = { key: 'dedicated', value: 'gpu', effect: 'NoSchedule' }
    const view = derivePools(facts({ nodes: ok([node('a', { taints: [t] }), node('b', { taints: [t, { key: 'x', value: '', effect: 'NoExecute' }] })]) }))
    expect(view.pools[0]!.taints).toEqual([t])
  })
})

describe('derivePreflight', () => {
  const status = (f: PoolFacts, id: string) => derivePreflight(f).find((c) => c.id === id)?.status

  it('a healthy cluster with room passes, and names the next minor', () => {
    const checks = derivePreflight(facts())
    expect(checks.map((c) => c.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'ok'])
    expect(checks[0]!.message).toContain('v1.35')
  })

  it('every unread input is unknown, never ok', () => {
    const f = facts({ version: failed('x'), nodes: failed('x'), pods: failed('x'), pdbs: failed('x') })
    expect(derivePreflight(f).every((c) => c.status === 'unknown')).toBe(true)
  })

  it('a budget allowing zero disruptions fails: the drain would wait forever', () => {
    const f = facts({ pdbs: ok([{ namespace: 'shop', name: 'api', disruptionsAllowed: 0, expectedPods: 1 }, { namespace: 'shop', name: 'empty', disruptionsAllowed: 0, expectedPods: 0 }]) })
    const check = derivePreflight(f).find((c) => c.id === 'pdb')!
    expect(check.status).toBe('fail')
    expect(check.items).toEqual(['shop/api'])
  })

  it('bare pods warn; a static (mirror) pod is not one', () => {
    expect(status(facts({ pods: ok([pod('a', 0.1, 0.1, { owner: null })]) }), 'bare_pods')).toBe('warn')
    expect(status(facts({ pods: ok([pod('a', 0.1, 0.1, { owner: null, mirror: true })]) }), 'bare_pods')).toBe('ok')
  })

  it('headroom: the rest must hold everything with the largest node gone; DaemonSet pods do not move', () => {
    expect(status(facts({ pods: ok([pod('a', 1.5, 3), pod('b', 1.5, 3)]) }), 'headroom')).toBe('warn')
    expect(status(facts({ pods: ok([pod('a', 1.5, 3, { owner: 'DaemonSet' }), pod('b', 1.5, 3, { owner: 'DaemonSet' })]) }), 'headroom')).toBe('ok')
    expect(status(facts({ nodes: ok([node('a')]) }), 'headroom')).toBe('warn')
  })

  it('kubelets that would be more than three minors behind the next control plane fail', () => {
    expect(status(facts({ nodes: ok([node('a', { kubeletVersion: 'v1.31.0' }), node('b')]) }), 'kubelet_skew')).toBe('fail')
    expect(status(facts({ nodes: ok([node('a', { kubeletVersion: 'v1.33.0' }), node('b')]) }), 'kubelet_skew')).toBe('warn')
  })

  it('a not-ready node fails the preflight', () => {
    expect(status(facts({ nodes: ok([node('a', { ready: false, notReadyReason: 'DiskPressure' }), node('b')]) }), 'nodes')).toBe('fail')
  })
})

describe('runbook', () => {
  it('the version string outranks what somebody typed in the registry', () => {
    expect(detectDistribution('v1.34.1+k3s1', 'eks', [])).toBe('k3s')
    expect(detectDistribution('v1.33.4-eks-99d6cc0', 'vanilla', [])).toBe('eks')
    expect(detectDistribution('v1.34.1', 'vanilla', [{ source: 'doks' }])).toBe('doks')
    expect(detectDistribution('v1.34.1', 'vanilla', [{ source: 'role' }])).toBe('kubeadm')
  })

  it('EKS: one roll step per node group the nodes actually name', () => {
    const rb = upgradeRunbook('eks', 'prod', 34, [{ name: 'apps', source: 'eks' }, { name: 'gpu', source: 'eks' }, { name: 'control-plane', source: 'role' }])
    expect(rb.steps[0]!.command).toBe('aws eks update-cluster-version --name prod --kubernetes-version 1.35')
    expect(rb.steps.filter((s) => s.title.startsWith('Roll node group')).map((s) => s.title)).toEqual(['Roll node group apps', 'Roll node group gpu'])
  })

  it('an unknown version leaves a placeholder, not a wrong number', () => {
    expect(upgradeRunbook('kubeadm', 'c', null, []).steps[1]!.command).toContain('<next minor>')
  })
})
