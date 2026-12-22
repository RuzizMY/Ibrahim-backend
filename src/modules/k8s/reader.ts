import type {
  KubernetesObject,
  CoreV1Event,
  V1ConfigMap,
  V1CronJob,
  V1CustomResourceDefinition,
  V1DaemonSet,
  V1Deployment,
  V1Endpoints,
  V1Ingress,
  V1Job,
  V1Namespace,
  V1NetworkPolicy,
  V1Node,
  V1ObjectMeta,
  V1PersistentVolume,
  V1PersistentVolumeClaim,
  V1Pod,
  V1PodDisruptionBudget,
  V1ReplicaSet,
  V1Secret,
  V1Service,
  V1ServiceAccount,
  V1StatefulSet,
  V1StorageClass,
  V2HorizontalPodAutoscaler,
} from '@kubernetes/client-node'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { apisFor, wrapK8sError, type ClusterApis, type ClusterRow } from './client.js'
import {
  K8S_KINDS,
  type K8sKind,
  type LogQuery,
  type ResourceListQuery,
  type ResourceSummary,
} from './schemas.js'

/**
 * PLAN_5 K1 — the generic read model.
 *
 * One registry, one summary shape. Every kind answers the same three questions —
 * how do I list you, how do I read one of you, and what are your three interesting
 * columns — so the UI can render a table for a kind it has never heard of, and
 * adding a kind later is one entry rather than one endpoint.
 *
 * `infra/k8s.ts` is re-exported at the bottom untouched: the four §14.1 routes keep
 * calling the same functions they always did (K1 ground rule — delegate, never move).
 */

interface KindSpec {
  /** singular Kubernetes kind, as it appears in `involvedObject.kind` and owner refs */
  k8sKind: string
  apiVersion: string
  namespaced: boolean
  list(apis: ClusterApis, q: ResourceListQuery): Promise<{ items: KubernetesObject[] }>
  read(apis: ClusterApis, name: string, namespace: string): Promise<KubernetesObject>
  /** one short health word for the badge column */
  status(obj: KubernetesObject): string
  /** kind-specific columns; the table renders whatever is here */
  detail(obj: KubernetesObject): Record<string, unknown>
}

const listArgs = (q: ResourceListQuery): { labelSelector?: string; fieldSelector?: string; limit: number } => ({
  ...(q.labelSelector ? { labelSelector: q.labelSelector } : {}),
  ...(q.fieldSelector ? { fieldSelector: q.fieldSelector } : {}),
  limit: q.limit,
})

const meta = (obj: KubernetesObject): V1ObjectMeta => obj.metadata ?? {}

/** Deleting is a state, not an absence — a pod stuck terminating is exactly what a debug session is looking at. */
const terminating = (obj: KubernetesObject): boolean => Boolean(meta(obj).deletionTimestamp)

// ---- per-kind summarizers -------------------------------------------------------------

export function podStatus(pod: V1Pod): string {
  if (pod.metadata?.deletionTimestamp) return 'Terminating'
  const waiting = (pod.status?.containerStatuses ?? [])
    .map((c) => c.state?.waiting?.reason)
    .find((r): r is string => Boolean(r))
  if (waiting) return waiting
  const terminated = (pod.status?.containerStatuses ?? [])
    .map((c) => c.state?.terminated?.reason)
    .find((r): r is string => Boolean(r) && r !== 'Completed')
  if (terminated) return terminated
  return pod.status?.phase ?? 'Unknown'
}

function podDetailOf(pod: V1Pod): Record<string, unknown> {
  const statuses = pod.status?.containerStatuses ?? []
  const initStatuses = pod.status?.initContainerStatuses ?? []
  const ready = statuses.filter((c) => c.ready).length
  return {
    phase: pod.status?.phase ?? null,
    nodeName: pod.spec?.nodeName ?? null,
    podIP: pod.status?.podIP ?? null,
    hostIP: pod.status?.hostIP ?? null,
    qosClass: pod.status?.qosClass ?? null,
    startTime: pod.status?.startTime ?? null,
    restarts: statuses.reduce((n, c) => n + (c.restartCount ?? 0), 0),
    ready: `${ready}/${statuses.length || pod.spec?.containers?.length || 0}`,
    reason: pod.status?.reason ?? null,
    message: pod.status?.message ?? null,
    containers: (pod.spec?.containers ?? []).map((c) => {
      const s = statuses.find((cs) => cs.name === c.name)
      return {
        name: c.name,
        image: c.image ?? null,
        ready: s?.ready ?? false,
        started: s?.started ?? null,
        restartCount: s?.restartCount ?? 0,
        state: s?.state ? (Object.keys(s.state)[0] ?? null) : null,
        reason: s?.state?.waiting?.reason ?? s?.state?.terminated?.reason ?? null,
        exitCode: s?.state?.terminated?.exitCode ?? s?.lastState?.terminated?.exitCode ?? null,
        lastTerminationReason: s?.lastState?.terminated?.reason ?? null,
        requests: c.resources?.requests ?? null,
        limits: c.resources?.limits ?? null,
      }
    }),
    initContainers: (pod.spec?.initContainers ?? []).map((c) => {
      const s = initStatuses.find((cs) => cs.name === c.name)
      return { name: c.name, image: c.image ?? null, ready: s?.ready ?? false, restartCount: s?.restartCount ?? 0 }
    }),
    conditions: (pod.status?.conditions ?? []).map((c) => ({
      type: c.type,
      status: c.status,
      reason: c.reason ?? null,
      message: c.message ?? null,
    })),
  }
}

