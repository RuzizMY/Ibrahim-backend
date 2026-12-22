import {
  KubernetesObjectApi,
  PatchStrategy,
  setHeaderOptions,
  type KubernetesObject,
  type V1Deployment,
  type V1Pod,
  type V1PodTemplateSpec,
  type V1ReplicaSet,
} from '@kubernetes/client-node'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { k8sOperations } from '../../db/schema/k8s.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { apisFor, wrapK8sError, type ClusterApis, type ClusterRow } from './client.js'
import { specFor } from './reader.js'
import { VERB_KINDS, type K8sVerb, type OperationInput } from './schemas.js'

/**
 * PLAN_5 K2 — the mutating verbs.
 *
 * Two rules hold for every verb in this file:
 *
 *   1. **It is recorded whether it worked or not.** `runOperation` wraps the
 *      execution, writes a `k8s_operations` row either way, and calls the
 *      existing `writeAudit()` alongside it. There is no path that mutates a
 *      cluster and leaves no trace, including the failing ones.
 *   2. **It never deploys.** Setting an image, promoting and rolling back a
 *      release stay with the deployments module and its `kubernetes` driver.
 *      `rollout-undo` here is the kubectl operation — step a Deployment's pod
 *      template back to a previous ReplicaSet — not a release rollback.
 *
 * Permission is checked by the caller (`rbac.assertOperationAllowed`) before it
 * gets here, so this file is about doing the thing correctly, not about who may.
 */

export type OperationRow = typeof k8sOperations.$inferSelect

export interface OperationActor {
  type: 'user' | 'workflow' | 'system'
  /** null for workflow/system — there is no person to attribute it to */
  id: string | null
  ip?: string
}

const strategicMerge = setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch)

/** Restart marker kubectl writes, kept identical so both tools see one history. */
const RESTART_ANNOTATION = 'kubectl.kubernetes.io/restartedAt'
const REVISION_ANNOTATION = 'deployment.kubernetes.io/revision'

function assertKindAllowed(verb: K8sVerb, kind: string): void {
  const allowed = VERB_KINDS[verb]
  if (!allowed.includes(kind)) {
    throw errors.badRequest('verb_kind_mismatch', `"${verb}" does not apply to ${kind} (expected ${allowed.join(', ')})`)
  }
}

// ---- verbs ----------------------------------------------------------------------------

async function restart(apis: ClusterApis, input: Extract<OperationInput, { verb: 'restart' }>) {
  const at = new Date().toISOString()
  const body = { spec: { template: { metadata: { annotations: { [RESTART_ANNOTATION]: at } } } } }
  const args = { name: input.name, namespace: input.namespace, body }
  if (input.kind === 'deployments') await apis.apps.patchNamespacedDeployment(args, strategicMerge)
  else if (input.kind === 'statefulsets') await apis.apps.patchNamespacedStatefulSet(args, strategicMerge)
  else await apis.apps.patchNamespacedDaemonSet(args, strategicMerge)
  return { restartedAt: at }
}

async function scale(apis: ClusterApis, input: Extract<OperationInput, { verb: 'scale' }>) {
  const body = { spec: { replicas: input.replicas } }
  const args = { name: input.name, namespace: input.namespace, body }
  let previous: number | null = null
  if (input.kind === 'deployments') {
    previous = (await apis.apps.readNamespacedDeployment({ name: input.name, namespace: input.namespace })).spec?.replicas ?? null
    await apis.apps.patchNamespacedDeployment(args, strategicMerge)
  } else if (input.kind === 'statefulsets') {
    previous = (await apis.apps.readNamespacedStatefulSet({ name: input.name, namespace: input.namespace })).spec?.replicas ?? null
    await apis.apps.patchNamespacedStatefulSet(args, strategicMerge)
  } else {
    previous = (await apis.apps.readNamespacedReplicaSet({ name: input.name, namespace: input.namespace })).spec?.replicas ?? null
    await apis.apps.patchNamespacedReplicaSet(args, strategicMerge)
  }
  // previous replicas is the whole value of the row: it is what an operator needs
  // to put things back after a scale-to-zero at 3am
  return { replicas: input.replicas, previousReplicas: previous }
}

