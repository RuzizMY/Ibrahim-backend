import type { V1Deployment, V1PersistentVolumeClaim } from '@kubernetes/client-node'
import { describe, expect, it } from 'vitest'
import {
  assertSingleInstance,
  assertStrategy,
  assertVolumeSet,
  checkAgainstCluster,
  normalizeMountPath,
  VOLUME_NAME_RE,
  type StorageClassInfo,
  type VolumeLike,
} from '../src/modules/applications/storage-rules.js'
import { BUILTIN_FAILURE_RULES } from '../src/modules/applications/explain.rules.js'
import { deploymentPatchBody, newDeploymentBody } from '../src/modules/deployments/drivers.js'
import {
  FS_GROUP_ANNOTATION,
  RECREATE_ANNOTATION,
  applyVolumePatch,
  claimNameFor,
  explainVolume,
  foreignClaimReason,
  problemLogLines,
  type EventLike,
  type VolumeProblem,
  pvcManifest,
  quantityToGb,
  volumePatchFor,
  type WorkloadVolume,
} from '../src/modules/deployments/volumes.js'

/**
 * docs/APP_STORAGE.md S1. The deploy path is the risky half — a patch that
 * deletes a volume somebody added by hand, or a rolling update that deadlocks on
 * a single-node disk — so the Deployment bodies are checked shape by shape.
 */

const vol = (over: Partial<WorkloadVolume> = {}): WorkloadVolume => ({
  name: 'data',
  mountPath: '/app/data',
  sizeGb: 10,
  storageClass: null,
  accessMode: 'ReadWriteOnce',
  fsGroup: null,
  appId: 'app-1',
  slot: 'production',
  ...over,
})

const like = (over: Partial<VolumeLike> = {}): VolumeLike => ({
  name: 'data',
  mountPath: '/app/data',
  sizeGb: 10,
  storageClass: null,
  accessMode: 'ReadWriteOnce',
  fsGroup: null,
  ...over,
})

const liveDeployment = (over: {
  volumes?: Array<Record<string, unknown>>
  mounts?: Array<{ name: string; mountPath: string }>
  annotations?: Record<string, string>
  strategy?: string
}): V1Deployment =>
  ({
    metadata: { name: 'shop', annotations: over.annotations ?? {} },
    spec: {
      selector: { matchLabels: {} },
      strategy: { type: over.strategy ?? 'RollingUpdate' },
      template: {
        spec: {
          volumes: over.volumes ?? [],
          containers: [{ name: 'shop', image: 'x', volumeMounts: over.mounts ?? [] }],
        },
      },
    },
  }) as unknown as V1Deployment

describe('claimNameFor', () => {
  it('is <deployment>-<volume>', () => {
    expect(claimNameFor('shop-staging', 'data')).toBe('shop-staging-data')
  })
  it('stays within 63 characters and never ends the prefix on a dash', () => {
    const name = claimNameFor(`${'a'.repeat(40)}-${'b'.repeat(20)}`, 'uploads-and-media-01')
    expect(name.length).toBeLessThanOrEqual(63)
    expect(name.endsWith('-uploads-and-media-01')).toBe(true)
    expect(name).not.toContain('--')
  })
})

describe('pvcManifest', () => {
  it('asks for the size and mode, and carries the ownership labels', () => {
    const pvc = pvcManifest('apps', 'shop', vol({ storageClass: 'fast' }))
    expect(pvc.metadata?.name).toBe('shop-data')
    expect(pvc.spec?.accessModes).toEqual(['ReadWriteOnce'])
    expect(pvc.spec?.resources?.requests?.storage).toBe('10Gi')
    expect(pvc.spec?.storageClassName).toBe('fast')
    expect(pvc.metadata?.labels).toMatchObject({
      'app.kubernetes.io/managed-by': 'ibrahim',
      'ibrahim.io/app-id': 'app-1',
      'ibrahim.io/env-slot': 'production',
      'ibrahim.io/volume': 'data',
    })
  })
  it('omits the class when the cluster default should decide', () => {
    expect(pvcManifest('apps', 'shop', vol()).spec).not.toHaveProperty('storageClassName')
  })
})