function deploymentStatus(dep: V1Deployment): string {
  if (terminating(dep)) return 'Terminating'
  const want = dep.spec?.replicas ?? 0
  const ready = dep.status?.readyReplicas ?? 0
  if (want === 0) return 'Scaled to zero'
  if (ready === 0) return 'Unavailable'
  if (ready < want) return 'Progressing'
  return 'Available'
}

const workloadImages = (containers: Array<{ image?: string }> | undefined): string[] =>
  (containers ?? []).map((c) => c.image).filter((i): i is string => Boolean(i))

// ---- the registry ---------------------------------------------------------------------

export const KIND_REGISTRY: Record<K8sKind, KindSpec> = {
  namespaces: {
    k8sKind: 'Namespace',
    apiVersion: 'v1',
    namespaced: false,
    list: (a, q) => a.core.listNamespace(listArgs(q)),
    read: (a, name) => a.core.readNamespace({ name }),
    status: (o) => (terminating(o) ? 'Terminating' : ((o as V1Namespace).status?.phase ?? 'Active')),
    detail: (o) => ({ phase: (o as V1Namespace).status?.phase ?? null }),
  },

  nodes: {
    k8sKind: 'Node',
    apiVersion: 'v1',
    namespaced: false,
    list: (a, q) => a.core.listNode(listArgs(q)),
    read: (a, name) => a.core.readNode({ name }),
    status: (o) => {
      const node = o as V1Node
      if (node.spec?.unschedulable) return 'SchedulingDisabled'
      const ready = (node.status?.conditions ?? []).find((c) => c.type === 'Ready')
      return ready?.status === 'True' ? 'Ready' : 'NotReady'
    },
    detail: (o) => {
      const node = o as V1Node
      const labels = node.metadata?.labels ?? {}
      return {
        roles: Object.keys(labels)
          .filter((k) => k.startsWith('node-role.kubernetes.io/'))
          .map((k) => k.slice('node-role.kubernetes.io/'.length))
          .filter(Boolean),
        kubeletVersion: node.status?.nodeInfo?.kubeletVersion ?? null,
        containerRuntime: node.status?.nodeInfo?.containerRuntimeVersion ?? null,
        os: node.status?.nodeInfo?.osImage ?? null,
        architecture: node.status?.nodeInfo?.architecture ?? null,
        internalIP: (node.status?.addresses ?? []).find((a) => a.type === 'InternalIP')?.address ?? null,
        unschedulable: Boolean(node.spec?.unschedulable),
        taints: (node.spec?.taints ?? []).map((t) => `${t.key}=${t.value ?? ''}:${t.effect}`),
        capacity: node.status?.capacity ?? {},
        allocatable: node.status?.allocatable ?? {},
        conditions: (node.status?.conditions ?? [])
          .filter((c) => c.status === 'True')
          .map((c) => ({ type: c.type, reason: c.reason ?? null })),
      }
    },
  },

  pods: {
    k8sKind: 'Pod',
    apiVersion: 'v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.core.listNamespacedPod({ namespace: q.namespace, ...listArgs(q) })
        : a.core.listPodForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.core.readNamespacedPod({ name, namespace }),
    status: (o) => podStatus(o as V1Pod),
    detail: (o) => podDetailOf(o as V1Pod),
  },

  deployments: {
    k8sKind: 'Deployment',
    apiVersion: 'apps/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.apps.listNamespacedDeployment({ namespace: q.namespace, ...listArgs(q) })
        : a.apps.listDeploymentForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.apps.readNamespacedDeployment({ name, namespace }),
    status: (o) => deploymentStatus(o as V1Deployment),
    detail: (o) => {
      const dep = o as V1Deployment
      return {
        replicas: dep.spec?.replicas ?? 0,
        readyReplicas: dep.status?.readyReplicas ?? 0,
        updatedReplicas: dep.status?.updatedReplicas ?? 0,
        availableReplicas: dep.status?.availableReplicas ?? 0,
        unavailableReplicas: dep.status?.unavailableReplicas ?? 0,
        strategy: dep.spec?.strategy?.type ?? null,
        generation: dep.metadata?.generation ?? null,
        observedGeneration: dep.status?.observedGeneration ?? null,
        images: workloadImages(dep.spec?.template.spec?.containers),
        selector: dep.spec?.selector?.matchLabels ?? {},
        conditions: (dep.status?.conditions ?? []).map((c) => ({
          type: c.type,
          status: c.status,
          reason: c.reason ?? null,
          message: c.message ?? null,
        })),
      }
    },
  },

  statefulsets: {
    k8sKind: 'StatefulSet',
    apiVersion: 'apps/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.apps.listNamespacedStatefulSet({ namespace: q.namespace, ...listArgs(q) })
        : a.apps.listStatefulSetForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.apps.readNamespacedStatefulSet({ name, namespace }),
    status: (o) => {
      const sts = o as V1StatefulSet
      if (terminating(sts)) return 'Terminating'
      const want = sts.spec?.replicas ?? 0
      const ready = sts.status?.readyReplicas ?? 0
      return ready >= want ? 'Available' : ready === 0 ? 'Unavailable' : 'Progressing'
    },
    detail: (o) => {
      const sts = o as V1StatefulSet
      return {
        replicas: sts.spec?.replicas ?? 0,
        readyReplicas: sts.status?.readyReplicas ?? 0,
        currentReplicas: sts.status?.currentReplicas ?? 0,
        updatedReplicas: sts.status?.updatedReplicas ?? 0,
        serviceName: sts.spec?.serviceName ?? null,
        images: workloadImages(sts.spec?.template.spec?.containers),
      }
    },
  },

  daemonsets: {
    k8sKind: 'DaemonSet',
    apiVersion: 'apps/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.apps.listNamespacedDaemonSet({ namespace: q.namespace, ...listArgs(q) })
        : a.apps.listDaemonSetForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.apps.readNamespacedDaemonSet({ name, namespace }),
    status: (o) => {
      const ds = o as V1DaemonSet
      if (terminating(ds)) return 'Terminating'
      const want = ds.status?.desiredNumberScheduled ?? 0
      const ready = ds.status?.numberReady ?? 0
      return ready >= want ? 'Available' : ready === 0 ? 'Unavailable' : 'Progressing'
    },
    detail: (o) => {
      const ds = o as V1DaemonSet
      return {
        desired: ds.status?.desiredNumberScheduled ?? 0,
        current: ds.status?.currentNumberScheduled ?? 0,
        ready: ds.status?.numberReady ?? 0,
        available: ds.status?.numberAvailable ?? 0,
        misscheduled: ds.status?.numberMisscheduled ?? 0,
        updated: ds.status?.updatedNumberScheduled ?? 0,
        images: workloadImages(ds.spec?.template.spec?.containers),
      }
    },
  },

  replicasets: {
    k8sKind: 'ReplicaSet',
    apiVersion: 'apps/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.apps.listNamespacedReplicaSet({ namespace: q.namespace, ...listArgs(q) })
        : a.apps.listReplicaSetForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.apps.readNamespacedReplicaSet({ name, namespace }),
    status: (o) => {
      const rs = o as V1ReplicaSet
      const want = rs.spec?.replicas ?? 0
      if (want === 0) return 'Inactive'
      return (rs.status?.readyReplicas ?? 0) >= want ? 'Available' : 'Progressing'
    },
    detail: (o) => {
      const rs = o as V1ReplicaSet
      return {
        replicas: rs.spec?.replicas ?? 0,
        readyReplicas: rs.status?.readyReplicas ?? 0,
        availableReplicas: rs.status?.availableReplicas ?? 0,
        revision: rs.metadata?.annotations?.['deployment.kubernetes.io/revision'] ?? null,
        images: workloadImages(rs.spec?.template?.spec?.containers),
      }
    },
  },

  jobs: {
    k8sKind: 'Job',
    apiVersion: 'batch/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.batch.listNamespacedJob({ namespace: q.namespace, ...listArgs(q) })
        : a.batch.listJobForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.batch.readNamespacedJob({ name, namespace }),
    status: (o) => {
      const job = o as V1Job
      if ((job.status?.failed ?? 0) > 0) return 'Failed'
      if ((job.status?.succeeded ?? 0) >= (job.spec?.completions ?? 1)) return 'Complete'
      if ((job.status?.active ?? 0) > 0) return 'Running'
      return 'Pending'
    },
    detail: (o) => {
      const job = o as V1Job
      return {
        completions: job.spec?.completions ?? null,
        parallelism: job.spec?.parallelism ?? null,
        active: job.status?.active ?? 0,
        succeeded: job.status?.succeeded ?? 0,
        failed: job.status?.failed ?? 0,
        startTime: job.status?.startTime ?? null,
        completionTime: job.status?.completionTime ?? null,
        images: workloadImages(job.spec?.template.spec?.containers),
      }
    },
  },

  cronjobs: {
    k8sKind: 'CronJob',
    apiVersion: 'batch/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.batch.listNamespacedCronJob({ namespace: q.namespace, ...listArgs(q) })
        : a.batch.listCronJobForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.batch.readNamespacedCronJob({ name, namespace }),
    status: (o) => ((o as V1CronJob).spec?.suspend ? 'Suspended' : 'Active'),
    detail: (o) => {
      const cj = o as V1CronJob
      return {
        schedule: cj.spec?.schedule ?? null,
        suspend: Boolean(cj.spec?.suspend),
        lastScheduleTime: cj.status?.lastScheduleTime ?? null,
        lastSuccessfulTime: cj.status?.lastSuccessfulTime ?? null,
        activeJobs: (cj.status?.active ?? []).length,
        concurrencyPolicy: cj.spec?.concurrencyPolicy ?? null,
        images: workloadImages(cj.spec?.jobTemplate.spec?.template.spec?.containers),
      }
    },
  },

  services: {
    k8sKind: 'Service',
    apiVersion: 'v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.core.listNamespacedService({ namespace: q.namespace, ...listArgs(q) })
        : a.core.listServiceForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.core.readNamespacedService({ name, namespace }),
    status: (o) => {
      const svc = o as V1Service
      if (svc.spec?.type !== 'LoadBalancer') return svc.spec?.type ?? 'ClusterIP'
      return (svc.status?.loadBalancer?.ingress ?? []).length > 0 ? 'LoadBalancer' : 'Pending'
    },
    detail: (o) => {
      const svc = o as V1Service
      return {
        type: svc.spec?.type ?? 'ClusterIP',
        clusterIP: svc.spec?.clusterIP ?? null,
        externalIPs: [
          ...(svc.spec?.externalIPs ?? []),
          ...(svc.status?.loadBalancer?.ingress ?? []).map((i) => i.ip ?? i.hostname ?? '').filter(Boolean),
        ],
        ports: (svc.spec?.ports ?? []).map((p) => ({
          name: p.name ?? null,
          port: p.port,
          targetPort: p.targetPort ?? null,
          nodePort: p.nodePort ?? null,
          protocol: p.protocol ?? 'TCP',
        })),
        selector: svc.spec?.selector ?? {},
      }
    },
  },

  endpoints: {
    k8sKind: 'Endpoints',
    apiVersion: 'v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.core.listNamespacedEndpoints({ namespace: q.namespace, ...listArgs(q) })
        : a.core.listEndpointsForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.core.readNamespacedEndpoints({ name, namespace }),
    status: (o) => {
      const ep = o as V1Endpoints
      const ready = (ep.subsets ?? []).reduce((n, s) => n + (s.addresses ?? []).length, 0)
      return ready > 0 ? 'Ready' : 'NoEndpoints'
    },
    detail: (o) => {
      const ep = o as V1Endpoints
      return {
        addresses: (ep.subsets ?? []).flatMap((s) => (s.addresses ?? []).map((a) => a.ip)),
        notReadyAddresses: (ep.subsets ?? []).flatMap((s) => (s.notReadyAddresses ?? []).map((a) => a.ip)),
        ports: (ep.subsets ?? []).flatMap((s) => (s.ports ?? []).map((p) => p.port)),
      }
    },
  },

  ingresses: {
    k8sKind: 'Ingress',
    apiVersion: 'networking.k8s.io/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.networking.listNamespacedIngress({ namespace: q.namespace, ...listArgs(q) })
        : a.networking.listIngressForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.networking.readNamespacedIngress({ name, namespace }),
    status: (o) =>
      ((o as V1Ingress).status?.loadBalancer?.ingress ?? []).length > 0 ? 'Ready' : 'Pending',
    detail: (o) => {
      const ing = o as V1Ingress
      return {
        ingressClass: ing.spec?.ingressClassName ?? null,
        hosts: (ing.spec?.rules ?? []).map((r) => r.host).filter(Boolean),
        tls: (ing.spec?.tls ?? []).flatMap((t) => t.hosts ?? []),
        address: (ing.status?.loadBalancer?.ingress ?? []).map((i) => i.ip ?? i.hostname ?? '').filter(Boolean),
        rules: (ing.spec?.rules ?? []).flatMap((r) =>
          (r.http?.paths ?? []).map((p) => ({
            host: r.host ?? null,
            path: p.path ?? '/',
            service: p.backend.service?.name ?? null,
            port: p.backend.service?.port?.number ?? p.backend.service?.port?.name ?? null,
          })),
        ),
      }
    },
  },

  networkpolicies: {
    k8sKind: 'NetworkPolicy',
    apiVersion: 'networking.k8s.io/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.networking.listNamespacedNetworkPolicy({ namespace: q.namespace, ...listArgs(q) })
        : a.networking.listNetworkPolicyForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.networking.readNamespacedNetworkPolicy({ name, namespace }),
    status: () => 'Present',
    detail: (o) => {
      const np = o as V1NetworkPolicy
      // an absent policyTypes means Ingress, plus Egress when egress rules are written
      const types = np.spec?.policyTypes ?? ['Ingress', ...(np.spec?.egress ? ['Egress'] : [])]
      return {
        podSelector: np.spec?.podSelector?.matchLabels ?? {},
        // an empty selector selects every pod in the namespace — worth saying outright
        selectsAll:
          Object.keys(np.spec?.podSelector?.matchLabels ?? {}).length === 0 &&
          (np.spec?.podSelector?.matchExpressions ?? []).length === 0,
        policyTypes: types,
        ingressRules: (np.spec?.ingress ?? []).length,
        egressRules: (np.spec?.egress ?? []).length,
      }
    },
  },

  configmaps: {
    k8sKind: 'ConfigMap',
    apiVersion: 'v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.core.listNamespacedConfigMap({ namespace: q.namespace, ...listArgs(q) })
        : a.core.listConfigMapForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.core.readNamespacedConfigMap({ name, namespace }),
    status: () => 'Present',
    detail: (o) => {
      const cm = o as V1ConfigMap
      return { keys: Object.keys(cm.data ?? {}), binaryKeys: Object.keys(cm.binaryData ?? {}) }
    },
  },

  secrets: {
    k8sKind: 'Secret',
    apiVersion: 'v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.core.listNamespacedSecret({ namespace: q.namespace, ...listArgs(q) })
        : a.core.listSecretForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.core.readNamespacedSecret({ name, namespace }),
    status: (o) => (o as V1Secret).type ?? 'Opaque',
    // keys only — values are masked before anything leaves this module (see maskSecret)
    detail: (o) => {
      const sec = o as V1Secret
      return { type: sec.type ?? null, keys: Object.keys(sec.data ?? {}) }
    },
  },

  serviceaccounts: {
    k8sKind: 'ServiceAccount',
    apiVersion: 'v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.core.listNamespacedServiceAccount({ namespace: q.namespace, ...listArgs(q) })
        : a.core.listServiceAccountForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.core.readNamespacedServiceAccount({ name, namespace }),
    status: () => 'Present',
    detail: (o) => {
      const sa = o as V1ServiceAccount
      return {
        secrets: (sa.secrets ?? []).map((s) => s.name).filter(Boolean),
        imagePullSecrets: (sa.imagePullSecrets ?? []).map((s) => s.name).filter(Boolean),
      }
    },
  },

  persistentvolumeclaims: {
    k8sKind: 'PersistentVolumeClaim',
    apiVersion: 'v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.core.listNamespacedPersistentVolumeClaim({ namespace: q.namespace, ...listArgs(q) })
        : a.core.listPersistentVolumeClaimForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.core.readNamespacedPersistentVolumeClaim({ name, namespace }),
    status: (o) => (o as V1PersistentVolumeClaim).status?.phase ?? 'Unknown',
    detail: (o) => {
      const pvc = o as V1PersistentVolumeClaim
      return {
        phase: pvc.status?.phase ?? null,
        capacity: pvc.status?.capacity?.storage ?? pvc.spec?.resources?.requests?.storage ?? null,
        storageClass: pvc.spec?.storageClassName ?? null,
        accessModes: pvc.spec?.accessModes ?? [],
        volumeName: pvc.spec?.volumeName ?? null,
      }
    },
  },

  persistentvolumes: {
    k8sKind: 'PersistentVolume',
    apiVersion: 'v1',
    namespaced: false,
    list: (a, q) => a.core.listPersistentVolume(listArgs(q)),
    read: (a, name) => a.core.readPersistentVolume({ name }),
    status: (o) => (o as V1PersistentVolume).status?.phase ?? 'Unknown',
    detail: (o) => {
      const pv = o as V1PersistentVolume
      return {
        phase: pv.status?.phase ?? null,
        capacity: pv.spec?.capacity?.storage ?? null,
        storageClass: pv.spec?.storageClassName ?? null,
        reclaimPolicy: pv.spec?.persistentVolumeReclaimPolicy ?? null,
        accessModes: pv.spec?.accessModes ?? [],
        claim: pv.spec?.claimRef ? `${pv.spec.claimRef.namespace}/${pv.spec.claimRef.name}` : null,
      }
    },
  },

  storageclasses: {
    k8sKind: 'StorageClass',
    apiVersion: 'storage.k8s.io/v1',
    namespaced: false,
    list: (a, q) => a.storage.listStorageClass(listArgs(q)),
    read: (a, name) => a.storage.readStorageClass({ name }),
    status: (o) =>
      (o as V1StorageClass).metadata?.annotations?.['storageclass.kubernetes.io/is-default-class'] === 'true'
        ? 'Default'
        : 'Available',
    detail: (o) => {
      const sc = o as V1StorageClass
      return {
        provisioner: sc.provisioner,
        reclaimPolicy: sc.reclaimPolicy ?? null,
        volumeBindingMode: sc.volumeBindingMode ?? null,
        allowVolumeExpansion: sc.allowVolumeExpansion ?? false,
      }
    },
  },

  horizontalpodautoscalers: {
    k8sKind: 'HorizontalPodAutoscaler',
    apiVersion: 'autoscaling/v2',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.autoscaling.listNamespacedHorizontalPodAutoscaler({ namespace: q.namespace, ...listArgs(q) })
        : a.autoscaling.listHorizontalPodAutoscalerForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.autoscaling.readNamespacedHorizontalPodAutoscaler({ name, namespace }),
    status: (o) => {
      const hpa = o as V2HorizontalPodAutoscaler
      const able = (hpa.status?.conditions ?? []).find((c) => c.type === 'ScalingActive')
      return able?.status === 'True' ? 'Active' : (able?.reason ?? 'Unknown')
    },
    detail: (o) => {
      const hpa = o as V2HorizontalPodAutoscaler
      return {
        target: `${hpa.spec?.scaleTargetRef.kind}/${hpa.spec?.scaleTargetRef.name}`,
        minReplicas: hpa.spec?.minReplicas ?? null,
        maxReplicas: hpa.spec?.maxReplicas ?? null,
        currentReplicas: hpa.status?.currentReplicas ?? null,
        desiredReplicas: hpa.status?.desiredReplicas ?? null,
        metrics: (hpa.spec?.metrics ?? []).map((m) => m.type),
      }
    },
  },

  poddisruptionbudgets: {
    k8sKind: 'PodDisruptionBudget',
    apiVersion: 'policy/v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.policy.listNamespacedPodDisruptionBudget({ namespace: q.namespace, ...listArgs(q) })
        : a.policy.listPodDisruptionBudgetForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.policy.readNamespacedPodDisruptionBudget({ name, namespace }),
    status: (o) =>
      ((o as V1PodDisruptionBudget).status?.disruptionsAllowed ?? 0) > 0 ? 'Allowed' : 'Blocked',
    detail: (o) => {
      const pdb = o as V1PodDisruptionBudget
      return {
        minAvailable: pdb.spec?.minAvailable ?? null,
        maxUnavailable: pdb.spec?.maxUnavailable ?? null,
        currentHealthy: pdb.status?.currentHealthy ?? null,
        desiredHealthy: pdb.status?.desiredHealthy ?? null,
        disruptionsAllowed: pdb.status?.disruptionsAllowed ?? null,
      }
    },
  },

  events: {
    k8sKind: 'Event',
    apiVersion: 'v1',
    namespaced: true,
    list: (a, q) =>
      q.namespace
        ? a.core.listNamespacedEvent({ namespace: q.namespace, ...listArgs(q) })
        : a.core.listEventForAllNamespaces(listArgs(q)),
    read: (a, name, namespace) => a.core.readNamespacedEvent({ name, namespace }),
    status: (o) => (o as CoreV1Event).type ?? 'Normal',
    detail: (o) => {
      const ev = o as CoreV1Event
      return {
        type: ev.type ?? null,
        reason: ev.reason ?? null,
        message: ev.message ?? null,
        count: ev.count ?? 1,
        source: ev.source?.component ?? ev.reportingComponent ?? null,
        firstTimestamp: ev.firstTimestamp ?? ev.eventTime ?? null,
        lastTimestamp: ev.lastTimestamp ?? ev.eventTime ?? null,
        involvedObject: {
          kind: ev.involvedObject?.kind ?? null,
          name: ev.involvedObject?.name ?? null,
          namespace: ev.involvedObject?.namespace ?? null,
        },
      }
    },
  },

  crds: {
    k8sKind: 'CustomResourceDefinition',
    apiVersion: 'apiextensions.k8s.io/v1',
    namespaced: false,
    list: (a, q) => a.apiext.listCustomResourceDefinition(listArgs(q)),
    read: (a, name) => a.apiext.readCustomResourceDefinition({ name }),
    status: (o) => {
      const established = ((o as V1CustomResourceDefinition).status?.conditions ?? []).find(
        (c) => c.type === 'Established',
      )
      return established?.status === 'True' ? 'Established' : 'Pending'
    },
    detail: (o) => {
      const crd = o as V1CustomResourceDefinition
      return {
        group: crd.spec.group,
        kind: crd.spec.names.kind,
        plural: crd.spec.names.plural,
        scope: crd.spec.scope,
        versions: (crd.spec.versions ?? []).map((v) => v.name),
        served: (crd.spec.versions ?? []).filter((v) => v.served).map((v) => v.name),
      }
    },
  },
}

