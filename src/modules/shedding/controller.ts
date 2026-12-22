import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraNodes } from '../../db/schema/infra.js'
import { sheddingEvents, sheddingSettings } from '../../db/schema/shedding.js'
import { writeAudit } from '../../lib/audit.js'
import { createRedis } from '../../redis.js'
import { awaitCommandResult, issueCommand } from '../infra/command-service.js'
import { effectiveStatus, latestNodeMetric, type InfraNodeRow } from '../infra/service.js'
import { activeMaintenanceWindow, isActuationHalted } from '../remediation/service.js'
import type { ShedEntry } from './schemas.js'
import {
  actionFor,
  buildPlan,
  getSheddingSettings,
  getSheddingState,
  listPriorities,
  patchSheddingState,
  recordSheddingEvent,
  toEffectiveSettings,
  type EffectiveSettings,
} from './service.js'

/**
 * PLAN_2 P5 — the shedding controller.
 *
 * One tick per node answers: is this host under sustained pressure, has it been
 * long enough since the last move, and what is the least important thing I may
 * stop? The properties this file exists to hold:
 *
 * 1. **Two thresholds, never one.** Shed at `shedThreshold`, restore at the lower
 *    `restoreThreshold`, each with its own sustain timer, plus a dwell floor
 *    between any two actions. A single threshold flaps a service every tick.
 * 2. **The stack, not the tier, decides restore order.** Services come back in
 *    the exact reverse of the order they went down, so a dependency is never
 *    restored after its dependant.
 * 3. **"I cannot read the metric" means do nothing.** A missing metric is not a
 *    zero and not a breach — the controller idles rather than actuating blind.
 * 4. **Shadow mode advances the stack but issues nothing**, so an operator can
 *    read a whole shed/restore sequence out of the event log before enabling it.
 */

const log = pino({ name: 'shedding-controller', level: config.LOG_LEVEL })

// worker-side singleton — the worker process has no Fastify redis decoration
let controllerRedis: Redis | null = null
function redis(): Redis {
  if (!controllerRedis) controllerRedis = createRedis('shedding-controller')
  return controllerRedis
}

export function closeSheddingController(): void {
  controllerRedis?.disconnect()
  controllerRedis = null
}

const nowIso = (d: Date) => d.toISOString()
const secondsSince = (iso: string | null, now: Date): number =>
  iso === null ? Number.POSITIVE_INFINITY : (now.getTime() - Date.parse(iso)) / 1000

// ---- per-node tick lock ------------------------------------------------------------------

/**
 * A scheduled tick and an operator's manual evaluate must not both act on the
 * same host. Redis SET NX with a TTL rather than a DB predicate: a crashed
 * process releases the node when the TTL lapses instead of wedging it.
 */
const lockKey = (nodeId: string) => `shedding:lock:${nodeId}`

async function withNodeLock<T>(r: Redis, nodeId: string, fn: () => Promise<T>): Promise<T | null> {
  const holder = `${process.pid}:${Date.now()}`
  const ttl = Math.max(30, config.SHEDDING_COMMAND_WAIT_SECONDS * 2)
  if ((await r.set(lockKey(nodeId), holder, 'EX', ttl, 'NX')) !== 'OK') return null
  try {
    return await fn()
  } finally {
    const current = await r.get(lockKey(nodeId)).catch(() => null)
    if (current === holder) await r.del(lockKey(nodeId)).catch(() => {})
  }
}

// ---- decision ----------------------------------------------------------------------------

export type SheddingOutcome =
  | { action: 'none'; reason: string; value: number | null }
  | { action: 'shed' | 'restore'; service: string; reason: string; commandId: string | null; dryRun: boolean; value: number }
  | { action: 'skipped'; service: string | null; reason: string; value: number | null }

/**
 * Skip rows are deduped against the last event for the node. Without it a host
 * that has shed everything it may shed would write "no candidate" every 30
 * seconds forever, and the log an operator opens at 3am would be pure noise.
 */
async function recordSkipOnce(
  workspaceId: string,
  nodeId: string,
  reason: string,
  value: number | null,
  service: string | null,
): Promise<void> {
  const [last] = await db
    .select({ action: sheddingEvents.action, reason: sheddingEvents.reason })
    .from(sheddingEvents)
    .where(eq(sheddingEvents.nodeId, nodeId))
    .orderBy(desc(sheddingEvents.createdAt), desc(sheddingEvents.id))
    .limit(1)
  const code = (r: string) => r.split(':')[0]
  if (last && last.action === 'skipped' && code(last.reason) === code(reason)) return
  await recordSheddingEvent({ workspaceId, nodeId, action: 'skipped', reason, value, service })
}

export interface EvaluateOptions {
  /** treat this instant as "now" — the tick passes its own clock so a batch is consistent */
  now?: Date
  /** run even when the node's settings say disabled (the manual evaluate route) */
  force?: boolean
}

