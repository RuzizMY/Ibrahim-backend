import type { V1Job } from '@kubernetes/client-node'
import { apisFor, type ClusterRow } from '../../k8s/client.js'
import { loadCluster } from '../../k8s/service.js'
import type { ExecutorRef } from '../schemas.js'
import type { TaskContext, TaskResult } from '../tasks/index.js'
import { buildScriptProgram, parseScriptOutput } from './remote-script.js'
import type { Executor } from './types.js'

/**
 * WORKFLOW_DAG W5 — the Kubernetes Job executor.
 *
 * "A pandas/duckdb job needing 32 GB runs on a k8s node while the glue tasks stay
 * inline" is the phase's done-when, and this is the piece that does it. It reuses
 * the shipped cluster registry and its RBAC: the credentials are the cluster's,
 * so a workspace can only schedule where it could already read.
 *
 * `backoffLimit: 0` on purpose — retries belong to the DAG (per-task, visible in
 * the run, seeded from prior outputs), not to a controller that would silently
 * re-run a task the engine believes failed once.
 */

const DEFAULT_IMAGES: Record<'nodejs' | 'python', string> = {
  nodejs: 'node:20-bookworm-slim',
  python: 'python:3.12-slim',
}

const POLL_MS = 2000

/** k8s names: lowercase alphanumeric and dashes, ≤63 chars. */
const k8sName = (...parts: string[]): string =>
  parts
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 63)
    .replace(/-$/, '')

export function buildJobSpec(ctx: TaskContext, ref: Extract<ExecutorRef, { kind: 'k8sJob' }>): V1Job {
  const spec = ctx.spec.run
  const name = k8sName('ibr', ctx.spec.id, ctx.runId.slice(0, 8), String(ctx.mapIndex ?? 0), String(ctx.attempt))

  let image: string
  let command: string[] | undefined
  let args: string[] | undefined
  let env: { name: string; value: string }[] = []
  let workdir: string | undefined

  if (spec.kind === 'script') {
    image = ref.image ?? DEFAULT_IMAGES[spec.language]
    command = ['sh', '-c', buildScriptProgram(ctx).shell]
  } else if (spec.kind === 'container') {
    image = spec.image
    command = spec.command.length > 0 ? spec.command : undefined
    args = spec.args.length > 0 ? spec.args : undefined
    env = Object.entries(spec.env).map(([k, v]) => ({ name: k, value: v }))
    workdir = spec.workdir
  } else {
    throw new Error(
      `the k8sJob executor runs \`script\` and \`container\` tasks; "${ctx.spec.id}" is a ${spec.kind} task`,
    )
  }

  const res = ctx.spec.resources
  const requests: Record<string, string> = {}
  if (res?.cpu) requests.cpu = String(res.cpu)
  if (res?.memoryMb) requests.memory = `${res.memoryMb}Mi`
  const limits: Record<string, string> = { ...requests }
  if (res?.gpu) limits['nvidia.com/gpu'] = String(res.gpu)

  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name,
      namespace: ref.namespace,
      labels: {
        'app.kubernetes.io/managed-by': 'ibrahim',
        'ibrahim.io/workflow': k8sName(ctx.workflow.id),
        'ibrahim.io/run': k8sName(ctx.runId),
        'ibrahim.io/task': k8sName(ctx.spec.id),
      },
    },
    spec: {
      backoffLimit: 0,
      // a Job left behind by a crashed worker still disappears on its own
      ttlSecondsAfterFinished: ref.keepJob ? 3600 : 300,
      activeDeadlineSeconds: Math.ceil(ctx.timeoutMs / 1000),
      template: {
        metadata: { labels: { 'ibrahim.io/run': k8sName(ctx.runId), 'ibrahim.io/task': k8sName(ctx.spec.id) } },
        spec: {
          restartPolicy: 'Never',
          ...(ref.serviceAccount ? { serviceAccountName: ref.serviceAccount } : {}),
          ...(Object.keys(ref.nodeSelector).length > 0 ? { nodeSelector: ref.nodeSelector } : {}),
          containers: [
            {
              name: 'task',
              image,
              ...(command ? { command } : {}),
              ...(args ? { args } : {}),
              ...(workdir ? { workingDir: workdir } : {}),
              env: [
                ...env,
                { name: 'IBRAHIM_RUN_ID', value: ctx.runId },
                { name: 'IBRAHIM_TASK_ID', value: ctx.spec.id },
              ],
              ...(Object.keys(limits).length > 0 ? { resources: { requests, limits } } : {}),
            },
          ],
        },
      },
    },
  }
}

