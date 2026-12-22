import type { Redis } from 'ioredis'
import { and, eq, gt, inArray, isNull, or } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { moduleGrants, moduleSettings, resourceGrants, teamMembers, teams } from '../../db/schema/teams.js'
import { createRedis } from '../../redis.js'
import {
  LEVEL_ORDER,
  MODULE_KEYS,
  ROLE_CEILING,
  atLeast,
  isModuleKey,
  maxLevel,
  minLevel,
  type GrantLevel,
  type Level,
  type ModuleKey,
} from '../../lib/modules.js'
import { getMemberRole, type Role } from '../../plugins/auth.js'
import { isModuleEnabled } from '../../lib/enabled-modules.js'

/**
 * docs/TEAMS.md §6.1 — effective access, resolved once per (workspace, user).
 *
 *   admin / owner           → manage everywhere (they administer the grants)
 *   module not restricted   → the role's ceiling, exactly as before teams existed (D2)
 *   module restricted       → the best of the user's own grant and every team's grant,
 *                             capped by the role's ceiling (D1); nothing granted → none
 *
 * Grants only ever WIDEN within the ceiling — the only narrowing control is the
 * `restricted` flag — so adding a grant is never something to be afraid of.
 *
 * The answer is cached in one Redis hash per workspace (`access:<ws>`, field =
 * user id), and ANY write to teams, members, settings or grants deletes the whole
 * hash: one HGET on the hot path, and no key scan to invalidate. An expiring
 * grant bounds the cached entry's lifetime through `validUntil`.
 */

/** Per-object restriction (TM3). Types and the module each one lives in. */
export const RESOURCE_TYPES = {
  application: 'apps',
  environment: 'apps',
  k8s_cluster: 'kubernetes',
  infra_node: 'fleet',
} as const satisfies Record<string, ModuleKey>

export type ResourceType = keyof typeof RESOURCE_TYPES
export const isResourceType = (v: string): v is ResourceType => v in RESOURCE_TYPES

export interface AccessGrantSource {
  kind: 'role' | 'user' | 'team'
  id: string | null
  name: string | null
  level: GrantLevel
}

export interface EffectiveAccess {
  role: Role
  /** admin / owner — never fenced by grants */
  privileged: boolean
  modules: Record<ModuleKey, Level>
  restricted: ModuleKey[]
  teams: Array<{ id: string; slug: string; name: string; teamRole: string }>
  /** TM3: objects with grants, by type — `hidden` are the ones THIS user holds no grant on */
  objects: {
    restricted: Partial<Record<ResourceType, string[]>>
    granted: Record<string, GrantLevel>
  }
  /** epoch ms after which a grant behind this answer has expired */
  validUntil: number | null
}

const CACHE_TTL_SECONDS = 300
let shared: Redis | null = null
const redis = (): Redis => (shared ??= createRedis('access'))
const cacheKey = (workspaceId: string) => `access:${workspaceId}`

const notExpired = (col: typeof moduleGrants.expiresAt | typeof resourceGrants.expiresAt) =>
  or(isNull(col), gt(col, new Date().toISOString()))

export async function teamsOfUser(
  workspaceId: string,
  userId: string,
): Promise<Array<{ id: string; slug: string; name: string; teamRole: string }>> {
  return db
    .select({ id: teams.id, slug: teams.slug, name: teams.name, teamRole: teamMembers.teamRole })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(and(eq(teams.workspaceId, workspaceId), eq(teamMembers.userId, userId)))
}

/**
 * The uncached resolution. `explain` also returns, per module, every grant that
 * contributed — what "Check access as…" shows (§10 TM2).
 */