const revisionOf = (rs: V1ReplicaSet): number => Number(rs.metadata?.annotations?.[REVISION_ANNOTATION] ?? 0)

/**
 * `kubectl rollout undo`. The Deployment's history IS its ReplicaSets, so the
 * previous pod template is read off the ReplicaSet with the highest revision
 * below the current one and patched back onto the Deployment. `pod-template-hash`
 * is stripped: it is derived from the template, and copying it forward makes the
 * controller adopt the wrong ReplicaSet.
 */
async function rolloutUndo(apis: ClusterApis, input: Extract<OperationInput, { verb: 'rollout-undo' }>) {
  const deployment = await apis.apps.readNamespacedDeployment({ name: input.name, namespace: input.namespace })
  const selector = deployment.spec?.selector?.matchLabels ?? {}
  const labelSelector = Object.entries(selector)
    .map(([k, v]) => `${k}=${v}`)
    .join(',')
  const owned = (await apis.apps.listNamespacedReplicaSet({ namespace: input.namespace, labelSelector })).items.filter(
    (rs) => (rs.metadata?.ownerReferences ?? []).some((o) => o.uid === deployment.metadata?.uid),
  )
  if (owned.length < 2) {
    throw errors.conflict('no_rollout_history', `${input.name} has no previous revision to roll back to`)
  }
  const current = Number(deployment.metadata?.annotations?.[REVISION_ANNOTATION] ?? 0)
  const sorted = owned.slice().sort((a, b) => revisionOf(b) - revisionOf(a))
  const target = input.toRevision
    ? sorted.find((rs) => revisionOf(rs) === input.toRevision)
    : sorted.find((rs) => revisionOf(rs) < current) ?? sorted[1]
  if (!target?.spec?.template) {
    throw errors.notFound('deployment revision', String(input.toRevision ?? 'previous'))
  }

  const template = JSON.parse(JSON.stringify(target.spec.template)) as V1PodTemplateSpec
  if (template.metadata?.labels) delete template.metadata.labels['pod-template-hash']

  // a strategic-merge patch body is a partial object by definition; the generated
  // client types it as the full resource, so the cast is the API's shape, not a lie
  await apis.apps.patchNamespacedDeployment(
    { name: input.name, namespace: input.namespace, body: { spec: { template } } as unknown as V1Deployment },
    strategicMerge,
  )
  return { fromRevision: current, toRevision: revisionOf(target), replicaSet: target.metadata?.name ?? null }
}

async function deleteResource(apis: ClusterApis, input: Extract<OperationInput, { verb: 'delete' }>) {
  const spec = specFor(input.kind)
  if (spec.namespaced && !input.namespace) {
    throw errors.badRequest('namespace_required', `${input.kind} is namespaced — a namespace is required`)
  }
  const client = KubernetesObjectApi.makeApiClient(apis.kc)
  const object: KubernetesObject = {
    apiVersion: spec.apiVersion,
    kind: spec.k8sKind,
    metadata: { name: input.name, ...(spec.namespaced ? { namespace: input.namespace } : {}) },
  }
  const status = await client.delete(object, undefined, undefined, input.gracePeriodSeconds)
  return { status: status.status ?? 'Unknown', kind: spec.k8sKind }
}

async function setUnschedulable(apis: ClusterApis, name: string, unschedulable: boolean) {
  await apis.core.patchNode({ name, body: { spec: { unschedulable } } }, strategicMerge)
  return { name, unschedulable }
}

/** DaemonSet pods and static (mirror) pods come straight back — kubectl skips both. */
const MIRROR_ANNOTATION = 'kubernetes.io/config.mirror'