describe('foreignClaimReason', () => {
  const claim = (labels: Record<string, string>): V1PersistentVolumeClaim => ({ metadata: { name: 'shop-data', labels } })
  const ours = {
    'app.kubernetes.io/managed-by': 'ibrahim',
    'ibrahim.io/app-id': 'app-1',
    'ibrahim.io/env-slot': 'production',
    'ibrahim.io/volume': 'data',
  }
  it('accepts our own claim', () => {
    expect(foreignClaimReason(claim(ours), vol())).toBeNull()
  })
  it('refuses a claim nobody labelled — somebody else’s data', () => {
    expect(foreignClaimReason(claim({}), vol())).toMatch(/not created by Ibrahim/)
  })
  it('refuses another application’s claim', () => {
    expect(foreignClaimReason(claim({ ...ours, 'ibrahim.io/app-id': 'app-2' }), vol())).toMatch(/another application/)
  })
  it('refuses another environment’s claim — staging never mounts production', () => {
    expect(foreignClaimReason(claim({ ...ours, 'ibrahim.io/env-slot': 'staging' }), vol())).toMatch(/staging/)
  })
})

describe('quantityToGb', () => {
  it('reads the binary and decimal units Kubernetes reports', () => {
    expect(quantityToGb('10Gi')).toBe(10)
    expect(quantityToGb('512Mi')).toBe(0.5)
    expect(quantityToGb('1Ti')).toBe(1024)
    expect(quantityToGb('10G')).toBeCloseTo(9.31, 2)
  })
  it('answers null for what it cannot compare', () => {
    expect(quantityToGb(undefined)).toBeNull()
    expect(quantityToGb('10 gigs')).toBeNull()
  })
})

describe('newDeploymentBody with disks', () => {
  it('mounts the claim, switches to Recreate for a single-node disk and marks it', () => {
    const dep = newDeploymentBody('shop', 'apps', 'shop', 'img:1', { volumes: [vol({ fsGroup: 1000 })] })
    const pod = dep.spec!.template.spec!
    expect(pod.volumes).toEqual([{ name: 'ibr-data', persistentVolumeClaim: { claimName: 'shop-data' } }])
    expect(pod.containers[0]!.volumeMounts).toEqual([{ name: 'ibr-data', mountPath: '/app/data' }])
    expect(pod.securityContext).toEqual({ fsGroup: 1000 })
    expect(dep.spec!.strategy).toEqual({ type: 'Recreate' })
    expect(dep.metadata!.annotations).toMatchObject({ [RECREATE_ANNOTATION]: 'true', [FS_GROUP_ANNOTATION]: '1000' })
  })
  it('keeps the cluster default strategy for a shared disk', () => {
    const dep = newDeploymentBody('shop', 'apps', 'shop', 'img:1', { volumes: [vol({ accessMode: 'ReadWriteMany' })] })
    expect(dep.spec!.strategy).toBeUndefined()
    expect(dep.metadata!.annotations).toBeUndefined()
  })
  it('is unchanged when there are no disks', () => {
    const dep = newDeploymentBody('shop', 'apps', 'shop', 'img:1', {})
    expect(dep.spec!.template.spec).not.toHaveProperty('volumes')
    expect(dep.spec).not.toHaveProperty('strategy')
  })
})

