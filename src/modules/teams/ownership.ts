import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { dashboards } from '../../db/schema/dashboards.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { infraNodes } from '../../db/schema/infra.js'
import { k8sClusters, k8sWorkloadOwners } from '../../db/schema/k8s.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { projects } from '../../db/schema/pipelines.js'
import { resourceOwners, teamMembers, teams } from '../../db/schema/teams.js'
import { workflows } from '../../db/schema/workflows.js'
import type { ModuleKey } from '../../lib/modules.js'

/**
 * docs/TEAMS.md §8 — ownership. One owning team per object, kept in ONE generic
 * table so ownership lands module by module without a column per table. Owning
 * an object hides it from nobody (§3): it drives the "My team" filters, incident
 * assignment through the team's on-call, and cost grouping.
 */

// biome-ignore lint/suspicious/noExplicitAny: each table has `id` + `workspaceId`; that is all this reads
type OwnableTable = any

export const OWNABLE: Record<string, { module: ModuleKey; table: OwnableTable; label: string }> = {
  application: { module: 'apps', table: applications, label: 'application' },
  monitored_service: { module: 'observe', table: monitoredServices, label: 'service' },
  infra_node: { module: 'fleet', table: infraNodes, label: 'node' },
  k8s_cluster: { module: 'kubernetes', table: k8sClusters, label: 'cluster' },
  workflow: { module: 'workflows', table: workflows, label: 'workflow' },
  dashboard: { module: 'dashboards', table: dashboards, label: 'dashboard' },
  cloud_account: { module: 'cloud', table: cloudAccounts, label: 'cloud account' },
  data_source: { module: 'data', table: dataSources, label: 'data source' },
}

export type OwnableType = keyof typeof OWNABLE
export const OWNABLE_TYPES = Object.keys(OWNABLE) as OwnableType[]
export const isOwnableType = (v: string): v is OwnableType => v in OWNABLE

/** The object's name, or null when it is not in this workspace — ownership never names a foreign id. */
export async function ownableName(workspaceId: string, type: OwnableType, id: string): Promise<string | null> {
  const t = OWNABLE[type]!.table
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  const [row] = await db
    .select({ id: t.id, name: t.name })
    .from(t)
    .where(and(eq(t.id, id), eq(t.workspaceId, workspaceId)))
    .limit(1)
  return (row?.name as string | undefined) ?? null
}

export async function ownersFor(
  workspaceId: string,
  type: string,
  ids: string[],
): Promise<Map<string, { teamId: string; slug: string; name: string }>> {
  const out = new Map<string, { teamId: string; slug: string; name: string }>()
  if (ids.length === 0) return out
  const rows = await db
    .select({ resourceId: resourceOwners.resourceId, teamId: teams.id, slug: teams.slug, name: teams.name })
    .from(resourceOwners)
    .innerJoin(teams, eq(teams.id, resourceOwners.teamId))
    .where(
      and(
        eq(resourceOwners.workspaceId, workspaceId),
        eq(resourceOwners.resourceType, type),
        inArray(resourceOwners.resourceId, ids),
      ),
    )
  for (const r of rows) out.set(r.resourceId, { teamId: r.teamId, slug: r.slug, name: r.name })
  return out
}

/**
 * The `?team=` filter every list route shares: `mine` (any team I am in), a team
 * slug, or `unowned`. Returns ids to keep (`include`) or ids to drop (`exclude`);
 * `undefined` = no filter.
 */
export async function ownerFilter(
  workspaceId: string,
  userId: string,
  type: OwnableType,
  filter: string | undefined,
): Promise<{ include?: string[]; exclude?: string[] } | undefined> {
  if (!filter) return undefined
  const owned = db
    .select({ resourceId: resourceOwners.resourceId, teamId: resourceOwners.teamId })
    .from(resourceOwners)
    .innerJoin(teams, eq(teams.id, resourceOwners.teamId))
  if (filter === 'unowned') {
    const rows = await owned.where(and(eq(resourceOwners.workspaceId, workspaceId), eq(resourceOwners.resourceType, type)))
    return { exclude: rows.map((r) => r.resourceId) }
  }
  if (filter === 'mine') {
    const rows = await owned
      .innerJoin(teamMembers, eq(teamMembers.teamId, teams.id))
      .where(
        and(
          eq(resourceOwners.workspaceId, workspaceId),
          eq(resourceOwners.resourceType, type),
          eq(teamMembers.userId, userId),
        ),
      )
    return { include: rows.map((r) => r.resourceId) }
  }
  const rows = await owned.where(
    and(eq(resourceOwners.workspaceId, workspaceId), eq(resourceOwners.resourceType, type), eq(teams.slug, filter)),
  )
  return { include: rows.map((r) => r.resourceId) }
}

