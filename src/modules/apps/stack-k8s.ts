import { errors } from '../../lib/errors.js'
import type { WorkspaceRole } from '../k8s/rbac.js'
import { runApply, type ApplyResult } from '../k8s/apply.js'
import type { ClusterRow } from '../k8s/client.js'
import { createRepo, listReleases, listRepos, normalizeRepoUrl, runRelease, type RepoRow } from '../k8s/helm.js'
import type { OperationActor } from '../k8s/ops.js'
import { listResources } from '../k8s/reader.js'
import {
  expectedPods,
  parseStackOptions,
  stackManifest,
  stackServicesFromPods,
  summarizeK8sStatus,
  type StackDef,
  type StackInstallStatus,
  type StackOperator,
  type StackServiceState,
  type StackValues,
} from './stacks.js'

/**
 * A stack on a registered cluster (see `stacks.ts` for the two targets).
 *
 * There is no installer here. An operator is a Helm release, written by the §9
 * Helm engine; a stack's own objects are a manifest, written by the §4 apply
 * engine. Both already preview, check Kubernetes role bindings, refuse a
 * non-admin who would change cluster permissions, and record what they did in
 * `k8s_operations` — so every one of those holds for a stack without a line of
 * it being repeated.
 *
 * Each install gets a NAMESPACE of its own, named like the install. That is
 * what makes removal honest: "keep the data" deletes the workloads and leaves
 * the claims in a namespace that still exists, and "erase it" deletes the
 * namespace and with it everything that was ever in it.
 */

export interface K8sActor {
  userId: string
  role: WorkspaceRole
  ip?: string
}

const actorOf = (who: K8sActor): OperationActor => ({ type: 'user', id: who.userId, ip: who.ip })
const authzOf = (who: K8sActor) => ({ userId: who.userId, role: who.role })
const isAdmin = (role: WorkspaceRole): boolean => role === 'owner' || role === 'admin'

/** a CRD is served a moment after it is created; this is how long that moment is allowed to be */
const CRD_WAIT_MS = 30_000
const CRD_RETRY_MS = 3_000

function failureOf(result: ApplyResult): string {
  const failed = result.objects.filter((o) => o.status === 'failed')
  const detail = failed
    .slice(0, 3)
    .map((o) => `${o.kind} ${o.name}: ${o.error ?? 'failed'}`)
    .join('; ')
  return detail || `apply ended ${result.outcome}`
}

/**
 * The operator's chart repository, found by URL and registered on the spot for
 * an admin — the same rule a blueprint item follows, because registering makes
 * the SERVER fetch a URL.
 */
async function repoFor(workspaceId: string, who: K8sActor, operator: StackOperator): Promise<RepoRow> {
  const wanted = normalizeRepoUrl(operator.repo.url)
  const repos = await listRepos(workspaceId)
  const hit = repos.find((r) => r.url === wanted)
  if (hit) return hit
  const taken = new Set(repos.map((r) => r.name))
  let name = operator.repo.name
  for (let i = 2; taken.has(name); i++) name = `${operator.repo.name}-${i}`
  return createRepo(workspaceId, who.userId, { name, url: operator.repo.url })
}

/**
 * Install the operator unless the cluster already has it. Returns whether it
 * was installed just now — the caller then knows its CRDs may not be served yet.
 *
 * An operator is cluster-wide and writes ClusterRoles, so only an admin may
 * bring one. Somebody else is told that, rather than being let through to a
 * refusal three objects into the chart.
 */
export async function ensureOperator(cluster: ClusterRow, who: K8sActor, operator: StackOperator): Promise<boolean> {
  const releases = await listReleases(cluster, operator.namespace)
  const live = releases.find((r) => r.name === operator.releaseName && r.status !== 'uninstalled')
  if (live) return false
  if (!isAdmin(who.role)) {
    throw errors.forbidden(
      `${operator.title} is not installed on ${cluster.name}, and installing it changes cluster-wide permissions — a workspace admin must install this stack the first time.`,
    )
  }
  const repo = await repoFor(cluster.workspaceId, who, operator)
  const outcome = await runRelease(
    cluster,
    actorOf(who),
    authzOf(who),
    {
      op: 'install',
      releaseName: operator.releaseName,
      namespace: operator.namespace,
      dryRun: false,
      force: false,
      repoId: repo.id,
      chart: operator.chart,
      version: operator.version,
      values: operator.values,
      createNamespace: true,
    },
    cluster.workspaceId,
  )
  if (outcome.apply.outcome !== 'applied') {
    throw errors.conflict('stack_operator_failed', `${operator.title} could not be installed on ${cluster.name}: ${failureOf(outcome.apply)}`)
  }
  return true
}