describe('volumePatchFor', () => {
  it('adds our disk and leaves a hand-added volume alone', () => {
    const live = liveDeployment({
      volumes: [{ name: 'cache', emptyDir: {} }],
      mounts: [{ name: 'cache', mountPath: '/tmp/cache' }],
    })
    const patch = volumePatchFor('shop', [vol()], live, 'shop')
    expect(patch.podVolumes).toEqual([{ name: 'ibr-data', persistentVolumeClaim: { claimName: 'shop-data' } }])
    expect(patch.mounts).toEqual([{ name: 'ibr-data', mountPath: '/app/data' }])
    expect(JSON.stringify(patch)).not.toContain('cache')
  })

  it('deletes a detached disk of ours by name and by mount path', () => {
    const live = liveDeployment({
      volumes: [{ name: 'ibr-old', persistentVolumeClaim: { claimName: 'shop-old' } }],
      mounts: [{ name: 'ibr-old', mountPath: '/app/old' }],
      annotations: { [RECREATE_ANNOTATION]: 'true' },
      strategy: 'Recreate',
    })
    const patch = volumePatchFor('shop', [], live, 'shop')
    expect(patch.podVolumes).toEqual([{ name: 'ibr-old', $patch: 'delete' }])
    expect(patch.mounts).toEqual([{ mountPath: '/app/old', $patch: 'delete' }])
    // no single-node disk left: back to rolling, and only because WE switched it
    expect(patch.strategy).toEqual({ type: 'RollingUpdate' })
    expect(patch.annotations[RECREATE_ANNOTATION]).toBeNull()
  })

  it('moves a mount whose path changed', () => {
    const live = liveDeployment({
      volumes: [{ name: 'ibr-data', persistentVolumeClaim: { claimName: 'shop-data' } }],
      mounts: [{ name: 'ibr-data', mountPath: '/data' }],
    })
    const patch = volumePatchFor('shop', [vol({ mountPath: '/app/data' })], live, 'shop')
    expect(patch.mounts).toEqual([
      { mountPath: '/data', $patch: 'delete' },
      { name: 'ibr-data', mountPath: '/app/data' },
    ])
  })

  it('never touches a Recreate strategy somebody else chose', () => {
    const live = liveDeployment({ strategy: 'Recreate' })
    expect(volumePatchFor('shop', [], live, 'shop').strategy).toBeUndefined()
  })

  it('removes rollingUpdate when switching to Recreate (the API refuses both)', () => {
    const patch = volumePatchFor('shop', [vol()], liveDeployment({}), 'shop')
    expect(patch.strategy).toEqual({ type: 'Recreate', rollingUpdate: null })
  })

  it('clears an fsGroup only when we set it', () => {
    expect(volumePatchFor('shop', [], liveDeployment({}), 'shop').securityContext).toBeUndefined()
    const ours = liveDeployment({ annotations: { [FS_GROUP_ANNOTATION]: '1000' } })
    expect(volumePatchFor('shop', [], ours, 'shop').securityContext).toEqual({ fsGroup: null })
  })

  it('merges into the image patch without losing what that patch carries', () => {
    const body = deploymentPatchBody('shop', 'img:2')
    applyVolumePatch(body, volumePatchFor('shop', [vol()], liveDeployment({}), 'shop'), 'shop')
    const container = body.spec!.template.spec!.containers[0]!
    expect(container.image).toBe('img:2')
    expect(container.volumeMounts).toEqual([{ name: 'ibr-data', mountPath: '/app/data' }])
    expect(body.spec!.template.spec!.volumes).toHaveLength(1)
    expect(body.spec!.strategy).toEqual({ type: 'Recreate', rollingUpdate: null })
  })
})

