import { and, eq, inArray } from 'drizzle-orm'
import { stringify } from 'yaml'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { k8sBlueprintClusters, k8sBlueprints, k8sClusters } from '../../db/schema/k8s.js'
import { errors } from '../../lib/errors.js'
import { ADDON_IDS, ADDONS, type AddonId } from './addons.js'
import { kubeRequest, parseManifest } from './apply.js'
import { kubeConfigFor, type ClusterRow } from './client.js'
import {
  createRepo,
  latestRecords,
  listRepos,
  loadRepo,
  normalizeRepoUrl,
  parseValues,
  pickVersion,
  repoIndex,
  type ChartSource,
  type ReleaseRecord,
  type ReleaseStatus,
  type RepoRow,
} from './helm.js'
import type { Read } from './setup.js'

/**
 * KUBERNETES.md §11 — cluster blueprints.
 *
 * A blueprint says what every assigned cluster should run: a list of charts,
 * each with a PINNED version, a release name, a namespace and the values that
 * must hold. Three rules shape the file:
 *
 *   1. **Nothing about a cluster is stored.** Status is read off the cluster's
 *      own Helm release records each time (`gatherBlueprintFacts`) and judged by
 *      a pure function (`deriveItemStatus`, the `setup.ts` split). A release
 *      that could not be read is `unknown`, never `in_sync`.
 *   2. **A blueprint sets keys; it does not own the values file.** "In sync"
 *      means every key the blueprint names holds that value on the release.
 *      Keys only the cluster has — which servers take traffic, an entry address
 *      — are not drift, and an upgrade plan is merged OVER the live values so it
 *      does not erase them.
 *   3. **No second installer.** `planItem` returns a prefilled §9 install or
 *      upgrade and the shipped Helm dialog runs it, so the dry run, the diff, the
 *      K2 binding, the admin gate on CRDs and `k8s_operations` are §9's. Nothing
 *      is installed because a blueprint was saved or a cluster was assigned.
 */

// ---- definition -----------------------------------------------------------------------

const helmName = z
  .string()
  .min(1)
  .max(53)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, 'must be lowercase letters, digits and dashes (53 characters at most)')
const helmNamespace = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, 'invalid namespace')
const valuesText = z.string().max(256 * 1024)

export const blueprintItemSchema = z
  .object({
    /** stable key — per-cluster overrides name it, so renaming a release does not orphan them */
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'lowercase letters, digits and dashes'),
    /** a curated catalog entry (its repository is resolved by URL) … */
    addon: z.enum(ADDON_IDS).optional(),
    /** … or any chart from a repository the workspace registered */
    repoId: z.string().uuid().optional(),
    chart: z.string().min(1).max(253),
    /** pinned, always: "latest" would make two clusters under one blueprint differ by install date */
    version: z.string().min(1).max(128),
    releaseName: helmName,
    namespace: helmNamespace,
    values: valuesText.default(''),
  })
  .strict()
export type BlueprintItem = z.infer<typeof blueprintItemSchema>

const overrideSchema = z.object({ values: valuesText.optional(), skip: z.boolean().optional() }).strict()
export type BlueprintOverride = z.infer<typeof overrideSchema>

export const blueprintInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).default(''),
  items: z.array(blueprintItemSchema).max(30),
  clusters: z
    .array(z.object({ clusterId: z.string().uuid(), overrides: z.record(overrideSchema).default({}) }))
    .max(200)
    .default([]),
})
export type BlueprintInput = z.infer<typeof blueprintInputSchema>

export const blueprintPlanSchema = z.object({ clusterId: z.string().uuid(), itemId: z.string().min(1).max(40) })
export const blueprintStatusQuerySchema = z.object({ clusterId: z.string().uuid().optional() })

/**
 * Everything a stored blueprint must satisfy that zod's shape cannot say.
 * Returns the items as they are stored: a catalog item's chart is the
 * catalog's, whatever the caller sent.
 */
