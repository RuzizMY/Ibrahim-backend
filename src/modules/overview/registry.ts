/**
 * §19 pluggable providers. Modules from later plans register here (append-only —
 * safe for parallel waves): counts from workflows (06), pipelines (09),
 * deployments (10), observe (15); recent alerts from the alert engine (07).
 * Until a provider registers, its value is 0 / [] — the overview never breaks
 * on a module that has not landed yet.
 */

export type CountKey =
  | 'workflowsActive'
  | 'pipelinesRunning'
  | 'deploymentsToday'
  | 'servicesUnhealthy'
  | 'nodesOffline'

export type OverviewCounts = Record<CountKey, number>

type CountProvider = (workspaceId: string) => Promise<number>

const countProviders = new Map<CountKey, CountProvider>()

export function registerCountProvider(key: CountKey, provider: CountProvider): void {
  countProviders.set(key, provider)
}

export async function collectCounts(workspaceId: string): Promise<OverviewCounts> {
  const counts: OverviewCounts = {
    workflowsActive: 0,
    pipelinesRunning: 0,
    deploymentsToday: 0,
    servicesUnhealthy: 0,
    nodesOffline: 0,
  }
  await Promise.all(
    [...countProviders.entries()].map(async ([key, provider]) => {
      // NFR 7.3: a failing module must not take the overview down with it
      counts[key] = await provider(workspaceId).catch(() => 0)
    }),
  )
  return counts
}

export interface RecentAlert {
  id: string
  name: string
  severity: string
  status: string
  triggeredAt: string
}

type RecentAlertsProvider = (workspaceId: string) => Promise<RecentAlert[]>

let recentAlertsProvider: RecentAlertsProvider | null = null

export function registerRecentAlertsProvider(provider: RecentAlertsProvider): void {
  recentAlertsProvider = provider
}

/** Top 5 active alerts (§19) — empty until plan 07 registers its provider. */
export async function collectRecentAlerts(workspaceId: string): Promise<RecentAlert[]> {
  if (!recentAlertsProvider) return []
  return recentAlertsProvider(workspaceId).catch(() => [])
}