/**
 * One controller tick for one node. Never throws: a failure is logged and the
 * node is left in its current state, because a retry of an *actuation* is
 * exactly what the dwell timer exists to prevent.
 */
export async function evaluateNode(
  node: InfraNodeRow,
  settings: EffectiveSettings,
  opts: EvaluateOptions = {},
): Promise<SheddingOutcome> {
  const now = opts.now ?? new Date()
  const workspaceId = node.workspaceId

  if (!settings.enabled && !opts.force) return { action: 'none', reason: 'disabled', value: null }
  if (effectiveStatus(node) === 'offline') return { action: 'none', reason: 'node_offline', value: null }

  const point = await latestNodeMetric(workspaceId, node.id, settings.metric, config.SHEDDING_METRIC_STALE_MS)
  const state = await getSheddingState(workspaceId, node.id)
  const stack = (state.shed as ShedEntry[]) ?? []

  if (!point) {
    // no data is not zero pressure: hold the timers where they are and idle
    await patchSheddingState(node.id, { lastEvaluatedAt: nowIso(now) })
    return { action: 'none', reason: 'no_metric', value: null }
  }
  const value = point.value

  const underPressure = value >= settings.shedThreshold
  const recovered = value <= settings.restoreThreshold
  const pressureSince = underPressure ? (state.pressureSince ?? nowIso(now)) : null
  const recoveredSince = recovered ? (state.recoveredSince ?? nowIso(now)) : null

  const base = {
    pressureSince,
    recoveredSince,
    lastValue: value,
    lastEvaluatedAt: nowIso(now),
  }

  const wantShed = pressureSince !== null && secondsSince(pressureSince, now) >= settings.sustainSeconds
  const wantRestore =
    !wantShed &&
    stack.length > 0 &&
    recoveredSince !== null &&
    secondsSince(recoveredSince, now) >= settings.settleSeconds

  if (!wantShed && !wantRestore) {
    await patchSheddingState(node.id, base)
    // the middle band between the two thresholds is the whole point of hysteresis:
    // neither direction acts there, and that is a healthy state, not a skip
    return { action: 'none', reason: underPressure ? 'sustain_pending' : 'steady', value }
  }

  // dwell is checked before the guards so a quiet "too soon" never writes a skip row
  if (secondsSince(state.lastActionAt, now) < settings.minDwellSeconds) {
    await patchSheddingState(node.id, base)
    return { action: 'none', reason: 'dwell', value }
  }

  const rows = await listPriorities(workspaceId, node.id)
  const plan = buildPlan(node.id, rows, stack)

  if (wantShed && !plan.nextShed) {
    await patchSheddingState(node.id, base)
    const blocked = plan.order.find((e) => !e.shed && e.blockedReason)
    const reason = blocked
      ? `no_candidate: nothing sheddable — "${blocked.service}" is blocked because ${blocked.blockedReason}`
      : 'no_candidate: every non-critical service on this node is already shed'
    await recordSkipOnce(workspaceId, node.id, reason, value, blocked?.service ?? null)
    return { action: 'skipped', service: blocked?.service ?? null, reason, value }
  }

  const direction: 'shed' | 'restore' = wantShed ? 'shed' : 'restore'
  const target =
    direction === 'shed'
      ? { service: plan.nextShed!.service, kind: plan.nextShed!.kind, tier: plan.nextShed!.tier }
      : { service: plan.nextRestore!.service, kind: plan.nextRestore!.kind, tier: plan.nextRestore!.tier }

  // §2.6/§2.7 — the same guards every automated actuation passes. The kill-switch is
  // re-checked in issueCommand too; checking here as well is what lets the event log
  // name the guard instead of surfacing an opaque 409.
  if (await isActuationHalted(workspaceId)) {
    await patchSheddingState(node.id, base)
    const reason = 'kill_switch: automated actuation is halted for this workspace'
    await recordSkipOnce(workspaceId, node.id, reason, value, target.service)
    return { action: 'skipped', service: target.service, reason, value }
  }
  const window = await activeMaintenanceWindow(workspaceId, node, now)
  if (window) {
    await patchSheddingState(node.id, base)
    const reason = `maintenance_window: "${window.name}" is open`
    await recordSkipOnce(workspaceId, node.id, reason, value, target.service)
    return { action: 'skipped', service: target.service, reason, value }
  }

  const reason =
    direction === 'shed'
      ? `${settings.metric} ${value} >= ${settings.shedThreshold} for ${Math.round(secondsSince(pressureSince, now))}s`
      : `${settings.metric} ${value} <= ${settings.restoreThreshold} for ${Math.round(secondsSince(recoveredSince, now))}s`

  const nextStack: ShedEntry[] =
    direction === 'shed'
      ? [...stack, { ...target, at: nowIso(now), commandId: null, dryRun: settings.dryRun }]
      : stack.slice(0, -1)

  if (settings.dryRun) {
    // Shadow mode still advances the stack: an operator reviewing the log wants to
    // read the whole sequence — low, then medium, then the restores — not the same
    // first candidate over and over. Restores issued after going live are start
    // commands on services that were never stopped, which is a no-op on the host.
    await patchSheddingState(node.id, { ...base, shed: nextStack, lastActionAt: nowIso(now) })
    await recordSheddingEvent({
      workspaceId,
      nodeId: node.id,
      action: direction,
      service: target.service,
      tier: target.tier,
      value,
      reason: `shadow: ${reason}`,
      dryRun: true,
    })
    return { action: direction, service: target.service, reason, commandId: null, dryRun: true, value }
  }

  const { action, key } = actionFor(target.kind, direction)
  let commandId: string
  try {
    const issued = await issueCommand({
      redis: redis(),
      workspaceId,
      nodeId: node.id,
      action,
      params: { [key]: target.service },
      // the shedding controller is a scheduled robot, not a user: the audit trail
      // records the settings row as the actor so "who stopped this" has an answer
      actor: { type: 'schedule', id: settings.id },
    })
    commandId = issued.row.id
  } catch (err) {
    await patchSheddingState(node.id, base)
    const message = `command_refused: ${(err as Error).message}`
    await recordSkipOnce(workspaceId, node.id, message, value, target.service)
    return { action: 'skipped', service: target.service, reason: message, value }
  }

  const result = await awaitCommandResult(commandId, config.SHEDDING_COMMAND_WAIT_SECONDS)
  if (result.status !== 'ok') {
    // the stack must describe the HOST, not the intent: a failed stop leaves the
    // service running, so it does not go on the stack and the dwell clock still
    // starts — retrying a failing action every tick helps nobody
    await patchSheddingState(node.id, { ...base, lastActionAt: nowIso(now) })
    const message = `command_failed: ${action} ${target.service} → ${result.status}${result.stderr ? ` (${result.stderr.slice(0, 200)})` : ''}`
    await recordSkipOnce(workspaceId, node.id, message, value, target.service)
    return { action: 'skipped', service: target.service, reason: message, value }
  }

  const settled: ShedEntry[] =
    direction === 'shed'
      ? [...stack, { ...target, at: nowIso(now), commandId, dryRun: false }]
      : stack.slice(0, -1)
  await patchSheddingState(node.id, { ...base, shed: settled, lastActionAt: nowIso(now) })
  await recordSheddingEvent({
    workspaceId,
    nodeId: node.id,
    action: direction,
    service: target.service,
    tier: target.tier,
    value,
    reason,
    commandId,
  })
  await writeAudit({
    workspaceId,
    actorId: null,
    action: `shedding.${direction}`,
    resourceType: 'node',
    resourceId: node.id,
    metadata: { service: target.service, tier: target.tier, commandId, metric: settings.metric, value },
  })
  return { action: direction, service: target.service, reason, commandId, dryRun: false, value }
}

