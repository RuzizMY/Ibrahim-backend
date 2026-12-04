import {
  AppsV1Api,
  CoreV1Api,
  type CoreV1Event,
  PatchStrategy,
  StorageV1Api,
  setHeaderOptions,
  type KubeConfig,
  type V1Deployment,
  type V1PersistentVolumeClaim,
} from '@kubernetes/client-node'

/**
 * docs/APP_STORAGE.md — persistent disks on the kubernetes deploy path.
 *
 * Everything the driver writes is recognisable as ours, so a redeploy can tell a
 * disk it mounted from one somebody added by hand:
 *  - pod volumes are named `ibr-<name>`; anything else in `volumes` is left alone
 *    (strategic merge keys on `name`);
 *  - a claim carries `managed-by: ibrahim` + the app id + the slot + the volume
 *    name. A claim with the right NAME but not those labels is somebody else's,
 *    and the deploy refuses rather than mounting their data into our pod.
 *
 * A single-node (ReadWriteOnce) disk forces `strategy: Recreate`: a rolling update
 * starts the new pod before stopping the old one, and if the scheduler puts it on
 * another node it waits forever on an attach the old pod still holds. The switch
 * is marked with an annotation so it is undone only when WE made it.
 */

export type VolumeAccessMode = 'ReadWriteOnce' | 'ReadWriteMany'

export interface WorkloadVolume {
  /** the volume's own name, `[a-z0-9-]` — not the claim name */
  name: string
  mountPath: string
  sizeGb: number
  /** null = the cluster's default StorageClass */
  storageClass: string | null
  accessMode: VolumeAccessMode
  fsGroup: number | null
  /** the application the claim must belong to */
  appId: string
  /** the environment slot — staging never mounts production's disk */
  slot: string
}

export const POD_VOLUME_PREFIX = 'ibr-'
export const RECREATE_ANNOTATION = 'ibrahim.io/recreate-for-volume'
export const FS_GROUP_ANNOTATION = 'ibrahim.io/fs-group'
export const VOLUME_LABEL = 'ibrahim.io/volume'
export const APP_ID_LABEL = 'ibrahim.io/app-id'
export const SLOT_LABEL = 'ibrahim.io/env-slot'

const K8S_NAME_MAX = 63

export const podVolumeName = (name: string): string => `${POD_VOLUME_PREFIX}${name}`

/** `<deployment>-<volume>`, the deployment part trimmed so the whole fits in 63. */
export function claimNameFor(deploymentName: string, volumeName: string): string {
  const room = K8S_NAME_MAX - 1 - volumeName.length
  return `${deploymentName.slice(0, room).replace(/-+$/, '')}-${volumeName}`
}

export const claimLabels = (v: Pick<WorkloadVolume, 'name' | 'appId' | 'slot'>): Record<string, string> => ({
  'app.kubernetes.io/managed-by': 'ibrahim',
  [APP_ID_LABEL]: v.appId,
  [SLOT_LABEL]: v.slot,
  [VOLUME_LABEL]: v.name,
})

export const needsRecreate = (volumes: WorkloadVolume[]): boolean =>
  volumes.some((v) => v.accessMode === 'ReadWriteOnce')

/** One pod has one fsGroup; the save path refuses volumes that disagree, so the first set one wins. */
export const fsGroupOf = (volumes: WorkloadVolume[]): number | null =>
  volumes.find((v) => v.fsGroup !== null)?.fsGroup ?? null

export function pvcManifest(namespace: string, deploymentName: string, v: WorkloadVolume): V1PersistentVolumeClaim {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: { name: claimNameFor(deploymentName, v.name), namespace, labels: claimLabels(v) },
    spec: {
      accessModes: [v.accessMode],
      resources: { requests: { storage: `${v.sizeGb}Gi` } },
      ...(v.storageClass ? { storageClassName: v.storageClass } : {}),
    },
  }
}