async function jobPodLogs(cluster: ClusterRow, namespace: string, jobName: string): Promise<string> {
  const apis = await apisFor(cluster)
  try {
    const pods = await apis.core.listNamespacedPod({ namespace, labelSelector: `job-name=${jobName}` })
    let out = ''
    for (const pod of pods.items ?? []) {
      const podName = pod.metadata?.name
      if (!podName) continue
      const logs = await apis.core
        .readNamespacedPodLog({ name: podName, namespace, container: 'task', limitBytes: 1_000_000 })
        .catch(() => '')
      out += typeof logs === 'string' ? logs : String(logs)
    }
    return out
  } catch {
    // a Job that never scheduled a pod has no logs; that is a status, not an error
    return ''
  }
}

export const k8sJobExecutor: Executor = {
  kind: 'k8sJob',
  async run(ctx: TaskContext, ref: ExecutorRef): Promise<TaskResult> {
    if (ref.kind !== 'k8sJob') throw new Error('k8sJobExecutor got a non-k8sJob executor ref')
    const cluster = await loadCluster(ctx.workspaceId, ref.clusterId)
    const apis = await apisFor(cluster)
    const job = buildJobSpec(ctx, ref)
    const name = job.metadata!.name!

    ctx.log('system', `creating Job ${ref.namespace}/${name} on cluster ${cluster.name}`)
    await apis.batch.createNamespacedJob({ namespace: ref.namespace, body: job })

    const deadline = Date.now() + ctx.timeoutMs
    let succeeded = false
    let failureReason = ''
    try {
      for (;;) {
        if (ctx.signal.aborted) throw new Error('run canceled')
        const current = await apis.batch.readNamespacedJobStatus({ name, namespace: ref.namespace })
        const status = current.status ?? {}
        if ((status.succeeded ?? 0) > 0) {
          succeeded = true
          break
        }
        if ((status.failed ?? 0) > 0) {
          failureReason =
            status.conditions?.find((c) => c.type === 'Failed')?.message ?? `Job ${name} reported a failed pod`
          break
        }
        if (Date.now() > deadline) {
          failureReason = `Job ${name} did not finish within ${ctx.timeoutMs}ms`
          break
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS))
      }

      const logs = await jobPodLogs(cluster, ref.namespace, name)
      const parsed = parseScriptOutput(logs, { plainMarker: ctx.spec.run.kind === 'script' && ctx.spec.run.source?.type === 'file' })
      for (const line of parsed.logLines.slice(0, 500)) ctx.log('stdout', line.slice(0, 8192))

      if (!succeeded) throw new Error(failureReason || `Job ${name} failed`)
      return {
        output: parsed.hasOutput ? parsed.output : { job: name, namespace: ref.namespace, logs: logs.slice(-8192) },
        rowCount: ctx.rows.length,
        preview: { executor: 'k8sJob', cluster: cluster.name, namespace: ref.namespace, job: name },
      }
    } finally {
      if (!ref.keepJob) {
        // Background propagation: delete the Job AND its pods, without blocking
        // the task on the API server garbage collector
        await apis.batch
          .deleteNamespacedJob({ name, namespace: ref.namespace, propagationPolicy: 'Background' })
          .catch(() => {})
      }
    }
  },
}