export function normalizeBlueprint(input: BlueprintInput): BlueprintItem[] {
  const ids = new Set<string>()
  const releases = new Set<string>()
  const items = input.items.map((raw) => {
    if (!!raw.addon === !!raw.repoId) {
      throw errors.badRequest('blueprint_item_source', `"${raw.id}" must name either a catalog add-on or a repository, not both and not neither`)
    }
    const item: BlueprintItem = raw.addon ? { ...raw, chart: ADDONS[raw.addon].chart } : raw
    if (ids.has(item.id)) throw errors.badRequest('blueprint_item_duplicate', `two items share the id "${item.id}"`)
    ids.add(item.id)
    const release = `${item.namespace}/${item.releaseName}`
    if (releases.has(release)) {
      throw errors.badRequest('blueprint_release_duplicate', `two items would both be the release ${release}`)
    }
    releases.add(release)
    parseValues(item.values)
    return item
  })

  const seen = new Set<string>()
  for (const c of input.clusters) {
    if (seen.has(c.clusterId)) throw errors.badRequest('blueprint_cluster_duplicate', 'a cluster is listed twice')
    seen.add(c.clusterId)
    for (const [itemId, override] of Object.entries(c.overrides)) {
      // an override nothing reads would sit there looking like configuration
      if (!ids.has(itemId)) throw errors.badRequest('blueprint_override_unknown', `an override names "${itemId}", which is not an item of this blueprint`)
      if (override.values !== undefined) parseValues(override.values)
    }
  }
  return items
}

// ---- storage --------------------------------------------------------------------------

export type BlueprintRow = typeof k8sBlueprints.$inferSelect

export interface BlueprintCluster {
  clusterId: string
  clusterName: string
  overrides: Record<string, BlueprintOverride>
}

export interface Blueprint {
  row: BlueprintRow
  items: BlueprintItem[]
  clusters: BlueprintCluster[]
}

const itemsOf = (row: BlueprintRow): BlueprintItem[] => (Array.isArray(row.items) ? (row.items as BlueprintItem[]) : [])

/** Assignments joined to clusters that still exist — a deleted cluster simply stops being listed. */
async function clustersOf(workspaceId: string, blueprintIds: string[]): Promise<Map<string, Array<BlueprintCluster & { cluster: ClusterRow }>>> {
  const out = new Map<string, Array<BlueprintCluster & { cluster: ClusterRow }>>()
  if (blueprintIds.length === 0) return out
  const rows = await db
    .select({ link: k8sBlueprintClusters, cluster: k8sClusters })
    .from(k8sBlueprintClusters)
    .innerJoin(k8sClusters, eq(k8sClusters.id, k8sBlueprintClusters.clusterId))
    .where(and(eq(k8sBlueprintClusters.workspaceId, workspaceId), inArray(k8sBlueprintClusters.blueprintId, blueprintIds)))
  for (const r of rows) {
    const list = out.get(r.link.blueprintId) ?? []
    list.push({
      clusterId: r.cluster.id,
      clusterName: r.cluster.name,
      overrides: (r.link.overrides ?? {}) as Record<string, BlueprintOverride>,
      cluster: r.cluster,
    })
    out.set(r.link.blueprintId, list)
  }
  for (const list of out.values()) list.sort((a, b) => a.clusterName.localeCompare(b.clusterName))
  return out
}

export async function listBlueprints(workspaceId: string): Promise<Blueprint[]> {
  const rows = await db.select().from(k8sBlueprints).where(eq(k8sBlueprints.workspaceId, workspaceId)).orderBy(k8sBlueprints.name)
  const clusters = await clustersOf(workspaceId, rows.map((r) => r.id))
  return rows.map((row) => ({ row, items: itemsOf(row), clusters: clusters.get(row.id) ?? [] }))
}

async function loadWithClusters(workspaceId: string, id: string): Promise<Omit<Blueprint, 'clusters'> & { clusters: Array<BlueprintCluster & { cluster: ClusterRow }> }> {
  const [row] = await db
    .select()
    .from(k8sBlueprints)
    .where(and(eq(k8sBlueprints.workspaceId, workspaceId), eq(k8sBlueprints.id, id)))
    .limit(1)
  if (!row) throw errors.notFound('blueprint', id)
  return { row, items: itemsOf(row), clusters: (await clustersOf(workspaceId, [id])).get(id) ?? [] }
}