/** The pod-level and container-level entries for a Deployment we CREATE. */
export function newWorkloadVolumeFields(deploymentName: string, volumes: WorkloadVolume[]) {
  const fsGroup = fsGroupOf(volumes)
  return {
    annotations: {
      ...(needsRecreate(volumes) ? { [RECREATE_ANNOTATION]: 'true' } : {}),
      ...(fsGroup !== null ? { [FS_GROUP_ANNOTATION]: String(fsGroup) } : {}),
    },
    strategy: needsRecreate(volumes) ? { type: 'Recreate' } : undefined,
    podVolumes: volumes.map((v) => ({
      name: podVolumeName(v.name),
      persistentVolumeClaim: { claimName: claimNameFor(deploymentName, v.name) },
    })),
    mounts: volumes.map((v) => ({ name: podVolumeName(v.name), mountPath: v.mountPath })),
    securityContext: fsGroup !== null ? { fsGroup } : undefined,
  }
}

export interface VolumePatch {
  /** Deployment metadata.annotations — null deletes */
  annotations: Record<string, string | null>
  /** spec.strategy, or undefined to leave it */
  strategy?: Record<string, unknown>
  /** pod spec.volumes entries, `$patch: delete` for ours that went away */
  podVolumes: Array<Record<string, unknown>>
  /** container volumeMounts, `$patch: delete` for ours that went away or moved */
  mounts: Array<Record<string, unknown>>
  /** pod securityContext, or undefined to leave it */
  securityContext?: Record<string, unknown>
}

/**
 * What to patch onto an EXISTING Deployment so it mounts exactly `volumes` of
 * ours — adding, moving and removing only `ibr-` entries — and runs the strategy
 * a single-node disk needs.
 */
export function volumePatchFor(
  deploymentName: string,
  volumes: WorkloadVolume[],
  live: V1Deployment,
  containerName: string,
): VolumePatch {
  const annotations = live.metadata?.annotations ?? {}
  const podSpec = live.spec?.template.spec
  const container = podSpec?.containers.find((c) => c.name === containerName) ?? podSpec?.containers[0]
  const wanted = new Map(volumes.map((v) => [podVolumeName(v.name), v]))

  const podVolumes: Array<Record<string, unknown>> = [
    ...(podSpec?.volumes ?? [])
      .filter((v) => v.name.startsWith(POD_VOLUME_PREFIX) && !wanted.has(v.name))
      .map((v) => ({ name: v.name, $patch: 'delete' })),
    ...volumes.map((v) => ({
      name: podVolumeName(v.name),
      persistentVolumeClaim: { claimName: claimNameFor(deploymentName, v.name) },
    })),
  ]
  const mounts: Array<Record<string, unknown>> = [
    ...(container?.volumeMounts ?? [])
      .filter((m) => m.name.startsWith(POD_VOLUME_PREFIX) && wanted.get(m.name)?.mountPath !== m.mountPath)
      .map((m) => ({ mountPath: m.mountPath, $patch: 'delete' })),
    ...volumes.map((v) => ({ name: podVolumeName(v.name), mountPath: v.mountPath })),
  ]

  const patch: VolumePatch = { annotations: {}, podVolumes, mounts }

  if (needsRecreate(volumes)) {
    // Recreate refuses a rollingUpdate block, so it is removed by name
    patch.strategy = { type: 'Recreate', rollingUpdate: null }
    patch.annotations[RECREATE_ANNOTATION] = 'true'
  } else if (annotations[RECREATE_ANNOTATION]) {
    patch.strategy = { type: 'RollingUpdate' }
    patch.annotations[RECREATE_ANNOTATION] = null
  }

  const fsGroup = fsGroupOf(volumes)
  if (fsGroup !== null) {
    patch.securityContext = { fsGroup }
    patch.annotations[FS_GROUP_ANNOTATION] = String(fsGroup)
  } else if (annotations[FS_GROUP_ANNOTATION]) {
    // only an fsGroup we set is ours to remove
    patch.securityContext = { fsGroup: null }
    patch.annotations[FS_GROUP_ANNOTATION] = null
  }
  return patch
}

