import { apisFor, type ClusterRow } from './client.js'
import { podStatus } from './reader.js'
import type { Read } from './setup.js'

/**
 * KUBERNETES.md §13 (node pools) + the read half of §12 (upgrade preflight).
 *
 * Everything here is read from the Kubernetes API with the credential the
 * cluster already has — no cloud account is asked anything, and nothing is
 * written. Three rules:
 *
 *   1. **A pool is what the nodes say it is.** Providers stamp their pool on
 *      every node (`eks.amazonaws.com/nodegroup`, `cloud.google.com/gke-nodepool`,
 *      …), so grouping needs no provider API and works the same for an adopted
 *      kubeconfig as for a cloud-derived cluster. A node with no such label is
 *      grouped by role, and said to be ungrouped rather than guessed into a pool.
 *   2. **Capacity is requests against allocatable**, the number the scheduler
 *      uses. Live usage (metrics-server) is shown beside it when there is one
 *      and never substituted for it: a pool at 20% usage and 95% requested is
 *      full, whatever the graph says.
 *   3. **A failed read is never a pass** (the `setup.ts` split): `gatherPoolFacts`
 *      reads, `derivePools` / `derivePreflight` are pure, and a check whose
 *      input could not be read is skipped or `unknown`, not `ok`.
 */

// ---- quantities -----------------------------------------------------------------------

/** "4" · "3800m" · "123456789n" → cores. Unparseable contributes 0 rather than NaN-ing a rollup. */
export function parseCpu(value: string | undefined | null): number {
  if (!value) return 0
  const m = /^(\d+(?:\.\d+)?)([num]?)$/.exec(String(value).trim())
  if (!m) return 0
  const n = Number(m[1])
  return m[2] === 'n' ? n / 1e9 : m[2] === 'u' ? n / 1e6 : m[2] === 'm' ? n / 1e3 : n
}

const MEMORY_SCALE: Record<string, number> = {
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  Ei: 1024 ** 6,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  m: 1e-3,
}

/** "16305980Ki" · "2Gi" · "128M" → bytes. */
export function parseMemory(value: string | undefined | null): number {
  if (!value) return 0
  const m = /^(\d+(?:\.\d+)?)([A-Za-z]{0,2})$/.exec(String(value).trim())
  if (!m) return 0
  const scale = m[2] ? MEMORY_SCALE[m[2]] : 1
  return scale === undefined ? 0 : Number(m[1]) * scale
}

/** "v1.34.1+k3s1" → 34 */
export function minorOf(version: string | null | undefined): number | null {
  const m = /^v?\d+\.(\d+)/.exec(version ?? '')
  return m ? Number(m[1]) : null
}

// ---- facts ----------------------------------------------------------------------------

export interface TaintFact {
  key: string
  value: string
  effect: string
}

export interface NodeFact {
  name: string
  labels: Record<string, string>
  taints: TaintFact[]
  ready: boolean
  /** the first condition that explains a NotReady node */
  notReadyReason: string | null
  cordoned: boolean
  kubeletVersion: string
  cpuAllocatable: number
  memAllocatable: number
  podCapacity: number
  createdAt: string | null
}

/** One scheduled, unfinished pod as the per-node pod map draws it. */
export interface PodCell {
  namespace: string
  name: string
  status: string
}

export interface PodFact {
  namespace: string
  name: string
  node: string
  cpuRequest: number
  memRequest: number
  /** the controller kind that would recreate it, or null for a bare pod */
  owner: string | null
  /** a static pod mirrored by the kubelet — it has no controller and is not lost on drain */
  mirror: boolean
  /** the reader's status word (`Running`, `CrashLoopBackOff`, …) — what the pod map colours by */
  status?: string
  /** the workload that owns it (ReplicaSet → its Deployment), for cost allocation; null for a bare pod */
  workload?: { kind: string; name: string } | null
}

/**
 * The workload a pod belongs to, without listing ReplicaSets: a Deployment's
 * ReplicaSet is named `<deployment>-<pod-template-hash>` and the pod carries the
 * hash as a label, so stripping it is exact. A ReplicaSet without the label is
 * reported as itself rather than guessed into a Deployment.
 */
export function workloadOfPod(
  owner: { kind: string; name: string } | undefined,
  labels: Record<string, string>,
): { kind: string; name: string } | null {
  if (!owner) return null
  const hash = labels['pod-template-hash']
  if (owner.kind === 'ReplicaSet' && hash && owner.name.endsWith(`-${hash}`)) {
    return { kind: 'deployments', name: owner.name.slice(0, -(hash.length + 1)) }
  }
  const plural: Record<string, string> = {
    ReplicaSet: 'replicasets',
    StatefulSet: 'statefulsets',
    DaemonSet: 'daemonsets',
    Job: 'jobs',
  }
  const kind = plural[owner.kind]
  return kind ? { kind, name: owner.name } : null
}

export interface PdbFact {
  namespace: string
  name: string
  disruptionsAllowed: number
  expectedPods: number
}

export interface PoolFacts {
  version: Read<{ gitVersion: string; minor: number | null }>
  nodes: Read<NodeFact[]>
  pods: Read<PodFact[]>
  /** the pod list hit `POD_LIMIT`: requests are a floor, not a total */
  podsTruncated: boolean
  /** metrics-server is optional — its absence is not an error, it is less data */
  usage: Read<Array<{ name: string; cpu: number; memory: number }>> | null
  pdbs: Read<PdbFact[]>
}