export const loadBlueprint = (workspaceId: string, id: string): Promise<Blueprint> => loadWithClusters(workspaceId, id)

/**
 * Values are hidden from a viewer, the §9 rule: a values file is where a
 * chart's credentials live.
 */
export function serializeBlueprint(bp: Blueprint, canSeeValues: boolean): Record<string, unknown> {
  return {
    id: bp.row.id,
    name: bp.row.name,
    description: bp.row.description,
    items: bp.items.map((i) => ({ ...i, values: canSeeValues ? i.values : null })),
    clusters: bp.clusters.map((c) => ({
      clusterId: c.clusterId,
      clusterName: c.clusterName,
      overrides: Object.fromEntries(
        Object.entries(c.overrides).map(([k, o]) => [k, { skip: o.skip === true, values: canSeeValues ? (o.values ?? '') : null }]),
      ),
    })),
    valuesHidden: !canSeeValues,
    createdAt: bp.row.createdAt,
    updatedAt: bp.row.updatedAt,
  }
}

async function assertClusters(workspaceId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  const found = await db
    .select({ id: k8sClusters.id })
    .from(k8sClusters)
    .where(and(eq(k8sClusters.workspaceId, workspaceId), inArray(k8sClusters.id, ids)))
  if (found.length !== ids.length) throw errors.badRequest('blueprint_cluster_unknown', 'a listed cluster does not exist in this workspace')
}

async function assertRepos(workspaceId: string, items: BlueprintItem[]): Promise<void> {
  for (const repoId of new Set(items.map((i) => i.repoId).filter((r): r is string => !!r))) await loadRepo(workspaceId, repoId)
}

const duplicateName = (err: unknown, name: string): never => {
  if ((err as { code?: string }).code === '23505') throw errors.conflict('blueprint_name_taken', `a blueprint named "${name}" already exists`)
  throw err
}

async function writeClusters(tx: Pick<typeof db, 'insert' | 'delete'>, workspaceId: string, blueprintId: string, input: BlueprintInput): Promise<void> {
  await tx.delete(k8sBlueprintClusters).where(eq(k8sBlueprintClusters.blueprintId, blueprintId))
  if (input.clusters.length === 0) return
  await tx
    .insert(k8sBlueprintClusters)
    .values(input.clusters.map((c) => ({ workspaceId, blueprintId, clusterId: c.clusterId, overrides: c.overrides })))
}

export async function createBlueprint(workspaceId: string, userId: string, input: BlueprintInput): Promise<Blueprint> {
  const items = normalizeBlueprint(input)
  await assertClusters(workspaceId, input.clusters.map((c) => c.clusterId))
  await assertRepos(workspaceId, items)
  const id = await db
    .transaction(async (tx) => {
      const [row] = await tx
        .insert(k8sBlueprints)
        .values({ workspaceId, name: input.name, description: input.description, items, createdBy: userId })
        .returning({ id: k8sBlueprints.id })
      await writeClusters(tx, workspaceId, row!.id, input)
      return row!.id
    })
    .catch((err) => duplicateName(err, input.name))
  return loadBlueprint(workspaceId, id)
}

export async function updateBlueprint(workspaceId: string, id: string, input: BlueprintInput): Promise<Blueprint> {
  await loadBlueprint(workspaceId, id)
  const items = normalizeBlueprint(input)
  await assertClusters(workspaceId, input.clusters.map((c) => c.clusterId))
  await assertRepos(workspaceId, items)
  await db
    .transaction(async (tx) => {
      await tx.update(k8sBlueprints).set({ name: input.name, description: input.description, items }).where(eq(k8sBlueprints.id, id))
      await writeClusters(tx, workspaceId, id, input)
    })
    .catch((err) => duplicateName(err, input.name))
  return loadBlueprint(workspaceId, id)
}