describe('save-time rules', () => {
  it('validates names', () => {
    expect(VOLUME_NAME_RE.test('data')).toBe(true)
    expect(VOLUME_NAME_RE.test('uploads-2')).toBe(true)
    expect(VOLUME_NAME_RE.test('Data')).toBe(false)
    expect(VOLUME_NAME_RE.test('-data')).toBe(false)
    expect(VOLUME_NAME_RE.test('data-')).toBe(false)
    expect(VOLUME_NAME_RE.test('a'.repeat(21))).toBe(false)
  })

  it('normalizes mount paths and refuses system folders', () => {
    expect(normalizeMountPath('/app/data/')).toBe('/app/data')
    expect(normalizeMountPath('/usr/src/app/uploads')).toBe('/usr/src/app/uploads')
    expect(normalizeMountPath('/var/lib/app')).toBe('/var/lib/app')
    for (const bad of ['/', '/etc', '/etc/nginx', '/usr', '/usr/bin/x', '/proc/1', '/var/run/secrets/k', 'app/data']) {
      expect(() => normalizeMountPath(bad), bad).toThrow()
    }
    expect(() => normalizeMountPath('/app/../etc')).toThrow()
  })

  it('refuses nested and duplicate mounts, and two fsGroups', () => {
    expect(() => assertVolumeSet([like(), like({ name: 'b', mountPath: '/app/data/b' })])).toThrow(/inside/)
    expect(() => assertVolumeSet([like(), like({ name: 'b' })])).toThrow(/both mount/)
    expect(() => assertVolumeSet([like({ fsGroup: 1000 }), like({ name: 'b', mountPath: '/x', fsGroup: 2000 })])).toThrow(
      /same/,
    )
    expect(() => assertVolumeSet([like(), like({ name: 'b', mountPath: '/app/database' })])).not.toThrow()
  })

  it('pins a single-node disk to one instance, from either side', () => {
    expect(() => assertSingleInstance([like()], { instances: 2, autoscale: false })).toThrow(/exactly 1 instance/)
    expect(() => assertSingleInstance([like()], { instances: 1, autoscale: true })).toThrow()
    expect(() => assertSingleInstance([like()], { instances: 1, autoscale: false })).not.toThrow()
    expect(() => assertSingleInstance([like()], { instances: 0, autoscale: false })).not.toThrow()
    expect(() => assertSingleInstance([like({ accessMode: 'ReadWriteMany' })], { instances: 5, autoscale: true })).not.toThrow()
  })

  it('refuses two-version deploys with a single-node disk', () => {
    expect(() => assertStrategy([like()], 'canary', null)).toThrow()
    expect(() => assertStrategy([like()], 'blue_green', null)).toThrow()
    expect(() => assertStrategy([like()], 'rolling', 'gradual')).toThrow(/gradual/)
    expect(() => assertStrategy([like()], 'rolling', 'rolling')).not.toThrow()
    expect(() => assertStrategy([like({ accessMode: 'ReadWriteMany' })], 'canary', null)).not.toThrow()
  })

  const classes: StorageClassInfo[] = [
    { name: 'standard', isDefault: true, allowVolumeExpansion: true, provisioner: 'ebs.csi.aws.com' },
    { name: 'fixed', isDefault: false, allowVolumeExpansion: false, provisioner: 'local' },
  ]

  it('needs a default class, or a class that exists', () => {
    expect(checkAgainstCluster(like(), null, classes)).toEqual([])
    expect(() => checkAgainstCluster(like(), null, [classes[1]!])).toThrow(/no default storage class/)
    expect(() => checkAgainstCluster(like({ storageClass: 'nope' }), null, classes)).toThrow(/no storage class called/)
  })

  it('only grows, only where the class allows, and never changes class', () => {
    expect(() => checkAgainstCluster(like({ sizeGb: 5 }), { sizeGb: 10, storageClass: null }, classes)).toThrow(/only grow/)
    expect(checkAgainstCluster(like({ sizeGb: 20 }), { sizeGb: 10, storageClass: null }, classes)).toEqual([])
    expect(() =>
      checkAgainstCluster(like({ sizeGb: 20, storageClass: 'fixed' }), { sizeGb: 10, storageClass: 'fixed' }, classes),
    ).toThrow(/does not allow/)
    expect(() => checkAgainstCluster(like({ storageClass: 'fixed' }), { sizeGb: 10, storageClass: null }, classes)).toThrow(
      /keeps the storage class/,
    )
  })

  it('never flips a disk between shared and single-node', () => {
    expect(() =>
      checkAgainstCluster(like({ accessMode: 'ReadWriteMany' }), { sizeGb: 10, storageClass: null, accessMode: 'ReadWriteOnce' }, classes),
    ).toThrow(/shared or single-node/)
  })

  it('warns rather than refuses when the cluster cannot be read, and for shared disks', () => {
    expect(checkAgainstCluster(like(), null, null)).toHaveLength(1)
    expect(checkAgainstCluster(like({ accessMode: 'ReadWriteMany' }), null, classes)[0]).toMatch(/ReadWriteMany/)
  })
})

