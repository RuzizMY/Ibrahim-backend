import { AppsV1Api, CoreV1Api } from '@kubernetes/client-node'
import { vault } from '../../lib/vault.js'
import { kubeClientFor } from '../deployments/drivers.js'
import type { TargetSecrets } from '../deployments/schemas.js'
import { resolveAppTarget, type ApplicationRow, type AppEnvironmentRow } from './service.js'

/**
 * What the application's instances are printing right now, read straight from
 * the cluster.
 *
 * The Runtime tab reads `ibrahim-logs`, which only holds what a collector
 * shipped. On a cluster with no agent that tab is empty forever and says nothing
 * about why — while the lines are sitting on the pods, one API call away, behind
 * a kubeconfig the deploy target already holds. This is that call.
 *
 * It is a TAIL, not a store: nothing is indexed, searched or kept, and a
 * restarted container's earlier output is reachable only through `previous`.
 * The collected view stays the searchable one; this is the one that works
 * before anybody has installed anything.
 *
 * Read-only, through the same target credential scaling and domains use. The
 * pods are found by the Deployment's OWN selector rather than a label we guess,
 * so a workload the driver created before identity labels existed is still found.
 */

const MAX_PODS = 6
/** per pod — a tail somebody reads, not an export */
const MAX_BYTES = 256 * 1024

export interface InstanceLog {
  pod: string
  phase: string
  ready: boolean
  restarts: number
  startedAt: string | null
  container: string | null
  logs: string
  /** why this pod's lines could not be read — a failed read is never an empty log */
  error: string | null
}

export type InstanceLogs =
  | { available: true; namespace: string; workload: string; pods: InstanceLog[]; truncatedPods: number }
  | { available: false; reason: 'not_deployed' | 'unsupported_target' | 'unreachable'; message: string }

const messageOf = (err: unknown): string => {
  const e = err as { body?: unknown; message?: string }
  if (typeof e?.body === 'string') {
    try {
      const parsed = JSON.parse(e.body) as { message?: string }
      if (parsed.message) return parsed.message
    } catch {
      return e.body.slice(0, 300)
    }
  }
  if (e?.body && typeof e.body === 'object' && 'message' in e.body) return String((e.body as { message: unknown }).message)
  return e?.message ?? 'unknown error'
}

export async function appInstanceLogs(
  app: ApplicationRow,
  environment: AppEnvironmentRow,
  opts: { tailLines: number; previous: boolean },
): Promise<InstanceLogs> {
  if (!app.serviceId) {
    return { available: false, reason: 'not_deployed', message: 'This application has not been deployed yet.' }
  }
  const ctx = await resolveAppTarget(app, environment)
  if (ctx.target.type !== 'kubernetes') {
    return {
      available: false,
      reason: 'unsupported_target',
      message: `Live instance logs are read from a Kubernetes cluster. This environment runs on a ${ctx.target.type} target, so its output is only available once a collector ships it.`,
    }
  }

  try {
    const secrets = (await vault.getAll('deployment', ctx.target.id)) as TargetSecrets
    const kc = kubeClientFor(ctx.target, secrets)
    const core = kc.makeApiClient(CoreV1Api)
    const apps = kc.makeApiClient(AppsV1Api)

    const deployment = await apps
      .readNamespacedDeployment({ name: ctx.deploymentName, namespace: ctx.namespace })
      .catch(() => null)
    const match = deployment?.spec?.selector?.matchLabels ?? { 'app.kubernetes.io/name': ctx.deploymentName }
    const labelSelector = Object.entries(match)
      .map(([k, v]) => `${k}=${v}`)
      .join(',')

    const list = await core.listNamespacedPod({ namespace: ctx.namespace, labelSelector })
    // newest first: after a deploy the pods worth reading are the new ones
    const pods = [...list.items].sort((a, b) =>
      String(b.metadata?.creationTimestamp ?? '').localeCompare(String(a.metadata?.creationTimestamp ?? '')),
    )

    const out: InstanceLog[] = []
    for (const pod of pods.slice(0, MAX_PODS)) {
      const name = pod.metadata?.name ?? ''
      const containers = pod.spec?.containers ?? []
      const container =
        containers.find((c) => c.name === ctx.containerName)?.name ?? containers[0]?.name ?? null
      const status = pod.status?.containerStatuses?.find((s) => s.name === container)
      const base = {
        pod: name,
        phase: status?.state?.waiting?.reason ?? pod.status?.phase ?? 'Unknown',
        ready: status?.ready ?? false,
        restarts: status?.restartCount ?? 0,
        startedAt: pod.status?.startTime ? new Date(pod.status.startTime).toISOString() : null,
        container,
      }
      if (!container) {
        out.push({ ...base, logs: '', error: 'This pod has no containers.' })
        continue
      }
      try {
        const logs = await core.readNamespacedPodLog({
          name,
          namespace: ctx.namespace,
          container,
          previous: opts.previous,
          tailLines: opts.tailLines,
          timestamps: true,
          limitBytes: MAX_BYTES,
        })
        out.push({ ...base, logs: typeof logs === 'string' ? logs : String(logs ?? ''), error: null })
      } catch (err) {
        out.push({ ...base, logs: '', error: messageOf(err) })
      }
    }

    return {
      available: true,
      namespace: ctx.namespace,
      workload: ctx.deploymentName,
      pods: out,
      truncatedPods: Math.max(0, pods.length - MAX_PODS),
    }
  } catch (err) {
    return { available: false, reason: 'unreachable', message: `The cluster could not be read: ${messageOf(err)}` }
  }
}