/** Removes the declaration only. Whatever it installed stays on the clusters — uninstalling is a Helm operation, reviewed like any other. */
export async function deleteBlueprint(workspaceId: string, id: string): Promise<void> {
  await loadBlueprint(workspaceId, id)
  await db.transaction(async (tx) => {
    await tx.delete(k8sBlueprintClusters).where(eq(k8sBlueprintClusters.blueprintId, id))
    await tx.delete(k8sBlueprints).where(eq(k8sBlueprints.id, id))
  })
}

// ---- values ---------------------------------------------------------------------------

type Values = Record<string, unknown>

const isMap = (v: unknown): v is Values => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Maps merge key by key; anything else (a list, a scalar) is replaced whole — Helm's own `-f a -f b` rule. */
export function mergeValues(base: Values, over: Values): Values {
  const out: Values = { ...base }
  for (const [k, v] of Object.entries(over)) out[k] = isMap(v) && isMap(out[k]) ? mergeValues(out[k] as Values, v) : v
  return out
}

/** What this item should be configured with on this cluster: the blueprint's values, then the cluster's difference. */
export function effectiveValues(item: BlueprintItem, override: BlueprintOverride | undefined): Values {
  return mergeValues(parseValues(item.values), parseValues(override?.values ?? ''))
}

const same = (a: unknown, b: unknown): boolean => {
  if (isMap(a) && isMap(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    return [...keys].every((k) => same(a[k], b[k]))
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => same(v, b[i]))
  return a === b
}

/**
 * The key PATHS where the release does not hold what the blueprint asks for —
 * paths only, never a value, because this travels to a viewer. A key the
 * release has and the blueprint does not name is not drift.
 */
export function valuesDrift(wanted: Values, live: Values, prefix = ''): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(wanted)) {
    const path = prefix ? `${prefix}.${k}` : k
    const have = live[k]
    if (isMap(v) && isMap(have)) out.push(...valuesDrift(v, have, path))
    else if (!same(v, have)) out.push(path)
  }
  return out
}

// ---- facts ----------------------------------------------------------------------------

export interface ReleaseFact {
  name: string
  namespace: string
  status: ReleaseStatus
  chart: string
  chartVersion: string
  appVersion: string
  revision: number
  updated: string
  /** the release's user-supplied values — server-side only */
  config: Values
  /** Deployments · StatefulSets · DaemonSets the release's manifest declares */
  workloads: Array<{ kind: string; namespace: string; name: string }>
}

export interface WorkloadFact {
  kind: string
  namespace: string
  name: string
  ready: number
  want: number
}

export interface BlueprintFacts {
  releases: Read<ReleaseFact[]>
  /** keyed by namespace: one namespace failing to list must not blank the others */
  workloads: Record<string, Read<WorkloadFact[]>>
}