const POD_LIMIT = 5000
const ok = <T>(value: T): Read<T> => ({ ok: true, value })
const errorOf = (err: unknown): string =>
  ((err as { body?: { message?: string } }).body?.message ?? (err as Error).message ?? 'read failed').slice(0, 300)

async function attempt<T>(fn: () => Promise<T>): Promise<Read<T>> {
  try {
    return ok(await fn())
  } catch (err) {
    return { ok: false, error: errorOf(err) }
  }
}

interface ContainerLike {
  resources?: { requests?: Record<string, string> }
}

/**
 * What the scheduler reserves for a pod: the sum of its containers, or its
 * largest init container when that is bigger (init containers run one at a time).
 */
export function podRequests(spec: { containers?: ContainerLike[]; initContainers?: ContainerLike[] } | undefined): { cpu: number; memory: number } {
  const sum = (list: ContainerLike[] | undefined, key: string, parse: (v: string | undefined) => number) =>
    (list ?? []).reduce((n, c) => n + parse(c.resources?.requests?.[key]), 0)
  const max = (list: ContainerLike[] | undefined, key: string, parse: (v: string | undefined) => number) =>
    (list ?? []).reduce((n, c) => Math.max(n, parse(c.resources?.requests?.[key])), 0)
  return {
    cpu: Math.max(sum(spec?.containers, 'cpu', parseCpu), max(spec?.initContainers, 'cpu', parseCpu)),
    memory: Math.max(sum(spec?.containers, 'memory', parseMemory), max(spec?.initContainers, 'memory', parseMemory)),
  }
}

export async function gatherPoolFacts(cluster: ClusterRow): Promise<PoolFacts> {
  const apis = await apisFor(cluster)
  let podsTruncated = false

  const [version, nodes, pods, usage, pdbs] = await Promise.all([
    attempt(async () => {
      const code = await apis.version.getCode()
      return { gitVersion: code.gitVersion ?? '', minor: minorOf(code.gitVersion) }
    }),
    attempt(async () =>
      (await apis.core.listNode()).items.map((node): NodeFact => {
        const conditions = node.status?.conditions ?? []
        const ready = conditions.find((c) => c.type === 'Ready')?.status === 'True'
        const bad = conditions.find((c) => c.type !== 'Ready' && c.status === 'True')
        return {
          name: node.metadata?.name ?? '',
          labels: node.metadata?.labels ?? {},
          taints: (node.spec?.taints ?? []).map((t) => ({ key: t.key, value: t.value ?? '', effect: t.effect })),
          ready,
          notReadyReason: ready ? null : (bad?.type ?? conditions.find((c) => c.type === 'Ready')?.reason ?? 'NotReady'),
          cordoned: Boolean(node.spec?.unschedulable),
          kubeletVersion: node.status?.nodeInfo?.kubeletVersion ?? '',
          cpuAllocatable: parseCpu(node.status?.allocatable?.cpu),
          memAllocatable: parseMemory(node.status?.allocatable?.memory),
          podCapacity: Number(node.status?.allocatable?.pods ?? 0) || 0,
          createdAt: node.metadata?.creationTimestamp ? new Date(node.metadata.creationTimestamp).toISOString() : null,
        }
      }),
    ),
    attempt(async () => {
      // a finished pod holds no requests; leaving it out is what the scheduler does
      const list = await apis.core.listPodForAllNamespaces({
        fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed',
        limit: POD_LIMIT,
      })
      podsTruncated = Boolean(list.metadata?._continue)
      return list.items
        .filter((p) => p.spec?.nodeName)
        .map((p): PodFact => {
          const req = podRequests(p.spec)
          const owner = (p.metadata?.ownerReferences ?? []).find((o) => o.controller)
          return {
            namespace: p.metadata?.namespace ?? '',
            name: p.metadata?.name ?? '',
            node: p.spec!.nodeName!,
            cpuRequest: req.cpu,
            memRequest: req.memory,
            owner: owner?.kind ?? null,
            mirror: Boolean(p.metadata?.annotations?.['kubernetes.io/config.mirror']),
            status: podStatus(p),
            workload: workloadOfPod(owner, p.metadata?.labels ?? {}),
          }
        })
    }),
    apis.metrics
      .getNodeMetrics()
      .then((res) => ok(res.items.map((n) => ({ name: n.metadata.name, cpu: parseCpu(n.usage.cpu), memory: parseMemory(n.usage.memory) }))))
      .catch(() => null),
    attempt(async () =>
      (await apis.policy.listPodDisruptionBudgetForAllNamespaces()).items.map(
        (b): PdbFact => ({
          namespace: b.metadata?.namespace ?? '',
          name: b.metadata?.name ?? '',
          disruptionsAllowed: b.status?.disruptionsAllowed ?? 0,
          expectedPods: b.status?.expectedPods ?? 0,
        }),
      ),
    ),
  ])

  return { version, nodes, pods, podsTruncated, usage, pdbs }
}

// ---- grouping -------------------------------------------------------------------------

export type PoolSource = 'eks' | 'gke' | 'aks' | 'doks' | 'karpenter' | 'role' | 'none'

/** First match wins. Karpenter before EKS: a Karpenter node on EKS carries no nodegroup label, but be explicit. */
const POOL_LABELS: Array<{ key: string; source: PoolSource }> = [
  { key: 'karpenter.sh/nodepool', source: 'karpenter' },
  { key: 'eks.amazonaws.com/nodegroup', source: 'eks' },
  { key: 'alpha.eksctl.io/nodegroup-name', source: 'eks' },
  { key: 'cloud.google.com/gke-nodepool', source: 'gke' },
  { key: 'kubernetes.azure.com/agentpool', source: 'aks' },
  { key: 'agentpool', source: 'aks' },
  { key: 'doks.digitalocean.com/node-pool', source: 'doks' },
]