export async function computeAccess(
  workspaceId: string,
  userId: string,
  opts: { explain?: boolean } = {},
): Promise<(EffectiveAccess & { sources?: Partial<Record<ModuleKey, AccessGrantSource[]>> }) | null> {
  const role = await getMemberRole(workspaceId, userId)
  if (!role) return null
  const privileged = role === 'owner' || role === 'admin'
  const ceiling: Level = privileged ? 'manage' : ROLE_CEILING[role as 'viewer' | 'editor']

  const [settings, myTeams] = await Promise.all([
    db
      .select({ module: moduleSettings.module })
      .from(moduleSettings)
      .where(and(eq(moduleSettings.workspaceId, workspaceId), eq(moduleSettings.restricted, true))),
    teamsOfUser(workspaceId, userId),
  ])
  const restricted = settings.map((s) => s.module).filter(isModuleKey)
  const teamIds = myTeams.map((t) => t.id)
  const teamName = new Map(myTeams.map((t) => [t.id, t.name]))

  const subjectFilter = (
    kindCol: typeof moduleGrants.subjectKind | typeof resourceGrants.subjectKind,
    idCol: typeof moduleGrants.subjectId | typeof resourceGrants.subjectId,
  ) =>
    or(
      and(eq(kindCol, 'user'), eq(idCol, userId)),
      teamIds.length ? and(eq(kindCol, 'team'), inArray(idCol, teamIds)) : undefined,
    )

  const [grants, objectRows, myObjectGrants] = await Promise.all([
    restricted.length && !privileged
      ? db
          .select()
          .from(moduleGrants)
          .where(
            and(
              eq(moduleGrants.workspaceId, workspaceId),
              inArray(moduleGrants.module, restricted),
              subjectFilter(moduleGrants.subjectKind, moduleGrants.subjectId),
              notExpired(moduleGrants.expiresAt),
            ),
          )
      : Promise.resolve([]),
    privileged
      ? Promise.resolve([])
      : db
          // every row restricts, expired or not: a grant running out must never REOPEN an object
          .selectDistinct({ resourceType: resourceGrants.resourceType, resourceId: resourceGrants.resourceId })
          .from(resourceGrants)
          .where(eq(resourceGrants.workspaceId, workspaceId)),
    privileged
      ? Promise.resolve([])
      : db
          .select()
          .from(resourceGrants)
          .where(
            and(
              eq(resourceGrants.workspaceId, workspaceId),
              subjectFilter(resourceGrants.subjectKind, resourceGrants.subjectId),
              notExpired(resourceGrants.expiresAt),
            ),
          ),
  ])

  let validUntil: number | null = null
  const noteExpiry = (at: string | null) => {
    if (!at) return
    const t = Date.parse(at)
    if (validUntil === null || t < validUntil) validUntil = t
  }

  const modules = {} as Record<ModuleKey, Level>
  const sources: Partial<Record<ModuleKey, AccessGrantSource[]>> = {}
  for (const key of MODULE_KEYS) {
    // ENABLED_MODULES: a module this deployment does not run is `none` for everyone,
    // admins included — there is nothing there to reach
    if (!isModuleEnabled(key)) {
      modules[key] = 'none'
      continue
    }
    if (privileged || !restricted.includes(key)) {
      modules[key] = ceiling
      if (opts.explain) sources[key] = [{ kind: 'role', id: null, name: role, level: ceiling as GrantLevel }]
      continue
    }
    let best: Level = 'none'
    for (const g of grants) {
      if (g.module !== key) continue
      best = maxLevel(best, g.level as Level)
      noteExpiry(g.expiresAt)
      if (opts.explain) {
        ;(sources[key] ??= []).push({
          kind: g.subjectKind as 'user' | 'team',
          id: g.subjectId,
          name: g.subjectKind === 'team' ? (teamName.get(g.subjectId) ?? null) : null,
          level: g.level as GrantLevel,
        })
      }
    }
    modules[key] = minLevel(best, ceiling)
  }

  const objects: EffectiveAccess['objects'] = { restricted: {}, granted: {} }
  for (const row of objectRows) {
    if (!isResourceType(row.resourceType)) continue
    ;(objects.restricted[row.resourceType] ??= []).push(row.resourceId)
  }
  for (const g of myObjectGrants) {
    const k = `${g.resourceType}:${g.resourceId}`
    const capped = minLevel(g.level as Level, ceiling)
    if (capped === 'none') continue
    objects.granted[k] = maxLevel(objects.granted[k] ?? 'none', capped) as GrantLevel
    noteExpiry(g.expiresAt)
  }

  return {
    role,
    privileged,
    modules,
    restricted,
    teams: myTeams,
    objects,
    validUntil,
    ...(opts.explain ? { sources } : {}),
  }
}

/**
 * The cache is shared through Redis, and two processes may run different
 * ENABLED_MODULES during a rollout — so the deployment switch is re-applied on read
 * rather than trusted from whichever process wrote the entry.
 */
function withDeploymentModules(access: EffectiveAccess): EffectiveAccess {
  for (const key of MODULE_KEYS) if (!isModuleEnabled(key)) access.modules[key] = 'none'
  return access
}

/** Cached effective access; null = not a member of the workspace. */
export async function getAccess(workspaceId: string, userId: string): Promise<EffectiveAccess | null> {
  try {
    const raw = await redis().hget(cacheKey(workspaceId), userId)
    if (raw) {
      const parsed = JSON.parse(raw) as EffectiveAccess
      if (parsed.validUntil === null || parsed.validUntil > Date.now()) return withDeploymentModules(parsed)
    }
  } catch {
    // a cache outage costs a query, never an answer
  }
  const access = await computeAccess(workspaceId, userId)
  if (!access) return null
  try {
    const key = cacheKey(workspaceId)
    await redis().multi().hset(key, userId, JSON.stringify(access)).expire(key, CACHE_TTL_SECONDS).exec()
  } catch {
    // best-effort
  }
  return access
}

/** Every write to teams / members / settings / grants / roles calls this. */
export async function invalidateAccess(workspaceId: string): Promise<void> {
  try {
    await redis().del(cacheKey(workspaceId))
  } catch {
    // a stale entry lives at most CACHE_TTL_SECONDS
  }
}

export const moduleLevelOf = (access: EffectiveAccess | null, module: ModuleKey): Level =>
  access ? access.modules[module] : 'none'

/**
 * TM3 — the level the user holds on one object. `open` when nobody restricted it:
 * the module's level decides then. A restricted object without a grant is `none`.
 */
export function objectLevelOf(
  access: EffectiveAccess | null,
  type: ResourceType,
  id: string,
): Level | 'open' {
  if (!access) return 'none'
  if (access.privileged) return 'manage'
  if (!access.objects.restricted[type]?.includes(id)) return 'open'
  return access.objects.granted[`${type}:${id}`] ?? 'none'
}

/** Ids of `type` this user may not see — the list routes exclude them in SQL. */
export function hiddenObjectIds(access: EffectiveAccess | null, type: ResourceType): string[] {
  if (!access || access.privileged) return []
  return (access.objects.restricted[type] ?? []).filter((id) => !access.objects.granted[`${type}:${id}`])
}

export const canUse = (access: EffectiveAccess | null, module: ModuleKey, need: Level): boolean =>
  atLeast(moduleLevelOf(access, module), need)

export const levelRank = (l: Level): number => LEVEL_ORDER[l]
