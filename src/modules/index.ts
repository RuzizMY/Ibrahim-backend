import { oidcRoutes } from './pipelines/oidc.js'
import type { FastifyInstance } from 'fastify'
import type { ModuleKey } from '../lib/modules.js'
import { alertRoutes } from './alerts/routes.js'
import { analyticsRoutes } from './analytics/routes.js'
import { apiBuilderRoutes } from './api-builder/routes.js'
import { apiCatalogRoutes } from './api-catalog/routes.js'
import { apiEnvironmentRoutes } from './api-builder/environments.js'
import { mockServerRoutes } from './api-builder/mock-servers.js'
import { applicationRoutes } from './applications/routes.js'
import { appStoryRoutes } from './applications/story-routes.js'
import { previewRoutes } from './applications/preview-routes.js'
import { appsRoutes } from './apps/routes.js'
import { assistantRoutes } from './assistant/routes.js'
import { mcpRoutes } from './mcp/routes.js'
import { mcpOAuthRoutes } from './mcp/oauth-routes.js'
import { apiTokenRoutes } from './api-tokens/routes.js'
import { authRoutes } from './auth/routes.js'
import { calendarRoutes } from './calendar/routes.js'
import { ciInsightsRoutes } from './ci-insights/routes.js'
import { cloudAccountRoutes } from './cloud-accounts/routes.js'
import { cloudServerRoutes } from './cloud-servers/routes.js'
import { cloudRoutes } from './cloud/routes.js'
import { cloudflareRoutes } from './cloudflare/routes.js'
import { dashboardRoutes } from './dashboards/routes.js'
import { sharedDashboardRoutes } from './dashboards/shared-routes.js'
import { embedDashboardRoutes } from './dashboards/embed-routes.js'
import { dataSourceRoutes } from './data-sources/routes.js'
import { deploymentRoutes } from './deployments/routes.js'
import { datasetRoutes } from './datasets/routes.js'
import { healthRoutes } from './health/routes.js'
import { infraRoutes } from './infra/routes.js'
import { agentInstallRoutes } from './infra/install-routes.js'
import { k8sRoutes } from './k8s/routes.js'
import { loadTestRoutes } from './loadtests/routes.js'
import { modelRoutes } from './models/routes.js'
import { observeRoutes } from './observe/routes.js'
import { overviewRoutes } from './overview/routes.js'
import { pageRoutes } from './pages/routes.js'
import { pageTemplateRoutes } from './pages/template-routes.js'
import { pageDatabaseRoutes } from './page-databases/routes.js'
import { pentestRoutes } from './pentest/routes.js'
import { pipelineRoutes } from './pipelines/routes.js'
import { staticAssetRoutes } from './pipelines/asset-routes.js'
import { queryProxyRoutes } from './query-proxy/routes.js'
import { realtimeRoutes } from './realtime/routes.js'
import { remediationRoutes } from './remediation/routes.js'
import { savedSearchRoutes } from './saved-searches/routes.js'
import { sqlScriptRoutes } from './sql-scripts/routes.js'
import { sheddingRoutes } from './shedding/routes.js'
import { sloRoutes } from './slos/routes.js'
import { secretRoutes } from './secrets/routes.js'
import { stateMachineRoutes } from './state-machines/routes.js'
import { supportRoutes } from './support/routes.js'
import { telemetryRoutes } from './telemetry/routes.js'
import { topologyRoutes } from './topology/routes.js'
import { trackerRoutes } from './trackers/routes.js'
import { visualizationRoutes } from './visualizations/routes.js'
import { workflowRoutes } from './workflows/routes.js'
import { workspaceRoutes } from './workspaces/routes.js'
import { teamRoutes } from './teams/routes.js'
import { scimRoutes } from './teams/scim.js'
import { oncallRoutes } from './teams/oncall.js'

type RoutePlugin = (app: FastifyInstance) => Promise<void>

/**
 * Feature route registry. Each plan appends ONE entry (append-only — safe for
 * parallel waves). Routes here are mounted under /api/v1 except health, which
 * is mounted at root by app.ts.
 */
