import { CoreV1Api, StorageV1Api, type V1PersistentVolumeClaim } from '@kubernetes/client-node'
import { and, asc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, appScaling, appVolumes, applications } from '../../db/schema/applications.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { kubeClientFor } from '../deployments/drivers.js'
import type { DeployEnvironment, TargetSecrets } from '../deployments/schemas.js'
import {
  APP_ID_LABEL,
  SLOT_LABEL,
  VOLUME_LABEL,
  claimNameFor,
  diagnoseVolumes,
  quantityToGb,
  type VolumeProblem,
  type VolumeUsage,
  type VolumeAccessMode,
  type WorkloadVolume,
} from '../deployments/volumes.js'
import {
  assertSingleInstance,
  assertStrategy,
  assertVolumeSet,
  checkAgainstCluster,
  type StorageClassInfo,
  type VolumeLike,
} from './storage-rules.js'
import { resolveAppTarget, type AppDeployContext, type ApplicationRow, type AppEnvironmentRow } from './service.js'

/**
 * docs/APP_STORAGE.md — persistent disks for an application's environments.
 *
 * `app_volumes` is the intent; the claim is the fact. Saving never touches the
 * cluster except to READ it (classes, the claim as it is) — the disk is created,
 * grown and mounted by the next deploy, the way a start-command change is, so
 * there is one path that writes a workload and not two that can disagree.
 */

export type AppVolumeRow = typeof appVolumes.$inferSelect

export interface VolumeInput {
  mountPath: string
  sizeGb: number
  storageClass: string | null
  accessMode: VolumeAccessMode
  fsGroup: number | null
}

export interface LiveClaim {
  claimName: string
  /** the volume name from its label */
  volume: string
  phase: string
  /** what the claim asked for */
  requestedGb: number | null
  /** what the cluster provided — null until bound */
  capacityGb: number | null
  storageClass: string | null
  accessModes: string[]
}

const toLike = (row: AppVolumeRow): VolumeLike => ({
  name: row.name,
  mountPath: row.mountPath,
  sizeGb: row.sizeGb,
  storageClass: row.storageClass,
  accessMode: row.accessMode as VolumeAccessMode,
  fsGroup: row.fsGroup,
})