const ROLE_PREFIX = 'node-role.kubernetes.io/'
const CONTROL_PLANE_ROLES = new Set(['control-plane', 'master'])

export const isControlPlane = (labels: Record<string, string>): boolean =>
  Object.keys(labels).some((k) => k.startsWith(ROLE_PREFIX) && CONTROL_PLANE_ROLES.has(k.slice(ROLE_PREFIX.length)))

export function poolOf(labels: Record<string, string>): { name: string; source: PoolSource } {
  for (const { key, source } of POOL_LABELS) if (labels[key]) return { name: labels[key]!, source }
  if (isControlPlane(labels)) return { name: 'control-plane', source: 'role' }
  const role = Object.keys(labels)
    .filter((k) => k.startsWith(ROLE_PREFIX))
    .map((k) => k.slice(ROLE_PREFIX.length))
    .filter(Boolean)
    .sort()[0]
  return role ? { name: role, source: 'role' } : { name: 'ungrouped', source: 'none' }
}

/** `null` = the node does not say. Never defaulted to on-demand: an unlabelled node is not known to be either. */
export function capacityTypeOf(labels: Record<string, string>): 'spot' | 'on-demand' | null {
  const raw = (
    labels['karpenter.sh/capacity-type'] ??
    labels['eks.amazonaws.com/capacityType'] ??
    labels['kubernetes.azure.com/scalesetpriority'] ??
    ''
  ).toLowerCase()
  if (raw === 'spot') return 'spot'
  if (labels['cloud.google.com/gke-spot'] === 'true' || labels['cloud.google.com/gke-preemptible'] === 'true') return 'spot'
  if (raw === 'on_demand' || raw === 'on-demand' || raw === 'regular') return 'on-demand'
  return null
}

const instanceTypeOf = (l: Record<string, string>): string | null =>
  l['node.kubernetes.io/instance-type'] ?? l['beta.kubernetes.io/instance-type'] ?? null
const zoneOf = (l: Record<string, string>): string | null =>
  l['topology.kubernetes.io/zone'] ?? l['failure-domain.beta.kubernetes.io/zone'] ?? null

// ---- pools (pure) ---------------------------------------------------------------------

export interface Measure {
  allocatable: number
  /** null when the pod list could not be read */
  requested: number | null
  /** null when there is no metrics-server, or its read failed */
  used: number | null
}

export interface NodeRow {
  name: string
  ready: boolean
  notReadyReason: string | null
  cordoned: boolean
  instanceType: string | null
  zone: string | null
  capacityType: 'spot' | 'on-demand' | null
  kubeletVersion: string
  cpu: Measure
  memory: Measure
  /** `items` is the same read `count` came from — null when the pod list was not read */
  pods: { count: number | null; capacity: number; items: PodCell[] | null }
  taints: TaintFact[]
  labels: Record<string, string>
  createdAt: string | null
}

export type FindingSeverity = 'error' | 'warn' | 'info'

export interface PoolFinding {
  code:
    | 'unschedulable'
    | 'not_ready'
    | 'cordoned'
    | 'overcommitted'
    | 'pods_full'
    | 'hot'
    | 'underutilized'
    | 'padded_requests'
    | 'single_zone'
    | 'mixed_versions'
    | 'kubelet_ahead'
    | 'kubelet_behind'
  severity: FindingSeverity
  message: string
}

export interface NodePool {
  name: string
  source: PoolSource
  nodes: NodeRow[]
  ready: number
  instanceTypes: string[]
  zones: string[]
  capacityTypes: Array<'spot' | 'on-demand'>
  kubeletVersions: string[]
  /** taints every node of the pool carries — what a pod must tolerate to land here */
  taints: TaintFact[]
  cpu: Measure
  memory: Measure
  pods: { count: number | null; capacity: number }
  findings: PoolFinding[]
}

const uniq = <T>(list: Array<T | null | undefined>): T[] => [...new Set(list.filter((v): v is T => v !== null && v !== undefined && v !== ''))]
const pct = (part: number, whole: number): number => (whole > 0 ? part / whole : 0)
const percent = (ratio: number): string => `${Math.round(ratio * 100)}%`
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

const OVERCOMMIT = 0.9
const UNDERUSED = 0.3
/** a consolidation that leaves the survivors above this would just move the problem */
const PACK_TARGET = 0.8

