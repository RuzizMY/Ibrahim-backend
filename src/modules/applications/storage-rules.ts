import { posix } from 'node:path'
import { errors } from '../../lib/errors.js'
import type { VolumeAccessMode } from '../deployments/volumes.js'

/**
 * docs/APP_STORAGE.md §4 — every rule a disk must satisfy, checked when it is
 * SAVED. A deploy that would hang on an attach, a claim stuck Pending for want
 * of a default class, a resize Kubernetes refuses: each is cheaper to say on the
 * form than to discover in a rollout timeout. Pure, so the scaling side can run
 * the same check without importing the cluster code.
 */

export const VOLUME_NAME_RE = /^[a-z]([a-z0-9-]{0,18}[a-z0-9])?$/
export const MAX_VOLUMES_PER_ENVIRONMENT = 8

export interface VolumeLike {
  name: string
  mountPath: string
  sizeGb: number
  storageClass: string | null
  accessMode: VolumeAccessMode
  fsGroup: number | null
}

/** Mounting over these breaks the image (or exposes the node). Equal-only. */
const FORBIDDEN_EXACT = ['/', '/usr', '/var', '/run', '/home', '/opt', '/srv']
/** Equal to or anywhere under. */
const FORBIDDEN_TREES = [
  '/proc',
  '/sys',
  '/dev',
  '/etc',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/boot',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/local/bin',
  '/var/run/secrets',
  '/run/secrets',
]

const under = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)

/** The normalized mount path, or a 400 that says why it cannot be one. */
export function normalizeMountPath(raw: string): string {
  const path = raw.trim()
  if (!path.startsWith('/')) throw errors.badRequest('invalid_mount_path', 'The folder must be an absolute path, like /app/data')
  if (/[\s\0:]/.test(path)) throw errors.badRequest('invalid_mount_path', 'The folder may not contain spaces, colons or null bytes')
  const normalized = posix.normalize(path).replace(/\/+$/, '') || '/'
  if (normalized.split('/').includes('..')) throw errors.badRequest('invalid_mount_path', 'The folder may not contain ..')
  if (FORBIDDEN_EXACT.includes(normalized) || FORBIDDEN_TREES.some((root) => under(normalized, root))) {
    throw errors.badRequest(
      'invalid_mount_path',
      `${normalized} is a system folder — mounting a disk over it would hide what the image put there. Use a folder of the app's own, like /app/data`,
    )
  }
  return normalized
}

/** The set of disks one environment would have after a save. */
export function assertVolumeSet(volumes: VolumeLike[]): void {
  if (volumes.length > MAX_VOLUMES_PER_ENVIRONMENT) {
    throw errors.badRequest('too_many_volumes', `An environment can have at most ${MAX_VOLUMES_PER_ENVIRONMENT} disks`)
  }
  for (const a of volumes) {
    for (const b of volumes) {
      if (a === b) continue
      if (under(a.mountPath, b.mountPath)) {
        throw errors.badRequest(
          'nested_mount_path',
          a.mountPath === b.mountPath
            ? `Disks ${a.name} and ${b.name} both mount at ${a.mountPath}`
            : `Disk ${a.name} (${a.mountPath}) sits inside disk ${b.name} (${b.mountPath}); one would hide the other`,
        )
      }
    }
  }
  const groups = new Set(volumes.map((v) => v.fsGroup).filter((g) => g !== null))
  if (groups.size > 1) {
    throw errors.badRequest(
      'fs_group_conflict',
      'All disks of one environment must use the same "runs as" group — a pod has only one',
    )
  }
}

export interface ScalingLike {
  instances: number
  autoscale: boolean
}

const singleNode = (volumes: VolumeLike[]): VolumeLike | undefined =>
  volumes.find((v) => v.accessMode === 'ReadWriteOnce')

/**
 * A single-node disk can be attached to one pod's node at a time. A second copy
 * scheduled elsewhere waits forever on "Multi-Attach error", and an HPA would add
 * exactly that copy. Checked from BOTH sides: saving a disk and saving scaling.
 */