/** Reverse map for owner-reference walking: `Deployment` → `deployments`. */
const KIND_BY_K8S_KIND = new Map<string, K8sKind>(
  K8S_KINDS.map((k) => [KIND_REGISTRY[k].k8sKind, k] as const),
)

export function specFor(kind: string): KindSpec {
  const spec = (KIND_REGISTRY as Record<string, KindSpec | undefined>)[kind]
  if (!spec) {
    throw errors.badRequest('unknown_kind', `unsupported kind "${kind}" — expected one of ${K8S_KINDS.join(', ')}`)
  }
  return spec
}

// ---- summary + masking -----------------------------------------------------------------

export function toSummary(kind: string, spec: KindSpec, obj: KubernetesObject): ResourceSummary {
  const m = meta(obj)
  return {
    kind,
    apiVersion: spec.apiVersion,
    name: m.name ?? '',
    namespace: spec.namespaced ? (m.namespace ?? null) : null,
    uid: m.uid ?? '',
    resourceVersion: m.resourceVersion ?? '',
    status: spec.status(obj),
    createdAt: m.creationTimestamp ? new Date(m.creationTimestamp).toISOString() : null,
    labels: m.labels ?? {},
    ownerReferences: (m.ownerReferences ?? []).map((o) => ({
      kind: o.kind,
      name: o.name,
      uid: o.uid,
      controller: Boolean(o.controller),
    })),
    detail: spec.detail(obj),
  }
}