/** Evaluate one node by id — the manual `POST /shedding/nodes/:id/evaluate` path. */
export async function evaluateNodeById(
  workspaceId: string,
  nodeId: string,
  opts: EvaluateOptions = {},
): Promise<SheddingOutcome> {
  const [node] = await db
    .select()
    .from(infraNodes)
    .where(and(eq(infraNodes.id, nodeId), eq(infraNodes.workspaceId, workspaceId)))
    .limit(1)
  if (!node) return { action: 'none', reason: 'node_not_found', value: null }
  const settings = await getSheddingSettings(workspaceId, nodeId)
  const outcome = await withNodeLock(redis(), nodeId, () => evaluateNode(node, settings, opts))
  return outcome ?? { action: 'none', reason: 'locked: another evaluation holds this node', value: null }
}

/**
 * Fleet tick. Only nodes with an explicit enabled settings row are visited — a
 * node with no row has never been opted in, and the controller must not touch it.
 */
export async function runSheddingTick(): Promise<{ evaluated: number; acted: number }> {
  const rows = await db
    .select({ settings: sheddingSettings, node: infraNodes })
    .from(sheddingSettings)
    .innerJoin(infraNodes, eq(infraNodes.id, sheddingSettings.nodeId))
    .where(eq(sheddingSettings.enabled, true))
  const now = new Date()
  const r = redis()
  let acted = 0
  const queue = [...rows]

  const worker = async (): Promise<void> => {
    for (;;) {
      const item = queue.shift()
      if (!item) return
      try {
        const outcome = await withNodeLock(r, item.node.id, () =>
          evaluateNode(item.node, toEffectiveSettings(item.settings), { now }),
        )
        if (outcome && (outcome.action === 'shed' || outcome.action === 'restore')) acted += 1
      } catch (err) {
        log.error({ err: (err as Error).message, nodeId: item.node.id }, 'shedding evaluation escaped')
      }
    }
  }
  // bounded concurrency: each action awaits a command result, so an unbounded
  // fan-out would hold one command slot per node in the fleet at once
  await Promise.all(Array.from({ length: Math.min(4, rows.length || 1) }, worker))
  return { evaluated: rows.length, acted }
}
