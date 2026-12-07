import type { ModuleKey } from '../../lib/modules.js'
import type { EffectiveAccess } from '../teams/access.js'
import { canUse } from '../teams/access.js'
import { ASSISTANT_CLOUDFLARE_TOOLS } from './tools.cloudflare.js'
import { ASSISTANT_LOADTEST_TOOLS } from './tools.loadtests.js'
import { ASSISTANT_PIPELINE_TOOLS } from './tools.pipelines.js'
import { ASSISTANT_SECURITY_TOOLS } from './tools.security.js'
import { ASSISTANT_SUPPORT_TOOLS } from './tools.support.js'
import { ASSISTANT_TRACKER_TOOLS } from './tools.trackers.js'
import { ASSISTANT_WORKFLOW_TOOLS } from './tools.workflows.js'
import type { AssistantTool } from './tools.js'
import { isModuleEnabled } from '../../lib/enabled-modules.js'

/**
 * docs/TEAMS.md §6.3 — which module each assistant tool reads or writes. A tool is
 * offered, and RUN, only when the caller may use that module: reads need `view`,
 * drafts and writes `operate`. The check is repeated in the executor because the
 * model can name a tool it was never offered.
 *
 * A tool absent from this map is core (the audit log) and follows the role only.
 */
const BY_NAME: Record<string, ModuleKey> = {
  // tools.ts
  listDataSources: 'data',
  getDataSourceStatus: 'data',
  searchLogs: 'observe',
  searchTraces: 'observe',
  getTrace: 'observe',
  listServices: 'observe',
  getServiceMetrics: 'observe',
  getSloStatus: 'observe',
  getServiceGraph: 'observe',
  listAlerts: 'alerts',
  getAlert: 'alerts',
  listModels: 'models',
  getModelStats: 'models',
  listDashboards: 'dashboards',
  getDashboard: 'dashboards',
  listReleases: 'apps',
  getRelease: 'apps',
  listCloudResources: 'cloud',
  listAutoFixExecutions: 'remediation',
  listWorkflows: 'workflows',
  // tools.platform.ts
  getDependencyGraph: 'observe',
  getServicePriorities: 'fleet',
  listStateMachines: 'workflows',
  listMachineInstances: 'workflows',
  // tools.triage.ts
  listAlertRules: 'alerts',
  listAlertTransitions: 'alerts',
  listRemediationPolicies: 'remediation',
  listProbes: 'observe',
  // tools.metrics.ts
  listMetricNames: 'observe',
  queryMetric: 'observe',
  getServiceEvents: 'observe',
  getServiceDashboard: 'observe',
  // tools.library.ts
  searchPages: 'pages',
  getPage: 'pages',
  listVisualizations: 'dashboards',
  getVisualization: 'dashboards',
  listSavedSearches: 'data',
  listSqlScripts: 'data',
  getSqlScript: 'data',
  listApiCatalog: 'api',
  searchApiOperations: 'api',
  listBuiltApis: 'api',
  // tools.telemetry.ts · tools.events.ts
  getIngestUsage: 'observe',
  getMetricCardinality: 'observe',
  searchEvents: 'observe',
  // tools.cloud.ts
  getCloudCost: 'cloud',
  getCloudCostBreakdown: 'cloud',
  listCloudAccountResources: 'cloud',
  getCloudCostSignals: 'cloud',
  // tools.analytics.ts
  listDatasets: 'data',
  getDatasetFields: 'data',
  askDataset: 'data',
  // tools.apps.ts
  listApplications: 'apps',
  getApplication: 'apps',
  listAppFailures: 'apps',
  getAppLogs: 'apps',
  getAppTimeline: 'apps',
  listDeployments: 'apps',
  getDeployment: 'apps',
  listDeployTargets: 'apps',
  // tools.rum.ts — real-user reads ride the application's own module, like the routes
  searchRumSessions: 'apps',
  getRumSession: 'apps',
  getRumVitals: 'apps',
  // tools.infra.ts
  listNodes: 'fleet',
  getNodeMetrics: 'fleet',
  listContainers: 'fleet',
  getNodeCommands: 'fleet',
  getNodePolicy: 'fleet',
  getCollectorStatus: 'fleet',
  getAgentRollout: 'fleet',
  getServerCostEstimate: 'fleet',
  // tools.k8s.ts
  listClusters: 'kubernetes',
  getCluster: 'kubernetes',
  listClusterResources: 'kubernetes',
  getResourceEvents: 'kubernetes',
  getClusterResource: 'kubernetes',
  // actions.ts
  draftAlertRule: 'alerts',
  createAlertRule: 'alerts',
  draftDashboard: 'dashboards',
  addDashboardPanels: 'dashboards',
  createDashboard: 'dashboards',
  draftWorkflow: 'workflows',
  generateWorkflow: 'workflows',
  createWorkflow: 'workflows',
  runWorkflow: 'workflows',
  enableModelApi: 'models',
  updateModelStage: 'models',
  createDataset: 'data',
  createTrackerRecord: 'support',
  linkTrackerRecord: 'support',
  draftSkill: 'assistant',
  // actions.ops.ts
  acknowledgeAlert: 'alerts',
  silenceAlert: 'alerts',
  retryWorkflowTask: 'workflows',
  retryBuild: 'apps',
  proposePipelineChange: 'apps',
  rollbackDeployment: 'apps',
  runAutoFixPolicy: 'remediation',
  // actions.security.ts · actions.api-builder.ts
  startPassiveSecurityRun: 'security',
  startActiveSecurityRun: 'security',
  draftMockServer: 'api',
  addMockRoutes: 'api',
  deploySqlEndpoint: 'api',
}

const BY_ARRAY: Array<[AssistantTool<never>[], ModuleKey]> = [
  [ASSISTANT_SUPPORT_TOOLS as AssistantTool<never>[], 'support'],
  [ASSISTANT_TRACKER_TOOLS, 'support'],
  [ASSISTANT_WORKFLOW_TOOLS, 'workflows'],
  [ASSISTANT_PIPELINE_TOOLS, 'apps'],
  [ASSISTANT_LOADTEST_TOOLS, 'testing'],
  [ASSISTANT_SECURITY_TOOLS, 'security'],
  [ASSISTANT_CLOUDFLARE_TOOLS, 'cloudflare'],
]

let resolved: Map<string, ModuleKey> | null = null
function table(): Map<string, ModuleKey> {
  if (resolved) return resolved
  resolved = new Map(Object.entries(BY_NAME))
  for (const [tools, module] of BY_ARRAY) for (const t of tools) if (!resolved.has(t.name)) resolved.set(t.name, module)
  return resolved
}

export const toolModule = (name: string): ModuleKey | null => table().get(name) ?? null

/** May this caller use `tool`? `access` null = not loaded / not a member — the role guard already decided. */
export function toolAllowed(tool: Pick<AssistantTool<never>, 'name' | 'risk'>, access: EffectiveAccess | null | undefined): boolean {
  const module = toolModule(tool.name)
  // ENABLED_MODULES: a tool over a module this deployment does not run is never offered
  if (module && !isModuleEnabled(module)) return false
  if (!access) return true
  if (!module) return true
  return canUse(access, module, tool.risk === 'read' ? 'view' : 'operate')
}

export const filterToolsByAccess = <T extends Pick<AssistantTool<never>, 'name' | 'risk'>>(
  tools: T[],
  access: EffectiveAccess | null | undefined,
): T[] => tools.filter((t) => toolAllowed(t, access))