/**
 * Secret VALUES never leave the backend. The keys do — knowing that `db-password`
 * exists but is empty is most of what a debugging session needs, and returning the
 * base64 would make the read model a credential exfiltration route.
 */
function maskSecret(obj: KubernetesObject): KubernetesObject {
  if (obj.kind !== 'Secret' && !('data' in obj && 'type' in obj)) return obj
  const sec = obj as V1Secret
  if (!sec.data && !sec.stringData) return obj
  return {
    ...sec,
    data: Object.fromEntries(Object.keys(sec.data ?? {}).map((k) => [k, '**redacted**'])),
    stringData: undefined,
  } as KubernetesObject
}

// ---- public read surface ----------------------------------------------------------------

export async function listResources(
  cluster: ClusterRow,
  kind: string,
  query: ResourceListQuery,
): Promise<{ kind: string; namespaced: boolean; items: ResourceSummary[] }> {
  const spec = specFor(kind)
  if (!spec.namespaced && query.namespace) {
    throw errors.badRequest('kind_not_namespaced', `${kind} is cluster-scoped — drop the namespace filter`)
  }
  const apis = await apisFor(cluster)
  try {
    const res = await spec.list(apis, query)
    return { kind, namespaced: spec.namespaced, items: res.items.map((o) => toSummary(kind, spec, o)) }
  } catch (err) {
    return wrapK8sError(err)
  }
}