const WORKLOAD_KINDS: Record<string, string> = { Deployment: 'deployments', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets' }

function workloadsIn(rec: ReleaseRecord): ReleaseFact['workloads'] {
  try {
    return parseManifest(rec.manifest || '---\n')
      .filter((o) => o.kind in WORKLOAD_KINDS && o.apiVersion === 'apps/v1')
      .map((o) => ({ kind: o.kind, namespace: o.metadata.namespace ?? rec.namespace, name: o.metadata.name }))
  } catch {
    return []
  }
}

const errorOf = (err: unknown): string => ((err as Error).message ?? String(err)).slice(0, 300)

interface WorkloadItem {
  metadata: { name: string }
  spec?: { replicas?: number }
  status?: { readyReplicas?: number; numberReady?: number; desiredNumberScheduled?: number }
}

async function readWorkloads(cluster: ClusterRow, namespace: string): Promise<WorkloadFact[]> {
  const kc = await kubeConfigFor(cluster)
  const out: WorkloadFact[] = []
  for (const [kind, plural] of Object.entries(WORKLOAD_KINDS)) {
    const res = await kubeRequest(kc, 'GET', `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/${plural}`)
    if (res.status >= 400) throw new Error((res.body as { message?: string } | null)?.message ?? `HTTP ${res.status}`)
    for (const w of ((res.body as { items?: WorkloadItem[] } | null)?.items ?? [])) {
      out.push(
        kind === 'DaemonSet'
          ? { kind, namespace, name: w.metadata.name, ready: w.status?.numberReady ?? 0, want: w.status?.desiredNumberScheduled ?? 0 }
          : { kind, namespace, name: w.metadata.name, ready: w.status?.readyReplicas ?? 0, want: w.spec?.replicas ?? 1 },
      )
    }
  }
  return out
}

/** The releases an item could be about: the one at its namespace/name, or one of the same chart elsewhere. */
const concerns = (item: BlueprintItem, rec: { name: string; namespace: string; chart: string }): boolean =>
  (rec.namespace === item.namespace && rec.name === item.releaseName) || rec.chart === item.chart

export async function gatherBlueprintFacts(cluster: ClusterRow, items: BlueprintItem[]): Promise<BlueprintFacts> {
  let records: ReleaseRecord[]
  try {
    records = await latestRecords(cluster, null)
  } catch (err) {
    return { releases: { ok: false, error: errorOf(err) }, workloads: {} }
  }
  // only a release some item is about is worth parsing a manifest for
  const releases: ReleaseFact[] = records
    .filter((rec) => rec.info.status !== 'uninstalled')
    .map((rec) => ({ rec, chart: rec.chart.metadata.name }))
    .filter(({ rec, chart }) => items.some((i) => concerns(i, { name: rec.name, namespace: rec.namespace, chart })))
    .map(({ rec, chart }) => ({
      name: rec.name,
      namespace: rec.namespace,
      status: rec.info.status,
      chart,
      chartVersion: rec.chart.metadata.version,
      appVersion: rec.chart.metadata.appVersion,
      revision: rec.version,
      updated: rec.info.last_deployed,
      config: isMap(rec.config) ? rec.config : {},
      workloads: workloadsIn(rec),
    }))

  const namespaces = new Set<string>()
  for (const r of releases) {
    if (items.some((i) => i.namespace === r.namespace && i.releaseName === r.name)) for (const w of r.workloads) namespaces.add(w.namespace)
  }
  const workloads: BlueprintFacts['workloads'] = {}
  await Promise.all(
    [...namespaces].map(async (ns) => {
      try {
        workloads[ns] = { ok: true, value: await readWorkloads(cluster, ns) }
      } catch (err) {
        workloads[ns] = { ok: false, error: errorOf(err) }
      }
    }),
  )
  return { releases: { ok: true, value: releases }, workloads }
}

// ---- judgement (pure) -----------------------------------------------------------------

export type ItemState =
  | 'in_sync'
  | 'missing'
  | 'version_drift'
  | 'values_drift'
  | 'unhealthy'
  | 'failed'
  | 'pending'
  /** the release name is held by a different chart */
  | 'conflict'
  /** the same chart is installed under another name or namespace */
  | 'elsewhere'
  | 'skipped'
  | 'unknown'

export interface ItemStatus {
  itemId: string
  state: ItemState
  message: string
  wanted: { chart: string; version: string; releaseName: string; namespace: string }
  live: { name: string; namespace: string; chartVersion: string; appVersion: string; revision: number; status: ReleaseStatus; updated: string } | null
  /** value key paths that differ — never the values */
  drift: string[]
  /** null when there is nothing to judge, or its workloads could not be read */
  health: { ready: number; total: number; notReady: string[] } | null
  /** what the Helm dialog would be opened with; null when there is nothing safe to offer */
  action: 'install' | 'upgrade' | null
}

const bareVersion = (v: string): string => v.replace(/^v/, '')

const liveOf = (r: ReleaseFact): NonNullable<ItemStatus['live']> => ({
  name: r.name,
  namespace: r.namespace,
  chartVersion: r.chartVersion,
  appVersion: r.appVersion,
  revision: r.revision,
  status: r.status,
  updated: r.updated,
})

export function deriveItemStatus(item: BlueprintItem, override: BlueprintOverride | undefined, facts: BlueprintFacts): ItemStatus {
  const base = {
    itemId: item.id,
    wanted: { chart: item.chart, version: item.version, releaseName: item.releaseName, namespace: item.namespace },
    live: null,
    drift: [] as string[],
    health: null,
    action: null,
  } satisfies Partial<ItemStatus>

  if (override?.skip) return { ...base, state: 'skipped', message: 'Skipped on this cluster.' }
  if (!facts.releases.ok) {
    return { ...base, state: 'unknown', message: `The cluster's Helm releases could not be read: ${facts.releases.error}` }
  }

  const release = facts.releases.value.find((r) => r.namespace === item.namespace && r.name === item.releaseName)
  if (!release) {
    const other = facts.releases.value.find((r) => r.chart === item.chart)
    if (other) {
      return {
        ...base,
        state: 'elsewhere',
        live: liveOf(other),
        message: `${item.chart} ${other.chartVersion} is already installed as ${other.namespace}/${other.name}. A second copy is not offered — manage that release from the cluster's Helm tab, or point this item at it.`,
      }
    }
    return { ...base, state: 'missing', action: 'install', message: 'Not installed.' }
  }

  const live = liveOf(release)
  if (release.chart !== item.chart) {
    return {
      ...base,
      state: 'conflict',
      live,
      message: `The release ${item.namespace}/${item.releaseName} exists but is the chart "${release.chart}", not "${item.chart}".`,
    }
  }
  if (release.status === 'pending-install' || release.status === 'pending-upgrade') {
    return { ...base, state: 'pending', live, message: `An operation is in flight (${release.status}).` }
  }
  if (release.status === 'failed') {
    return { ...base, state: 'failed', live, action: 'upgrade', message: `Revision ${release.revision} failed to apply.` }
  }
  if (bareVersion(release.chartVersion) !== bareVersion(item.version)) {
    return {
      ...base,
      state: 'version_drift',
      live,
      action: 'upgrade',
      message: `Runs ${release.chartVersion}; the blueprint pins ${item.version}.`,
    }
  }
  const drift = valuesDrift(effectiveValues(item, override), release.config)
  if (drift.length > 0) {
    return {
      ...base,
      state: 'values_drift',
      live,
      drift,
      action: 'upgrade',
      message: `${drift.length} value${drift.length === 1 ? '' : 's'} differ${drift.length === 1 ? 's' : ''} from the blueprint: ${drift.slice(0, 6).join(', ')}${drift.length > 6 ? ', …' : ''}.`,
    }
  }

  // version and values match — what is left is whether it is actually running
  let ready = 0
  const notReady: string[] = []
  const unread: string[] = []
  for (const w of release.workloads) {
    const read = facts.workloads[w.namespace]
    if (!read || !read.ok) {
      if (!unread.includes(w.namespace)) unread.push(w.namespace)
      continue
    }
    const found = read.value.find((x) => x.kind === w.kind && x.name === w.name)
    if (!found) notReady.push(`${w.kind} ${w.name} is gone`)
    else if (found.want > 0 && found.ready < found.want) notReady.push(`${w.kind} ${w.name} ${found.ready}/${found.want} ready`)
    else ready++
  }
  if (unread.length > 0) {
    return {
      ...base,
      state: 'unknown',
      live,
      message: `Version and values match, but its workloads in ${unread.join(', ')} could not be read — whether it is running is not known.`,
    }
  }
  const health = { ready, total: release.workloads.length, notReady }
  if (notReady.length > 0) {
    return { ...base, state: 'unhealthy', live, health, message: `Matches the blueprint but is not fully running: ${notReady.slice(0, 4).join('; ')}${notReady.length > 4 ? '; …' : ''}.` }
  }
  return { ...base, state: 'in_sync', live, health, message: 'Matches the blueprint.' }
}

export interface ClusterStatus {
  clusterId: string
  clusterName: string
  items: ItemStatus[]
  /** items that are neither skipped nor unknown and match */
  inSync: number
  /** items that count — everything not skipped */
  total: number
}

export function deriveClusterStatus(
  cluster: { id: string; name: string },
  items: BlueprintItem[],
  overrides: Record<string, BlueprintOverride>,
  facts: BlueprintFacts,
): ClusterStatus {
  const statuses = items.map((i) => deriveItemStatus(i, overrides[i.id], facts))
  return {
    clusterId: cluster.id,
    clusterName: cluster.name,
    items: statuses,
    inSync: statuses.filter((s) => s.state === 'in_sync').length,
    total: statuses.filter((s) => s.state !== 'skipped').length,
  }
}

/** N clusters are N API servers: a few at a time, and one that hangs or fails only costs its own row. */
async function pooled<T, R>(list: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(list.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(size, list.length) }, async () => {
      while (next < list.length) {
        const i = next++
        out[i] = await fn(list[i]!)
      }
    }),
  )
  return out
}

