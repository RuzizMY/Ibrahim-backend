import {
  AppsV1Api,
  AutoscalingV2Api,
  PatchStrategy,
  setHeaderOptions,
  type V2HorizontalPodAutoscaler,
  type V2MetricSpec,
} from '@kubernetes/client-node'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appScaling } from '../../db/schema/applications.js'
import { servicesDeploy } from '../../db/schema/deployments.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { kubeClientFor } from '../deployments/drivers.js'
import type { DrainConfig, TargetSecrets } from '../deployments/schemas.js'
import { resolveAppTarget, type AppDeployContext, type ApplicationRow, type AppEnvironmentRow } from './service.js'

/**
 * PLAN_6 A5 — scaling (§18).
 *
 * ONE ROW, TWO RENDERINGS (§3). The simple UI moves `instances` and flips
 * `autoscale`; Advanced edits the CPU/memory targets on the same row. Nothing
 * here is a second source of truth for the cluster: `app_scaling` is the INTENT,
 * `applyScaling` renders it (HPA or replica patch), and `readLiveScaling` reads
 * back what the cluster actually did. When they disagree the UI shows both,
 * because a silent "3 instances" over a cluster running 1 is a lie.
 *
 * Non-Kubernetes targets are told the truth rather than being pretended at: an
 * ssh target runs one container from a `docker run` line, and multiplying that
 * needs an orchestrator the user does not have yet.
 */

export type AppScalingRow = typeof appScaling.$inferSelect

export interface ScalingIntent {
  instances: number
  autoscale: boolean
  minInstances: number
  maxInstances: number
  cpuTargetPct: number
  memoryTargetPct: number | null
}

export interface ApplyResult {
  applied: boolean
  message: string
  /** what the cluster was asked for — `replicas` or `hpa` */
  mode: 'replicas' | 'hpa' | 'none'
}

export interface LiveScaling {
  replicas: number | null
  readyReplicas: number | null
  /** null when no HPA exists for this app */
  hpa: { min: number; max: number; current: number | null; desired: number | null; cpuTargetPct: number | null } | null
}

/** Named the same as the pull secret is: predictable, so a human can find it. */
export const hpaNameFor = (deploymentName: string): string => `${deploymentName}-ibrahim`

const strategicMerge = setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch)

const DEFAULT_INTENT: ScalingIntent = {
  instances: 1,
  autoscale: false,
  minInstances: 1,
  maxInstances: 3,
  cpuTargetPct: 70,
  memoryTargetPct: null,
}

// ---- the row -------------------------------------------------------------------------------

export async function loadScaling(app: ApplicationRow, environmentId: string): Promise<AppScalingRow | null> {
  const [row] = await db
    .select()
    .from(appScaling)
    .where(
      and(
        eq(appScaling.appId, app.id),
        eq(appScaling.environmentId, environmentId),
        eq(appScaling.workspaceId, app.workspaceId),
      ),
    )
    .limit(1)
  return row ?? null
}

export const intentOf = (row: AppScalingRow | null): ScalingIntent =>
  row
    ? {
        instances: row.instances,
        autoscale: row.autoscale,
        minInstances: row.minInstances,
        maxInstances: row.maxInstances,
        cpuTargetPct: row.cpuTargetPct,
        memoryTargetPct: row.memoryTargetPct,
      }
    : { ...DEFAULT_INTENT }

/**
 * Reject impossible combinations before they reach the cluster: an HPA with
 * max < min is rejected by the API server with a message nobody can act on.
 */
export function validateIntent(intent: ScalingIntent): void {
  if (intent.autoscale && intent.maxInstances < intent.minInstances) {
    throw errors.badRequest('invalid_range', 'Maximum instances must be at least the minimum')
  }
  if (intent.autoscale && intent.minInstances < 1) {
    throw errors.badRequest('invalid_range', 'Minimum instances must be at least 1')
  }
}

export async function saveScaling(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  intent: ScalingIntent,
): Promise<AppScalingRow> {
  validateIntent(intent)
  const [row] = await db
    .insert(appScaling)
    .values({
      workspaceId: app.workspaceId,
      appId: app.id,
      environmentId: environment.id,
      instances: intent.instances,
      autoscale: intent.autoscale,
      minInstances: intent.minInstances,
      maxInstances: intent.maxInstances,
      cpuTargetPct: intent.cpuTargetPct,
      memoryTargetPct: intent.memoryTargetPct,
    })
    .onConflictDoUpdate({
      target: [appScaling.appId, appScaling.environmentId],
      set: {
        instances: intent.instances,
        autoscale: intent.autoscale,
        minInstances: intent.minInstances,
        maxInstances: intent.maxInstances,
        cpuTargetPct: intent.cpuTargetPct,
        memoryTargetPct: intent.memoryTargetPct,
        updatedAt: new Date().toISOString(),
      },
    })
    .returning()
  if (!row) throw errors.internal('scaling upsert failed')
  return row
}

// ---- rendering it onto the cluster ----------------------------------------------------------

async function kubeFor(ctx: AppDeployContext) {
  const secrets = (await vault.getAll('deployment', ctx.target.id)) as TargetSecrets
  return kubeClientFor(ctx.target, secrets)
}