describe('explainVolume (S3)', () => {
  const claim = (over: Partial<{ phase: string; storageClass: string | null; conditions: string[] }> = {}) => ({
    name: 'shop-data',
    phase: 'Pending',
    storageClass: null,
    conditions: [],
    ...over,
  })
  const ev = (over: Partial<EventLike>): EventLike => ({
    reason: '',
    message: '',
    kind: 'PersistentVolumeClaim',
    name: 'shop-data',
    at: '2026-12-03T10:00:00Z',
    ...over,
  })
  const run = (over: Partial<Parameters<typeof explainVolume>[0]> = {}) =>
    explainVolume({
      volume: { name: 'data', accessMode: 'ReadWriteOnce' },
      claim: claim(),
      events: [],
      podNames: new Set(['shop-7d9-abc']),
      hasDefaultClass: true,
      provisioner: 'rancher.io/local-path',
      ...over,
    })

  it('is silent for a bound disk with nothing wrong, and for a claim not created yet', () => {
    expect(run({ claim: claim({ phase: 'Bound' }) })).toBeNull()
    expect(run({ claim: null })).toBeNull()
  })

  it('names a missing default class before anything else', () => {
    expect(run({ hasDefaultClass: false })?.code).toBe('no_default_class')
    // an explicit class does not need a default
    expect(run({ hasDefaultClass: false, claim: claim({ storageClass: 'fast' }) })?.code).toBe('waiting_for_provisioner')
  })

  it('reads ProvisioningFailed into class-not-found, quota, or the provider’s own words', () => {
    expect(
      run({
        claim: claim({ storageClass: 'fast' }),
        events: [ev({ reason: 'ProvisioningFailed', message: 'storageclass.storage.k8s.io "fast" not found' })],
      })?.code,
    ).toBe('class_not_found')
    expect(
      run({ events: [ev({ reason: 'ProvisioningFailed', message: 'persistentvolumeclaims "shop-data" is forbidden: exceeded quota: storage' })] })
        ?.code,
    ).toBe('quota')
    const other = run({ events: [ev({ reason: 'ProvisioningFailed', message: 'rpc error: AccessDenied' })] })
    expect(other?.code).toBe('provisioning_failed')
    expect(other?.detail).toBe('rpc error: AccessDenied')
  })

  it('treats WaitForFirstConsumer as normal, not as a problem', () => {
    const p = run({ events: [ev({ reason: 'WaitForFirstConsumer', message: 'waiting for first consumer to be created' })] })
    expect(p?.code).toBe('waiting_for_pod')
    expect(p?.severity).toBe('info')
  })

  it('names the provisioner it is waiting on', () => {
    expect(run()?.title).toContain('rancher.io/local-path')
  })

  it('reads a Multi-Attach error on one of the app’s pods', () => {
    const p = run({
      claim: claim({ phase: 'Bound' }),
      events: [
        ev({
          kind: 'Pod',
          name: 'shop-7d9-abc',
          reason: 'FailedAttachVolume',
          message: 'Multi-Attach error for volume "pvc-1" Volume is already used by pod(s) shop-6c8-xyz (claim shop-data)',
        }),
      ],
    })
    expect(p?.code).toBe('multi_attach')
    expect(p?.fix).toMatch(/one copy at a time/)
  })

  it('ignores another app’s pod events', () => {
    expect(
      run({
        claim: claim({ phase: 'Bound' }),
        events: [ev({ kind: 'Pod', name: 'other-1', reason: 'FailedMount', message: 'MountVolume failed for ibr-data' })],
      }),
    ).toBeNull()
  })

  it('reports a lost volume and a pending resize', () => {
    expect(run({ claim: claim({ phase: 'Lost' }) })?.severity).toBe('error')
    expect(run({ claim: claim({ phase: 'Bound', conditions: ['FileSystemResizePending'] }) })?.code).toBe('resize_pending')
  })
})