export async function getResource(
  cluster: ClusterRow,
  kind: string,
  name: string,
  namespace: string,
): Promise<{ summary: ResourceSummary; object: KubernetesObject }> {
  const spec = specFor(kind)
  if (spec.namespaced && !namespace) {
    throw errors.badRequest('namespace_required', `${kind} is namespaced — a namespace is required`)
  }
  const apis = await apisFor(cluster)
  try {
    const obj = await spec.read(apis, name, namespace)
    return { summary: toSummary(kind, spec, obj), object: maskSecret(obj) }
  } catch (err) {
    return wrapK8sError(err)
  }
}

/**
 * Events for one object, the way `kubectl describe` finds them. Sorted newest
 * first because that is the order a person reads them in during an incident.
 */
export async function objectEvents(
  cluster: ClusterRow,
  opts: { namespace?: string; name?: string; kind?: string; limit: number },
): Promise<ResourceSummary[]> {
  const selector = [
    opts.name ? `involvedObject.name=${opts.name}` : null,
    opts.kind ? `involvedObject.kind=${opts.kind}` : null,
  ]
    .filter(Boolean)
    .join(',')
  const items = await listResources(cluster, 'events', {
    limit: opts.limit,
    ...(opts.namespace ? { namespace: opts.namespace } : {}),
    ...(selector ? { fieldSelector: selector } : {}),
  })
  return items.items.sort((a, b) => {
    const at = String(a.detail.lastTimestamp ?? a.createdAt ?? '')
    const bt = String(b.detail.lastTimestamp ?? b.createdAt ?? '')
    return bt.localeCompare(at)
  })
}