/** The §18 HPA, built from the same row the stepper edits. */
export function hpaManifest(ctx: AppDeployContext, intent: ScalingIntent): V2HorizontalPodAutoscaler {
  const metrics: V2MetricSpec[] = [
    {
      type: 'Resource',
      resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: intent.cpuTargetPct } },
    },
  ]
  if (intent.memoryTargetPct) {
    metrics.push({
      type: 'Resource',
      resource: { name: 'memory', target: { type: 'Utilization', averageUtilization: intent.memoryTargetPct } },
    })
  }
  return {
    apiVersion: 'autoscaling/v2',
    kind: 'HorizontalPodAutoscaler',
    metadata: {
      name: hpaNameFor(ctx.deploymentName),
      namespace: ctx.namespace,
      labels: { 'app.kubernetes.io/managed-by': 'ibrahim' },
    },
    spec: {
      scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: ctx.deploymentName },
      minReplicas: intent.minInstances,
      maxReplicas: intent.maxInstances,
      metrics,
    },
  }
}

/**
 * Apply the intent. Autoscale on → the HPA owns `replicas` and we must NOT patch
 * it (the two would fight every reconcile loop). Autoscale off → delete the HPA
 * first, then set replicas, in that order for the same reason.
 */
export async function applyScaling(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  intent: ScalingIntent,
): Promise<ApplyResult> {
  validateIntent(intent)
  const ctx = await resolveAppTarget(app, environment)

  if (ctx.target.type !== 'kubernetes') {
    return {
      applied: false,
      mode: 'none',
      message: `A ${ctx.target.type} target runs one container of this application. Move it to a Kubernetes target to run several.`,
    }
  }

  const kc = await kubeFor(ctx)
  const apps = kc.makeApiClient(AppsV1Api)
  const autoscaling = kc.makeApiClient(AutoscalingV2Api)
  const name = hpaNameFor(ctx.deploymentName)

  if (intent.autoscale) {
    const body = hpaManifest(ctx, intent)
    try {
      await autoscaling.createNamespacedHorizontalPodAutoscaler({ namespace: ctx.namespace, body })
    } catch {
      // already there — replace so a lowered max takes effect immediately
      await autoscaling.replaceNamespacedHorizontalPodAutoscaler({ name, namespace: ctx.namespace, body })
    }
    return {
      applied: true,
      mode: 'hpa',
      message: `Autoscaling between ${intent.minInstances} and ${intent.maxInstances} instances at ${intent.cpuTargetPct}% CPU.`,
    }
  }

  // an HPA left behind would immediately undo the replica count below
  await autoscaling
    .deleteNamespacedHorizontalPodAutoscaler({ name, namespace: ctx.namespace })
    .catch(() => undefined)
  await apps.patchNamespacedDeployment(
    { name: ctx.deploymentName, namespace: ctx.namespace, body: { spec: { replicas: intent.instances } } },
    strategicMerge,
  )
  return {
    applied: true,
    mode: 'replicas',
    message: `Running ${intent.instances} instance${intent.instances === 1 ? '' : 's'}.`,
  }
}

/** Record the outcome on the row so the UI can say "applied 2 minutes ago". */
export async function markApplied(rowId: string, result: ApplyResult, error?: string): Promise<void> {
  await db
    .update(appScaling)
    .set({
      appliedAt: result.applied ? new Date().toISOString() : null,
      lastError: error ?? null,
    })
    .where(eq(appScaling.id, rowId))
}

/**
 * What the cluster is actually running. Best-effort by design: an unreachable
 * cluster must not stop the settings page from rendering the intent.
 */
export async function readLiveScaling(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<LiveScaling | null> {
  let ctx: AppDeployContext
  try {
    ctx = await resolveAppTarget(app, environment)
  } catch {
    return null
  }
  if (ctx.target.type !== 'kubernetes') return null

  try {
    const kc = await kubeFor(ctx)
    const deployment = await kc
      .makeApiClient(AppsV1Api)
      .readNamespacedDeployment({ name: ctx.deploymentName, namespace: ctx.namespace })
    const hpa = await kc
      .makeApiClient(AutoscalingV2Api)
      .readNamespacedHorizontalPodAutoscaler({ name: hpaNameFor(ctx.deploymentName), namespace: ctx.namespace })
      .catch(() => null)

    return {
      replicas: deployment.spec?.replicas ?? null,
      readyReplicas: deployment.status?.readyReplicas ?? 0,
      hpa: hpa
        ? {
            min: hpa.spec?.minReplicas ?? 1,
            max: hpa.spec?.maxReplicas ?? 1,
            current: hpa.status?.currentReplicas ?? null,
            desired: hpa.status?.desiredReplicas ?? null,
            cpuTargetPct:
              hpa.spec?.metrics?.find((m) => m.resource?.name === 'cpu')?.resource?.target?.averageUtilization ?? null,
          }
        : null,
    }
  } catch {
    return null
  }
}

// ---- PLAN_11 R3 §29: graceful shutdown ------------------------------------------------

/**
 * Drain lives on the deployable service, not on `app_scaling`: it describes how
 * the workload shuts down, which is a property of the service and not of one
 * environment's replica count. It is surfaced beside scaling because that is
 * where someone asking "why did my deploy drop requests" goes looking.
 */
export async function loadDrain(app: ApplicationRow): Promise<DrainConfig> {
  if (!app.serviceId) return null
  const [row] = await db
    .select({ drain: servicesDeploy.drain })
    .from(servicesDeploy)
    .where(and(eq(servicesDeploy.id, app.serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
    .limit(1)
  return (row?.drain as DrainConfig) ?? null
}

/** Returns false when the application has no deployable service to configure. */
export async function saveDrain(app: ApplicationRow, drain: DrainConfig): Promise<boolean> {
  if (!app.serviceId) return false
  await db
    .update(servicesDeploy)
    .set({ drain })
    .where(and(eq(servicesDeploy.id, app.serviceId), eq(servicesDeploy.workspaceId, app.workspaceId)))
  return true
}
