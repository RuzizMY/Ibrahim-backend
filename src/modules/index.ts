import type { FastifyInstance } from 'fastify'
import type { ModuleKey } from '../lib/modules.js'

export type RoutePlugin = (app: FastifyInstance) => Promise<void>

/**
 * One route plugin, loaded on demand. `module` is the docs/TEAMS.md §5 module the
 * plugin belongs to: the access gate (`teams/gate.ts`) is installed per plugin from
 * it, and ENABLED_MODULES decides whether the plugin is imported at all. `null` =
 * core (auth, workspaces, tokens, secrets, realtime, overview, calendar, teams),
 * gated by role only and always mounted.
 *
 * The import is deferred so a deployment that turns a module off never loads its
 * code — that is where the memory and attack-surface saving comes from. A static
 * import here would pull every feature module into every process.
 */
export interface PluginEntry {
  name: string
  module: ModuleKey | null
  load: () => Promise<RoutePlugin>
}

function lazy<M>(name: string, module: ModuleKey | null, imp: () => Promise<M>, pick: (m: M) => RoutePlugin): PluginEntry {
  return { name, module, load: async () => pick(await imp()) }
}

/**
 * Feature route registry. Each plan appends ONE entry (append-only — safe for
 * parallel waves). Mounted under /api/v1 by app.ts, each in its own gated scope.
 */