describe('failure catalog over the driver’s storage lines (S3)', () => {
  const causeOf = (line: string): string | undefined =>
    [...BUILTIN_FAILURE_RULES]
      .sort((a, b) => b.priority - a.priority)
      .find((r) => new RegExp(r.matcher.pattern, r.matcher.flags ?? '').test(line))?.cause
  const lineFor = (problem: Omit<VolumeProblem, 'severity'>, severity: VolumeProblem['severity'] = 'error') =>
    problemLogLines(new Map([['data', { ...problem, severity }]]))[0]!

  it('matches each kind of disk failure to its own rule, ahead of every generic one', () => {
    const cases: Array<[Parameters<typeof explainVolume>[0], string]> = []
    const make = (over: Partial<Parameters<typeof explainVolume>[0]>): Parameters<typeof explainVolume>[0] => ({
      volume: { name: 'data', accessMode: 'ReadWriteOnce' },
      claim: { name: 'shop-data', phase: 'Pending', storageClass: null, conditions: [] },
      events: [],
      podNames: new Set(['shop-1']),
      hasDefaultClass: true,
      provisioner: null,
      ...over,
    })
    cases.push([make({ hasDefaultClass: false }), 'storage_no_class'])
    cases.push([
      make({
        claim: { name: 'shop-data', phase: 'Pending', storageClass: 'fast', conditions: [] },
        events: [{ reason: 'ProvisioningFailed', message: 'storageclass.storage.k8s.io "fast" not found', kind: 'PersistentVolumeClaim', name: 'shop-data', at: 'x' }],
      }),
      'storage_no_class',
    ])
    cases.push([
      make({ events: [{ reason: 'ProvisioningFailed', message: 'AccessDenied', kind: 'PersistentVolumeClaim', name: 'shop-data', at: 'x' }] }),
      'storage_provisioning_failed',
    ])
    cases.push([
      make({
        claim: { name: 'shop-data', phase: 'Bound', storageClass: null, conditions: [] },
        events: [{ reason: 'FailedAttachVolume', message: 'Multi-Attach error for volume "pvc-1" (shop-data)', kind: 'Pod', name: 'shop-1', at: 'x' }],
      }),
      'storage_multi_attach',
    ])
    cases.push([
      make({
        claim: { name: 'shop-data', phase: 'Bound', storageClass: null, conditions: [] },
        events: [{ reason: 'FailedMount', message: 'MountVolume.SetUp failed for volume "ibr-data": timed out', kind: 'Pod', name: 'shop-1', at: 'x' }],
      }),
      'storage_mount_failed',
    ])
    for (const [input, cause] of cases) {
      const problem = explainVolume(input)!
      const line = lineFor(problem, problem.severity)
      // the driver appends the first line to the rollout error, which the catalog also reads
      expect(causeOf(line), line).toBe(cause)
      expect(causeOf(`rollout of shop timed out after 300000ms — ${line}`), line).toBe(cause)
    }
  })

  it('matches the driver’s refusal of a claim it did not create', () => {
    expect(
      causeOf(foreignClaimReason({ metadata: { name: 'shop-data', labels: {} } }, vol())!),
    ).toBe('storage_foreign_claim')
  })

  it('never writes an informational state into the log', () => {
    expect(
      problemLogLines(new Map([['data', { code: 'waiting_for_pod', severity: 'info', title: 't', fix: 'f', detail: null } as VolumeProblem]])),
    ).toEqual([])
  })
})