export const serializeVolume = (row: AppVolumeRow) => ({
  id: row.id,
  environmentId: row.environmentId,
  name: row.name,
  mountPath: row.mountPath,
  sizeGb: row.sizeGb,
  storageClass: row.storageClass,
  accessMode: row.accessMode as VolumeAccessMode,
  fsGroup: row.fsGroup,
  appliedAt: row.appliedAt,
  lastError: row.lastError,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

// ---- rows ---------------------------------------------------------------------------------

export async function listVolumes(app: ApplicationRow, environmentId: string): Promise<AppVolumeRow[]> {
  return db
    .select()
    .from(appVolumes)
    .where(
      and(
        eq(appVolumes.workspaceId, app.workspaceId),
        eq(appVolumes.appId, app.id),
        eq(appVolumes.environmentId, environmentId),
      ),
    )
    .orderBy(asc(appVolumes.createdAt))
}

/** Volumes as the scaling side needs them — no cluster, no app row. */
export async function volumeLikesFor(appId: string, environmentId: string): Promise<VolumeLike[]> {
  const rows = await db
    .select()
    .from(appVolumes)
    .where(and(eq(appVolumes.appId, appId), eq(appVolumes.environmentId, environmentId)))
  return rows.map(toLike)
}

/**
 * What the deploy runner hands the driver. `undefined` when the service belongs
 * to no Application (the driver then leaves volumes alone); an empty list when
 * it does and this environment has no disks, so a detached disk is unmounted.
 */
export async function volumesForService(serviceId: string, slot: DeployEnvironment): Promise<WorkloadVolume[] | undefined> {
  const [app] = await db.select().from(applications).where(eq(applications.serviceId, serviceId)).limit(1)
  if (!app) return undefined
  const [environment] = await db
    .select()
    .from(appEnvironments)
    .where(and(eq(appEnvironments.appId, app.id), eq(appEnvironments.slot, slot)))
    .orderBy(asc(appEnvironments.order))
    .limit(1)
  if (!environment) return []
  const rows = await listVolumes(app, environment.id)
  return rows.map((row) => ({ ...toLike(row), appId: app.id, slot: environment.slot }))
}

// ---- the cluster (reads only) -------------------------------------------------------------

async function kubeFor(ctx: AppDeployContext) {
  const secrets = (await vault.getAll('deployment', ctx.target.id)) as TargetSecrets
  return kubeClientFor(ctx.target, secrets)
}

/** null when the environment does not run on Kubernetes. */
async function kubeContext(app: ApplicationRow, environment: AppEnvironmentRow): Promise<AppDeployContext | null> {
  const ctx = await resolveAppTarget(app, environment)
  return ctx.target.type === 'kubernetes' ? ctx : null
}

export async function readStorageClasses(ctx: AppDeployContext): Promise<StorageClassInfo[]> {
  const kc = await kubeFor(ctx)
  const list = await kc.makeApiClient(StorageV1Api).listStorageClass()
  return list.items.map((sc) => ({
    name: sc.metadata?.name ?? '',
    isDefault:
      sc.metadata?.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true' ||
      sc.metadata?.annotations?.['storageclass.beta.kubernetes.io/is-default-class'] === 'true',
    allowVolumeExpansion: sc.allowVolumeExpansion === true,
    provisioner: sc.provisioner,
  }))
}

const liveOf = (pvc: V1PersistentVolumeClaim): LiveClaim => ({
  claimName: pvc.metadata?.name ?? '',
  volume: pvc.metadata?.labels?.[VOLUME_LABEL] ?? '',
  phase: pvc.status?.phase ?? 'Unknown',
  requestedGb: quantityToGb(pvc.spec?.resources?.requests?.storage),
  capacityGb: quantityToGb(pvc.status?.capacity?.storage),
  storageClass: pvc.spec?.storageClassName ?? null,
  accessModes: pvc.spec?.accessModes ?? [],
})

/** Every claim Ibrahim made for this app + environment, found by label, not by name. */
async function readClaims(ctx: AppDeployContext, app: ApplicationRow, slot: string): Promise<V1PersistentVolumeClaim[]> {
  const kc = await kubeFor(ctx)
  const list = await kc.makeApiClient(CoreV1Api).listNamespacedPersistentVolumeClaim({
    namespace: ctx.namespace,
    labelSelector: `app.kubernetes.io/managed-by=ibrahim,${APP_ID_LABEL}=${app.id},${SLOT_LABEL}=${slot}`,
  })
  return list.items
}

export interface StorageView {
  /** false = the environment's target is not Kubernetes; disks cannot be added */
  supported: boolean
  reason: string | null
  volumes: Array<
    ReturnType<typeof serializeVolume> & {
      live: LiveClaim | null
      /** S3 — why the disk is not ready, in one sentence; null = nothing wrong (or unknown) */
      problem: VolumeProblem | null
      /** S3 — from the kubelet; null = not reported, never 0 */
      usage: VolumeUsage | null
    }
  >
  /** why usage is missing, when it is */
  usageNote: string | null
  /** claims still in the cluster for disks that were detached — the data is kept */
  detached: LiveClaim[]
  /** null = the cluster could not be read */
  classes: StorageClassInfo[] | null
  /** the claim name each disk gets, so a human can find it with kubectl */
  claimPrefix: string | null
  clusterError: string | null
}

/**
 * The rows, each with its claim as the cluster has it. Best-effort on the
 * cluster side: an unreachable API server must not stop the page rendering the
 * intent, so it reads as `clusterError` and every `live` is null.
 */
export async function storageView(app: ApplicationRow, environment: AppEnvironmentRow): Promise<StorageView> {
  const rows = await listVolumes(app, environment.id)
  let ctx: AppDeployContext | null = null
  try {
    ctx = await kubeContext(app, environment)
  } catch (err) {
    return {
      supported: false,
      reason: (err as Error).message,
      volumes: rows.map((r) => ({ ...serializeVolume(r), live: null, problem: null, usage: null })),
      detached: [],
      classes: null,
      claimPrefix: null,
      clusterError: null,
      usageNote: null,
    }
  }
  if (!ctx) {
    return {
      supported: false,
      reason: 'Disks are only available when this environment deploys to a Kubernetes target.',
      volumes: rows.map((r) => ({ ...serializeVolume(r), live: null, problem: null, usage: null })),
      detached: [],
      classes: null,
      claimPrefix: null,
      clusterError: null,
      usageNote: null,
    }
  }

  let claims: V1PersistentVolumeClaim[] = []
  let classes: StorageClassInfo[] | null = null
  let clusterError: string | null = null
  try {
    ;[claims, classes] = await Promise.all([readClaims(ctx, app, environment.slot), readStorageClasses(ctx)])
  } catch (err) {
    clusterError = (err as Error).message
  }
  const byVolume = new Map(claims.map((c) => [c.metadata?.labels?.[VOLUME_LABEL] ?? '', liveOf(c)]))
  const names = new Set(rows.map((r) => r.name))
  const diagnosis =
    clusterError === null && rows.length
      ? await kubeFor(ctx)
          .then((kc) =>
            diagnoseVolumes(
              kc,
              ctx.namespace,
              ctx.deploymentName,
              rows.map((r) => ({ ...toLike(r), appId: app.id, slot: environment.slot })),
            ),
          )
          .catch(() => null)
      : null
  return {
    supported: true,
    reason: null,
    volumes: rows.map((r) => {
      const live = byVolume.get(r.name) ?? null
      return {
        ...serializeVolume(r),
        live,
        problem: diagnosis?.problems.get(r.name) ?? null,
        usage: live ? (diagnosis?.usage.get(live.claimName) ?? null) : null,
      }
    }),
    detached: [...byVolume.values()].filter((c) => !names.has(c.volume)),
    classes,
    claimPrefix: `${ctx.namespace}/${claimNameFor(ctx.deploymentName, '')}`,
    clusterError,
    usageNote: rows.length ? (diagnosis ? diagnosis.usageNote : 'Usage is not reported: the cluster could not be read.') : null,
  }
}

// ---- writes -------------------------------------------------------------------------------

export interface SaveResult {
  volume: AppVolumeRow
  created: boolean
  warnings: string[]
}

/**
 * Create or change one disk. Every §4 rule runs here, against the set of disks
 * the environment would have AFTER the save, and against the scaling row and
 * deploy strategy that would have to live with it.
 */
export async function saveVolume(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  name: string,
  input: VolumeInput,
): Promise<SaveResult> {
  const ctx = await kubeContext(app, environment)
  if (!ctx) {
    throw errors.badRequest(
      'storage_unsupported_target',
      'Disks are only available when this environment deploys to a Kubernetes target.',
    )
  }

  const rows = await listVolumes(app, environment.id)
  const previous = rows.find((r) => r.name === name) ?? null
  const next: VolumeLike = { name, ...input }
  assertVolumeSet([...rows.filter((r) => r.name !== name).map(toLike), next])

  const [scaling] = await db
    .select({ instances: appScaling.instances, autoscale: appScaling.autoscale })
    .from(appScaling)
    .where(and(eq(appScaling.appId, app.id), eq(appScaling.environmentId, environment.id)))
    .limit(1)
  assertSingleInstance([next], scaling ?? { instances: 1, autoscale: false })
  const router = environment.trafficRouter as { strategy?: string } | null
  assertStrategy([next], ctx.service.strategy, router?.strategy ?? null)

  let classes: StorageClassInfo[] | null = null
  try {
    classes = await readStorageClasses(ctx)
  } catch {
    classes = null
  }
  // a detached claim being re-attached keeps the size it already has
  let previousShape: Parameters<typeof checkAgainstCluster>[1] = previous
    ? { sizeGb: previous.sizeGb, storageClass: previous.storageClass, accessMode: previous.accessMode as VolumeAccessMode }
    : null
  if (!previous) {
    const claim = await readClaims(ctx, app, environment.slot)
      .then((all) => all.find((c) => c.metadata?.labels?.[VOLUME_LABEL] === name) ?? null)
      .catch(() => null)
    if (claim) {
      const live = liveOf(claim)
      const liveMode = live.accessModes.find((m): m is VolumeAccessMode => m === 'ReadWriteOnce' || m === 'ReadWriteMany')
      previousShape = {
        sizeGb: Math.round(live.requestedGb ?? 0),
        storageClass: live.storageClass,
        accessMode: liveMode ?? null,
      }
      // an explicit class on a re-attach must match; "default" re-attaches to what the claim has
      if (next.storageClass === null) next.storageClass = live.storageClass
    }
  }
  const warnings = checkAgainstCluster(next, previousShape, classes)

  const values = {
    mountPath: next.mountPath,
    sizeGb: next.sizeGb,
    storageClass: next.storageClass,
    accessMode: next.accessMode,
    fsGroup: next.fsGroup,
  }
  const [row] = previous
    ? await db
        .update(appVolumes)
        .set({ ...values, appliedAt: null, lastError: null, updatedAt: new Date().toISOString() })
        .where(eq(appVolumes.id, previous.id))
        .returning()
    : await db
        .insert(appVolumes)
        .values({ workspaceId: app.workspaceId, appId: app.id, environmentId: environment.id, name, ...values })
        .returning()
  if (!row) throw errors.internal('volume save failed')
  return { volume: row, created: !previous, warnings }
}

/** Detach: the row goes, the claim (and the data) stays. The next deploy unmounts it. */
export async function detachVolume(app: ApplicationRow, environment: AppEnvironmentRow, name: string): Promise<AppVolumeRow> {
  const rows = await listVolumes(app, environment.id)
  const row = rows.find((r) => r.name === name)
  if (!row) throw errors.notFound('volume', name)
  await db.delete(appVolumes).where(eq(appVolumes.id, row.id))
  return row
}

/**
 * Delete a detached disk's data. Only a claim that still carries THIS app's and
 * environment's labels is deleted — the label selector is the guard, so a claim
 * somebody else made with a similar name can never be reached from here.
 */
export async function deleteVolumeData(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  name: string,
): Promise<{ claimName: string }> {
  const rows = await listVolumes(app, environment.id)
  if (rows.some((r) => r.name === name)) {
    throw errors.conflict(
      'volume_attached',
      `Disk ${name} is still attached to this environment. Detach it and deploy first, then delete its data.`,
    )
  }
  const ctx = await kubeContext(app, environment)
  if (!ctx) throw errors.badRequest('storage_unsupported_target', 'This environment does not deploy to Kubernetes.')
  const claim = (await readClaims(ctx, app, environment.slot)).find((c) => c.metadata?.labels?.[VOLUME_LABEL] === name)
  if (!claim?.metadata?.name) throw errors.notFound('detached disk', name)
  const kc = await kubeFor(ctx)
  await kc.makeApiClient(CoreV1Api).deleteNamespacedPersistentVolumeClaim({
    name: claim.metadata.name,
    namespace: ctx.namespace,
  })
  return { claimName: claim.metadata.name }
}

/** Stamp the outcome of the deploy that applied an environment's disks. */
export async function markVolumesApplied(serviceId: string, slot: DeployEnvironment, error: string | null): Promise<void> {
  const [app] = await db.select({ id: applications.id }).from(applications).where(eq(applications.serviceId, serviceId)).limit(1)
  if (!app) return
  const envs = await db
    .select({ id: appEnvironments.id })
    .from(appEnvironments)
    .where(and(eq(appEnvironments.appId, app.id), eq(appEnvironments.slot, slot)))
  for (const env of envs) {
    await db
      .update(appVolumes)
      .set(error ? { lastError: error } : { appliedAt: new Date().toISOString(), lastError: null })
      .where(and(eq(appVolumes.appId, app.id), eq(appVolumes.environmentId, env.id)))
  }
}