/** Merge a VolumePatch into a strategic-merge Deployment patch body (mutates and returns it). */
export function applyVolumePatch(body: V1Deployment, patch: VolumePatch, containerName: string): V1Deployment {
  const b = body as unknown as {
    metadata?: { annotations?: Record<string, string | null> }
    spec: {
      strategy?: Record<string, unknown>
      template: { spec: { volumes?: unknown[]; securityContext?: unknown; containers: Array<Record<string, unknown>> } }
    }
  }
  if (Object.keys(patch.annotations).length) {
    b.metadata = { ...b.metadata, annotations: { ...b.metadata?.annotations, ...patch.annotations } }
  }
  if (patch.strategy) b.spec.strategy = patch.strategy
  const pod = b.spec.template.spec
  if (patch.podVolumes.length) pod.volumes = patch.podVolumes
  if (patch.securityContext) pod.securityContext = patch.securityContext
  if (patch.mounts.length) {
    const container = pod.containers.find((c) => c.name === containerName) ?? pod.containers[0]
    if (container) container.volumeMounts = patch.mounts
  }
  return body
}

/** "10Gi" → 10, "512Mi" → 0.5; null when the quantity is in a unit we do not compare. */
export function quantityToGb(q: string | undefined): number | null {
  if (!q) return null
  const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(q.trim())
  if (!m) return null
  const n = Number(m[1])
  const unit = m[2] ?? ''
  const factor: Record<string, number> = {
    '': 1 / 1024 ** 3,
    Ki: 1 / 1024 ** 2,
    Mi: 1 / 1024,
    Gi: 1,
    Ti: 1024,
    K: 1e3 / 1024 ** 3,
    M: 1e6 / 1024 ** 3,
    G: 1e9 / 1024 ** 3,
    T: 1e12 / 1024 ** 3,
  }
  return n * (factor[unit] ?? 0)
}

/** Why a claim with our name may not be used, or null when it is ours. */
export function foreignClaimReason(pvc: V1PersistentVolumeClaim, v: WorkloadVolume): string | null {
  const labels = pvc.metadata?.labels ?? {}
  const name = pvc.metadata?.name ?? '?'
  if (labels['app.kubernetes.io/managed-by'] !== 'ibrahim' || labels[VOLUME_LABEL] !== v.name) {
    return `PersistentVolumeClaim ${name} already exists and was not created by Ibrahim for this application — rename the disk or remove that claim`
  }
  if (labels[APP_ID_LABEL] !== v.appId) {
    return `PersistentVolumeClaim ${name} belongs to another application — rename the disk`
  }
  if (labels[SLOT_LABEL] !== v.slot) {
    return `PersistentVolumeClaim ${name} belongs to the ${labels[SLOT_LABEL] ?? 'unknown'} environment — rename the disk`
  }
  return null
}

type Log = (stream: 'system', line: string) => void

/**
 * Create every claim that is missing and grow every one that is smaller than
 * asked. Runs BEFORE the Deployment is created or patched, so the new pod never
 * starts against a claim that does not exist yet.
 */
export async function ensureVolumes(
  kc: KubeConfig,
  namespace: string,
  deploymentName: string,
  volumes: WorkloadVolume[],
  log: Log,
): Promise<void> {
  const core = kc.makeApiClient(CoreV1Api)
  for (const v of volumes) {
    const name = claimNameFor(deploymentName, v.name)
    const existing = await core.readNamespacedPersistentVolumeClaim({ name, namespace }).catch((err: unknown) => {
      const code = (err as { code?: number })?.code ?? (err as { statusCode?: number })?.statusCode
      if (code === 404) return null
      throw err
    })
    if (!existing) {
      log('system', `storage ${v.name}: creating PersistentVolumeClaim ${namespace}/${name} (${v.sizeGb} GB, ${v.accessMode}${v.storageClass ? `, class ${v.storageClass}` : ', default class'})`)
      await core.createNamespacedPersistentVolumeClaim({ namespace, body: pvcManifest(namespace, deploymentName, v) })
      continue
    }
    const foreign = foreignClaimReason(existing, v)
    if (foreign) throw new Error(foreign)

    const liveClass = existing.spec?.storageClassName ?? null
    if (v.storageClass && liveClass && liveClass !== v.storageClass) {
      log('system', `storage ${v.name}: claim uses class ${liveClass}, not ${v.storageClass} — a claim's class cannot change, keeping ${liveClass}`)
    }
    const liveGb = quantityToGb(existing.spec?.resources?.requests?.storage)
    if (liveGb !== null && liveGb < v.sizeGb) {
      log('system', `storage ${v.name}: growing ${name} from ${Math.round(liveGb * 10) / 10} GB to ${v.sizeGb} GB`)
      await core.patchNamespacedPersistentVolumeClaim(
        { name, namespace, body: { spec: { resources: { requests: { storage: `${v.sizeGb}Gi` } } } } },
        setHeaderOptions('Content-Type', PatchStrategy.MergePatch),
      )
    } else if (liveGb === null) {
      log('system', `storage ${v.name}: could not read the claim's size, left as it is`)
    }
  }
}