function findingsFor(pool: Omit<NodePool, 'findings'>, serverMinor: number | null): PoolFinding[] {
  const out: PoolFinding[] = []
  const total = pool.nodes.length
  const usable = pool.nodes.filter((n) => n.ready && !n.cordoned).length
  const notReady = pool.nodes.filter((n) => !n.ready)
  const cordoned = pool.nodes.filter((n) => n.ready && n.cordoned)

  if (usable === 0) {
    out.push({
      code: 'unschedulable',
      severity: 'error',
      message: `Nothing can be scheduled here: ${notReady.length ? `${plural(notReady.length, 'node')} not ready` : ''}${notReady.length && cordoned.length ? ', ' : ''}${cordoned.length ? `${plural(cordoned.length, 'node')} cordoned` : ''}.`,
    })
  } else {
    if (notReady.length > 0) {
      out.push({
        code: 'not_ready',
        severity: 'warn',
        message: `${plural(notReady.length, 'node')} not ready: ${notReady.slice(0, 3).map((n) => `${n.name} (${n.notReadyReason})`).join(', ')}${notReady.length > 3 ? ', …' : ''}.`,
      })
    }
    if (cordoned.length > 0) {
      out.push({
        code: 'cordoned',
        severity: 'info',
        message: `${plural(cordoned.length, 'node')} cordoned (${cordoned.slice(0, 3).map((n) => n.name).join(', ')}${cordoned.length > 3 ? ', …' : ''}) — a drain that was never followed by an uncordon leaves capacity nobody can use.`,
      })
    }
  }

  // requests: only when the pod list was read
  if (pool.cpu.requested !== null && pool.memory.requested !== null) {
    const cpu = pct(pool.cpu.requested, pool.cpu.allocatable)
    const mem = pct(pool.memory.requested, pool.memory.allocatable)
    if (cpu >= OVERCOMMIT || mem >= OVERCOMMIT) {
      const which = cpu >= mem ? `CPU ${percent(cpu)}` : `memory ${percent(mem)}`
      out.push({
        code: 'overcommitted',
        severity: 'warn',
        message: `${which} of what this pool can schedule is already requested. The next pod of any size may stay Pending.`,
      })
    } else if (total >= 2 && pool.source !== 'role' && cpu < UNDERUSED && mem < UNDERUSED) {
      // the survivors must hold every request and still sit under the packing target
      const perNodeCpu = pool.cpu.allocatable / total
      const perNodeMem = pool.memory.allocatable / total
      const needed = Math.max(
        1,
        Math.ceil(pool.cpu.requested / (perNodeCpu * PACK_TARGET)),
        Math.ceil(pool.memory.requested / (perNodeMem * PACK_TARGET)),
      )
      if (needed < total) {
        out.push({
          code: 'underutilized',
          severity: 'info',
          message: `Requests are ${percent(cpu)} CPU and ${percent(mem)} memory of the pool. They would fit on ${needed} of its ${total} nodes — by requests alone; spread constraints and DaemonSets are not considered.`,
        })
      }
    }
  }
  if (pool.pods.count !== null && pool.pods.capacity > 0 && pct(pool.pods.count, pool.pods.capacity) >= OVERCOMMIT) {
    out.push({
      code: 'pods_full',
      severity: 'warn',
      message: `${pool.pods.count} of ${pool.pods.capacity} pod slots are taken. A node's pod limit is separate from CPU and memory, and it runs out first on small instances.`,
    })
  }

  // usage: only when metrics-server answered
  if (pool.cpu.used !== null && pool.memory.used !== null) {
    const cpuUsed = pct(pool.cpu.used, pool.cpu.allocatable)
    const memUsed = pct(pool.memory.used, pool.memory.allocatable)
    if (cpuUsed >= OVERCOMMIT || memUsed >= OVERCOMMIT) {
      out.push({
        code: 'hot',
        severity: 'warn',
        message: `Actually using ${percent(cpuUsed)} CPU and ${percent(memUsed)} memory. Memory this high gets pods OOM-killed or evicted.`,
      })
    }
    if (pool.cpu.requested !== null && pct(pool.cpu.requested, pool.cpu.allocatable) >= 0.5 && pool.cpu.used < pool.cpu.requested * 0.25) {
      out.push({
        code: 'padded_requests',
        severity: 'info',
        message: `${percent(pct(pool.cpu.requested, pool.cpu.allocatable))} of CPU is requested but ${percent(cpuUsed)} is in use right now. The pool looks full to the scheduler because requests are larger than what the pods use — a single reading, not a trend.`,
      })
    }
  }

  if (total >= 2 && pool.zones.length === 1 && pool.source !== 'role') {
    out.push({ code: 'single_zone', severity: 'info', message: `All ${total} nodes are in ${pool.zones[0]}. A zone outage takes the whole pool.` })
  }

  if (pool.kubeletVersions.length > 1) {
    out.push({ code: 'mixed_versions', severity: 'warn', message: `Nodes run different kubelet versions: ${pool.kubeletVersions.join(', ')} — an upgrade that did not finish.` })
  }
  if (serverMinor !== null) {
    const minors = pool.kubeletVersions.map(minorOf).filter((m): m is number => m !== null)
    if (minors.some((m) => m > serverMinor)) {
      out.push({ code: 'kubelet_ahead', severity: 'error', message: `A kubelet here is newer than the control plane (v1.${serverMinor}). That is not a supported combination.` })
    } else if (minors.length > 0) {
      const behind = serverMinor - Math.min(...minors)
      if (behind > 0) {
        out.push({
          code: 'kubelet_behind',
          severity: behind >= 3 ? 'error' : 'info',
          message:
            behind >= 3
              ? `Kubelets are ${behind} minor versions behind the control plane (v1.${serverMinor}). Three is the limit: the control plane cannot be upgraded again until these nodes are.`
              : `Kubelets are ${plural(behind, 'minor version')} behind the control plane (v1.${serverMinor}).`,
        })
      }
    }
  }
  return out
}

export interface NodePoolsView {
  version: string | null
  pools: NodePool[]
  /** inputs that could not be read — every figure depending on one is null and its checks are skipped */
  unread: Array<{ what: 'nodes' | 'pods' | 'metrics' | 'version'; error: string }>
  /** no metrics-server: usage columns are absent, not zero */
  metrics: boolean
  podsTruncated: boolean
}

