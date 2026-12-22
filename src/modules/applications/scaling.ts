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
import { appEnvironments, appScaling, applications } from '../../db/schema/applications.js'
import { servicesDeploy } from '../../db/schema/deployments.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { kubeClientFor } from '../deployments/drivers.js'
import { applyResilience } from '../deployments/resilience.js'
import { resilienceEnabled } from './resilience.js'
import type { DeployEnvironment, DrainConfig, TargetSecrets } from '../deployments/schemas.js'
import { instanceResourcesSchema, type InstanceResources } from './schemas.js'
import { assertSingleInstance } from './storage-rules.js'
import { volumeLikesFor } from './storage.js'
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
  /** the container's resources as the cluster wrote them — raw quantities, e.g. "250m", "512Mi" */
  resources: { cpuRequest: string | null; memoryRequest: string | null; memoryLimit: string | null }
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

/** A stored value that no longer parses reads as "not set", never as a half-applied request. */
export function resourcesOf(row: AppScalingRow | null): InstanceResources | null {
  const parsed = instanceResourcesSchema.safeParse(row?.resources)
  return parsed.success ? parsed.data : null
}

/** The `resources` block of a container, in the quantities Kubernetes reads. */
export function containerResources(r: InstanceResources): {
  requests: Record<string, string>
  limits?: Record<string, string>
} {
  return {
    requests: { cpu: `${r.cpuMillis}m`, memory: `${r.memoryMb}Mi` },
    ...(r.memoryLimitMb !== null ? { limits: { memory: `${r.memoryLimitMb}Mi` } } : {}),
  }
}

/**
 * The requests for the application a deploy service belongs to, for the deploy
 * driver: a Deployment it creates, or one somebody recreated, must come up with
 * the same requests the Scaling tab shows.
 */
export async function resourcesForService(serviceId: string, slot: DeployEnvironment): Promise<InstanceResources | null> {
  const [row] = await db
    .select({ scaling: appScaling })
    .from(applications)
    .innerJoin(appEnvironments, and(eq(appEnvironments.appId, applications.id), eq(appEnvironments.slot, slot)))
    .innerJoin(
      appScaling,
      and(eq(appScaling.appId, applications.id), eq(appScaling.environmentId, appEnvironments.id)),
    )
    .where(eq(applications.serviceId, serviceId))
    .limit(1)
  return resourcesOf(row?.scaling ?? null)
}

export async function saveScaling(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  intent: ScalingIntent,
  /** undefined = leave the stored value alone */
  resources?: InstanceResources | null,
): Promise<AppScalingRow> {
  validateIntent(intent)
  // docs/APP_STORAGE.md §4 — the other side of the disk rule: a single-node disk
  // pins the environment at one instance, whichever screen is saved second
  assertSingleInstance(await volumeLikesFor(app.id, environment.id), intent)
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
      resources: resources ?? null,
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
        ...(resources !== undefined ? { resources } : {}),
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
  /**
   * undefined = not part of this save. A value is patched onto the container;
   * null removes what this screen wrote. Either one changes the pod template,
   * so the instances are replaced one at a time — and only when it differs from
   * what the cluster already has, so saving an unchanged form restarts nothing.
   */
  resources?: InstanceResources | null,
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

  let restarted = ''
  if (resources !== undefined) {
    const dep = await apps.readNamespacedDeployment({ name: ctx.deploymentName, namespace: ctx.namespace })
    const containers = dep.spec?.template.spec?.containers ?? []
    const container = containers.find((c) => c.name === ctx.containerName) ?? containers[0]
    if (!container) throw errors.badRequest('no_container', `Deployment ${ctx.deploymentName} has no containers`)
    const live = container.resources ?? {}
    const want: Partial<ReturnType<typeof containerResources>> = resources ? containerResources(resources) : {}
    const same =
      JSON.stringify(sortKeys(live.requests)) === JSON.stringify(sortKeys(want.requests)) &&
      JSON.stringify(sortKeys(live.limits)) === JSON.stringify(sortKeys(want.limits))
    if (!same) {
      // strategic merge MERGES maps, so a key we no longer set (a dropped memory
      // limit) has to be removed by name with an explicit null
      const cleared = (now: Record<string, string> | undefined, next: Record<string, string> | undefined) => ({
        ...Object.fromEntries(Object.keys(now ?? {}).map((k) => [k, null])),
        ...(next ?? {}),
      })
      await apps.patchNamespacedDeployment(
        {
          name: ctx.deploymentName,
          namespace: ctx.namespace,
          body: {
            spec: {
              template: {
                spec: {
                  containers: [
                    {
                      name: container.name,
                      resources: { requests: cleared(live.requests, want.requests), limits: cleared(live.limits, want.limits) },
                    },
                  ],
                },
              },
            },
          },
        },
        strategicMerge,
      )
      restarted = resources
        ? ` Each instance now requests ${resources.cpuMillis}m CPU and ${resources.memoryMb} MB; instances are being replaced one at a time.`
        : ' Resource requests removed; instances are being replaced one at a time.'
    }
  }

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
      message: `Autoscaling between ${intent.minInstances} and ${intent.maxInstances} instances at ${intent.cpuTargetPct}% CPU.${restarted}${await resilienceAfterScaling(kc, ctx, app, environment)}`,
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
    message: `Running ${intent.instances} instance${intent.instances === 1 ? '' : 's'}.${restarted}${await resilienceAfterScaling(kc, ctx, app, environment)}`,
  }
}

/**
 * R1 — a change in copy count changes whether a disruption budget is safe, and a
 * second copy is only worth it on another server. Best-effort: the scale itself
 * already happened, and a cluster role without poddisruptionbudgets must not
 * turn that into an error.
 */
async function resilienceAfterScaling(
  kc: ReturnType<typeof kubeClientFor>,
  ctx: AppDeployContext,
  app: ApplicationRow,
  environment: AppEnvironmentRow,
): Promise<string> {
  try {
    const r = await applyResilience(kc, ctx.namespace, ctx.deploymentName, resilienceEnabled(app, environment.id))
    const budget = r.budget && (r.budget.state === 'created' || r.budget.state === 'removed') ? ` ${capital(r.budget.message)}.` : ''
    return `${r.message ? ` ${r.message}` : ''}${budget}`
  } catch {
    return ''
  }
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

const sortKeys = (m: Record<string, string> | undefined): Array<[string, string]> =>
  Object.entries(m ?? {}).sort(([a], [b]) => a.localeCompare(b))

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

    const containers = deployment.spec?.template.spec?.containers ?? []
    const container = containers.find((c) => c.name === ctx.containerName) ?? containers[0]
    return {
      replicas: deployment.spec?.replicas ?? null,
      readyReplicas: deployment.status?.readyReplicas ?? 0,
      resources: {
        cpuRequest: container?.resources?.requests?.cpu ?? null,
        memoryRequest: container?.resources?.requests?.memory ?? null,
        memoryLimit: container?.resources?.limits?.memory ?? null,
      },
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