// ---- docs/APP_STORAGE.md S3: why a disk is not ready, and how full it is ----------------

export interface VolumeProblem {
  code:
    | 'no_default_class'
    | 'class_not_found'
    | 'quota'
    | 'provisioning_failed'
    | 'waiting_for_provisioner'
    | 'waiting_for_pod'
    | 'multi_attach'
    | 'mount_failed'
    | 'lost'
    | 'resize_pending'
  severity: 'error' | 'warn' | 'info'
  /** one sentence, no jargon */
  title: string
  /** what to do about it */
  fix: string
  /** the cluster's own words, when it said something */
  detail: string | null
}

/** The slice of a k8s Event the diagnosis reads. */
export interface EventLike {
  reason: string
  message: string
  kind: string
  name: string
  at: string
}

export interface ClaimLike {
  name: string
  phase: string
  storageClass: string | null
  /** PVC status.conditions[].type */
  conditions: string[]
}

/**
 * Pure: the claim, the events about it and about the workload's pods, and
 * whether the cluster has a default class → one plain sentence, or null when
 * nothing is wrong. The NEWEST matching event wins — a ProvisioningFailed from
 * ten minutes ago means nothing once the claim is Bound.
 */
export function explainVolume(input: {
  volume: Pick<WorkloadVolume, 'name' | 'accessMode'>
  claim: ClaimLike | null
  events: EventLike[]
  /** pod names owned by the workload */
  podNames: Set<string>
  hasDefaultClass: boolean | null
  provisioner: string | null
}): VolumeProblem | null {
  const { volume, claim } = input
  if (!claim) return null
  const newestFirst = [...input.events].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  const aboutClaim = newestFirst.filter((e) => e.kind === 'PersistentVolumeClaim' && e.name === claim.name)
  const aboutPods = newestFirst.filter(
    (e) => e.kind === 'Pod' && input.podNames.has(e.name) && (e.message.includes(claim.name) || e.message.includes(podVolumeName(volume.name))),
  )

  if (claim.phase === 'Lost') {
    return {
      code: 'lost',
      severity: 'error',
      title: `The storage behind ${volume.name} is gone`,
      fix: 'The volume this disk was bound to was deleted outside Ibrahim. Its data cannot be recovered from here; detach the disk and add a new one.',
      detail: null,
    }
  }

  if (claim.phase === 'Pending') {
    if (!claim.storageClass && input.hasDefaultClass === false) {
      return {
        code: 'no_default_class',
        severity: 'error',
        title: `${volume.name} cannot be created: the cluster has no default storage class`,
        fix: 'Mark one storage class as the default on the cluster, or detach this disk and add it again with a class picked.',
        detail: null,
      }
    }
    const failed = aboutClaim.find((e) => e.reason === 'ProvisioningFailed')
    if (failed && /storageclass[^"]*"?[\w.-]*"? not found/i.test(failed.message)) {
      return {
        code: 'class_not_found',
        severity: 'error',
        title: `${volume.name} cannot be created: its storage class${claim.storageClass ? ` ${claim.storageClass}` : ''} does not exist`,
        fix: 'Detach this disk and add it again with a class the cluster has.',
        detail: failed.message,
      }
    }
    if (failed && /exceeded quota|forbidden: exceeded/i.test(failed.message)) {
      return {
        code: 'quota',
        severity: 'error',
        title: `${volume.name} cannot be created: the namespace's storage quota is used up`,
        fix: 'Raise the ResourceQuota for storage in this namespace, or make the disk smaller.',
        detail: failed.message,
      }
    }
    if (failed) {
      return {
        code: 'provisioning_failed',
        severity: 'error',
        title: `The storage provider refused to create ${volume.name}`,
        fix: 'Read the provider’s message below — it is usually a permission, a zone, or a size the provider does not offer.',
        detail: failed.message,
      }
    }
    if (aboutClaim.some((e) => e.reason === 'WaitForFirstConsumer')) {
      return {
        code: 'waiting_for_pod',
        severity: 'info',
        title: `${volume.name} is created when the app starts`,
        fix: 'Nothing to do — this storage class waits for the pod to be scheduled so the disk lands in the same zone. Deploy to create it.',
        detail: null,
      }
    }
    return {
      code: 'waiting_for_provisioner',
      severity: 'warn',
      title: `Waiting for the storage provider${input.provisioner ? ` (${input.provisioner})` : ''} to create ${volume.name}`,
      fix: 'This normally takes seconds. If it lasts minutes, the provisioner is not running or cannot reach its backend.',
      detail: aboutClaim[0]?.message ?? null,
    }
  }

  const multi = aboutPods.find((e) => /Multi-Attach/i.test(e.message))
  if (multi) {
    return {
      code: 'multi_attach',
      severity: 'error',
      title: `${volume.name} is still attached to another copy of the app`,
      fix:
        volume.accessMode === 'ReadWriteOnce'
          ? 'A single-node disk can be used by one copy at a time. Wait for the old copy to stop, and make sure only one instance runs.'
          : 'The storage class does not actually support sharing. Use a class that supports ReadWriteMany.',
      detail: multi.message,
    }
  }
  const mount = aboutPods.find((e) => e.reason === 'FailedMount' || e.reason === 'FailedAttachVolume')
  if (mount) {
    return {
      code: 'mount_failed',
      severity: 'error',
      title: `${volume.name} could not be mounted into the app`,
      fix: 'Read the cluster’s message below. A timeout usually means the node cannot reach the storage backend.',
      detail: mount.message,
    }
  }
  if (claim.conditions.includes('FileSystemResizePending')) {
    return {
      code: 'resize_pending',
      severity: 'info',
      title: `${volume.name} has grown; the app sees the new size after it restarts`,
      fix: 'Deploy or restart the app to finish the resize.',
      detail: null,
    }
  }
  return null
}

const eventOf = (e: CoreV1Event): EventLike => ({
  reason: e.reason ?? '',
  message: e.message ?? '',
  kind: e.involvedObject?.kind ?? '',
  name: e.involvedObject?.name ?? '',
  at: String(e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? ''),
})

export interface VolumeUsage {
  usedBytes: number
  capacityBytes: number
}

export interface VolumeDiagnosis {
  problems: Map<string, VolumeProblem>
  /** keyed by claim name; absent = not reported */
  usage: Map<string, VolumeUsage>
  /** why usage is missing for every disk, when it is */
  usageNote: string | null
}

const READ_TIMEOUT_MS = 4000

function within<T>(p: Promise<T>, ms = READ_TIMEOUT_MS): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))])
}