export function derivePools(facts: PoolFacts): NodePoolsView {
  const unread: NodePoolsView['unread'] = []
  if (!facts.version.ok) unread.push({ what: 'version', error: facts.version.error })
  if (!facts.pods.ok) unread.push({ what: 'pods', error: facts.pods.error })
  if (facts.usage && !facts.usage.ok) unread.push({ what: 'metrics', error: facts.usage.error })
  const version = facts.version.ok ? facts.version.value.gitVersion : null
  const metrics = Boolean(facts.usage?.ok)

  if (!facts.nodes.ok) {
    unread.push({ what: 'nodes', error: facts.nodes.error })
    return { version, pools: [], unread, metrics, podsTruncated: facts.podsTruncated }
  }

  const podsByNode = new Map<string, { cpu: number; memory: number; count: number; items: PodCell[] }>()
  if (facts.pods.ok) {
    for (const p of facts.pods.value) {
      const cur = podsByNode.get(p.node) ?? { cpu: 0, memory: 0, count: 0, items: [] }
      cur.cpu += p.cpuRequest
      cur.memory += p.memRequest
      cur.count += 1
      cur.items.push({ namespace: p.namespace, name: p.name, status: p.status ?? 'Unknown' })
      podsByNode.set(p.node, cur)
    }
  }
  const usageByNode = new Map((facts.usage?.ok ? facts.usage.value : []).map((u) => [u.name, u]))
  const podsRead = facts.pods.ok

  const grouped = new Map<string, { name: string; source: PoolSource; nodes: NodeRow[] }>()
  for (const n of facts.nodes.value) {
    const pool = poolOf(n.labels)
    const req = podsByNode.get(n.name) ?? { cpu: 0, memory: 0, count: 0, items: [] }
    const used = usageByNode.get(n.name)
    const row: NodeRow = {
      name: n.name,
      ready: n.ready,
      notReadyReason: n.notReadyReason,
      cordoned: n.cordoned,
      instanceType: instanceTypeOf(n.labels),
      zone: zoneOf(n.labels),
      capacityType: capacityTypeOf(n.labels),
      kubeletVersion: n.kubeletVersion,
      cpu: { allocatable: n.cpuAllocatable, requested: podsRead ? req.cpu : null, used: used ? used.cpu : null },
      memory: { allocatable: n.memAllocatable, requested: podsRead ? req.memory : null, used: used ? used.memory : null },
      pods: { count: podsRead ? req.count : null, capacity: n.podCapacity, items: podsRead ? req.items : null },
      taints: n.taints,
      labels: n.labels,
      createdAt: n.createdAt,
    }
    const key = `${pool.source}/${pool.name}`
    const entry = grouped.get(key) ?? { ...pool, nodes: [] }
    entry.nodes.push(row)
    grouped.set(key, entry)
  }

  const serverMinor = facts.version.ok ? facts.version.value.minor : null
  const sumOrNull = (rows: NodeRow[], pick: (r: NodeRow) => number | null): number | null =>
    rows.every((r) => pick(r) !== null) ? rows.reduce((n, r) => n + (pick(r) ?? 0), 0) : null

  const pools = [...grouped.values()].map((g): NodePool => {
    const nodes = g.nodes.sort((a, b) => a.name.localeCompare(b.name))
    const first = nodes[0]!
    const base: Omit<NodePool, 'findings'> = {
      name: g.name,
      source: g.source,
      nodes,
      ready: nodes.filter((n) => n.ready).length,
      instanceTypes: uniq(nodes.map((n) => n.instanceType)).sort(),
      zones: uniq(nodes.map((n) => n.zone)).sort(),
      capacityTypes: uniq(nodes.map((n) => n.capacityType)).sort(),
      kubeletVersions: uniq(nodes.map((n) => n.kubeletVersion)).sort(),
      taints: first.taints.filter((t) => nodes.every((n) => n.taints.some((x) => x.key === t.key && x.value === t.value && x.effect === t.effect))),
      cpu: {
        allocatable: nodes.reduce((n, r) => n + r.cpu.allocatable, 0),
        requested: sumOrNull(nodes, (r) => r.cpu.requested),
        // metrics-server reports node by node; a pool is only summed when every node answered
        used: sumOrNull(nodes, (r) => r.cpu.used),
      },
      memory: {
        allocatable: nodes.reduce((n, r) => n + r.memory.allocatable, 0),
        requested: sumOrNull(nodes, (r) => r.memory.requested),
        used: sumOrNull(nodes, (r) => r.memory.used),
      },
      pods: { count: sumOrNull(nodes, (r) => r.pods.count), capacity: nodes.reduce((n, r) => n + r.pods.capacity, 0) },
    }
    return { ...base, findings: findingsFor(base, serverMinor) }
  })

  // provider pools first, then roles, the ungrouped rest last
  const rank: Record<PoolSource, number> = { eks: 0, gke: 0, aks: 0, doks: 0, karpenter: 0, role: 1, none: 2 }
  pools.sort((a, b) => rank[a.source] - rank[b.source] || a.name.localeCompare(b.name))
  return { version, pools, unread, metrics, podsTruncated: facts.podsTruncated }
}

// ---- upgrade preflight (pure) ---------------------------------------------------------

export type PreflightStatus = 'ok' | 'warn' | 'fail' | 'unknown'

export interface PreflightCheck {
  id: 'version' | 'nodes' | 'kubelet_skew' | 'pdb' | 'bare_pods' | 'headroom'
  title: string
  status: PreflightStatus
  message: string
  /** the objects the message is about, capped */
  items: string[]
}