export const apiPlugins: PluginEntry[] = [
  lazy('authRoutes', null, () => import('./auth/routes.js'), (m) => m.authRoutes),
  lazy('workspaceRoutes', null, () => import('./workspaces/routes.js'), (m) => m.workspaceRoutes),
  lazy('apiTokenRoutes', null, () => import('./api-tokens/routes.js'), (m) => m.apiTokenRoutes),
  lazy('dataSourceRoutes', 'data', () => import('./data-sources/routes.js'), (m) => m.dataSourceRoutes),
  lazy('secretRoutes', null, () => import('./secrets/routes.js'), (m) => m.secretRoutes),
  lazy('queryProxyRoutes', 'data', () => import('./query-proxy/routes.js'), (m) => m.queryProxyRoutes),
  lazy('savedSearchRoutes', 'data', () => import('./saved-searches/routes.js'), (m) => m.savedSearchRoutes),
  lazy('sqlScriptRoutes', 'data', () => import('./sql-scripts/routes.js'), (m) => m.sqlScriptRoutes),
  lazy('overviewRoutes', null, () => import('./overview/routes.js'), (m) => m.overviewRoutes),
  lazy('observeRoutes', 'observe', () => import('./observe/routes.js'), (m) => m.observeRoutes),
  lazy('realtimeRoutes', null, () => import('./realtime/routes.js'), (m) => m.realtimeRoutes),
  lazy('workflowRoutes', 'workflows', () => import('./workflows/routes.js'), (m) => m.workflowRoutes),
  lazy('alertRoutes', 'alerts', () => import('./alerts/routes.js'), (m) => m.alertRoutes),
  lazy('datasetRoutes', 'data', () => import('./datasets/routes.js'), (m) => m.datasetRoutes),
  lazy('analyticsRoutes', 'data', () => import('./analytics/routes.js'), (m) => m.analyticsRoutes),
  lazy('visualizationRoutes', 'dashboards', () => import('./visualizations/routes.js'), (m) => m.visualizationRoutes),
  lazy('dashboardRoutes', 'dashboards', () => import('./dashboards/routes.js'), (m) => m.dashboardRoutes),
  lazy('topologyRoutes', 'cloud', () => import('./topology/routes.js'), (m) => m.topologyRoutes),
  lazy('pipelineRoutes', 'apps', () => import('./pipelines/routes.js'), (m) => m.pipelineRoutes),
  lazy('deploymentRoutes', 'apps', () => import('./deployments/routes.js'), (m) => m.deploymentRoutes),
  lazy('apiBuilderRoutes', 'api', () => import('./api-builder/routes.js'), (m) => m.apiBuilderRoutes),
  lazy('apiEnvironmentRoutes', 'api', () => import('./api-builder/environments.js'), (m) => m.apiEnvironmentRoutes),
  lazy('mockServerRoutes', 'api', () => import('./api-builder/mock-servers.js'), (m) => m.mockServerRoutes),
  lazy('modelRoutes', 'models', () => import('./models/routes.js'), (m) => m.modelRoutes),
  lazy('stateMachineRoutes', 'workflows', () => import('./state-machines/routes.js'), (m) => m.stateMachineRoutes),
  lazy('appsRoutes', 'data', () => import('./apps/routes.js'), (m) => m.appsRoutes),
  lazy('infraRoutes', 'fleet', () => import('./infra/routes.js'), (m) => m.infraRoutes),
  lazy('cloudAccountRoutes', 'cloud', () => import('./cloud-accounts/routes.js'), (m) => m.cloudAccountRoutes),
  // docs/BARE_HOST.md B0 — servers Ibrahim creates in a customer's cloud account (approved writes)
  lazy('cloudServerRoutes', 'cloud', () => import('./cloud-servers/routes.js'), (m) => m.cloudServerRoutes),
  lazy('cloudRoutes', 'cloud', () => import('./cloud/routes.js'), (m) => m.cloudRoutes),
  // docs/CCC.md — Cost Intelligence: CCC + catalogue pricing, Terraform estimate / diff, cross-cloud candidates
  lazy('costIntelligenceRoutes', 'cloud', () => import('./cost-intelligence/routes.js'), (m) => m.costIntelligenceRoutes),
  lazy('pageRoutes', 'pages', () => import('./pages/routes.js'), (m) => m.pageRoutes),
  lazy('remediationRoutes', 'remediation', () => import('./remediation/routes.js'), (m) => m.remediationRoutes),
  lazy('sheddingRoutes', 'fleet', () => import('./shedding/routes.js'), (m) => m.sheddingRoutes),
  lazy('apiCatalogRoutes', 'api', () => import('./api-catalog/routes.js'), (m) => m.apiCatalogRoutes),
  lazy('databaseRoutes', null, () => import('./databases/routes.js'), (m) => m.databaseRoutes),
  lazy('k8sRoutes', 'kubernetes', () => import('./k8s/routes.js'), (m) => m.k8sRoutes),
  lazy('applicationRoutes', 'apps', () => import('./applications/routes.js'), (m) => m.applicationRoutes),
  lazy('previewRoutes', 'apps', () => import('./applications/preview-routes.js'), (m) => m.previewRoutes),
  lazy('storageRoutes', 'apps', () => import('./applications/storage-routes.js'), (m) => m.storageRoutes),
  // docs/APPS.md — overview, unified timeline and the identity contract
  lazy('appStoryRoutes', 'apps', () => import('./applications/story-routes.js'), (m) => m.appStoryRoutes),
  // docs/ANALYTICS.md R0 — real-user monitoring keys, settings, usage, erasure
  lazy('rumRoutes', 'apps', () => import('./rum/routes.js'), (m) => m.rumRoutes),
  lazy('telemetryRoutes', 'observe', () => import('./telemetry/routes.js'), (m) => m.telemetryRoutes),
  lazy('cloudflareRoutes', 'cloudflare', () => import('./cloudflare/routes.js'), (m) => m.cloudflareRoutes),
  lazy('assistantRoutes', 'assistant', () => import('./assistant/routes.js'), (m) => m.assistantRoutes),
  lazy('mcpRoutes', 'assistant', () => import('./mcp/routes.js'), (m) => m.mcpRoutes),
  lazy('supportRoutes', 'support', () => import('./support/routes.js'), (m) => m.supportRoutes),
  lazy('pageTemplateRoutes', 'pages', () => import('./pages/template-routes.js'), (m) => m.pageTemplateRoutes),
  lazy('pageDatabaseRoutes', 'pages', () => import('./page-databases/routes.js'), (m) => m.pageDatabaseRoutes),
  // TRACKER_SYNC.md step 1 — external issue trackers (Jira) linked from cases
  lazy('trackerRoutes', 'support', () => import('./trackers/routes.js'), (m) => m.trackerRoutes),
  // K6_TESTING L0 — performance tests, runs and load generator hosts
  lazy('loadTestRoutes', 'testing', () => import('./loadtests/routes.js'), (m) => m.loadTestRoutes),
  // BURPSUITE Phase 1 — security targets, passive runs and findings under /security
  lazy('pentestRoutes', 'security', () => import('./pentest/routes.js'), (m) => m.pentestRoutes),
  // P4 — SLO objects, error budgets and burn-rate alert rules
  lazy('sloRoutes', 'observe', () => import('./slos/routes.js'), (m) => m.sloRoutes),
  // deployments, support cases and alerts on one time axis — a read, no table
  lazy('calendarRoutes', null, () => import('./calendar/routes.js'), (m) => m.calendarRoutes),
  // docs/CI.md — CI health: job health, flakiness, queue, runners, cost, approved auto-retry
  lazy('ciInsightsRoutes', 'apps', () => import('./ci-insights/routes.js'), (m) => m.ciInsightsRoutes),
  // docs/TEAMS.md — teams, module access, ownership, per-object grants (TM1-TM3)
  // docs/CONNECT_APPS.md §4 — "Connect with X" over OAuth; core, because each provider's
  // target belongs to a different module (git connection · connector)
  lazy('connectRoutes', null, () => import('./connect/routes.js'), (m) => m.connectRoutes),
  lazy('teamRoutes', null, () => import('./teams/routes.js'), (m) => m.teamRoutes),
  // docs/PLATFORM_SETTINGS.md — deployment-wide settings + build-host registry (platform admin only)
  lazy('platformSettingsRoutes', null, () => import('./platform-settings/routes.js'), (m) => m.platformSettingsRoutes),
  // docs/TEAMS.md TM4 — on-call rotations; SCIM 2.0 group/user sync for identity providers
  lazy('oncallRoutes', null, () => import('./teams/oncall.js'), (m) => m.oncallRoutes),
  lazy('scimRoutes', null, () => import('./teams/scim.js'), (m) => m.scimRoutes),
  // one-line agent installer (curl | sh, irm | iex) — public, no session; NOT in
  // pluginModules, because a host that has not enrolled has no workspace to gate on
  lazy('agentInstallRoutes', null, () => import('./infra/install-routes.js'), (m) => m.agentInstallRoutes),
]

