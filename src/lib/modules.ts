/**
 * docs/TEAMS.md §5 — the module catalogue.
 *
 * A module is a user-facing area of the product. Each route plugin in
 * `src/modules/index.ts` names the module it belongs to; the access gate
 * (`src/modules/teams/access.ts`) decides, per route, which LEVEL that route
 * needs. This file is pure — no db, no fastify — so the frontend contract, the
 * gate, the assistant and the tests all read the same table.
 */

export const MODULE_KEYS = [
  'apps',
  'observe',
  'alerts',
  'remediation',
  'fleet',
  'kubernetes',
  'cloud',
  'cloudflare',
  'workflows',
  'data',
  'dashboards',
  'api',
  'models',
  'assistant',
  'support',
  'pages',
  'security',
  'testing',
] as const

export type ModuleKey = (typeof MODULE_KEYS)[number]

export const LEVELS = ['none', 'view', 'operate', 'manage'] as const
export type Level = (typeof LEVELS)[number]
export type GrantLevel = Exclude<Level, 'none'>
export const GRANT_LEVELS = ['view', 'operate', 'manage'] as const satisfies readonly GrantLevel[]

export const LEVEL_ORDER: Record<Level, number> = { none: 0, view: 1, operate: 2, manage: 3 }

export const atLeast = (have: Level, need: Level): boolean => LEVEL_ORDER[have] >= LEVEL_ORDER[need]
export const maxLevel = (a: Level, b: Level): Level => (LEVEL_ORDER[a] >= LEVEL_ORDER[b] ? a : b)
export const minLevel = (a: Level, b: Level): Level => (LEVEL_ORDER[a] <= LEVEL_ORDER[b] ? a : b)

export const isModuleKey = (value: string): value is ModuleKey => (MODULE_KEYS as readonly string[]).includes(value)

/**
 * ENABLED_MODULES — which modules THIS DEPLOYMENT sells. Different from the access
 * model below: access is per user and per workspace; this is per process, decided
 * by whoever runs it, and a disabled module is never loaded, scheduled or exposed.
 *
 * Comma-separated keys; blank (or unset) = every module, which is the default and
 * keeps every existing deployment unchanged. An unknown key is an error naming it —
 * a typo silently switching a module off is the failure this refuses.
 * Returns null for "all".
 */