const cap = (list: string[], n = 8): string[] => (list.length > n ? [...list.slice(0, n), `… and ${list.length - n} more`] : list)

/**
 * "Could this cluster take a rolling upgrade right now?" — the questions a
 * node-by-node replace actually trips on. It does not know what the next
 * version removes: API deprecations are named by the API server's `Warning`
 * headers at apply time (§4), not guessed here.
 */
export function derivePreflight(facts: PoolFacts): PreflightCheck[] {
  const out: PreflightCheck[] = []
  const minor = facts.version.ok ? facts.version.value.minor : null

  out.push(
    !facts.version.ok
      ? { id: 'version', title: 'Control plane version', status: 'unknown', message: `Could not be read: ${facts.version.error}`, items: [] }
      : minor === null
        ? { id: 'version', title: 'Control plane version', status: 'unknown', message: `"${facts.version.value.gitVersion}" is not a version this check understands.`, items: [] }
        : {
            id: 'version',
            title: 'Control plane version',
            status: 'ok',
            message: `Runs ${facts.version.value.gitVersion}. The next upgrade is v1.${minor + 1} — minors cannot be skipped.`,
            items: [],
          },
  )

  if (!facts.nodes.ok) {
    out.push({ id: 'nodes', title: 'Nodes ready', status: 'unknown', message: `Nodes could not be read: ${facts.nodes.error}`, items: [] })
    out.push({ id: 'kubelet_skew', title: 'Kubelet versions', status: 'unknown', message: 'Needs the node list.', items: [] })
  } else {
    const nodes = facts.nodes.value
    const notReady = nodes.filter((n) => !n.ready)
    out.push(
      notReady.length === 0
        ? { id: 'nodes', title: 'Nodes ready', status: 'ok', message: `All ${plural(nodes.length, 'node')} ready.`, items: [] }
        : {
            id: 'nodes',
            title: 'Nodes ready',
            status: 'fail',
            message: `${plural(notReady.length, 'node')} not ready. Upgrading on top of a broken node hides which change broke what — fix or remove these first.`,
            items: cap(notReady.map((n) => `${n.name} (${n.notReadyReason})`)),
          },
    )

    if (minor === null) {
      out.push({ id: 'kubelet_skew', title: 'Kubelet versions', status: 'unknown', message: 'Needs the control plane version.', items: [] })
    } else {
      const ahead = nodes.filter((n) => (minorOf(n.kubeletVersion) ?? minor) > minor)
      // after the control plane moves to minor+1 the gap grows by one; three is the supported limit
      const tooOld = nodes.filter((n) => minor + 1 - (minorOf(n.kubeletVersion) ?? minor) > 3)
      const behind = nodes.filter((n) => (minorOf(n.kubeletVersion) ?? minor) < minor)
      out.push(
        ahead.length > 0
          ? {
              id: 'kubelet_skew',
              title: 'Kubelet versions',
              status: 'fail',
              message: `A kubelet is newer than the control plane (v1.${minor}), which is unsupported.`,
              items: cap(ahead.map((n) => `${n.name} ${n.kubeletVersion}`)),
            }
          : tooOld.length > 0
            ? {
                id: 'kubelet_skew',
                title: 'Kubelet versions',
                status: 'fail',
                message: `These nodes would be more than three minors behind a v1.${minor + 1} control plane. Upgrade them first.`,
                items: cap(tooOld.map((n) => `${n.name} ${n.kubeletVersion}`)),
              }
            : behind.length > 0
              ? {
                  id: 'kubelet_skew',
                  title: 'Kubelet versions',
                  status: 'warn',
                  message: `${plural(behind.length, 'node')} still behind the control plane — a previous upgrade is unfinished. It is allowed, but finish it before starting another.`,
                  items: cap(behind.map((n) => `${n.name} ${n.kubeletVersion}`)),
                }
              : { id: 'kubelet_skew', title: 'Kubelet versions', status: 'ok', message: `Every kubelet is on v1.${minor}.`, items: [] },
      )
    }
  }

  if (!facts.pdbs.ok) {
    out.push({ id: 'pdb', title: 'Disruption budgets', status: 'unknown', message: `PodDisruptionBudgets could not be read: ${facts.pdbs.error}`, items: [] })
  } else {
    const blocking = facts.pdbs.value.filter((b) => b.expectedPods > 0 && b.disruptionsAllowed === 0)
    out.push(
      blocking.length === 0
        ? { id: 'pdb', title: 'Disruption budgets', status: 'ok', message: 'No budget currently forbids evicting a pod.', items: [] }
        : {
            id: 'pdb',
            title: 'Disruption budgets',
            status: 'fail',
            message: `${plural(blocking.length, 'budget')} allow zero disruptions right now. A drain waits on these forever — usually a single-replica workload with minAvailable: 1, or pods that are already unhealthy.`,
            items: cap(blocking.map((b) => `${b.namespace}/${b.name}`)),
          },
    )
  }

  if (!facts.pods.ok) {
    out.push({ id: 'bare_pods', title: 'Pods without a controller', status: 'unknown', message: `Pods could not be read: ${facts.pods.error}`, items: [] })
    out.push({ id: 'headroom', title: 'Room to drain a node', status: 'unknown', message: 'Needs the pod list.', items: [] })
    return out
  }

  const bare = facts.pods.value.filter((p) => !p.owner && !p.mirror)
  out.push(
    bare.length === 0
      ? { id: 'bare_pods', title: 'Pods without a controller', status: 'ok', message: 'Every pod has a controller that would recreate it.', items: [] }
      : {
          id: 'bare_pods',
          title: 'Pods without a controller',
          status: 'warn',
          message: `${plural(bare.length, 'pod')} belong to no Deployment, StatefulSet, DaemonSet or Job. Draining their node deletes them and nothing brings them back.`,
          items: cap(bare.map((p) => `${p.namespace}/${p.name}`)),
        },
  )

  if (!facts.nodes.ok) {
    out.push({ id: 'headroom', title: 'Room to drain a node', status: 'unknown', message: 'Needs the node list.', items: [] })
    return out
  }
  // DaemonSet pods do not move when a node drains, so they are not load to re-home
  const workers = facts.nodes.value.filter((n) => n.ready && !n.cordoned && !n.taints.some((t) => t.effect === 'NoSchedule' && isControlPlane(n.labels)))
  const workerNames = new Set(workers.map((n) => n.name))
  const movable = facts.pods.value.filter((p) => workerNames.has(p.node) && p.owner !== 'DaemonSet' && !p.mirror)
  const cpuReq = movable.reduce((n, p) => n + p.cpuRequest, 0)
  const memReq = movable.reduce((n, p) => n + p.memRequest, 0)
  const cpuAll = workers.reduce((n, w) => n + w.cpuAllocatable, 0)
  const memAll = workers.reduce((n, w) => n + w.memAllocatable, 0)
  const biggestCpu = Math.max(0, ...workers.map((w) => w.cpuAllocatable))
  const biggestMem = Math.max(0, ...workers.map((w) => w.memAllocatable))
  const truncated = facts.podsTruncated ? ' The pod list was truncated, so real requests are higher.' : ''

  if (workers.length <= 1) {
    out.push({
      id: 'headroom',
      title: 'Room to drain a node',
      status: workers.length === 0 ? 'fail' : 'warn',
      message:
        workers.length === 0
          ? 'No node is ready and schedulable.'
          : 'One schedulable node: draining it leaves the workloads nowhere to go. An upgrade here means downtime, or a new node added first (surge).',
      items: [],
    })
  } else if (cpuReq > cpuAll - biggestCpu || memReq > memAll - biggestMem) {
    out.push({
      id: 'headroom',
      title: 'Room to drain a node',
      status: 'warn',
      message: `With the largest node drained, the others cannot hold what is requested (${percent(pct(cpuReq, cpuAll - biggestCpu))} CPU, ${percent(pct(memReq, memAll - biggestMem))} memory of what is left). Pods would stay Pending unless the upgrade adds a node before removing one.${truncated}`,
      items: [],
    })
  } else {
    out.push({
      id: 'headroom',
      title: 'Room to drain a node',
      status: 'ok',
      message: `Any one node can be drained and the rest still hold every request (${percent(pct(cpuReq, cpuAll - biggestCpu))} CPU, ${percent(pct(memReq, memAll - biggestMem))} memory of what is left) — by totals; a pod larger than any single node's free space still would not fit.${truncated}`,
      items: [],
    })
  }
  return out
}

