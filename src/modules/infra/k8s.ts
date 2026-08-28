import { AppsV1Api, CoreV1Api } from '@kubernetes/client-node'
import { vault } from '../../lib/vault.js'
import { errors } from '../../lib/errors.js'
import { kubeClientFor } from '../deployments/drivers.js'
import { loadTarget } from '../deployments/service.js'
import type { TargetSecrets } from '../deployments/schemas.js'

/**
 * §14.1 task 3 — read-only Kubernetes views through an existing plan-10 deploy
 * target (type `kubernetes`). Reuses the deploy driver's kubeconfig loader; the
 * kubeconfig lives in the vault (deployment ownerType), never in the target row.
 */

async function coreFor(workspaceId: string, targetId: string): Promise<CoreV1Api> {
  const target = await loadTarget(workspaceId, targetId)
  if (target.type !== 'kubernetes') throw errors.badRequest('wrong_target_type', 'target is not a kubernetes target')
  const secrets = (await vault.getAll('deployment', targetId)) as TargetSecrets
  return kubeClientFor(target, secrets).makeApiClient(CoreV1Api)
}

async function appsFor(workspaceId: string, targetId: string): Promise<AppsV1Api> {
  const target = await loadTarget(workspaceId, targetId)
  if (target.type !== 'kubernetes') throw errors.badRequest('wrong_target_type', 'target is not a kubernetes target')
  const secrets = (await vault.getAll('deployment', targetId)) as TargetSecrets
  return kubeClientFor(target, secrets).makeApiClient(AppsV1Api)
}

const wrapK8sError = (err: unknown): never => {
  const message = (err as { body?: { message?: string } })?.body?.message ?? (err as Error).message
  throw errors.badRequest('k8s_error', message)
}

export async function listNamespaces(workspaceId: string, targetId: string): Promise<unknown[]> {
  try {
    const res = await (await coreFor(workspaceId, targetId)).listNamespace()
    return res.items.map((ns) => ({
      name: ns.metadata?.name,
      status: ns.status?.phase,
      createdAt: ns.metadata?.creationTimestamp,
    }))
  } catch (err) {
    return wrapK8sError(err)
  }
}

export async function listPods(workspaceId: string, targetId: string, namespace: string): Promise<unknown[]> {
  try {
    const res = await (await coreFor(workspaceId, targetId)).listNamespacedPod({ namespace })
    return res.items.map((pod) => ({
      name: pod.metadata?.name,
      namespace: pod.metadata?.namespace,
      phase: pod.status?.phase,
      nodeName: pod.spec?.nodeName,
      restarts: (pod.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0),
      containers: (pod.spec?.containers ?? []).map((c) => ({ name: c.name, image: c.image })),
      createdAt: pod.metadata?.creationTimestamp,
    }))
  } catch (err) {
    return wrapK8sError(err)
  }
}

export async function listDeployments(workspaceId: string, targetId: string, namespace: string): Promise<unknown[]> {
  try {
    const res = await (await appsFor(workspaceId, targetId)).listNamespacedDeployment({ namespace })
    return res.items.map((dep) => ({
      name: dep.metadata?.name,
      namespace: dep.metadata?.namespace,
      replicas: dep.spec?.replicas ?? 0,
      readyReplicas: dep.status?.readyReplicas ?? 0,
      availableReplicas: dep.status?.availableReplicas ?? 0,
      createdAt: dep.metadata?.creationTimestamp,
    }))
  } catch (err) {
    return wrapK8sError(err)
  }
}

export async function listEvents(workspaceId: string, targetId: string, namespace: string): Promise<unknown[]> {
  try {
    const res = await (await coreFor(workspaceId, targetId)).listNamespacedEvent({ namespace })
    return res.items.map((ev) => ({
      type: ev.type,
      reason: ev.reason,
      message: ev.message,
      count: ev.count,
      involvedObject: { kind: ev.involvedObject?.kind, name: ev.involvedObject?.name },
      lastTimestamp: ev.lastTimestamp ?? ev.eventTime,
    }))
  } catch (err) {
    return wrapK8sError(err)
  }
}