export async function podLogs(cluster: ClusterRow, query: LogQuery): Promise<{ container: string; logs: string }> {
  const apis = await apisFor(cluster)
  try {
    // container defaults to the first one in the spec rather than letting the API
    // server 400 on a multi-container pod — the caller usually does not know yet
    let container = query.container
    if (!container) {
      const pod = await apis.core.readNamespacedPod({ name: query.pod, namespace: query.namespace })
      container = pod.spec?.containers?.[0]?.name
      if (!container) throw errors.badRequest('no_containers', `pod ${query.pod} has no containers`)
    }
    const logs = await apis.core.readNamespacedPodLog({
      name: query.pod,
      namespace: query.namespace,
      container,
      previous: query.previous,
      tailLines: query.tailLines,
      timestamps: query.timestamps,
      limitBytes: config.K8S_LOG_MAX_BYTES,
      ...(query.sinceSeconds ? { sinceSeconds: query.sinceSeconds } : {}),
    })
    return { container, logs: typeof logs === 'string' ? logs : String(logs) }
  } catch (err) {
    return wrapK8sError(err)
  }
}

/**
 * metrics.k8s.io is an optional API. A cluster without metrics-server is not an
 * error — it is a cluster with less data, so the caller gets `available: false`
 * and the UI hides the column instead of showing a failure.
 */
