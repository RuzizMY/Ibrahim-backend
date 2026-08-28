import { CronExpressionParser } from 'cron-parser'
import { and, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { infraNodes } from '../../db/schema/infra.js'
import {
  maintenanceWindows,
  remediationExecutions,
  remediationPolicies,
  remediationSettings,
} from '../../db/schema/remediation.js'
import { errors } from '../../lib/errors.js'
import { effectiveStatus } from '../infra/service.js'
import type { MaintenanceScope, RemediationStep, RemediationTarget, StepRecord } from './schemas.js'

/**
 * PLAN_2 P4 — reads, guard predicates, and node selection. Everything here is
 * pure enough to unit-test without a queue: the engine calls `evaluateGuards()`
 * and does what it says, so a guard can never be "forgotten" on one code path.
 */

export type PolicyRow = typeof remediationPolicies.$inferSelect
export type ExecutionRow = typeof remediationExecutions.$inferSelect
export type WindowRow = typeof maintenanceWindows.$inferSelect

// ---- settings / kill-switch (§2.6) -----------------------------------------------------

export interface RemediationSettings {
  workspaceId: string
  killSwitch: boolean
  killSwitchBy: string | null
  killSwitchAt: string | null
  killSwitchReason: string | null
  updatedAt: string | null
}

const defaultSettings = (workspaceId: string): RemediationSettings => ({
  workspaceId,
  killSwitch: false,
  killSwitchBy: null,
  killSwitchAt: null,
  killSwitchReason: null,
  updatedAt: null,
})

export async function getSettings(workspaceId: string): Promise<RemediationSettings> {
  const [row] = await db
    .select()
    .from(remediationSettings)
    .where(eq(remediationSettings.workspaceId, workspaceId))
    .limit(1)
  return row ? { ...row } : defaultSettings(workspaceId)
}

export async function setKillSwitch(
  workspaceId: string,
  killSwitch: boolean,
  actorId: string,
  reason?: string,
): Promise<RemediationSettings> {
  const values = {
    workspaceId,
    killSwitch,
    killSwitchBy: killSwitch ? actorId : null,
    killSwitchAt: killSwitch ? new Date().toISOString() : null,
    killSwitchReason: killSwitch ? (reason ?? null) : null,
  }
  const [row] = await db
    .insert(remediationSettings)
    .values(values)
    .onConflictDoUpdate({
      target: remediationSettings.workspaceId,
      set: { ...values, updatedAt: new Date().toISOString() },
    })
    .returning()
  return row ? { ...row } : { ...defaultSettings(workspaceId), killSwitch }
}

/**
 * The single question every automated actuation path asks. Kept here rather than
 * inlined so `issueCommand` (workflow actions, scheduled commands) and the policy
 * engine cannot drift on what "halted" means.
 */
export async function isActuationHalted(workspaceId: string): Promise<boolean> {
  const [row] = await db
    .select({ killSwitch: remediationSettings.killSwitch })
    .from(remediationSettings)
    .where(eq(remediationSettings.workspaceId, workspaceId))
    .limit(1)
  return row?.killSwitch === true
}

// ---- policies ---------------------------------------------------------------------------

export async function loadPolicy(workspaceId: string, id: string): Promise<PolicyRow> {
  const [row] = await db
    .select()
    .from(remediationPolicies)
    .where(and(eq(remediationPolicies.id, id), eq(remediationPolicies.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('remediation policy', id)
  return row
}

export const serializePolicy = (row: PolicyRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  description: row.description,
  enabled: row.enabled,
  dryRun: row.dryRun,
  trigger: row.trigger,
  target: row.target,
  steps: row.steps,
  escalation: row.escalation,
  cooldownSeconds: row.cooldownSeconds,
  maxPerWindow: row.maxPerWindow,
  windowSeconds: row.windowSeconds,
  maxNodes: row.maxNodes,
  lastTriggeredAt: row.lastTriggeredAt,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export const serializeExecution = (row: ExecutionRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  policyId: row.policyId,
  nodeId: row.nodeId,
  status: row.status,
  dryRun: row.dryRun,
  trigger: row.trigger,
  steps: row.steps as StepRecord[],
  commandIds: row.commandIds,
  skipReason: row.skipReason,
  error: row.error,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
})

export const serializeWindow = (row: WindowRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  enabled: row.enabled,
  scope: row.scope,
  cron: row.cron,
  timezone: row.timezone,
  durationSeconds: row.durationSeconds,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Policies subscribed to an alert rule's transition — the evaluator's fan-out list. */
export async function policiesForAlertRule(
  workspaceId: string,
  alertRuleId: string,
  on: 'fired' | 'resolved',
): Promise<PolicyRow[]> {
  const rows = await db
    .select()
    .from(remediationPolicies)
    .where(and(eq(remediationPolicies.workspaceId, workspaceId), eq(remediationPolicies.enabled, true)))
  return rows.filter((row) => {
    const trigger = row.trigger as { kind?: string; alertRuleId?: string; on?: string }
    return trigger.kind === 'alert' && trigger.alertRuleId === alertRuleId && (trigger.on ?? 'fired') === on
  })
}

// ---- node selection ----------------------------------------------------------------------

export type NodeRow = typeof infraNodes.$inferSelect

const matchesScope = (scope: MaintenanceScope | RemediationTarget, node: NodeRow): boolean => {
  switch (scope.kind) {
    case 'all':
      return true
    case 'node':
      return scope.nodeIds.includes(node.id)
    case 'roleTag': {
      const tags = Array.isArray(node.roleTags) ? (node.roleTags as string[]) : []
      return scope.tags.some((t) => tags.includes(t))
    }
  }
}

/**
 * Resolve a target to the nodes a policy may actually touch. Offline and
 * unenrolled hosts are dropped here rather than at issue time: a command to a
 * dead node would only age into `timeout` and burn the rate window.
 *
 * The `maxNodes` cap is applied by the caller so it can log what it dropped —
 * silent truncation would read as "the policy covered the fleet" when it did not.
 */
export async function resolveTargetNodes(workspaceId: string, target: RemediationTarget): Promise<NodeRow[]> {
  const conds = [eq(infraNodes.workspaceId, workspaceId)]
  if (target.kind === 'node') conds.push(inArray(infraNodes.id, target.nodeIds))
  const rows = await db
    .select()
    .from(infraNodes)
    .where(and(...conds))
    .orderBy(desc(infraNodes.createdAt))
  return rows.filter(
    (row) => matchesScope(target, row) && Boolean(row.agentTokenHash) && effectiveStatus(row) !== 'offline',
  )
}

// ---- maintenance windows (§2.7) ----------------------------------------------------------

/**
 * Open now? A window is `[fire, fire + duration)` around the most recent cron
 * occurrence. An unparseable cron is treated as CLOSED, not open: a broken
 * expression must not become an accidental fleet-wide freeze.
 */
export function windowOpenAt(window: Pick<WindowRow, 'cron' | 'timezone' | 'durationSeconds'>, now: Date): boolean {
  try {
    const prev = CronExpressionParser.parse(window.cron, { currentDate: now, tz: window.timezone }).prev().toDate()
    return now.getTime() - prev.getTime() < window.durationSeconds * 1000
  } catch {
    return false
  }
}

/** The open window covering this node, if any — its name goes in the skip reason. */
export async function activeMaintenanceWindow(
  workspaceId: string,
  node: NodeRow,
  now = new Date(),
): Promise<WindowRow | null> {
  const rows = await db
    .select()
    .from(maintenanceWindows)
    .where(and(eq(maintenanceWindows.workspaceId, workspaceId), eq(maintenanceWindows.enabled, true)))
  for (const row of rows) {
    if (!matchesScope(row.scope as MaintenanceScope, node)) continue
    if (windowOpenAt(row, now)) return row
  }
  return null
}

// ---- guards (§2.7) -------------------------------------------------------------------------

export type GuardVerdict = { allowed: true } | { allowed: false; reason: string }

/**
 * Guard chain, in the order a reviewer would want to read it. Cheapest and most
 * absolute first (kill-switch), most specific last (per-node rate window). The
 * per-node concurrency lock is NOT here — it is a Redis lock the engine takes,
 * because a DB predicate cannot make "check then run" atomic.
 */
export async function evaluateGuards(policy: PolicyRow, node: NodeRow, now = new Date()): Promise<GuardVerdict> {
  if (await isActuationHalted(policy.workspaceId)) {
    return { allowed: false, reason: 'kill_switch: automated actuation is halted for this workspace' }
  }
  if (!policy.enabled) return { allowed: false, reason: 'policy_disabled' }

  const window = await activeMaintenanceWindow(policy.workspaceId, node, now)
  if (window) return { allowed: false, reason: `maintenance_window: "${window.name}" is open` }

  if (policy.cooldownSeconds > 0) {
    const since = new Date(now.getTime() - policy.cooldownSeconds * 1000).toISOString()
    const [recent] = await db
      .select({ startedAt: remediationExecutions.startedAt })
      .from(remediationExecutions)
      .where(
        and(
          eq(remediationExecutions.policyId, policy.id),
          eq(remediationExecutions.nodeId, node.id),
          eq(remediationExecutions.dryRun, false),
          gte(remediationExecutions.startedAt, since),
          // a run the guards refused never actuated, so it must not start a cooldown
          sql`${remediationExecutions.status} <> 'skipped'`,
        ),
      )
      .orderBy(desc(remediationExecutions.startedAt))
      .limit(1)
    if (recent) return { allowed: false, reason: `cooldown: last run at ${recent.startedAt}` }
  }

  const windowStart = new Date(now.getTime() - policy.windowSeconds * 1000).toISOString()
  const [counted] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(remediationExecutions)
    .where(
      and(
        eq(remediationExecutions.policyId, policy.id),
        eq(remediationExecutions.nodeId, node.id),
        eq(remediationExecutions.dryRun, false),
        gte(remediationExecutions.startedAt, windowStart),
        sql`${remediationExecutions.status} <> 'skipped'`,
      ),
    )
  if ((counted?.count ?? 0) >= policy.maxPerWindow) {
    return {
      allowed: false,
      reason: `rate_limit: ${counted?.count ?? 0} runs in the last ${policy.windowSeconds}s (max ${policy.maxPerWindow})`,
    }
  }
  return { allowed: true }
}

// ---- execution rows -------------------------------------------------------------------------

export interface StartExecutionArgs {
  workspaceId: string
  policyId: string
  nodeId: string
  dryRun: boolean
  trigger: Record<string, unknown>
}

export async function startExecution(args: StartExecutionArgs): Promise<ExecutionRow> {
  const [row] = await db
    .insert(remediationExecutions)
    .values({
      workspaceId: args.workspaceId,
      policyId: args.policyId,
      nodeId: args.nodeId,
      status: 'running',
      dryRun: args.dryRun,
      trigger: args.trigger,
    })
    .returning()
  if (!row) throw errors.internal('remediation execution insert failed')
  return row
}

export async function finishExecution(
  id: string,
  patch: {
    status: ExecutionRow['status']
    steps: StepRecord[]
    commandIds: string[]
    skipReason?: string | null
    error?: string | null
  },
): Promise<ExecutionRow | null> {
  const [row] = await db
    .update(remediationExecutions)
    .set({
      status: patch.status,
      steps: patch.steps,
      commandIds: patch.commandIds,
      skipReason: patch.skipReason ?? null,
      error: patch.error ?? null,
      finishedAt: new Date().toISOString(),
    })
    .where(eq(remediationExecutions.id, id))
    .returning()
  return row ?? null
}

/**
 * Record a run the guards refused. It is a persisted row, never a dropped event:
 * "the policy did nothing because the kill-switch was on" is exactly the thing an
 * operator needs to see at 3am.
 */
export async function recordSkip(
  args: StartExecutionArgs & { reason: string; steps?: RemediationStep[] },
): Promise<ExecutionRow> {
  const [row] = await db
    .insert(remediationExecutions)
    .values({
      workspaceId: args.workspaceId,
      policyId: args.policyId,
      nodeId: args.nodeId,
      status: 'skipped',
      dryRun: args.dryRun,
      trigger: args.trigger,
      skipReason: args.reason,
      finishedAt: new Date().toISOString(),
    })
    .returning()
  if (!row) throw errors.internal('remediation execution insert failed')
  return row
}

export async function listExecutions(
  workspaceId: string,
  filters: { policyId?: string; nodeId?: string; status?: ExecutionRow['status']; limit: number; cursor?: { startedAt: string; id: string } },
): Promise<ExecutionRow[]> {
  const conds = [eq(remediationExecutions.workspaceId, workspaceId)]
  if (filters.policyId) conds.push(eq(remediationExecutions.policyId, filters.policyId))
  if (filters.nodeId) conds.push(eq(remediationExecutions.nodeId, filters.nodeId))
  if (filters.status) conds.push(eq(remediationExecutions.status, filters.status))
  if (filters.cursor) {
    conds.push(
      or(
        lt(remediationExecutions.startedAt, filters.cursor.startedAt),
        and(eq(remediationExecutions.startedAt, filters.cursor.startedAt), lt(remediationExecutions.id, filters.cursor.id)),
      )!,
    )
  }
  return db
    .select()
    .from(remediationExecutions)
    .where(and(...conds))
    .orderBy(desc(remediationExecutions.startedAt), desc(remediationExecutions.id))
    .limit(filters.limit)
}