/** Mounted at the root (no /api/v1 prefix, no module gate) — skipped when their module is off. */
export const rootPlugins: PluginEntry[] = [
  lazy('healthRoutes', null, () => import('./health/routes.js'), (m) => m.healthRoutes),
  lazy('mcpOAuthRoutes', 'assistant', () => import('./mcp/oauth-routes.js'), (m) => m.mcpOAuthRoutes),
  lazy('sharedDashboardRoutes', 'dashboards', () => import('./dashboards/shared-routes.js'), (m) => m.sharedDashboardRoutes),
  lazy('embedDashboardRoutes', 'dashboards', () => import('./dashboards/embed-routes.js'), (m) => m.embedDashboardRoutes),
  // PLAN_11 R6 §30 — per-release static assets, served to browsers at the root
  lazy('staticAssetRoutes', 'apps', () => import('./pipelines/asset-routes.js'), (m) => m.staticAssetRoutes),
  // docs/CI_GAPS.md G11 — the OIDC issuer clouds fetch keys from (no session)
  lazy('oidcRoutes', 'apps', () => import('./pipelines/oidc.js'), (m) => m.oidcRoutes),
]

/** Resolves the plugins whose module is enabled, in registry order. */
export async function loadPlugins(
  entries: readonly PluginEntry[],
  enabled: (module: ModuleKey) => boolean,
): Promise<Array<{ name: string; module: ModuleKey | null; plugin: RoutePlugin }>> {
  const out: Array<{ name: string; module: ModuleKey | null; plugin: RoutePlugin }> = []
  // one at a time, in registry order: the module graph is cyclic, and concurrent dynamic
  // imports into a cycle can deadlock some loaders (vitest's does)
  for (const e of entries) {
    if (e.module !== null && !enabled(e.module)) continue
    out.push({ name: e.name, module: e.module, plugin: await e.load() })
  }
  return out
}