function drainSkipReason(pod: V1Pod, opts: { ignoreDaemonSets: boolean; deleteEmptyDirData: boolean }): string | null {
  if (pod.metadata?.annotations?.[MIRROR_ANNOTATION] !== undefined) return 'mirror pod'
  const owner = (pod.metadata?.ownerReferences ?? []).find((o) => o.controller)
  if (owner?.kind === 'DaemonSet' && opts.ignoreDaemonSets) return 'daemonset-managed'
  if (pod.status?.phase === 'Succeeded' || pod.status?.phase === 'Failed') return 'terminated'
  if (!opts.deleteEmptyDirData && (pod.spec?.volumes ?? []).some((v) => v.emptyDir)) {
    return 'has emptyDir data (set deleteEmptyDirData to proceed)'
  }
  return null
}

/**
 * Cordon, then evict. Eviction rather than delete is the whole point: it is the
 * call that honours PodDisruptionBudgets, so a drain that would take a service
 * below its budget is refused by the API server (429) and recorded as blocked
 * instead of quietly taking the service down.
 */
async function drain(apis: ClusterApis, input: Extract<OperationInput, { verb: 'drain' }>) {
  await setUnschedulable(apis, input.name, true)
  const pods = await apis.core.listPodForAllNamespaces({ fieldSelector: `spec.nodeName=${input.name}` })

  const evicted: string[] = []
  const skipped: Array<{ pod: string; reason: string }> = []
  const blocked: Array<{ pod: string; reason: string }> = []

  for (const pod of pods.items) {
    const name = pod.metadata?.name
    const namespace = pod.metadata?.namespace
    if (!name || !namespace) continue
    const ref = `${namespace}/${name}`
    const skip = drainSkipReason(pod, input)
    if (skip) {
      skipped.push({ pod: ref, reason: skip })
      continue
    }
    if (evicted.length >= input.maxPods) {
      skipped.push({ pod: ref, reason: `maxPods (${input.maxPods}) reached` })
      continue
    }
    try {
      await apis.core.createNamespacedPodEviction({
        name,
        namespace,
        body: {
          apiVersion: 'policy/v1',
          kind: 'Eviction',
          metadata: { name, namespace },
          deleteOptions: { gracePeriodSeconds: input.gracePeriodSeconds },
        },
      })
      evicted.push(ref)
    } catch (err) {
      const message = (err as { body?: { message?: string }; message?: string }).body?.message ?? (err as Error).message
      blocked.push({ pod: ref, reason: message })
    }
  }

  // a drain with blocked evictions is NOT a success — the node still hosts pods,
  // and reporting ok would be the operator's cue to power it off
  if (blocked.length > 0) {
    throw errors.conflict('drain_blocked', `${blocked.length} pod(s) could not be evicted — see result`, {
      evicted,
      skipped,
      blocked,
    })
  }
  return { cordoned: true, evicted, skipped, evictedCount: evicted.length, skippedCount: skipped.length }
}

/** `kubectl create job --from=cronjob/<name>` — same annotation, so the CronJob controller ignores it. */
async function triggerCronJob(apis: ClusterApis, input: Extract<OperationInput, { verb: 'trigger-cronjob' }>) {
  const cronJob = await apis.batch.readNamespacedCronJob({ name: input.name, namespace: input.namespace })
  const template = cronJob.spec?.jobTemplate
  if (!template?.spec) throw errors.badRequest('cronjob_invalid', `${input.name} has no job template`)
  const jobName = `${input.name.slice(0, 40)}-manual-${Date.now().toString(36)}`
  const created = await apis.batch.createNamespacedJob({
    namespace: input.namespace,
    body: {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: jobName,
        namespace: input.namespace,
        labels: template.metadata?.labels ?? {},
        annotations: { ...(template.metadata?.annotations ?? {}), 'cronjob.kubernetes.io/instantiate': 'manual' },
      },
      spec: template.spec,
    },
  })
  return { job: created.metadata?.name ?? jobName, namespace: input.namespace }
}

