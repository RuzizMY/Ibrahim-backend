/**
 * DELETE dependency registry (§5.2): a data source cannot be deleted while
 * referenced. Later plans append checks (append-only — safe for parallel
 * waves): workflows (06), saved searches (04), datasets/viz (08), alert rules
 * (07), endpoints (11), app installs (14).
 */

export interface DependentRef {
  type: string // 'workflow' | 'saved_search' | 'dataset' | 'alert_rule' | 'endpoint' | 'app_install'
  id: string
  name: string
}

export type DependentCheck = (workspaceId: string, sourceId: string) => Promise<DependentRef[]>

const checks: DependentCheck[] = []

export function registerDependentCheck(check: DependentCheck): void {
  checks.push(check)
}

export async function findDependents(workspaceId: string, sourceId: string): Promise<DependentRef[]> {
  const results = await Promise.all(checks.map((check) => check(workspaceId, sourceId)))
  return results.flat()
}