interface StatsSummary {
  pods?: Array<{ volume?: Array<{ usedBytes?: number; capacityBytes?: number; pvcRef?: { name?: string; namespace?: string } }> }>
}

/**
 * Read everything a diagnosis needs in one pass: the claims, the namespace's
 * events, the workload's pods, the storage classes, and the kubelet's volume
 * stats on each node a pod runs on. Every read is bounded; usage is the most
 * likely to be refused (it needs `nodes/proxy`), and is reported as "not
 * reported" — never as 0%.
 */
export async function diagnoseVolumes(
  kc: KubeConfig,
  namespace: string,
  deploymentName: string,
  volumes: WorkloadVolume[],
): Promise<VolumeDiagnosis> {
  const core = kc.makeApiClient(CoreV1Api)
  const apps = kc.makeApiClient(AppsV1Api)
  const storage = kc.makeApiClient(StorageV1Api)

  const dep = await within(apps.readNamespacedDeployment({ name: deploymentName, namespace })).catch(() => null)
  const selector = dep?.spec?.selector?.matchLabels
  const [claims, events, pods, classes] = await Promise.all([
    within(core.listNamespacedPersistentVolumeClaim({ namespace })).then((l) => l.items).catch(() => []),
    within(core.listNamespacedEvent({ namespace, limit: 500 })).then((l) => l.items.map(eventOf)).catch(() => []),
    selector
      ? within(
          core.listNamespacedPod({
            namespace,
            labelSelector: Object.entries(selector)
              .map(([k, v]) => `${k}=${v}`)
              .join(','),
          }),
        )
          .then((l) => l.items)
          .catch(() => [])
      : Promise.resolve([]),
    within(storage.listStorageClass()).then((l) => l.items).catch(() => null),
  ])

  const defaultClass =
    classes?.find(
      (c) =>
        c.metadata?.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true' ||
        c.metadata?.annotations?.['storageclass.beta.kubernetes.io/is-default-class'] === 'true',
    ) ?? null
  const podNames = new Set(pods.map((p) => p.metadata?.name ?? ''))

  const problems = new Map<string, VolumeProblem>()
  for (const v of volumes) {
    const claimName = claimNameFor(deploymentName, v.name)
    const pvc = claims.find((c) => c.metadata?.name === claimName)
    const className = pvc?.spec?.storageClassName ?? null
    const problem = explainVolume({
      volume: v,
      claim: pvc
        ? {
            name: claimName,
            phase: pvc.status?.phase ?? 'Unknown',
            storageClass: className,
            conditions: (pvc.status?.conditions ?? []).map((c) => c.type),
          }
        : null,
      events,
      podNames,
      hasDefaultClass: classes ? !!defaultClass : null,
      provisioner: (className ? classes?.find((c) => c.metadata?.name === className) : defaultClass)?.provisioner ?? null,
    })
    if (problem) problems.set(v.name, problem)
  }

  const usage = new Map<string, VolumeUsage>()
  let usageNote: string | null = null
  const nodes = [...new Set(pods.map((p) => p.spec?.nodeName).filter((n): n is string => !!n))]
  if (volumes.length && !nodes.length) usageNote = 'Usage is read from a running copy of the app; none is running.'
  for (const node of nodes) {
    try {
      const raw = await within(core.connectGetNodeProxyWithPath({ name: node, path: 'stats/summary' }))
      const summary = (typeof raw === 'string' ? JSON.parse(raw) : raw) as StatsSummary
      for (const pod of summary.pods ?? []) {
        for (const vol of pod.volume ?? []) {
          const ref = vol.pvcRef
          if (ref?.namespace !== namespace || !ref.name) continue
          if (typeof vol.usedBytes !== 'number' || typeof vol.capacityBytes !== 'number') continue
          usage.set(ref.name, { usedBytes: vol.usedBytes, capacityBytes: vol.capacityBytes })
        }
      }
    } catch (err) {
      const code = (err as { code?: number })?.code
      usageNote =
        code === 403
          ? 'Usage is not reported: the cluster credential may not read node stats (nodes/proxy).'
          : 'Usage is not reported: the node’s stats could not be read.'
    }
  }
  return { problems, usage, usageNote }
}

/** The lines a failed deploy writes into its log, so the failure catalog has words to match. */
export function problemLogLines(problems: Map<string, VolumeProblem>): string[] {
  return [...problems.entries()]
    .filter(([, p]) => p.severity !== 'info')
    .map(([name, p]) => `storage ${name}: ${p.title}${p.detail ? ` — ${p.detail}` : ''}`)
}
