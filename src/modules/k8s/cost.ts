import { eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { k8sCostRates } from '../../db/schema/k8s.js'
import { AppError } from '../../lib/errors.js'
import { catalogFor, normalizeRegion, normalizeType, type Catalog, type CatalogKind } from '../cloud/catalog.js'
import { capacityTypeOf, gatherPoolFacts, poolOf, type NodeFact, type PodFact } from './nodepools.js'
import type { ClusterRow } from './service.js'

/**
 * docs/KUBE.md "Cost attribution by cluster, namespace, workload and node pool".
 *
 * A machine's hourly price is split between what its pods REQUESTED and what
 * nobody did (idle) — the scheduler reserves requests whether or not they are
 * used, so requests are what a workload actually costs the cluster. Each node's
 * price is split half CPU, half memory (stated in `basis`), and a pod's share
 * of a node is `½·cpuReq/cpuAlloc + ½·memReq/memAlloc`.
 *
 * Where a price comes from, in order:
 *   1. the operator's own rate for the cluster (`k8s_cost_rates`) — prices every node
 *   2. the public catalogue (list price, on-demand or spot by the node's capacity type)
 *   3. nothing: the node is listed as unpriced and its pods' cost is left OUT,
 *      never counted as zero — "we could not price it" and "it is free" differ.
 */

export const HOURS_PER_MONTH = 730
const CPU_WEIGHT = 0.5

export interface NodePrice {
  node: string
  pool: string
  hourly: number | null
  source: 'rate' | 'catalog' | null
  instanceType: string | null
  region: string | null
  capacityType: 'spot' | 'on-demand' | null
  /** why there is no price, when there is none */
  unpricedReason?: string
}

export interface CostRate {
  costPerCoreHour: number
  costPerGibHour: number
  currency: string
}

const CATALOG_FOR_PROVIDER: Record<string, CatalogKind> = { aws: 'ec2', azure: 'azure', gcp: 'gcp' }
const GIB = 1024 ** 3

/** Price every node — pure over facts, a rate and (optionally) a catalogue. */
export function priceNodes(
  nodes: NodeFact[],
  opts: { provider: string; clusterRegion: string; rate: CostRate | null; catalog: Catalog | null },
): NodePrice[] {
  return nodes.map((n) => {
    const pool = poolOf(n.labels).name
    const instanceType = n.labels['node.kubernetes.io/instance-type'] ?? n.labels['beta.kubernetes.io/instance-type'] ?? null
    const rawRegion = n.labels['topology.kubernetes.io/region'] ?? n.labels['topology.kubernetes.io/zone'] ?? opts.clusterRegion
    const capacityType = capacityTypeOf(n.labels)
    const base = { node: n.name, pool, instanceType, capacityType }

    if (opts.rate) {
      const hourly = n.cpuAllocatable * opts.rate.costPerCoreHour + (n.memAllocatable / GIB) * opts.rate.costPerGibHour
      return { ...base, region: rawRegion || null, hourly, source: 'rate' as const }
    }
    const kind = CATALOG_FOR_PROVIDER[opts.provider]
    const region = normalizeRegion(rawRegion, opts.catalog)
    if (!kind) return { ...base, region, hourly: null, source: null, unpricedReason: `no public price list for provider "${opts.provider}" — set a rate` }
    if (!opts.catalog) return { ...base, region, hourly: null, source: null, unpricedReason: 'price catalogue not loaded yet' }
    if (!instanceType) return { ...base, region, hourly: null, source: null, unpricedReason: 'node names no instance type' }
    if (!region) return { ...base, region, hourly: null, source: null, unpricedReason: 'node names no region' }
    const sku = opts.catalog.skus.find((s) => s.type === normalizeType(kind, instanceType))
    const os = (n.labels['kubernetes.io/os'] ?? 'linux') === 'windows' ? 'windows' : 'linux'
    const price = sku?.prices[region]?.[os]
    const hourly = capacityType === 'spot' ? (price?.spot ?? price?.onDemand ?? null) : (price?.onDemand ?? null)
    if (hourly == null) {
      return { ...base, region, hourly: null, source: null, unpricedReason: `${instanceType} has no list price in ${region}` }
    }
    return { ...base, region, hourly, source: 'catalog' as const }
  })
}

export interface CostLine {
  key: string
  hourly: number
  monthly: number
  cpuRequested: number
  memoryRequested: number
  pods: number
}

export interface WorkloadCostLine extends CostLine {
  namespace: string
  kind: string | null
  name: string
}

export interface PoolCostLine {
  pool: string
  nodes: number
  unpricedNodes: number
  hourly: number
  monthly: number
  allocatedMonthly: number
  idleMonthly: number
  /** idle ÷ priced — how much of what the pool costs nobody asked for */
  idleShare: number | null
}

export interface CostAllocation {
  totalMonthly: number
  allocatedMonthly: number
  idleMonthly: number
  pools: PoolCostLine[]
  namespaces: CostLine[]
  workloads: WorkloadCostLine[]
  unpriced: Array<{ node: string; pool: string; reason: string }>
  /** pods on an unpriced node — their cost is unknown, not zero */
  podsUnpriced: number
}

const round = (n: number) => Math.round(n * 100) / 100

/** Allocate node prices to pods by requests — pure. */
export function allocateCost(nodes: NodeFact[], pods: PodFact[], prices: NodePrice[]): CostAllocation {
  const priceOf = new Map(prices.map((p) => [p.node, p]))
  const podsByNode = new Map<string, PodFact[]>()
  for (const p of pods) podsByNode.set(p.node, [...(podsByNode.get(p.node) ?? []), p])

  const pools = new Map<string, PoolCostLine>()
  const namespaces = new Map<string, CostLine>()
  const workloads = new Map<string, WorkloadCostLine>()
  let podsUnpriced = 0

  const line = <T extends CostLine>(m: Map<string, T>, key: string, make: () => T): T => {
    let l = m.get(key)
    if (!l) {
      l = make()
      m.set(key, l)
    }
    return l
  }

  for (const node of nodes) {
    const price = priceOf.get(node.name)
    const poolName = price?.pool ?? poolOf(node.labels).name
    const pool = pools.get(poolName) ?? {
      pool: poolName,
      nodes: 0,
      unpricedNodes: 0,
      hourly: 0,
      monthly: 0,
      allocatedMonthly: 0,
      idleMonthly: 0,
      idleShare: null,
    }
    pools.set(poolName, pool)
    pool.nodes += 1
    const onNode = podsByNode.get(node.name) ?? []
    if (price?.hourly == null) {
      pool.unpricedNodes += 1
      podsUnpriced += onNode.length
      continue
    }
    pool.hourly += price.hourly
    let allocatedShare = 0
    const shares = onNode.map((p) => {
      const cpu = node.cpuAllocatable > 0 ? p.cpuRequest / node.cpuAllocatable : 0
      const mem = node.memAllocatable > 0 ? p.memRequest / node.memAllocatable : 0
      return CPU_WEIGHT * cpu + (1 - CPU_WEIGHT) * mem
    })
    const total = shares.reduce((a, b) => a + b, 0)
    // requests cannot exceed allocatable on a healthy node; if they read as more, scale down rather than invent cost
    const scale = total > 1 ? 1 / total : 1
    onNode.forEach((p, i) => {
      const share = shares[i]! * scale
      allocatedShare += share
      const hourly = price.hourly! * share
      const ns = line(namespaces, p.namespace, () => ({ key: p.namespace, hourly: 0, monthly: 0, cpuRequested: 0, memoryRequested: 0, pods: 0 }))
      const wkey = p.workload ? `${p.workload.kind}/${p.namespace}/${p.workload.name}` : `pods/${p.namespace}/${p.name}`
      const wl = line(workloads, wkey, () => ({
        key: wkey,
        namespace: p.namespace,
        kind: p.workload?.kind ?? null,
        name: p.workload?.name ?? p.name,
        hourly: 0,
        monthly: 0,
        cpuRequested: 0,
        memoryRequested: 0,
        pods: 0,
      }))
      for (const l of [ns, wl]) {
        l.hourly += hourly
        l.cpuRequested += p.cpuRequest
        l.memoryRequested += p.memRequest
        l.pods += 1
      }
    })
    pool.allocatedMonthly += price.hourly * allocatedShare * HOURS_PER_MONTH
    pool.idleMonthly += price.hourly * (1 - allocatedShare) * HOURS_PER_MONTH
  }

  const finish = <T extends CostLine>(l: T): T => ({ ...l, hourly: round(l.hourly * 1000) / 1000, monthly: round(l.hourly * HOURS_PER_MONTH) })
  const poolLines = [...pools.values()].map((p) => {
    const monthly = p.hourly * HOURS_PER_MONTH
    return {
      ...p,
      hourly: round(p.hourly * 1000) / 1000,
      monthly: round(monthly),
      allocatedMonthly: round(p.allocatedMonthly),
      idleMonthly: round(p.idleMonthly),
      idleShare: monthly > 0 ? p.idleMonthly / monthly : null,
    }
  })
  const totalMonthly = round(poolLines.reduce((s, p) => s + p.monthly, 0))
  const idleMonthly = round(poolLines.reduce((s, p) => s + p.idleMonthly, 0))
  return {
    totalMonthly,
    allocatedMonthly: round(totalMonthly - idleMonthly),
    idleMonthly,
    pools: poolLines.sort((a, b) => b.monthly - a.monthly),
    namespaces: [...namespaces.values()].map(finish).sort((a, b) => b.monthly - a.monthly),
    workloads: [...workloads.values()].map(finish).sort((a, b) => b.monthly - a.monthly),
    unpriced: prices.filter((p) => p.hourly == null).map((p) => ({ node: p.node, pool: p.pool, reason: p.unpricedReason ?? 'unpriced' })),
    podsUnpriced,
  }
}

export interface ClusterCostResponse extends CostAllocation {
  clusterId: string
  currency: string
  basis: {
    /** where the prices came from */
    prices: 'rate' | 'list_price' | 'mixed' | 'none'
    allocation: string
    catalog: { source: string; fetchedAt: string } | null
  }
  rate: CostRate | null
  /** reads that failed — a missing pod list means allocation is unknown, not idle */
  unread: Array<{ what: string; error: string }>
  podsTruncated: boolean
  generatedAt: string
}

export async function loadCostRate(clusterId: string): Promise<CostRate | null> {
  const [row] = await db.select().from(k8sCostRates).where(eq(k8sCostRates.clusterId, clusterId)).limit(1)
  return row ? { costPerCoreHour: row.costPerCoreHour, costPerGibHour: row.costPerGibHour, currency: row.currency } : null
}

export async function clusterCost(redis: Redis, cluster: ClusterRow): Promise<ClusterCostResponse> {
  const [facts, rate] = await Promise.all([gatherPoolFacts(cluster), loadCostRate(cluster.id)])
  const unread: Array<{ what: string; error: string }> = []
  if (!facts.nodes.ok) unread.push({ what: 'nodes', error: facts.nodes.error })
  if (!facts.pods.ok) unread.push({ what: 'pods', error: facts.pods.error })
  if (!facts.nodes.ok) throw new AppError('k8s_unreachable', `could not list nodes: ${facts.nodes.error}`, 502)

  const kind = CATALOG_FOR_PROVIDER[cluster.provider]
  const catalog = !rate && kind ? await catalogFor(redis, kind).catch(() => null) : null
  const prices = priceNodes(facts.nodes.value, { provider: cluster.provider, clusterRegion: cluster.region, rate, catalog })
  const pods = facts.pods.ok ? facts.pods.value : []
  const allocation = allocateCost(facts.nodes.value, pods, prices)

  const sources = new Set(prices.map((p) => p.source).filter(Boolean))
  return {
    clusterId: cluster.id,
    currency: rate?.currency ?? 'USD',
    basis: {
      prices: sources.size === 0 ? 'none' : rate ? 'rate' : allocation.unpriced.length > 0 ? 'mixed' : 'list_price',
      allocation: 'Requests-based: each machine is split half CPU, half memory; a pod pays for what it reserved, the rest is idle.',
      catalog: catalog ? { source: catalog.source, fetchedAt: catalog.fetchedAt } : null,
    },
    rate,
    unread,
    podsTruncated: facts.podsTruncated,
    generatedAt: new Date().toISOString(),
    ...allocation,
    workloads: allocation.workloads.slice(0, 200),
  }
}