export async function blueprintStatus(workspaceId: string, id: string, clusterId?: string): Promise<{ clusters: ClusterStatus[]; checkedAt: string }> {
  const bp = await loadWithClusters(workspaceId, id)
  const targets = clusterId ? bp.clusters.filter((c) => c.clusterId === clusterId) : bp.clusters
  const clusters = await pooled(targets, 4, async (c) =>
    deriveClusterStatus(c.cluster, bp.items, c.overrides, await gatherBlueprintFacts(c.cluster, bp.items)),
  )
  return { clusters, checkedAt: new Date().toISOString() }
}

/** Every blueprint this cluster is assigned to, judged against ONE read of the cluster. */
export async function clusterBaseline(cluster: ClusterRow): Promise<Array<{ blueprint: { id: string; name: string }; status: ClusterStatus }>> {
  const links = await db
    .select({ link: k8sBlueprintClusters, blueprint: k8sBlueprints })
    .from(k8sBlueprintClusters)
    .innerJoin(k8sBlueprints, eq(k8sBlueprints.id, k8sBlueprintClusters.blueprintId))
    .where(and(eq(k8sBlueprintClusters.clusterId, cluster.id), eq(k8sBlueprintClusters.workspaceId, cluster.workspaceId)))
  if (links.length === 0) return []
  const facts = await gatherBlueprintFacts(cluster, links.flatMap((l) => itemsOf(l.blueprint)))
  return links
    .map((l) => ({
      blueprint: { id: l.blueprint.id, name: l.blueprint.name },
      status: deriveClusterStatus(cluster, itemsOf(l.blueprint), (l.link.overrides ?? {}) as Record<string, BlueprintOverride>, facts),
    }))
    .sort((a, b) => a.blueprint.name.localeCompare(b.blueprint.name))
}

