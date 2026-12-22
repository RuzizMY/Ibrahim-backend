import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import {
  servicePriority,
  sheddingEvents,
  sheddingSettings,
  sheddingState,
} from '../../db/schema/shedding.js'
import { errors } from '../../lib/errors.js'
import type { CommandAction } from '../infra/protocol.js'
import { TIER_RANK, type ServiceKind, type ServiceTier, type ShedEntry } from './schemas.js'

/**
 * PLAN_2 P5 — priority rows, the dependency graph, and the shed/restore plan.
 *
 * Everything here is a pure read plus one decision function (`buildPlan`), so the
 * controller never has to re-derive "what may I stop" and a test can assert the
 * ordering without a queue, an agent, or a metric store.
 */

export type PriorityRow = typeof servicePriority.$inferSelect
export type SettingsRow = typeof sheddingSettings.$inferSelect
export type StateRow = typeof sheddingState.$inferSelect
export type EventRow = typeof sheddingEvents.$inferSelect

// ---- priorities -------------------------------------------------------------------------

export const serializePriority = (row: PriorityRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  nodeId: row.nodeId,
  service: row.service,
  kind: row.kind,
  tier: row.tier,
  dependsOn: row.dependsOn as string[],
  description: row.description,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export async function listPriorities(workspaceId: string, nodeId?: string): Promise<PriorityRow[]> {
  const conds = [eq(servicePriority.workspaceId, workspaceId)]
  if (nodeId) conds.push(eq(servicePriority.nodeId, nodeId))
  return db
    .select()
    .from(servicePriority)
    .where(and(...conds))
    .orderBy(servicePriority.nodeId, servicePriority.service)
}

export async function loadPriority(workspaceId: string, id: string): Promise<PriorityRow> {
  const [row] = await db
    .select()
    .from(servicePriority)
    .where(and(eq(servicePriority.id, id), eq(servicePriority.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('service priority', id)
  return row
}

/**
 * A dependency cycle would make the plan order undefined and, worse, make a
 * restore wait on itself. Rejected at write time rather than defended against on
 * every tick.
 */
export function assertNoCycle(rows: Array<{ service: string; dependsOn: string[] }>): void {
  const edges = new Map(rows.map((r) => [r.service, r.dependsOn]))
  const state = new Map<string, 'visiting' | 'done'>()
  const walk = (service: string, trail: string[]): void => {
    const mark = state.get(service)
    if (mark === 'done') return
    if (mark === 'visiting') {
      throw errors.badRequest('dependency_cycle', `dependency cycle: ${[...trail, service].join(' → ')}`)
    }
    state.set(service, 'visiting')
    for (const next of edges.get(service) ?? []) walk(next, [...trail, service])
    state.set(service, 'done')
  }
  for (const row of rows) walk(row.service, [])
}

/** Same-node dependency targets must exist, or "is anything depending on this" is a lie. */
export function assertDependenciesKnown(rows: Array<{ service: string; dependsOn: string[] }>): void {
  const known = new Set(rows.map((r) => r.service))
  for (const row of rows) {
    for (const dep of row.dependsOn) {
      if (!known.has(dep)) {
        throw errors.badRequest(
          'unknown_dependency',
          `"${row.service}" depends on "${dep}", which has no priority row on this node`,
        )
      }
    }
  }
}

// ---- settings / state --------------------------------------------------------------------

export interface EffectiveSettings {
  /** settings-row id, or null when the node has no row — used as the command actor id */
  id: string | null
  nodeId: string
  enabled: boolean
  dryRun: boolean
  metric: 'cpu' | 'memory' | 'disk'
  shedThreshold: number
  restoreThreshold: number
  sustainSeconds: number
  settleSeconds: number
  minDwellSeconds: number
  /** false when no row exists — the UI shows "shedding is off for this node" */
  explicit: boolean
}

const defaultSettings = (nodeId: string): EffectiveSettings => ({
  id: null,
  nodeId,
  enabled: false,
  dryRun: true,
  metric: 'memory',
  shedThreshold: 85,
  restoreThreshold: 65,
  sustainSeconds: 300,
  settleSeconds: 600,
  minDwellSeconds: 120,
  explicit: false,
})

export const toEffectiveSettings = (row: SettingsRow): EffectiveSettings => ({
  id: row.id,
  nodeId: row.nodeId,
  enabled: row.enabled,
  dryRun: row.dryRun,
  metric: row.metric as EffectiveSettings['metric'],
  shedThreshold: row.shedThreshold,
  restoreThreshold: row.restoreThreshold,
  sustainSeconds: row.sustainSeconds,
  settleSeconds: row.settleSeconds,
  minDwellSeconds: row.minDwellSeconds,
  explicit: true,
})

export async function getSheddingSettings(workspaceId: string, nodeId: string): Promise<EffectiveSettings> {
  const [row] = await db
    .select()
    .from(sheddingSettings)
    .where(and(eq(sheddingSettings.nodeId, nodeId), eq(sheddingSettings.workspaceId, workspaceId)))
    .limit(1)
  return row ? toEffectiveSettings(row) : defaultSettings(nodeId)
}

export async function putSheddingSettings(
  workspaceId: string,
  nodeId: string,
  patch: Partial<Omit<EffectiveSettings, 'nodeId' | 'explicit'>>,
  actorId: string,
): Promise<EffectiveSettings> {
  const current = await getSheddingSettings(workspaceId, nodeId)
  const next = {
    enabled: patch.enabled ?? current.enabled,
    dryRun: patch.dryRun ?? current.dryRun,
    metric: patch.metric ?? current.metric,
    shedThreshold: patch.shedThreshold ?? current.shedThreshold,
    restoreThreshold: patch.restoreThreshold ?? current.restoreThreshold,
    sustainSeconds: patch.sustainSeconds ?? current.sustainSeconds,
    settleSeconds: patch.settleSeconds ?? current.settleSeconds,
    minDwellSeconds: patch.minDwellSeconds ?? current.minDwellSeconds,
  }
  if (next.shedThreshold <= next.restoreThreshold) {
    throw errors.badRequest(
      'threshold_overlap',
      'shedThreshold must be above restoreThreshold — equal thresholds oscillate',
    )
  }
  const [row] = await db
    .insert(sheddingSettings)
    .values({ workspaceId, nodeId, createdBy: actorId, ...next })
    .onConflictDoUpdate({ target: sheddingSettings.nodeId, set: { ...next, updatedAt: new Date().toISOString() } })
    .returning()
  if (!row) throw errors.internal('shedding settings upsert failed')
  return toEffectiveSettings(row)
}

export async function getSheddingState(workspaceId: string, nodeId: string): Promise<StateRow> {
  const [row] = await db.select().from(sheddingState).where(eq(sheddingState.nodeId, nodeId)).limit(1)
  if (row) return row
  const [created] = await db
    .insert(sheddingState)
    .values({ nodeId, workspaceId })
    .onConflictDoNothing({ target: sheddingState.nodeId })
    .returning()
  if (created) return created
  const [existing] = await db.select().from(sheddingState).where(eq(sheddingState.nodeId, nodeId)).limit(1)
  if (!existing) throw errors.internal('shedding state insert failed')
  return existing
}

export async function patchSheddingState(
  nodeId: string,
  patch: Partial<Omit<StateRow, 'nodeId' | 'workspaceId' | 'updatedAt'>>,
): Promise<StateRow | null> {
  const [row] = await db.update(sheddingState).set(patch).where(eq(sheddingState.nodeId, nodeId)).returning()
  return row ?? null
}

export const serializeState = (row: StateRow) => ({
  nodeId: row.nodeId,
  workspaceId: row.workspaceId,
  shed: row.shed as ShedEntry[],
  pressureSince: row.pressureSince,
  recoveredSince: row.recoveredSince,
  lastActionAt: row.lastActionAt,
  lastValue: row.lastValue,
  lastEvaluatedAt: row.lastEvaluatedAt,
  updatedAt: row.updatedAt,
})

// ---- events ------------------------------------------------------------------------------

export interface RecordEventArgs {
  workspaceId: string
  nodeId: string
  action: 'shed' | 'restore' | 'skipped'
  service?: string | null
  tier?: ServiceTier | null
  value?: number | null
  reason: string
  commandId?: string | null
  dryRun?: boolean
}

export async function recordSheddingEvent(args: RecordEventArgs): Promise<EventRow> {
  const [row] = await db
    .insert(sheddingEvents)
    .values({
      workspaceId: args.workspaceId,
      nodeId: args.nodeId,
      action: args.action,
      service: args.service ?? null,
      tier: args.tier ?? null,
      value: args.value ?? null,
      reason: args.reason,
      commandId: args.commandId ?? null,
      dryRun: args.dryRun ?? false,
    })
    .returning()
  if (!row) throw errors.internal('shedding event insert failed')
  return row
}

export const serializeEvent = (row: EventRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  nodeId: row.nodeId,
  action: row.action,
  service: row.service,
  tier: row.tier,
  value: row.value,
  reason: row.reason,
  commandId: row.commandId,
  dryRun: row.dryRun,
  createdAt: row.createdAt,
})

export async function listSheddingEvents(workspaceId: string, nodeId: string | undefined, limit: number): Promise<EventRow[]> {
  const conds = [eq(sheddingEvents.workspaceId, workspaceId)]
  if (nodeId) conds.push(eq(sheddingEvents.nodeId, nodeId))
  return db
    .select()
    .from(sheddingEvents)
    .where(and(...conds))
    .orderBy(desc(sheddingEvents.createdAt), desc(sheddingEvents.id))
    .limit(limit)
}

// ---- the plan ----------------------------------------------------------------------------

export interface PlanEntry {
  service: string
  kind: ServiceKind
  tier: ServiceTier
  dependsOn: string[]
  /** true while this service is on the shed stack */
  shed: boolean
  /** null when it may be shed now; otherwise why not */
  blockedReason: string | null
}

export interface SheddingPlan {
  nodeId: string
  /** shed order: lowest tier first, then by name. Already-shed and blocked entries stay visible. */
  order: PlanEntry[]
  /** the next service the controller would stop, or null when nothing is sheddable */
  nextShed: PlanEntry | null
  /** the next service it would start, popped from the stack — reverse of shed order */
  nextRestore: ShedEntry | null
}

/**
 * The whole shedding decision, minus the timing.
 *
 * Sheddability rule (§P5, non-negotiable): a service is blocked while a service
 * of a **strictly higher tier** that depends on it is still running. Stopping a
 * "low" cache that a "critical" API reads from is not load shedding, it is an
 * outage with extra steps — so the dependency graph, not the tier, has the last word.
 */
export function buildPlan(nodeId: string, rows: PriorityRow[], shedStack: ShedEntry[]): SheddingPlan {
  const shedNames = new Set(shedStack.map((e) => e.service))
  const byName = new Map(rows.map((r) => [r.service, r]))

  /** service → services that depend on it */
  const dependants = new Map<string, string[]>()
  for (const row of rows) {
    for (const dep of row.dependsOn as string[]) {
      dependants.set(dep, [...(dependants.get(dep) ?? []), row.service])
    }
  }

  const order = [...rows]
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || (a.service < b.service ? -1 : 1))
    .map((row): PlanEntry => {
      const shed = shedNames.has(row.service)
      let blockedReason: string | null = null
      if (row.tier === 'critical') {
        blockedReason = 'critical tier is never shed'
      } else {
        const blocker = (dependants.get(row.service) ?? [])
          .filter((name) => !shedNames.has(name))
          .find((name) => {
            const dep = byName.get(name)
            return dep ? TIER_RANK[dep.tier] > TIER_RANK[row.tier] : false
          })
        if (blocker) {
          blockedReason = `"${blocker}" (${byName.get(blocker)?.tier}) depends on it and is still running`
        }
      }
      return {
        service: row.service,
        kind: row.kind,
        tier: row.tier,
        dependsOn: row.dependsOn as string[],
        shed,
        blockedReason,
      }
    })

  return {
    nodeId,
    order,
    nextShed: order.find((e) => !e.shed && !e.blockedReason) ?? null,
    nextRestore: shedStack.length > 0 ? shedStack[shedStack.length - 1]! : null,
  }
}

/** Command action for a shed / restore on this kind of service. pm2 has no `start`, only `restart`. */
export function actionFor(kind: ServiceKind, direction: 'shed' | 'restore'): { action: CommandAction; key: string } {
  switch (kind) {
    case 'docker':
      return { action: direction === 'shed' ? 'docker-stop' : 'docker-start', key: 'container' }
    case 'pm2':
      return { action: direction === 'shed' ? 'pm2-stop' : 'pm2-restart', key: 'process' }
    case 'systemd':
      return { action: direction === 'shed' ? 'stop-service' : 'start-service', key: 'service' }
  }
}
