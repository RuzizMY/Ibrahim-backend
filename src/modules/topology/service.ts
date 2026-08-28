import type { Redis } from 'ioredis'
import { eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules } from '../../db/schema/alerts.js'
import { appInstalls } from '../../db/schema/apps.js'
import { dashboards, datasets, visualizations } from '../../db/schema/dashboards.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { savedSearches } from '../../db/schema/saved-searches.js'
import { workflows } from '../../db/schema/workflows.js'
import { findDependents } from '../data-sources/dependents.js'
import type { PanelDef } from '../dashboards/schemas.js'

/**
 * §10.3 topology graph — derived, never stored. Nodes come from module tables;
 * source edges come from the plan-02 dependency registry (workflow→source,
 * dataset→source, viz→source, alert→source, saved-search→source, …) so every
 * module that registers a DELETE guard shows up here for free. viz→dataset and
 * dashboard→viz edges come from this plan's own tables. Service and installed
 * app nodes arrive with plans 15/14. Redis cache 60s.
 */

const CACHE_TTL_S = 60

export interface TopologyNode {
  id: string
  type: string // data_source | dataset | visualization | dashboard | alert_rule | workflow | saved_search
  label: string
}

export interface TopologyEdge {
  id: string
  source: string
  target: string
  kind: string // uses
}

export interface TopologyGraph {
  nodes: TopologyNode[]
  edges: TopologyEdge[]
}

const node = (type: string) => (row: { id: string; label: string }): TopologyNode => ({
  id: row.id,
  type,
  label: row.label,
})

async function computeGraph(workspaceId: string): Promise<TopologyGraph> {
  const [sources, datasetRows, vizRows, dashboardRows, ruleRows, workflowRows, searchRows, appInstallRows] = await Promise.all([
    db.select({ id: dataSources.id, label: dataSources.name }).from(dataSources).where(eq(dataSources.workspaceId, workspaceId)),
    db.select({ id: datasets.id, label: datasets.label }).from(datasets).where(eq(datasets.workspaceId, workspaceId)),
    db
      .select({ id: visualizations.id, label: visualizations.name, datasetId: visualizations.datasetId })
      .from(visualizations)
      .where(eq(visualizations.workspaceId, workspaceId)),
    db
      .select({ id: dashboards.id, label: dashboards.name, panels: dashboards.panels })
      .from(dashboards)
      .where(eq(dashboards.workspaceId, workspaceId)),
    db.select({ id: alertRules.id, label: alertRules.name }).from(alertRules).where(eq(alertRules.workspaceId, workspaceId)),
    db.select({ id: workflows.id, label: workflows.name }).from(workflows).where(eq(workflows.workspaceId, workspaceId)),
    db
      .select({ id: savedSearches.id, label: savedSearches.name })
      .from(savedSearches)
      .where(eq(savedSearches.workspaceId, workspaceId)),
    db
      .select({ id: appInstalls.id, label: appInstalls.appId, status: appInstalls.status })
      .from(appInstalls)
      .where(eq(appInstalls.workspaceId, workspaceId)),
  ])

  const nodes: TopologyNode[] = [
    ...sources.map(node('data_source')),
    ...datasetRows.map(node('dataset')),
    ...vizRows.map(node('visualization')),
    ...dashboardRows.map(node('dashboard')),
    ...ruleRows.map(node('alert_rule')),
    ...workflowRows.map(node('workflow')),
    ...searchRows.map(node('saved_search')),
    // §18: only active installs are live topology nodes (removed installs drop out)
    ...appInstallRows.filter((r) => r.status !== 'removed').map(node('app_install')),
  ]
  const nodeIds = new Set(nodes.map((n) => n.id))

  const edges = new Map<string, TopologyEdge>()
  const addEdge = (source: string, target: string): void => {
    // panels may reference a viz deleted out-of-band etc. — never emit dangling edges
    if (!nodeIds.has(source) || !nodeIds.has(target)) return
    const id = `${source}->${target}`
    if (!edges.has(id)) edges.set(id, { id, source, target, kind: 'uses' })
  }

  // *→source edges via the dependency registry (§5.2)
  const dependents = await Promise.all(sources.map((s) => findDependents(workspaceId, s.id)))
  sources.forEach((s, i) => {
    for (const dep of dependents[i]!) addEdge(dep.id, s.id)
  })

  for (const viz of vizRows) {
    if (viz.datasetId) addEdge(viz.id, viz.datasetId)
  }
  for (const dashboard of dashboardRows) {
    for (const panel of dashboard.panels as PanelDef[]) {
      if (panel.vizId) addEdge(dashboard.id, panel.vizId)
    }
  }

  return { nodes, edges: [...edges.values()] }
}

/** 60s per-workspace cache (§10.3); cache errors fall through to a live compute. */
export async function getTopologyGraph(redis: Redis, workspaceId: string): Promise<TopologyGraph> {
  const key = `topology:${workspaceId}`
  const cached = await redis.get(key).catch(() => null)
  if (cached) return JSON.parse(cached) as TopologyGraph

  const result = await computeGraph(workspaceId)
  await redis.set(key, JSON.stringify(result), 'EX', CACHE_TTL_S).catch(() => {})
  return result
}