// ---- runbook --------------------------------------------------------------------------

export type Distribution = 'eks' | 'gke' | 'aks' | 'doks' | 'k3s' | 'rke2' | 'openshift' | 'kubeadm'

/** The version string is evidence; the registry field is what somebody typed. Evidence first. */
export function detectDistribution(gitVersion: string | null, registered: string, pools: Array<{ source: PoolSource }>): Distribution {
  const v = gitVersion ?? ''
  if (v.includes('+k3s')) return 'k3s'
  if (v.includes('+rke2')) return 'rke2'
  if (v.includes('-eks-')) return 'eks'
  if (v.includes('-gke.')) return 'gke'
  for (const s of ['eks', 'gke', 'aks', 'doks'] as const) if (pools.some((p) => p.source === s)) return s
  if (['eks', 'gke', 'aks', 'doks', 'k3s', 'rke2', 'openshift'].includes(registered)) return registered as Distribution
  return 'kubeadm'
}

export interface UpgradeRunbook {
  distribution: Distribution
  /** who performs the upgrade — the reason there is no Upgrade button */
  owner: string
  steps: Array<{ title: string; detail: string; command?: string }>
}

/**
 * The upgrade itself is not ours to run: on a managed cluster it is a provider
 * API call (a cloud write the platform does not have), on a self-managed one it
 * is a package upgrade on each server. What we can do is say exactly what to
 * run, in order, with this cluster's pools filled in.
 */