export function parseEnabledModules(raw: string | undefined | null): ModuleKey[] | null {
  const keys = (raw ?? '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
  if (!keys.length) return null
  const unknown = keys.filter((k) => !isModuleKey(k))
  if (unknown.length) {
    throw new Error(`ENABLED_MODULES: unknown module ${unknown.map((k) => `"${k}"`).join(', ')} (known: ${MODULE_KEYS.join(', ')})`)
  }
  return MODULE_KEYS.filter((k) => keys.includes(k))
}

/**
 * D1 — the workspace role is the ceiling. An editor can reach `manage` because an
 * editor configures modules today; a viewer never writes, whatever a team holds.
 * Admins and owners are not listed: they always pass (they administer the grants).
 */
export const ROLE_CEILING: Record<'viewer' | 'editor', Level> = { viewer: 'view', editor: 'manage' }

interface RouteRule {
  method?: string | readonly string[]
  /** matched against the route's URL template without `/api/v1`, e.g. `/infra/nodes/:id/policy` */
  path: RegExp
}

export interface ModuleDef {
  key: ModuleKey
  name: string
  description: string
  /** a write route that only READS (a POST search) — `view` instead of `operate` */
  view?: readonly RouteRule[]
  /** a write route that CONFIGURES the module — `manage` instead of `operate` */
  manage?: readonly RouteRule[]
  /** token scope domains the module's routes check, for cross-module reads */
  scopes: readonly string[]
}

const WRITE = ['POST', 'PUT', 'PATCH', 'DELETE'] as const

export const MODULES: Record<ModuleKey, ModuleDef> = {
  apps: {
    key: 'apps',
    name: 'Applications',
    description: 'Applications, deployments, pipelines, builds and CI health',
    scopes: ['apps', 'deployments', 'pipelines'],
    manage: [
      { method: WRITE, path: /^\/deploy-targets/ },
      { method: WRITE, path: /^\/secret-groups/ },
      { method: WRITE, path: /^\/registry/ },
      { method: 'DELETE', path: /^\/applications\/:id$/ },
      { method: WRITE, path: /^\/ci\/settings/ },
      { method: WRITE, path: /^\/pipeline-library/ },
    ],
  },
  observe: {
    key: 'observe',
    name: 'Observe',
    description: 'Monitored services, SLOs, logs, traces and events',
    scopes: ['observe'],
    view: [
      { method: 'POST', path: /^\/telemetry\/(logs|traces|events)\/(search|histogram|facets|arrival)/ },
      { method: 'POST', path: /^\/telemetry\/.*\/(search|query)/ },
    ],
    manage: [
      { method: WRITE, path: /^\/telemetry\/(collectors|sources|sampling|drop-labels|limits|retention)/ },
    ],
  },
  alerts: {
    key: 'alerts',
    name: 'Alerts',
    description: 'Alert rules, firing alerts and incidents',
    scopes: ['alerts'],
  },
  remediation: {
    key: 'remediation',
    name: 'Auto-Fix',
    description: 'Self-healing policies, executions and the kill switch',
    scopes: ['infra'],
    manage: [{ method: WRITE, path: /^\/remediation\/(policies|kill-switch|windows)/ }],
  },
  fleet: {
    key: 'fleet',
    name: 'Fleet Agents',
    description: 'Hosts, agents, commands, files, terminals, server cost and load shedding',
    scopes: ['infra'],
    manage: [
      { method: WRITE, path: /^\/infra\/nodes\/:[a-zA-Z]+\/policy/ },
      { method: WRITE, path: /^\/infra\/(enroll|enrollment|rollouts|agent)/ },
      { method: WRITE, path: /^\/shedding\/(graph|settings|priorities)/ },
    ],
  },
  kubernetes: {
    key: 'kubernetes',
    name: 'Kubernetes',
    description: 'Clusters, workloads, operations, manifests and shells',
    scopes: ['infra'],
    view: [{ method: 'POST', path: /^\/k8s\/search/ }],
    manage: [
      { method: 'POST', path: /^\/k8s\/clusters$/ },
      { method: 'DELETE', path: /^\/k8s\/clusters\/:[a-zA-Z]+$/ },
      { method: WRITE, path: /^\/k8s\/rbac/ },
    ],
  },
  cloud: {
    key: 'cloud',
    name: 'Cloud',
    description: 'Cloud accounts, inventory, cost and topology',
    scopes: ['infra'],
    view: [{ method: 'POST', path: /^\/cloud-accounts\/:[a-zA-Z]+\/cost\/analyze/ }],
    manage: [
      { method: 'POST', path: /^\/cloud-accounts$/ },
      { method: ['PATCH', 'DELETE'], path: /^\/cloud-accounts\/:[a-zA-Z]+$/ },
    ],
  },
  cloudflare: {
    key: 'cloudflare',
    name: 'Cloudflare',
    description: 'Zones, DNS, cache, firewall and edge analytics',
    scopes: ['infra'],
  },
  workflows: {
    key: 'workflows',
    name: 'Workflows',
    description: 'Workflows, runs, pools and state machines',
    scopes: ['workflows', 'state-machines'],
  },
  data: {
    key: 'data',
    name: 'Data',
    description: 'Data sources, SQL, saved searches and datasets',
    scopes: ['connectors', 'query', 'searches', 'datasets'],
    view: [
      { method: 'POST', path: /^\/query\// },
      { method: 'POST', path: /^\/analytics\/query/ },
      { method: 'POST', path: /^\/datasets\/(preview|:[a-zA-Z]+\/(preview|query))/ },
    ],
    manage: [
      { method: WRITE, path: /^\/data-sources/ },
      { method: WRITE, path: /^\/datasets\/:[a-zA-Z]+\/policies/ },
    ],
  },
  dashboards: {
    key: 'dashboards',
    name: 'Dashboards',
    description: 'Dashboards and visualizations',
    scopes: ['dashboards', 'visualizations'],
    view: [
      { method: 'POST', path: /^\/dashboards\/:[a-zA-Z]+\/(panels\/:[a-zA-Z]+\/data|data)/ },
      { method: 'POST', path: /^\/visualizations\/(preview|:[a-zA-Z]+\/data)/ },
    ],
  },
  api: {
    key: 'api',
    name: 'API Builder',
    description: 'API collections, mock servers, environments and the API catalog',
    scopes: ['endpoints', 'api-catalog'],
  },
  models: {
    key: 'models',
    name: 'Models',
    description: 'Model registry and providers',
    scopes: ['models'],
  },
  assistant: {
    key: 'assistant',
    name: 'Assistant',
    description: 'The operations assistant and MCP',
    scopes: ['assistant'],
    // talking to the assistant is reading: its writes go through approvals that re-check
    view: [
      { method: 'POST', path: /^\/assistant\/sessions/ },
      { method: 'POST', path: /^\/mcp/ },
    ],
    manage: [{ method: WRITE, path: /^\/assistant\/(settings|context)/ }],
  },
  support: {
    key: 'support',
    name: 'Support',
    description: 'Support cases, customers, channels and trackers',
    scopes: ['support'],
    manage: [
      { method: WRITE, path: /^\/support\/(channels|sla|settings|portal\/settings|widgets)/ },
      { method: WRITE, path: /^\/trackers\/connections/ },
    ],
  },
  pages: {
    key: 'pages',
    name: 'Pages',
    description: 'Wiki pages, templates and page databases',
    scopes: ['pages'],
  },
  security: {
    key: 'security',
    name: 'Security testing',
    description: 'Security targets, scans and findings',
    scopes: ['security'],
  },
  testing: {
    key: 'testing',
    name: 'Load testing',
    description: 'Performance tests, runs and load generators',
    scopes: [],
  },
}

/**
 * Routes inside a module plugin that are workspace furniture rather than the
 * module: the Settings page reaches them, and restricting Applications must not
 * take the Git tab with it. Gated by role only, as before.
 */
export const CORE_PATHS: readonly RegExp[] = [/^\/git-connections/, /^\/firewall-rules/, /^\/egress-allowlist/]

const matches = (rules: readonly RouteRule[] | undefined, method: string, path: string): boolean =>
  !!rules?.some((r) => {
    if (r.method) {
      const methods = typeof r.method === 'string' ? [r.method] : r.method
      if (!methods.includes(method)) return false
    }
    return r.path.test(path)
  })

/**
 * The level a route needs. `null` = the route is core (no module gate).
 * GET/HEAD/OPTIONS read; other methods `operate` unless the catalogue says the
 * route only reads (`view`) or configures the module (`manage`).
 */
export function requiredLevel(module: ModuleKey, method: string, url: string): GrantLevel | null {
  const path = url.replace(/^\/api\/v1/, '') || '/'
  if (CORE_PATHS.some((re) => re.test(path))) return null
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'view'
  const def = MODULES[module]
  if (matches(def.view, m, path)) return 'view'
  if (matches(def.manage, m, path)) return 'manage'
  return 'operate'
}

/** For a cross-module read keyed on a token scope (`read:support`): which module answers. */
export function moduleForScope(scope: string): ModuleKey | null {
  const [, domain] = scope.split(':')
  if (!domain) return null
  // `infra` spans five modules; a cross-module reader passing it means the fleet unless it names one
  if (domain === 'infra') return 'fleet'
  for (const def of Object.values(MODULES)) if (def.scopes.includes(domain)) return def.key
  return null
}