/** Applies an `ownerFilter` result to rows already loaded (for routes that filter after a rollup). */
export function applyOwnerFilter<T extends { id: string }>(
  rows: T[],
  f: { include?: string[]; exclude?: string[] } | undefined,
): T[] {
  if (!f) return rows
  if (f.include) {
    const keep = new Set(f.include)
    return rows.filter((r) => keep.has(r.id))
  }
  const drop = new Set(f.exclude ?? [])
  return rows.filter((r) => !drop.has(r.id))
}

/** A module's delete path calls this: the owner row has no FK to the object (§4). */
export async function forgetOwner(workspaceId: string, type: OwnableType, id: string): Promise<void> {
  await db
    .delete(resourceOwners)
    .where(
      and(eq(resourceOwners.workspaceId, workspaceId), eq(resourceOwners.resourceType, type), eq(resourceOwners.resourceId, id)),
    )
}

export const slugify = (name: string): string =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'team'

/**
 * §4 — the free-text `team` columns become teams and owner rows. Idempotent: a
 * team whose slug exists is reused, and an object that already has an owner keeps
 * it. The columns are left alone; they are read-only from here on and retired in
 * a later release.
 */
export async function importLegacyTeams(
  workspaceId: string,
  actorId: string,
): Promise<{ teamsCreated: string[]; ownersSet: number }> {
  const [services, projectTeams, workloadTeams] = await Promise.all([
    db
      .select({ id: monitoredServices.id, team: monitoredServices.team })
      .from(monitoredServices)
      .where(and(eq(monitoredServices.workspaceId, workspaceId), isNotNull(monitoredServices.team), ne(monitoredServices.team, ''))),
    db
      .select({ appId: applications.id, team: projects.team })
      .from(applications)
      .innerJoin(projects, eq(projects.id, applications.projectId))
      .where(and(eq(applications.workspaceId, workspaceId), isNotNull(projects.team), ne(projects.team, ''))),
    db
      .selectDistinct({ team: k8sWorkloadOwners.team })
      .from(k8sWorkloadOwners)
      .where(and(eq(k8sWorkloadOwners.workspaceId, workspaceId), ne(k8sWorkloadOwners.team, ''))),
  ])

  const names = new Set<string>()
  for (const r of services) if (r.team) names.add(r.team.trim())
  for (const r of projectTeams) if (r.team) names.add(r.team.trim())
  for (const r of workloadTeams) if (r.team) names.add(r.team.trim())

  const bySlug = new Map<string, string>()
  const existing = await db.select({ id: teams.id, slug: teams.slug }).from(teams).where(eq(teams.workspaceId, workspaceId))
  for (const t of existing) bySlug.set(t.slug, t.id)

  const teamsCreated: string[] = []
  const idFor = async (name: string): Promise<string> => {
    const slug = slugify(name)
    const known = bySlug.get(slug)
    if (known) return known
    const [row] = await db
      .insert(teams)
      .values({ workspaceId, slug, name, description: 'Imported from an existing team label', createdBy: actorId })
      .onConflictDoNothing()
      .returning({ id: teams.id })
    let id = row?.id
    if (!id) {
      const [raced] = await db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.workspaceId, workspaceId), eq(teams.slug, slug)))
      if (!raced) throw new Error(`team ${slug} vanished during import`)
      id = raced.id
    }
    bySlug.set(slug, id)
    if (row) teamsCreated.push(name)
    return id
  }
  for (const name of names) await idFor(name)

  const ownerRows: Array<typeof resourceOwners.$inferInsert> = []
  for (const s of services) {
    if (!s.team) continue
    ownerRows.push({ workspaceId, resourceType: 'monitored_service', resourceId: s.id, teamId: await idFor(s.team.trim()), createdBy: actorId })
  }
  for (const p of projectTeams) {
    if (!p.team) continue
    ownerRows.push({ workspaceId, resourceType: 'application', resourceId: p.appId, teamId: await idFor(p.team.trim()), createdBy: actorId })
  }
  let ownersSet = 0
  if (ownerRows.length) {
    const inserted = await db.insert(resourceOwners).values(ownerRows).onConflictDoNothing().returning({ id: resourceOwners.resourceId })
    ownersSet = inserted.length
  }
  return { teamsCreated, ownersSet }
}

/** How many objects of each type a team owns — the team page's summary. */
export async function ownedCounts(workspaceId: string, teamId: string): Promise<Record<string, number>> {
  const rows = await db
    .select({ type: resourceOwners.resourceType, n: sql<number>`count(*)::int` })
    .from(resourceOwners)
    .where(and(eq(resourceOwners.workspaceId, workspaceId), eq(resourceOwners.teamId, teamId)))
    .groupBy(resourceOwners.resourceType)
  return Object.fromEntries(rows.map((r) => [r.type, r.n]))
}
