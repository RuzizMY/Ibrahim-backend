import { AutoscalingV2Api, PolicyV1Api, type V1Deployment, type V1Node, type V1Pod } from '@kubernetes/client-node'
import { describe, expect, it, vi } from 'vitest'
import { cpuMillis, fitFor, memBytes, resilienceSettings } from '../src/modules/applications/resilience.js'
import {
  floorReplicas,
  plainTolerations,
  resilienceTemplateFields,
  resilientTolerations,
  selectorMatches,
  syncDisruptionBudget,
  templateState,
} from '../src/modules/deployments/resilience.js'

const SELECTOR = { 'app.kubernetes.io/name': 'web', 'app.kubernetes.io/managed-by': 'ibrahim' }

function dep(over: { replicas?: number; tolerations?: unknown[]; spread?: unknown[]; managed?: boolean } = {}): V1Deployment {
  return {
    metadata: { name: 'web', labels: over.managed === false ? {} : SELECTOR },
    spec: {
      replicas: over.replicas ?? 1,
      selector: { matchLabels: SELECTOR },
      template: {
        metadata: { labels: { ...SELECTOR, 'ibrahim.app_id': 'a1' } },
        spec: {
          containers: [{ name: 'web', image: 'x' }],
          ...(over.tolerations ? { tolerations: over.tolerations } : {}),
          ...(over.spread ? { topologySpreadConstraints: over.spread } : {}),
        },
      },
    },
  } as V1Deployment
}

describe('resilience template', () => {
  it('adds spread + 60s tolerations, keeping somebody else’s toleration', () => {
    const d = dep({ tolerations: [{ key: 'gpu', operator: 'Exists', effect: 'NoSchedule' }] })
    const f = resilienceTemplateFields(d, true)!
    expect(f.tolerations).toEqual([
      { key: 'gpu', operator: 'Exists', effect: 'NoSchedule' },
      { key: 'node.kubernetes.io/not-ready', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 60 },
      { key: 'node.kubernetes.io/unreachable', operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 60 },
    ])
    expect(f.topologySpreadConstraints).toEqual([
      { maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: SELECTOR } },
    ])
  })

  it('writes nothing when the template already says it', () => {
    const d = dep()
    const f = resilienceTemplateFields(d, true)!
    const applied = dep({ tolerations: f.tolerations, spread: f.topologySpreadConstraints })
    expect(resilienceTemplateFields(applied, true)).toBeNull()
    expect(templateState(applied)).toEqual({ tolerations: true, spread: true })
  })

  it('leaves a hostname spread somebody wrote alone', () => {
    const own = { maxSkew: 2, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'DoNotSchedule' }
    const f = resilienceTemplateFields(dep({ spread: [own] }), true)!
    expect(f.topologySpreadConstraints).toBeUndefined()
    // and does not delete it when opting out either
    expect(resilienceTemplateFields(dep({ spread: [own] }), false)).toBeNull()
  })

  it('opting out removes ours only', () => {
    const f = resilienceTemplateFields(dep(), true)!
    const applied = dep({ tolerations: [...f.tolerations!, { key: 'gpu', operator: 'Exists' }], spread: f.topologySpreadConstraints })
    const off = resilienceTemplateFields(applied, false)!
    expect(off.tolerations).toEqual([{ key: 'gpu', operator: 'Exists' }])
    expect(off.topologySpreadConstraints).toEqual([{ topologyKey: 'kubernetes.io/hostname', $patch: 'delete' }])
  })

  it('a stricter toleration somebody set is replaced, a different seconds value is not ours to remove', () => {
    expect(resilientTolerations([{ key: 'node.kubernetes.io/unreachable', tolerationSeconds: 600, effect: 'NoExecute' }])).toHaveLength(2)
    expect(plainTolerations([{ key: 'node.kubernetes.io/unreachable', tolerationSeconds: 600, effect: 'NoExecute' }])).toHaveLength(1)
  })
})

describe('selectorMatches', () => {
  it('reads matchLabels and matchExpressions', () => {
    const labels = { app: 'web', tier: 'front' }
    expect(selectorMatches({ matchLabels: { app: 'web' } }, labels)).toBe(true)
    expect(selectorMatches({ matchLabels: { app: 'api' } }, labels)).toBe(false)
    expect(selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'In', values: ['front'] }] }, labels)).toBe(true)
    expect(selectorMatches({ matchExpressions: [{ key: 'tier', operator: 'NotIn', values: ['front'] }] }, labels)).toBe(false)
    expect(selectorMatches({ matchExpressions: [{ key: 'gone', operator: 'DoesNotExist' }] }, labels)).toBe(true)
    expect(selectorMatches({}, labels)).toBe(true)
    expect(selectorMatches(undefined, labels)).toBe(false)
  })
})

function fakeKc(opts: { budgets?: unknown[]; hpas?: unknown[] }) {
  const policy = {
    listNamespacedPodDisruptionBudget: vi.fn(async () => ({ items: opts.budgets ?? [] })),
    createNamespacedPodDisruptionBudget: vi.fn(async () => ({})),
    deleteNamespacedPodDisruptionBudget: vi.fn(async () => ({})),
  }
  const autoscaling = { listNamespacedHorizontalPodAutoscaler: vi.fn(async () => ({ items: opts.hpas ?? [] })) }
  const kc = {
    makeApiClient: (cls: unknown) => (cls === PolicyV1Api ? policy : cls === AutoscalingV2Api ? autoscaling : {}),
  }
  return { kc: kc as never, policy }
}

const OURS = { metadata: { name: 'web-ibrahim', labels: { 'app.kubernetes.io/managed-by': 'ibrahim' } }, spec: { selector: { matchLabels: SELECTOR } } }