export async function podMetrics(
  cluster: ClusterRow,
  namespace?: string,
): Promise<{ available: boolean; items: Array<Record<string, unknown>>; reason?: string }> {
  const apis = await apisFor(cluster)
  try {
    const res = await apis.metrics.getPodMetrics(namespace)
    return {
      available: true,
      items: res.items.map((p) => ({
        name: p.metadata.name,
        namespace: p.metadata.namespace,
        timestamp: p.timestamp,
        window: p.window,
        containers: p.containers.map((c) => ({ name: c.name, cpu: c.usage.cpu, memory: c.usage.memory })),
      })),
    }
  } catch (err) {
    return { available: false, items: [], reason: (err as Error).message }
  }
}

export async function nodeMetrics(
  cluster: ClusterRow,
): Promise<{ available: boolean; items: Array<Record<string, unknown>>; reason?: string }> {
  const apis = await apisFor(cluster)
  try {
    const res = await apis.metrics.getNodeMetrics()
    return {
      available: true,
      items: res.items.map((n) => ({
        name: n.metadata.name,
        timestamp: n.timestamp,
        window: n.window,
        cpu: n.usage.cpu,
        memory: n.usage.memory,
      })),
    }
  } catch (err) {
    return { available: false, items: [], reason: (err as Error).message }
  }
}