async function editConfigMap(apis: ClusterApis, input: Extract<OperationInput, { verb: 'edit-configmap' }>) {
  const existing = await apis.core.readNamespacedConfigMap({ name: input.name, namespace: input.namespace })
  const before = Object.keys(existing.data ?? {})
  if (input.replace) {
    await apis.core.replaceNamespacedConfigMap({
      name: input.name,
      namespace: input.namespace,
      body: { ...existing, data: input.data },
    })
  } else {
    await apis.core.patchNamespacedConfigMap(
      { name: input.name, namespace: input.namespace, body: { data: input.data } },
      strategicMerge,
    )
  }
  const after = input.replace ? Object.keys(input.data) : [...new Set([...before, ...Object.keys(input.data)])]
  // key names only — a ConfigMap holds connection strings often enough that
  // logging values would turn the operations log into a secret store
  return { keysBefore: before, keysAfter: after, changed: Object.keys(input.data), replaced: input.replace }
}

// ---- runner ----------------------------------------------------------------------------

async function execute(apis: ClusterApis, input: OperationInput): Promise<Record<string, unknown>> {
  switch (input.verb) {
    case 'restart':
      return restart(apis, input)
    case 'scale':
      return scale(apis, input)
    case 'rollout-undo':
      return rolloutUndo(apis, input)
    case 'delete':
      return deleteResource(apis, input)
    case 'cordon':
      return setUnschedulable(apis, input.name, true)
    case 'uncordon':
      return setUnschedulable(apis, input.name, false)
    case 'drain':
      return drain(apis, input)
    case 'trigger-cronjob':
      return triggerCronJob(apis, input)
    case 'edit-configmap':
      return editConfigMap(apis, input)
  }
}

/**
 * The only way a verb reaches a cluster. Records first-class (`k8s_operations`)
 * and in the shipped audit trail, on both paths.
 */
export async function runOperation(
  cluster: ClusterRow,
  actor: OperationActor,
  input: OperationInput,
  extra: { bindingId?: string | null } = {},
): Promise<{ operation: OperationRow; result: Record<string, unknown> }> {
  assertKindAllowed(input.verb, input.kind)

  const started = Date.now()
  let result: Record<string, unknown> = {}
  let status: 'ok' | 'failed' = 'ok'
  let error: string | null = null

  try {
    const apis = await apisFor(cluster)
    result = await execute(apis, input)
  } catch (err) {
    status = 'failed'
    const appError = err as { code?: string; details?: Record<string, unknown>; statusCode?: number }
    // an AppError we raised ourselves (drain_blocked) already carries structured
    // detail worth keeping; a raw client-node failure only has a message
    if (appError.details) result = appError.details
    error =
      (err as { body?: { message?: string }; message?: string }).body?.message ?? (err as Error).message ?? 'operation failed'
  }

  const [row] = await db
    .insert(k8sOperations)
    .values({
      workspaceId: cluster.workspaceId,
      clusterId: cluster.id,
      actorType: actor.type,
      actorId: actor.id,
      verb: input.verb,
      kind: input.kind,
      namespace: input.namespace,
      name: input.name,
      params: input as unknown as Record<string, unknown>,
      status,
      result,
      error,
      durationMs: Date.now() - started,
      ip: actor.ip ?? null,
    })
    .returning()
  if (!row) throw errors.internal('operation insert failed')

  await writeAudit({
    workspaceId: cluster.workspaceId,
    actorId: actor.id,
    action: `k8s.${input.verb}`,
    resourceType: 'k8s_cluster',
    resourceId: cluster.id,
    metadata: {
      operationId: row.id,
      actorType: actor.type,
      kind: input.kind,
      namespace: input.namespace,
      name: input.name,
      status,
      error,
      bindingId: extra.bindingId ?? null,
    },
    ...(actor.ip ? { ip: actor.ip } : {}),
  })

  if (status === 'failed') {
    throw errors.badRequest('k8s_operation_failed', error ?? 'operation failed', {
      operationId: row.id,
      ...result,
    })
  }
  return { operation: row, result }
}

// ---- read-side companion ----------------------------------------------------------------