// ---- plan -----------------------------------------------------------------------------

export interface BlueprintPlan {
  op: 'install' | 'upgrade'
  title: string
  repoId: string
  chart: string
  version: string
  releaseName: string
  namespace: string
  createNamespace: boolean
  /** install: the effective values. upgrade: the effective values merged over what the release holds now */
  values: string
  /** upgrade only — what the Helm dialog needs to know where the chart comes from */
  source: ChartSource | null
  warnings: string[]
}

const isAdmin = (role: string): boolean => role === 'owner' || role === 'admin'

/**
 * A catalog item's repository is found by URL, and registered on the spot when
 * an admin asks — registering makes the SERVER fetch a URL, the gate
 * `POST /k8s/helm/repositories` has.
 */
async function repoFor(workspaceId: string, userId: string, role: string, item: BlueprintItem): Promise<RepoRow> {
  if (item.repoId) {
    try {
      return await loadRepo(workspaceId, item.repoId)
    } catch {
      throw errors.conflict('blueprint_repo_missing', `The chart repository "${item.id}" names has been removed — edit the blueprint and pick another`)
    }
  }
  const addon = ADDONS[item.addon as AddonId]
  const wanted = normalizeRepoUrl(addon.repo.url)
  const repos = await listRepos(workspaceId)
  const hit = repos.find((r) => r.url === wanted)
  if (hit) return hit
  if (!isAdmin(role)) {
    throw errors.forbidden(`The ${addon.repo.name} chart repository (${addon.repo.url}) is not registered yet — a workspace admin must add it under the cluster's Helm tab → Repositories`)
  }
  const taken = new Set(repos.map((r) => r.name))
  let name = addon.repo.name
  for (let i = 2; taken.has(name); i++) name = `${addon.repo.name}-${i}`
  return createRepo(workspaceId, userId, { name, url: addon.repo.url })
}