export function assertSingleInstance(volumes: VolumeLike[], scaling: ScalingLike): void {
  const disk = singleNode(volumes)
  if (!disk) return
  if (scaling.autoscale || scaling.instances > 1) {
    throw errors.conflict(
      'storage_single_instance',
      `Disk ${disk.name} can only be attached to one copy of the app at a time, so this environment runs exactly 1 instance with autoscaling off. Make the disk shared (ReadWriteMany) to run more.`,
      { volume: disk.name },
    )
  }
}

/**
 * Canary and blue/green both run two versions at once, so the second one would
 * hang on the attach. `gradual` is the environment-level name for the same thing.
 */
export function assertStrategy(
  volumes: VolumeLike[],
  serviceStrategy: string,
  environmentRolloutStrategy: string | null,
): void {
  const disk = singleNode(volumes)
  if (!disk) return
  if (serviceStrategy !== 'rolling' || environmentRolloutStrategy === 'gradual') {
    throw errors.conflict(
      'storage_strategy',
      `Disk ${disk.name} can only be attached to one copy at a time, and this app deploys by running two versions side by side (${environmentRolloutStrategy === 'gradual' ? 'gradual rollout' : serviceStrategy}). Switch to a normal deploy, or make the disk shared (ReadWriteMany).`,
      { volume: disk.name },
    )
  }
}

export interface StorageClassInfo {
  name: string
  isDefault: boolean
  allowVolumeExpansion: boolean
  provisioner: string
}

/**
 * The cluster's side: the class exists (or there is a default), and a resize is
 * a grow on a class that allows one. `classes` null = the cluster could not be
 * read; the save goes through with a warning rather than being held hostage by
 * an unreachable API server, and the deploy will say what is wrong.
 */
export function checkAgainstCluster(
  next: VolumeLike,
  previous: (Pick<VolumeLike, 'sizeGb' | 'storageClass'> & { accessMode?: VolumeAccessMode | null }) | null,
  classes: StorageClassInfo[] | null,
): string[] {
  const warnings: string[] = []
  if (previous && next.sizeGb < previous.sizeGb) {
    throw errors.badRequest(
      'storage_cannot_shrink',
      `A disk can only grow — Kubernetes cannot shrink one. It is ${previous.sizeGb} GB now.`,
    )
  }
  if (previous && previous.storageClass !== next.storageClass) {
    throw errors.badRequest(
      'storage_class_immutable',
      'A disk keeps the storage class it was created with. Add a new disk to use another class.',
    )
  }
  if (previous?.accessMode && previous.accessMode !== next.accessMode) {
    throw errors.badRequest(
      'storage_access_mode_immutable',
      'A disk keeps whether it is shared or single-node from when it was created. Add a new disk to change it.',
    )
  }
  if (!classes) {
    warnings.push('The cluster could not be read, so the storage class and resize were not checked — the next deploy will.')
    return warnings
  }
  const cls = next.storageClass
    ? classes.find((c) => c.name === next.storageClass)
    : classes.find((c) => c.isDefault)
  if (!cls) {
    throw errors.badRequest(
      next.storageClass ? 'storage_class_not_found' : 'no_default_storage_class',
      next.storageClass
        ? `The cluster has no storage class called ${next.storageClass}.`
        : `The cluster has no default storage class, so a disk would never be created. Pick one${classes.length ? ` (${classes.map((c) => c.name).join(', ')})` : ' — the cluster has none; install a storage provisioner first'}.`,
    )
  }
  if (previous && next.sizeGb > previous.sizeGb && !cls.allowVolumeExpansion) {
    throw errors.badRequest(
      'storage_not_expandable',
      `Storage class ${cls.name} does not allow disks to grow (allowVolumeExpansion is off).`,
    )
  }
  if (next.accessMode === 'ReadWriteMany') {
    warnings.push(
      `A shared disk needs a storage class that supports ReadWriteMany (NFS, CephFS, EFS, Azure Files…). If ${cls.name} (${cls.provisioner}) does not, the disk will stay pending.`,
    )
  }
  return warnings
}