/** Dynamic CRD listing — the escape hatch for anything the registry does not name. */
export async function listCustomResources(
  cluster: ClusterRow,
  opts: { group: string; version: string; plural: string; namespace?: string; limit: number },
): Promise<{ items: Array<Record<string, unknown>> }> {
  const apis = await apisFor(cluster)
  try {
    const res = opts.namespace
      ? await apis.custom.listNamespacedCustomObject({
          group: opts.group,
          version: opts.version,
          namespace: opts.namespace,
          plural: opts.plural,
          limit: opts.limit,
        })
      : await apis.custom.listClusterCustomObject({
          group: opts.group,
          version: opts.version,
          plural: opts.plural,
          limit: opts.limit,
        })
    const items = (res as { items?: unknown[] }).items ?? []
    return { items: items as Array<Record<string, unknown>> }
  } catch (err) {
    return wrapK8sError(err)
  }
}

/**
 * Walk ownerReferences upward: Pod → ReplicaSet → Deployment. This is what turns
 * "a pod is crashlooping" into "this Deployment is broken", which is the question
 * the person actually has.
 */
export async function ownerChain(
  cluster: ClusterRow,
  kind: string,
  name: string,
  namespace: string,
): Promise<ResourceSummary[]> {
  const chain: ResourceSummary[] = []
  let currentKind: string | undefined = kind
  let currentName: string | undefined = name
  // bounded: an owner cycle is impossible in a healthy cluster and fatal in a loop
  for (let depth = 0; depth < 5 && currentKind && currentName; depth += 1) {
    let summary: ResourceSummary
    try {
      summary = (await getResource(cluster, currentKind, currentName, namespace)).summary
    } catch {
      break
    }
    if (depth > 0) chain.push(summary)
    const controller = summary.ownerReferences.find((o) => o.controller) ?? summary.ownerReferences[0]
    if (!controller) break
    const nextKind = KIND_BY_K8S_KIND.get(controller.kind)
    if (!nextKind) break
    currentKind = nextKind
    currentName = controller.name
  }
  return chain
}

/**
 * Namespace rollup for the cluster overview: how many workloads and pods live in
 * each namespace, and how many of those pods are unhealthy. Two list calls, not
 * one per namespace.
 */
export async function namespaceOverview(
  cluster: ClusterRow,
): Promise<Array<Record<string, unknown>>> {
  const apis = await apisFor(cluster)
  try {
    const [namespaces, pods, deployments] = await Promise.all([
      apis.core.listNamespace(),
      apis.core.listPodForAllNamespaces(),
      apis.apps.listDeploymentForAllNamespaces(),
    ])
    const rollup = new Map<string, { pods: number; unhealthy: number; deployments: number }>()
    for (const ns of namespaces.items) {
      rollup.set(ns.metadata?.name ?? '', { pods: 0, unhealthy: 0, deployments: 0 })
    }
    for (const pod of pods.items) {
      const entry = rollup.get(pod.metadata?.namespace ?? '')
      if (!entry) continue
      entry.pods += 1
      const status = podStatus(pod)
      if (status !== 'Running' && status !== 'Succeeded') entry.unhealthy += 1
    }
    for (const dep of deployments.items) {
      const entry = rollup.get(dep.metadata?.namespace ?? '')
      if (entry) entry.deployments += 1
    }
    return namespaces.items.map((ns) => {
      const name = ns.metadata?.name ?? ''
      const entry = rollup.get(name) ?? { pods: 0, unhealthy: 0, deployments: 0 }
      return {
        name,
        phase: ns.status?.phase ?? null,
        createdAt: ns.metadata?.creationTimestamp ?? null,
        labels: ns.metadata?.labels ?? {},
        ...entry,
      }
    })
  } catch (err) {
    return wrapK8sError(err)
  }
}

/**
 * §14.1's four read functions, re-exported unchanged. The old `/infra/k8s/*` routes
 * keep importing them from `infra/k8s.ts` — this re-export exists so new code has
 * one place to look, not so the old code has to move.
 */
export { listDeployments, listEvents, listNamespaces, listPods } from '../infra/k8s.js'