export function upgradeRunbook(distribution: Distribution, clusterName: string, minor: number | null, pools: Array<{ name: string; source: PoolSource }>): UpgradeRunbook {
  const next = minor === null ? '<next minor>' : `1.${minor + 1}`
  const named = (source: PoolSource) => pools.filter((p) => p.source === source).map((p) => p.name)
  const drain = 'Drain each node from the Nodes tab before its kubelet is replaced, and uncordon it after.'

  switch (distribution) {
    case 'eks':
      return {
        distribution,
        owner: 'AWS upgrades the control plane; managed node groups are replaced by AWS when you ask.',
        steps: [
          { title: 'Upgrade the control plane', detail: 'Takes 10–20 minutes; the API stays reachable.', command: `aws eks update-cluster-version --name ${clusterName} --kubernetes-version ${next}` },
          { title: 'Upgrade the EKS add-ons', detail: 'vpc-cni, coredns and kube-proxy are versioned against the control plane.', command: `aws eks list-addons --cluster-name ${clusterName}` },
          ...(named('eks').length ? named('eks') : ['<nodegroup>']).map((ng) => ({
            title: `Roll node group ${ng}`,
            detail: 'Launches new nodes, drains the old ones respecting disruption budgets.',
            command: `aws eks update-nodegroup-version --cluster-name ${clusterName} --nodegroup-name ${ng}`,
          })),
        ],
      }
    case 'gke':
      return {
        distribution,
        owner: 'Google upgrades the control plane and replaces nodes pool by pool.',
        steps: [
          { title: 'Upgrade the control plane', detail: 'Regional clusters stay available; zonal ones lose the API for a few minutes.', command: `gcloud container clusters upgrade ${clusterName} --master --cluster-version ${next}` },
          ...(named('gke').length ? named('gke') : ['<pool>']).map((p) => ({
            title: `Upgrade node pool ${p}`,
            detail: 'Surge upgrade: a new node first, then the old one is drained.',
            command: `gcloud container clusters upgrade ${clusterName} --node-pool ${p}`,
          })),
        ],
      }
    case 'aks':
      return {
        distribution,
        owner: 'Azure upgrades the control plane and the node pools.',
        steps: [
          { title: 'See which versions are offered', detail: 'AKS only upgrades to a patch it lists.', command: `az aks get-upgrades --resource-group <resource-group> --name ${clusterName} -o table` },
          { title: 'Upgrade control plane and node pools', detail: 'Add --control-plane-only to do the pools separately.', command: `az aks upgrade --resource-group <resource-group> --name ${clusterName} --kubernetes-version ${next}.<patch>` },
        ],
      }
    case 'doks':
      return {
        distribution,
        owner: 'DigitalOcean upgrades the control plane and replaces every node in one operation.',
        steps: [
          { title: 'See which versions are offered', detail: 'The upgrade takes a version slug, not a bare number.', command: 'doctl kubernetes options versions' },
          { title: 'Upgrade', detail: 'Nodes are replaced one at a time; surge upgrade is on by default for new clusters.', command: `doctl kubernetes cluster upgrade ${clusterName} --version <slug>` },
        ],
      }
    case 'k3s':
      return {
        distribution,
        owner: 'k3s is one binary on each server; upgrading is reinstalling it.',
        steps: [
          { title: 'Servers first, one at a time', detail: 'Run on each server node. The service restarts; pods keep running.', command: `curl -sfL https://get.k3s.io | INSTALL_K3S_CHANNEL=v${next} sh -` },
          { title: 'Then each agent', detail: drain, command: `curl -sfL https://get.k3s.io | INSTALL_K3S_CHANNEL=v${next} K3S_URL=https://<server>:6443 K3S_TOKEN=<token> sh -` },
        ],
      }
    case 'rke2':
      return {
        distribution,
        owner: 'RKE2 is a service on each server; upgrading is reinstalling and restarting it.',
        steps: [
          { title: 'Servers first, one at a time', detail: 'Run on each server node.', command: `curl -sfL https://get.rke2.io | INSTALL_RKE2_CHANNEL=v${next} sh - && systemctl restart rke2-server` },
          { title: 'Then each agent', detail: drain, command: `curl -sfL https://get.rke2.io | INSTALL_RKE2_CHANNEL=v${next} INSTALL_RKE2_TYPE=agent sh - && systemctl restart rke2-agent` },
        ],
      }
    case 'openshift':
      return {
        distribution,
        owner: 'The Cluster Version Operator upgrades OpenShift, control plane and nodes together.',
        steps: [
          { title: 'See the available updates', detail: 'Only updates on the cluster\'s channel are offered.', command: 'oc adm upgrade' },
          { title: 'Start the update', detail: 'Machine config pools roll the nodes.', command: 'oc adm upgrade --to-latest=true' },
        ],
      }
    case 'kubeadm':
      return {
        distribution,
        owner: 'A self-managed cluster is upgraded on its own servers, with kubeadm and the OS package manager.',
        steps: [
          { title: 'On the first control-plane node: upgrade kubeadm, then plan', detail: `Point the package repository at v${next} first (pkgs.k8s.io has one repository per minor).`, command: 'kubeadm upgrade plan' },
          { title: 'Apply', detail: 'Upgrades the API server, controller manager, scheduler and etcd on that node.', command: `kubeadm upgrade apply v${next}.<patch>` },
          { title: 'On every other control-plane node', detail: 'After upgrading its kubeadm package.', command: 'kubeadm upgrade node' },
          { title: 'On every node: kubelet', detail: drain, command: 'kubeadm upgrade node && systemctl daemon-reload && systemctl restart kubelet' },
        ],
      }
  }
}

// ---- entry ----------------------------------------------------------------------------

export interface NodePoolsResponse extends NodePoolsView {
  preflight: PreflightCheck[]
  runbook: UpgradeRunbook
  checkedAt: string
}

export async function clusterNodePools(cluster: ClusterRow): Promise<NodePoolsResponse> {
  const facts = await gatherPoolFacts(cluster)
  const view = derivePools(facts)
  const minor = facts.version.ok ? facts.version.value.minor : null
  return {
    ...view,
    preflight: derivePreflight(facts),
    runbook: upgradeRunbook(detectDistribution(view.version, cluster.distribution, view.pools), cluster.name, minor, view.pools),
    checkedAt: new Date().toISOString(),
  }
}