describe('syncDisruptionBudget', () => {
  it('creates a budget at two copies', async () => {
    const { kc, policy } = fakeKc({})
    const r = await syncDisruptionBudget(kc, 'default', dep({ replicas: 2 }), { enabled: true, floor: 2 })
    expect(r.state).toBe('created')
    expect(policy.createNamespacedPodDisruptionBudget).toHaveBeenCalledWith({
      namespace: 'default',
      body: expect.objectContaining({ spec: { minAvailable: 1, selector: { matchLabels: SELECTOR } } }),
    })
  })

  it('never at one copy — it would block every drain — and removes ours', async () => {
    const { kc, policy } = fakeKc({ budgets: [OURS] })
    const r = await syncDisruptionBudget(kc, 'default', dep(), { enabled: true, floor: 1 })
    expect(r.state).toBe('removed')
    expect(policy.deleteNamespacedPodDisruptionBudget).toHaveBeenCalledWith({ name: 'web-ibrahim', namespace: 'default' })
  })

  it('stands aside for somebody else’s budget over the same pods', async () => {
    const theirs = { metadata: { name: 'web-pdb' }, spec: { selector: { matchLabels: { 'ibrahim.app_id': 'a1' } } } }
    const { kc, policy } = fakeKc({ budgets: [theirs] })
    const r = await syncDisruptionBudget(kc, 'default', dep({ replicas: 3 }), { enabled: true, floor: 3 })
    expect(r.state).toBe('foreign')
    expect(policy.createNamespacedPodDisruptionBudget).not.toHaveBeenCalled()
    expect(policy.deleteNamespacedPodDisruptionBudget).not.toHaveBeenCalled()
  })

  it('never deletes a budget with our name that is not labelled ours', async () => {
    const lookalike = { metadata: { name: 'web-ibrahim' }, spec: { selector: { matchLabels: { other: 'x' } } } }
    const { kc, policy } = fakeKc({ budgets: [lookalike] })
    await syncDisruptionBudget(kc, 'default', dep(), { enabled: false, floor: 2 })
    expect(policy.deleteNamespacedPodDisruptionBudget).not.toHaveBeenCalled()
  })

  it('reads the floor off an HPA that scales the Deployment', async () => {
    const { kc } = fakeKc({ hpas: [{ spec: { scaleTargetRef: { kind: 'Deployment', name: 'web' }, minReplicas: 2 } }] })
    expect(await floorReplicas(kc, 'default', dep({ replicas: 5 }))).toBe(2)
    const { kc: none } = fakeKc({})
    expect(await floorReplicas(none, 'default', dep({ replicas: 3 }))).toBe(3)
  })
})

describe('capacity', () => {
  it('parses quantities', () => {
    expect(cpuMillis('250m')).toBe(250)
    expect(cpuMillis('2')).toBe(2000)
    expect(cpuMillis('0.5')).toBe(500)
    expect(memBytes('512Mi')).toBe(512 * 2 ** 20)
    expect(memBytes('1G')).toBe(1e9)
    expect(memBytes('1024')).toBe(1024)
  })

  const node = (name: string, cpu: string, mem: string, extra: Partial<V1Node['spec']> = {}): V1Node =>
    ({
      metadata: { name },
      spec: extra,
      status: { allocatable: { cpu, memory: mem }, conditions: [{ type: 'Ready', status: 'True' }] },
    }) as V1Node
  const pod = (nodeName: string, cpu: string, mem: string): V1Pod =>
    ({ spec: { nodeName, containers: [{ name: 'c', resources: { requests: { cpu, memory: mem } } }] } }) as V1Pod

  const want = { cpu: 500, mem: 512 * 2 ** 20 }

  it('finds room on another server', () => {
    const r = fitFor(want, [node('a', '2', '4Gi'), node('b', '2', '4Gi')], [pod('a', '500m', '512Mi')], [], new Set(['a']))
    expect(r.fits).toBe('other_node')
    expect(r.reason).toContain('b')
  })

  it('says when the only room is the same server', () => {
    const r = fitFor(want, [node('a', '4', '8Gi'), node('b', '2', '4Gi')], [pod('b', '1800m', '1Gi')], [], new Set(['a']))
    expect(r.fits).toBe('same_node')
  })

  it('says when nothing fits rather than leaving a Pending pod', () => {
    const r = fitFor(want, [node('a', '1', '1Gi')], [pod('a', '800m', '256Mi')], [], new Set(['a']))
    expect(r.fits).toBe('none')
  })

  it('skips cordoned, not-ready and tainted servers', () => {
    const tainted = node('t', '8', '16Gi', { taints: [{ key: 'node-role.kubernetes.io/control-plane', effect: 'NoSchedule' }] })
    const cordoned = node('c', '8', '16Gi', { unschedulable: true })
    expect(fitFor(want, [tainted, cordoned], [], [], new Set()).fits).toBe('none')
    expect(
      fitFor(want, [tainted], [], [{ key: 'node-role.kubernetes.io/control-plane', operator: 'Exists' }], new Set()).fits,
    ).toBe('other_node')
  })

  it('cannot promise room for an app that reserves nothing', () => {
    expect(fitFor({ cpu: 0, mem: 0 }, [node('b', '1', '1Gi')], [], [], new Set(['a'])).fits).toBe('unknown')
  })
})

describe('settings', () => {
  it('reads defaults and stored values', () => {
    expect(resilienceSettings({ config: {} })).toEqual({ off: [], singleInstance: false })
    expect(resilienceSettings({ config: { resilience: { off: ['e1', 3], singleInstance: true } } })).toEqual({
      off: ['e1'],
      singleInstance: true,
    })
  })
})