const notServedYet = (result: ApplyResult): boolean =>
  result.outcome === 'invalid' &&
  result.objects.filter((o) => o.status === 'failed').every((o) => /does not serve/.test(o.error ?? ''))

/**
 * Apply the stack's objects. When the operator was installed a moment ago its
 * CRDs may not be served yet, and the apply engine — rightly — refuses the whole
 * batch rather than applying half of it. That one refusal is retried; any other
 * is the answer.
 */
async function applyStack(cluster: ClusterRow, who: K8sActor, manifest: string, namespace: string, waitForCrds: boolean): Promise<void> {
  const deadline = Date.now() + (waitForCrds ? CRD_WAIT_MS : 0)
  for (;;) {
    const result = await runApply(
      cluster,
      actorOf(who),
      { manifest, mode: 'apply', dryRun: false, force: false, defaultNamespace: namespace },
      authzOf(who),
    )
    if (result.outcome === 'applied') return
    if (notServedYet(result) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, CRD_RETRY_MS))
      continue
    }
    throw errors.conflict('stack_install_failed', `The stack could not be applied to ${cluster.name}: ${failureOf(result)}`)
  }
}

export async function installStackOnCluster(args: {
  cluster: ClusterRow
  who: K8sActor
  stack: StackDef
  values: StackValues
  secrets: Record<string, string>
  files: Record<string, string>
  namespace: string
}): Promise<{ operatorInstalled: boolean }> {
  const { cluster, who, stack } = args
  const manifest = stackManifest(stack, { namespace: args.namespace, values: args.values, secrets: args.secrets, files: args.files })
  const operator = stack.kubernetes?.operator
  const operatorInstalled = operator ? await ensureOperator(cluster, who, operator) : false
  await applyStack(cluster, who, manifest, args.namespace, operatorInstalled)
  return { operatorInstalled }
}

export interface K8sStackReading {
  status: StackInstallStatus
  services: StackServiceState[]
}

/** What the cluster says is running in the stack's namespace, read live. */
export async function readStackOnCluster(cluster: ClusterRow, stack: StackDef, values: StackValues, namespace: string): Promise<K8sStackReading> {
  const { items } = await listResources(cluster, 'pods', { namespace, limit: 200 })
  const services = stackServicesFromPods(
    items.map((pod) => ({
      name: pod.name,
      status: pod.status,
      ready: String((pod.detail as { ready?: unknown } | undefined)?.ready ?? '0/0'),
    })),
  )
  return { status: summarizeK8sStatus(services, expectedPods(stack, values)), services }
}

/**
 * Remove a stack from its cluster.
 *
 * Erasing deletes the namespace, and so every claim in it. Keeping the data
 * deletes the stack's own objects and leaves the namespace: the operator and
 * the StatefulSet controller both leave PersistentVolumeClaims behind, and they
 * stay there, named, for whoever wants them back. The operator itself is never
 * removed — it belongs to the cluster, not to this stack.
 */
export async function removeStackFromCluster(args: {
  cluster: ClusterRow
  who: K8sActor
  stack: StackDef
  values: StackValues
  namespace: string
  removeVolumes: boolean
}): Promise<void> {
  const { cluster, who, stack, namespace } = args
  // deletion matches on kind and name only, so the passwords need not be the real ones
  const full = stackManifest(stack, { namespace, values: parseStackOptions(stack, args.values, 'kubernetes'), secrets: {} })
  const docs = full.split(/^---$/m).filter((doc) => doc.trim())
  const isNamespace = (doc: string): boolean => /^kind:\s*Namespace\s*$/m.test(doc)
  const manifest = (args.removeVolumes ? docs.filter(isNamespace) : docs.filter((doc) => !isNamespace(doc))).join('\n---\n')
  const result = await runApply(
    cluster,
    actorOf(who),
    { manifest, mode: 'delete', dryRun: false, force: false, defaultNamespace: namespace },
    authzOf(who),
  )
  if (result.outcome !== 'applied') {
    throw errors.conflict('stack_remove_failed', `The stack could not be removed from ${cluster.name}: ${failureOf(result)}`)
  }
}
