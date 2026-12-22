import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { dashboardGrants } from '../../db/schema/dashboards.js'
import { errors } from '../../lib/errors.js'
import type { Role } from '../../plugins/auth.js'
import type { DashboardRow } from './service.js'

/**
 * PLAN_12 D4 §17 — who may reach one dashboard, and how far.
 *
 * Two rules, and everything else follows from them.
 *
 * **A grant narrows, never widens.** Effective access is the workspace role
 * INTERSECTED with the grant, the same rule the assistant's scoped sessions
 * follow: granting `admin` to a viewer makes them a viewer of that dashboard,
 * not an editor of it. Nothing here can hand out reach that a role does not
 * already carry.
 *
 * **No grants means nothing changed.** Every dashboard that exists today has no
 * rows in `dashboard_grants`, and for those the role alone decides — exactly as
 * it did before D4. A dashboard becomes restricted the moment someone grants it
 * to somebody, which is a deliberate act with visible consequences, rather than
 * a table appearing and quietly hiding everyone's work.
 */

export type DashboardAccess = 'view' | 'edit' | 'admin'

const ACCESS_ORDER: Record<DashboardAccess, number> = { view: 0, edit: 1, admin: 2 }

/** The most a role can ever hold on a dashboard, grant or no grant. */
const ROLE_CEILING: Record<Role, DashboardAccess> = {
  viewer: 'view',
  editor: 'edit',
  admin: 'admin',
  owner: 'admin',
}

const min = (a: DashboardAccess, b: DashboardAccess): DashboardAccess =>
  ACCESS_ORDER[a] <= ACCESS_ORDER[b] ? a : b

export const atLeast = (held: DashboardAccess, needed: DashboardAccess): boolean =>
  ACCESS_ORDER[held] >= ACCESS_ORDER[needed]

export type GrantRow = typeof dashboardGrants.$inferSelect

export function listGrants(workspaceId: string, dashboardId: string): Promise<GrantRow[]> {
  return db
    .select()
    .from(dashboardGrants)
    .where(and(eq(dashboardGrants.workspaceId, workspaceId), eq(dashboardGrants.dashboardId, dashboardId)))
}

export interface AccessSubject {
  userId: string
  role: Role
  workspaceId: string
}

/**
 * Resolve one caller's access, given the grants already loaded. Split from the
 * loader so a list endpoint can fetch every grant in the workspace once and
 * decide for a page of dashboards without a query per row.
 */
export function resolveAccessFrom(
  dashboard: Pick<DashboardRow, 'id' | 'createdBy'>,
  subject: AccessSubject,
  grants: GrantRow[],
): DashboardAccess | null {
  const ceiling = ROLE_CEILING[subject.role]
  const forThis = grants.filter((grant) => grant.dashboardId === dashboard.id)

  // Unrestricted: the shape every dashboard is in until somebody shares one.
  if (forThis.length === 0) return ceiling

  // A workspace admin administers the grants themselves; pretending a grant can
  // shut one out would be a guarantee we cannot keep, so it is not claimed.
  if (subject.role === 'admin' || subject.role === 'owner') return ceiling

  // The author keeps their own dashboard. Sharing it to a colleague and losing
  // it in the process would make sharing something nobody does twice.
  if (dashboard.createdBy && dashboard.createdBy === subject.userId) return ceiling

  const direct = forThis.find((g) => g.subjectType === 'user' && g.subjectId === subject.userId)
  const everyone = forThis.find((g) => g.subjectType === 'workspace' && g.subjectId === subject.workspaceId)
  const grant = direct ?? everyone
  if (!grant) return null

  return min(ceiling, grant.access as DashboardAccess)
}

export async function resolveDashboardAccess(
  dashboard: Pick<DashboardRow, 'id' | 'workspaceId' | 'createdBy'>,
  subject: AccessSubject,
): Promise<DashboardAccess | null> {
  const grants = await listGrants(dashboard.workspaceId, dashboard.id)
  return resolveAccessFrom(dashboard, subject, grants)
}

/**
 * The gate. A caller with no access gets a 404, not a 403: a restricted
 * dashboard should not be enumerable by the error it returns (§22.9), the same
 * reasoning the workspace membership check already uses.
 */
export async function requireDashboardAccess(
  dashboard: Pick<DashboardRow, 'id' | 'workspaceId' | 'createdBy'>,
  subject: AccessSubject,
  needed: DashboardAccess,
): Promise<DashboardAccess> {
  const access = await resolveDashboardAccess(dashboard, subject)
  if (!access) throw errors.notFound('dashboard', dashboard.id)
  if (!atLeast(access, needed)) throw errors.forbidden(`This dashboard is shared with you as ${access}`)
  return access
}