export async function planItem(
  workspaceId: string,
  ctx: { userId: string; role: string },
  blueprintId: string,
  input: { clusterId: string; itemId: string },
): Promise<BlueprintPlan> {
  const bp = await loadWithClusters(workspaceId, blueprintId)
  const assigned = bp.clusters.find((c) => c.clusterId === input.clusterId)
  if (!assigned) throw errors.badRequest('blueprint_cluster_unassigned', 'This cluster is not assigned to the blueprint')
  const item = bp.items.find((i) => i.id === input.itemId)
  if (!item) throw errors.notFound('blueprint item', input.itemId)
  const override = assigned.overrides[item.id]

  const facts = await gatherBlueprintFacts(assigned.cluster, [item])
  const status = deriveItemStatus(item, override, facts)
  if (!status.action) throw errors.conflict('blueprint_nothing_to_do', status.message)

  const repo = await repoFor(workspaceId, ctx.userId, ctx.role, item)
  // the pin is resolved against the index now, so a version that does not exist is named here and not at render time
  const versions = (await repoIndex(workspaceId, repo)).get(item.chart)
  if (!versions) throw errors.conflict('blueprint_chart_missing', `${repo.name} has no chart named "${item.chart}"`)
  const entry = pickVersion(versions, item.version)
  if (!entry) throw errors.conflict('blueprint_version_missing', `${repo.name} does not publish ${item.chart} ${item.version} — edit the blueprint's pinned version`)

  const wanted = effectiveValues(item, override)
  const warnings = item.addon ? [...ADDONS[item.addon].notes] : []
  const common = {
    repoId: repo.id,
    chart: item.chart,
    version: entry.version,
    releaseName: item.releaseName,
    namespace: item.namespace,
  }

  if (status.action === 'install') {
    return {
      op: 'install',
      title: `Install ${item.chart} ${entry.version} on ${assigned.clusterName}`,
      ...common,
      createNamespace: true,
      values: Object.keys(wanted).length ? stringify(wanted) : '',
      source: null,
      warnings,
    }
  }

  // rule 2: the release's own keys survive — the blueprint's are written over them
  const live = facts.releases.ok ? facts.releases.value.find((r) => r.namespace === item.namespace && r.name === item.releaseName) : undefined
  if (!live) throw errors.conflict('blueprint_nothing_to_do', status.message)
  const merged = mergeValues(live.config, wanted)
  warnings.push('Values the release already has and the blueprint does not name are kept as they are.')
  return {
    op: 'upgrade',
    title: `Upgrade ${item.releaseName} on ${assigned.clusterName}`,
    ...common,
    createNamespace: false,
    values: Object.keys(merged).length ? stringify(merged) : '',
    source: {
      repoId: repo.id,
      repoName: repo.name,
      repoUrl: repo.url,
      chart: item.chart,
      version: entry.version,
      appVersion: entry.appVersion,
      description: entry.description,
      icon: entry.icon,
    },
    warnings,
  }
}

/** The §11 catalog as the picker reads it. */
export const addonCatalog = () =>
  ADDON_IDS.map((id) => {
    const a = ADDONS[id]
    return {
      id: a.id,
      title: a.title,
      category: a.category,
      description: a.description,
      repoUrl: a.repo.url,
      chart: a.chart,
      version: a.version,
      releaseName: a.releaseName,
      namespace: a.namespace,
      defaultValues: a.defaultValues,
      notes: a.notes,
    }
  })