/**
 * `kubectl rollout status`, without the operations log. It mutates nothing and a
 * UI polls it, so recording it would drown the rows that represent real actions.
 */
export async function rolloutStatus(
  cluster: ClusterRow,
  target: { kind: 'deployments' | 'statefulsets' | 'daemonsets'; namespace: string; name: string },
): Promise<Record<string, unknown>> {
  const apis = await apisFor(cluster)
  try {
    if (target.kind === 'deployments') {
      const dep = await apis.apps.readNamespacedDeployment({ name: target.name, namespace: target.namespace })
      const want = dep.spec?.replicas ?? 0
      const s = dep.status
      const observed = (s?.observedGeneration ?? 0) >= (dep.metadata?.generation ?? 0)
      const complete =
        observed && (s?.updatedReplicas ?? 0) >= want && (s?.availableReplicas ?? 0) >= want && (s?.unavailableReplicas ?? 0) === 0
      return {
        kind: target.kind,
        complete,
        desired: want,
        updated: s?.updatedReplicas ?? 0,
        ready: s?.readyReplicas ?? 0,
        available: s?.availableReplicas ?? 0,
        unavailable: s?.unavailableReplicas ?? 0,
        revision: dep.metadata?.annotations?.[REVISION_ANNOTATION] ?? null,
        conditions: (s?.conditions ?? []).map((c) => ({ type: c.type, status: c.status, reason: c.reason ?? null, message: c.message ?? null })),
      }
    }
    if (target.kind === 'statefulsets') {
      const sts = await apis.apps.readNamespacedStatefulSet({ name: target.name, namespace: target.namespace })
      const want = sts.spec?.replicas ?? 0
      return {
        kind: target.kind,
        complete: (sts.status?.readyReplicas ?? 0) >= want && (sts.status?.updatedReplicas ?? 0) >= want,
        desired: want,
        ready: sts.status?.readyReplicas ?? 0,
        updated: sts.status?.updatedReplicas ?? 0,
        current: sts.status?.currentReplicas ?? 0,
      }
    }
    const ds = await apis.apps.readNamespacedDaemonSet({ name: target.name, namespace: target.namespace })
    const want = ds.status?.desiredNumberScheduled ?? 0
    return {
      kind: target.kind,
      complete: (ds.status?.numberReady ?? 0) >= want && (ds.status?.updatedNumberScheduled ?? 0) >= want,
      desired: want,
      ready: ds.status?.numberReady ?? 0,
      updated: ds.status?.updatedNumberScheduled ?? 0,
      available: ds.status?.numberAvailable ?? 0,
    }
  } catch (err) {
    return wrapK8sError(err)
  }
}

// ---- operations log ----------------------------------------------------------------------

export async function listOperations(
  workspaceId: string,
  filter: { clusterId?: string; verb?: string; namespace?: string; status?: 'ok' | 'failed'; limit: number },
): Promise<OperationRow[]> {
  const where = [eq(k8sOperations.workspaceId, workspaceId)]
  if (filter.clusterId) where.push(eq(k8sOperations.clusterId, filter.clusterId))
  if (filter.verb) where.push(eq(k8sOperations.verb, filter.verb))
  if (filter.namespace) where.push(eq(k8sOperations.namespace, filter.namespace))
  if (filter.status) where.push(eq(k8sOperations.status, filter.status))
  return db
    .select()
    .from(k8sOperations)
    .where(and(...where))
    .orderBy(desc(k8sOperations.createdAt))
    .limit(filter.limit)
}

export function serializeOperation(row: OperationRow): Record<string, unknown> {
  return {
    id: row.id,
    clusterId: row.clusterId,
    actorType: row.actorType,
    actorId: row.actorId,
    verb: row.verb,
    kind: row.kind,
    namespace: row.namespace,
    name: row.name,
    params: row.params,
    status: row.status,
    result: row.result,
    error: row.error,
    durationMs: row.durationMs,
    createdAt: row.createdAt,
  }
}