export const apiModules: RoutePlugin[] = [
  authRoutes,
  workspaceRoutes,
  apiTokenRoutes,
  dataSourceRoutes,
  secretRoutes,
  queryProxyRoutes,
  savedSearchRoutes,
  sqlScriptRoutes,
  overviewRoutes,
  observeRoutes,
  realtimeRoutes,
  workflowRoutes,
  alertRoutes,
  datasetRoutes,
  analyticsRoutes,
  visualizationRoutes,
  dashboardRoutes,
  topologyRoutes,
  pipelineRoutes,
  deploymentRoutes,
  apiBuilderRoutes,
  apiEnvironmentRoutes,
  mockServerRoutes,
  modelRoutes,
  stateMachineRoutes,
  appsRoutes,
  infraRoutes,
  cloudAccountRoutes,
  // docs/BARE_HOST.md B0 — servers Ibrahim creates in a customer's cloud account (approved writes)
  cloudServerRoutes,
  cloudRoutes,
  pageRoutes,
  remediationRoutes,
  sheddingRoutes,
  apiCatalogRoutes,
  k8sRoutes,
  applicationRoutes,
  previewRoutes,
  // docs/APPS.md — overview, unified timeline and the identity contract
  appStoryRoutes,
  telemetryRoutes,
  cloudflareRoutes,
  assistantRoutes,
  mcpRoutes,
  supportRoutes,
  pageTemplateRoutes,
  pageDatabaseRoutes,
  // TRACKER_SYNC.md step 1 — external issue trackers (Jira) linked from cases
  trackerRoutes,
  // K6_TESTING L0 — performance tests, runs and load generator hosts
  loadTestRoutes,
  // BURPSUITE Phase 1 — security targets, passive runs and findings under /security
  pentestRoutes,
  // P4 — SLO objects, error budgets and burn-rate alert rules
  sloRoutes,
  // deployments, support cases and alerts on one time axis — a read, no table
  calendarRoutes,
  // docs/CI.md — CI health: job health, flakiness, queue, runners, cost, approved auto-retry
  ciInsightsRoutes,
  // docs/TEAMS.md — teams, module access, ownership, per-object grants (TM1-TM3)
  teamRoutes,
  // docs/TEAMS.md TM4 — on-call rotations; SCIM 2.0 group/user sync for identity providers
  oncallRoutes,
  scimRoutes,
  // one-line agent installer (curl | sh, irm | iex) — public, no session; NOT in
  // pluginModules, because a host that has not enrolled has no workspace to gate on
  agentInstallRoutes,
]

/**
 * docs/TEAMS.md §5 — which MODULE each route plugin belongs to. The access gate
 * (`teams/gate.ts`) is installed per plugin from this map; a plugin absent from
 * it is core (auth, workspaces, tokens, secrets, realtime, overview, calendar,
 * teams) and is gated by role only, as before.
 */
export const pluginModules = new Map<RoutePlugin, ModuleKey>([
  [observeRoutes, 'observe'],
  [sloRoutes, 'observe'],
  [telemetryRoutes, 'observe'],
  [alertRoutes, 'alerts'],
  [remediationRoutes, 'remediation'],
  [infraRoutes, 'fleet'],
  [sheddingRoutes, 'fleet'],
  [k8sRoutes, 'kubernetes'],
  [cloudAccountRoutes, 'cloud'],
  [cloudServerRoutes, 'cloud'],
  [cloudRoutes, 'cloud'],
  [topologyRoutes, 'cloud'],
  [cloudflareRoutes, 'cloudflare'],
  [workflowRoutes, 'workflows'],
  [stateMachineRoutes, 'workflows'],
  [dataSourceRoutes, 'data'],
  [queryProxyRoutes, 'data'],
  [savedSearchRoutes, 'data'],
  [sqlScriptRoutes, 'data'],
  [datasetRoutes, 'data'],
  [analyticsRoutes, 'data'],
  [dashboardRoutes, 'dashboards'],
  [visualizationRoutes, 'dashboards'],
  [apiBuilderRoutes, 'api'],
  [apiEnvironmentRoutes, 'api'],
  [mockServerRoutes, 'api'],
  [apiCatalogRoutes, 'api'],
  [modelRoutes, 'models'],
  [assistantRoutes, 'assistant'],
  [mcpRoutes, 'assistant'],
  [supportRoutes, 'support'],
  [trackerRoutes, 'support'],
  [pageRoutes, 'pages'],
  [pageTemplateRoutes, 'pages'],
  [pageDatabaseRoutes, 'pages'],
  [pentestRoutes, 'security'],
  [loadTestRoutes, 'testing'],
  [applicationRoutes, 'apps'],
  [appStoryRoutes, 'apps'],
  [previewRoutes, 'apps'],
  [appsRoutes, 'data'],
  [deploymentRoutes, 'apps'],
  [pipelineRoutes, 'apps'],
  [ciInsightsRoutes, 'apps'],
])

export const rootModules: RoutePlugin[] = [
  healthRoutes,
  mcpOAuthRoutes,
  sharedDashboardRoutes,
  embedDashboardRoutes,
  // PLAN_11 R6 §30 — per-release static assets, served to browsers at the root
  staticAssetRoutes,
  // docs/CI_GAPS.md G11 — the OIDC issuer clouds fetch keys from (no session)
  oidcRoutes,
]
