import type { Redis } from 'ioredis'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import {
  agentRolloutNodes,
  agentRollouts,
  infraCommandResults,
  infraNodePolicy,
  infraNodes,
} from '../../db/schema/infra.js'
import { telemetryCollectors } from '../../db/schema/telemetry.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { config } from '../../config.js'
import { issueCommand } from './command-service.js'
import {
  AGENT_UPGRADE_ACTION,
  ALWAYS_ALLOWED_ACTIONS,
  DUAL_CONTROL_ACTIONS,
  type CommandActor,
} from './protocol.js'
import {
  artifactFor,
  releaseManifestSchema,
  releasePublicKey,
  upgradeParams,
  verifyManifest,
  versionAtLeast,
  type ReleaseManifest,
} from './releases.js'
import type { CreateAgentRollout, HostReport } from './schemas.js'
import { effectiveStatus, type InfraNodeRow } from './service.js'

/**
 * DATADOG_IMPLT_2 O5 — staged agent rollouts.
 *
 * A rollout is created by an admin against one verified release and a snapshot of the
 * eligible nodes, each assigned to a stage by cumulative percentage (20 nodes at the
 * default 5/25/50/100 → 1, 5, 10, 20). The engine then advances on every tick:
 *
 *   settle in-flight upgrades → check the soak → spend the failure budget → start the next stage
 *
 * A node is `applied` only when it HEARTBEATS on the target version after its command was
 * issued — the command result says the new binary started, the heartbeat says it can reach
 * the plane, and only the second is evidence the upgrade worked. A stage is done when none
 * of its nodes are pending or upgrading and its applied nodes have soaked; more than
 * `maxFailures` failures pauses the rollout and the rest of the fleet is never touched.
 *
 * Single-node upgrades are rollouts of one node with one stage: one state machine, one
 * sweep, one history, instead of a second path that would have to re-learn every rule here.
 */

export type AgentRolloutRow = typeof agentRollouts.$inferSelect
export type AgentRolloutNodeRow = typeof agentRolloutNodes.$inferSelect

const CONTAINER_PLATFORMS = new Set(['docker', 'kubernetes'])
const FAILED = new Set(['failed', 'rolled_back'])
const TERMINAL = new Set(['applied', 'failed', 'rolled_back', 'skipped'])
/** the agent prefixes its result with this when it restored the previous binary */
const ROLLED_BACK_PREFIX = 'rolled_back:'

// ---- pure --------------------------------------------------------------------------------------

/**
 * Stage index per node position. Bounds are cumulative, rounded UP so the first stage always
 * holds at least one node, never below the previous bound, and the last stage takes the rest.
 */
export function assignStages(count: number, stages: number[]): number[] {
  const bounds: number[] = []
  let prev = 0
  stages.forEach((pct, i) => {
    const bound = i === stages.length - 1 ? count : Math.min(count, Math.max(prev, Math.ceil((pct * count) / 100)))
    bounds.push(bound)
    prev = bound
  })
  const out: number[] = []
  let stage = 0
  for (let i = 0; i < count; i++) {
    while (i >= bounds[stage]!) stage++
    out.push(stage)
  }
  return out
}

export interface EligibilityInput {
  enrolled: boolean
  platform: string
  agentVersion: string | null
  host: HostReport | null
  allowedActions: readonly string[]
  requiresApproval: readonly string[]
}

/**
 * Why this node cannot be upgraded by a rollout, or null. Target-free reasons first, so the
 * Updates tab can explain a node before anyone picks a version.
 */
export function nodeIneligibility(node: EligibilityInput, target?: ReleaseManifest | null): string | null {
  if (!node.enrolled) return 'no enrolled agent'
  if (CONTAINER_PLATFORMS.has(node.platform)) {
    // D13: the image owns the binary, and a swapped one is reverted by the next restart
    return node.platform === 'kubernetes'
      ? 'runs in Kubernetes — upgrade the Helm release / image tag instead'
      : 'runs in a container — upgrade the image tag instead'
  }
  if (!versionAtLeast(node.agentVersion, config.AGENT_UPGRADE_MIN_VERSION)) {
    return `agent ${node.agentVersion ?? 'unknown'} predates self-upgrade (needs ${config.AGENT_UPGRADE_MIN_VERSION} or later) — reinstall it once`
  }
  if (!node.host?.agentOs || !node.host?.agentArch) return 'agent has not reported its build target yet'
  if (!node.allowedActions.includes(AGENT_UPGRADE_ACTION)) return '"agent-upgrade" is not in this node’s allowed actions'
  if (node.requiresApproval.includes(AGENT_UPGRADE_ACTION)) {
    return 'this node requires a second approver for agent-upgrade, which a rollout cannot supply'
  }
  if (target) {
    if (node.agentVersion === target.version) return `already on ${target.version}`
    if (!artifactFor(target, node.host.agentOs, node.host.agentArch)) {
      return `release ${target.version} has no ${node.host.agentOs}/${node.host.agentArch} binary`
    }
  }
  return null
}

// ---- fleet view --------------------------------------------------------------------------------

export interface FleetNode extends EligibilityInput {
  nodeId: string
  name: string
  status: string
  lastSeenAt: string | null
  row: InfraNodeRow
}

async function loadFleet(workspaceId: string, nodeIds?: string[]): Promise<FleetNode[]> {
  const nodeWhere = nodeIds
    ? and(eq(infraNodes.workspaceId, workspaceId), inArray(infraNodes.id, nodeIds))
    : eq(infraNodes.workspaceId, workspaceId)
  const [rows, collectors, policies] = await Promise.all([
    db.select().from(infraNodes).where(nodeWhere),
    db
      .select({ nodeId: telemetryCollectors.nodeId, platform: telemetryCollectors.platform })
      .from(telemetryCollectors)
      .where(eq(telemetryCollectors.workspaceId, workspaceId)),
    db.select().from(infraNodePolicy).where(eq(infraNodePolicy.workspaceId, workspaceId)),
  ])
  const platformOf = new Map(collectors.map((c) => [c.nodeId, c.platform]))
  const policyOf = new Map(policies.map((p) => [p.nodeId, p]))
  return rows.map((row) => {
    const policy = policyOf.get(row.id)
    return {
      nodeId: row.id,
      name: row.name,
      status: effectiveStatus(row),
      lastSeenAt: row.lastSeenAt,
      enrolled: Boolean(row.agentTokenHash),
      // no collector row means enrollment could not bind one; linux is the registry default,
      // and the agent refuses an in-place upgrade inside a container on its own anyway
      platform: platformOf.get(row.id) ?? 'linux',
      agentVersion: row.agentVersion,
      host: (row.host as HostReport | null) ?? null,
      // mirrors getNodePolicy: no row = read-only defaults, which never include agent-upgrade
      allowedActions: policy
        ? [...ALWAYS_ALLOWED_ACTIONS, ...(policy.allowedActions as string[])]
        : [...ALWAYS_ALLOWED_ACTIONS],
      requiresApproval: policy ? (policy.requiresApproval as string[]) : [...DUAL_CONTROL_ACTIONS],
      row,
    }
  })
}

export async function fleetUpgradeView(workspaceId: string) {
  const fleet = await loadFleet(workspaceId)
  return fleet
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((n) => ({
      nodeId: n.nodeId,
      name: n.name,
      status: n.status,
      agentVersion: n.agentVersion,
      platform: n.platform,
      agentOs: n.host?.agentOs ?? null,
      agentArch: n.host?.agentArch ?? null,
      reason: nodeIneligibility(n),
    }))
}

// ---- serialization ----------------------------------------------------------------------------

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : Number.NaN)

function serializeRollout(row: AgentRolloutRow, nodes: AgentRolloutNodeRow[], names?: Map<string, { name: string; agentVersion: string | null; status: string }>) {
  const stages = row.stages as number[]
  const counts = { total: nodes.length, pending: 0, upgrading: 0, applied: 0, failed: 0, rolled_back: 0, skipped: 0 }
  for (const n of nodes) counts[n.status] += 1
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    targetVersion: row.targetVersion,
    stages,
    soakMinutes: row.soakMinutes,
    maxFailures: row.maxFailures,
    upgradeTimeoutSeconds: row.upgradeTimeoutSeconds,
    status: row.status,
    statusReason: row.statusReason,
    currentStage: row.currentStage,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    completedAt: row.completedAt,
    counts,
    failures: counts.failed + counts.rolled_back,
    stageProgress: stages.map((percent, index) => {
      const inStage = nodes.filter((n) => n.stage === index)
      const done = inStage.length > 0 && inStage.every((n) => TERMINAL.has(n.status))
      const lastApplied = Math.max(...inStage.map((n) => ms(n.appliedAt)).filter(Number.isFinite), Number.NEGATIVE_INFINITY)
      return {
        index,
        percent,
        total: inStage.length,
        applied: inStage.filter((n) => n.status === 'applied').length,
        failed: inStage.filter((n) => FAILED.has(n.status)).length,
        skipped: inStage.filter((n) => n.status === 'skipped').length,
        upgrading: inStage.filter((n) => n.status === 'upgrading').length,
        pending: inStage.filter((n) => n.status === 'pending').length,
        soakEndsAt:
          done && Number.isFinite(lastApplied) ? new Date(lastApplied + row.soakMinutes * 60_000).toISOString() : null,
      }
    }),
    nodes: names
      ? nodes
          .map((n) => ({
            nodeId: n.nodeId,
            name: names.get(n.nodeId)?.name ?? '(deleted node)',
            nodeStatus: names.get(n.nodeId)?.status ?? null,
            currentVersion: names.get(n.nodeId)?.agentVersion ?? null,
            fromVersion: n.fromVersion,
            stage: n.stage,
            status: n.status,
            error: n.error,
            commandId: n.commandId,
            startedAt: n.startedAt,
            appliedAt: n.appliedAt,
          }))
          .sort((a, b) => a.stage - b.stage || a.name.localeCompare(b.name))
      : undefined,
  }
}
export type SerializedRollout = ReturnType<typeof serializeRollout>

async function loadRolloutRow(workspaceId: string, id: string): Promise<AgentRolloutRow> {
  const [row] = await db
    .select()
    .from(agentRollouts)
    .where(and(eq(agentRollouts.id, id), eq(agentRollouts.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('agent rollout', id)
  return row
}

export async function loadRolloutDetail(workspaceId: string, id: string): Promise<SerializedRollout> {
  const row = await loadRolloutRow(workspaceId, id)
  const nodes = await db.select().from(agentRolloutNodes).where(eq(agentRolloutNodes.rolloutId, id))
  const nodeRows = nodes.length
    ? await db
        .select({ id: infraNodes.id, name: infraNodes.name, agentVersion: infraNodes.agentVersion, row: infraNodes })
        .from(infraNodes)
        .where(inArray(infraNodes.id, nodes.map((n) => n.nodeId)))
    : []
  const names = new Map(nodeRows.map((r) => [r.id, { name: r.name, agentVersion: r.agentVersion, status: effectiveStatus(r.row) }]))
  return serializeRollout(row, nodes, names)
}

export async function listRollouts(workspaceId: string, limit = 20): Promise<SerializedRollout[]> {
  const rows = await db
    .select()
    .from(agentRollouts)
    .where(eq(agentRollouts.workspaceId, workspaceId))
    .orderBy(desc(agentRollouts.createdAt))
    .limit(limit)
  if (rows.length === 0) return []
  const nodes = await db
    .select()
    .from(agentRolloutNodes)
    .where(inArray(agentRolloutNodes.rolloutId, rows.map((r) => r.id)))
  return rows.map((r) => serializeRollout(r, nodes.filter((n) => n.rolloutId === r.id)))
}

/**
 * The rollouts one node took part in, newest first, each with that node's own row folded
 * in (`docs/AI_ASSISTANT_TOOLS.md` §10.3 Wave 2).
 *
 * `listNodes` can return `status: upgrading`, and until now nothing could say what that
 * upgrade was or why it ended — including the `rolled_back:` reason the engine records when
 * the new binary failed its selftest and the host restored `.prev`. A node-first read is its
 * own query rather than a filter over `listRollouts`, because a fleet-wide listing
 * deliberately carries no per-node rows and would have to load every rollout to find one host.
 */
export async function listNodeRollouts(
  workspaceId: string,
  nodeId: string,
  limit = 5,
): Promise<Array<SerializedRollout & { node: AgentRolloutNodeRow }>> {
  const participations = await db
    .select()
    .from(agentRolloutNodes)
    .where(and(eq(agentRolloutNodes.workspaceId, workspaceId), eq(agentRolloutNodes.nodeId, nodeId)))
    .orderBy(desc(agentRolloutNodes.updatedAt))
    .limit(limit)
  if (participations.length === 0) return []
  const rows = await db
    .select()
    .from(agentRollouts)
    .where(
      and(
        eq(agentRollouts.workspaceId, workspaceId),
        inArray(agentRollouts.id, participations.map((p) => p.rolloutId)),
      ),
    )
  const byId = new Map(rows.map((r) => [r.id, r]))
  const siblings = await db
    .select()
    .from(agentRolloutNodes)
    .where(inArray(agentRolloutNodes.rolloutId, rows.map((r) => r.id)))
  return participations.flatMap((p) => {
    const row = byId.get(p.rolloutId)
    if (!row) return []
    // the counts come from the whole rollout, so "this node failed" can be read against
    // "and so did nine others" — one host failing an upgrade and a rollout failing are
    // different incidents
    return [{ ...serializeRollout(row, siblings.filter((s) => s.rolloutId === row.id)), node: p }]
  })
}

// ---- create ------------------------------------------------------------------------------------

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string } }
  return e.code === '23505' || e.cause?.code === '23505'
}

export interface CreateRolloutArgs extends CreateAgentRollout {
  redis: Redis
  workspaceId: string
  userId: string
  ip?: string
  /** a release already read from storage; re-verified here */
  release: { manifest: ReleaseManifest; signature: string }
}

export async function createRollout(args: CreateRolloutArgs) {
  const { manifest, signature } = args.release
  if (!verifyManifest(manifest, signature, await releasePublicKey())) {
    throw new AppError('release_unverified', `agent release ${manifest.version} is not signed by this plane’s release key`, 409)
  }
  if (manifest.version !== args.targetVersion) {
    throw errors.badRequest('release_mismatch', `release manifest is ${manifest.version}, not ${args.targetVersion}`)
  }

  const fleet = await loadFleet(args.workspaceId, args.nodeIds)
  if (args.nodeIds) {
    const found = new Set(fleet.map((n) => n.nodeId))
    const missing = args.nodeIds.find((id) => !found.has(id))
    if (missing) throw errors.notFound('node', missing)
  }
  const evaluated = fleet.map((node) => ({ node, reason: nodeIneligibility(node, manifest) }))
  const excluded = evaluated
    .filter((e) => e.reason)
    .map((e) => ({ nodeId: e.node.nodeId, name: e.node.name, reason: e.reason! }))
  // naming nodes is an explicit request: refuse it rather than quietly upgrading fewer of them
  if (args.nodeIds && excluded.length > 0) {
    throw new AppError(
      'nodes_not_upgradable',
      excluded.map((e) => `${e.name}: ${e.reason}`).join('; '),
      409,
    )
  }
  // online nodes lead, so the canary stage is made of hosts that can actually answer
  const eligible = evaluated
    .filter((e) => !e.reason)
    .map((e) => e.node)
    .sort((a, b) => Number(b.status !== 'offline') - Number(a.status !== 'offline') || a.name.localeCompare(b.name))
  if (eligible.length === 0) {
    throw new AppError('no_eligible_nodes', 'No node in this workspace can be upgraded to this release — see the reasons beside each node', 409)
  }

  const stageOf = assignStages(eligible.length, args.stages)
  const id = newId()
  try {
    await db.transaction(async (tx) => {
      await tx.insert(agentRollouts).values({
        id,
        workspaceId: args.workspaceId,
        targetVersion: manifest.version,
        manifest,
        manifestSignature: signature,
        stages: args.stages,
        soakMinutes: args.soakMinutes,
        maxFailures: args.maxFailures,
        upgradeTimeoutSeconds: args.upgradeTimeoutSeconds,
        createdBy: args.userId,
      })
      await tx.insert(agentRolloutNodes).values(
        eligible.map((n, i) => ({
          rolloutId: id,
          workspaceId: args.workspaceId,
          nodeId: n.nodeId,
          fromVersion: n.agentVersion,
          stage: stageOf[i]!,
        })),
      )
    })
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw errors.conflict('rollout_active', 'Another agent rollout is running or paused in this workspace — resume, finish or cancel it first')
    }
    throw err
  }

  await writeAudit({
    workspaceId: args.workspaceId,
    actorId: args.userId,
    action: 'agent_rollout.create',
    resourceType: 'agent_rollout',
    resourceId: id,
    metadata: {
      targetVersion: manifest.version,
      stages: args.stages,
      soakMinutes: args.soakMinutes,
      maxFailures: args.maxFailures,
      nodes: eligible.length,
      excluded: excluded.length,
    },
    ip: args.ip,
  })
  // the first stage starts now, as the admin who asked — later stages run as the rollout
  await withRolloutLock(args.redis, id, () => advanceRollout(args.redis, id, { type: 'user', id: args.userId }))
  return { rollout: await loadRolloutDetail(args.workspaceId, id), excluded }
}

// ---- pause · resume · cancel -------------------------------------------------------------------

export async function pauseRollout(workspaceId: string, id: string, userId: string, ip?: string) {
  const row = await loadRolloutRow(workspaceId, id)
  if (row.status !== 'running') throw errors.conflict('rollout_not_running', `rollout is ${row.status}`)
  await db
    .update(agentRollouts)
    .set({ status: 'paused', statusReason: 'Paused by an admin' })
    .where(eq(agentRollouts.id, id))
  await writeAudit({ workspaceId, actorId: userId, action: 'agent_rollout.pause', resourceType: 'agent_rollout', resourceId: id, ip })
  return loadRolloutDetail(workspaceId, id)
}

export async function resumeRollout(
  redis: Redis,
  workspaceId: string,
  id: string,
  userId: string,
  body: { maxFailures?: number; retryFailed: boolean },
  ip?: string,
) {
  const row = await loadRolloutRow(workspaceId, id)
  if (row.status !== 'paused') throw errors.conflict('rollout_not_paused', `rollout is ${row.status}`)
  const nodes = await db.select().from(agentRolloutNodes).where(eq(agentRolloutNodes.rolloutId, id))
  const failed = nodes.filter((n) => FAILED.has(n.status))
  const maxFailures = body.maxFailures ?? row.maxFailures
  const remaining = body.retryFailed ? 0 : failed.length
  // resuming into the condition that paused it would re-pause on the next tick and look like
  // the button did nothing
  if (remaining > maxFailures) {
    throw errors.conflict(
      'failures_exceed_limit',
      `${remaining} node(s) failed and the limit is ${maxFailures} — raise the limit or retry the failed nodes`,
    )
  }
  let currentStage = row.currentStage
  if (body.retryFailed && failed.length > 0) {
    await db
      .update(agentRolloutNodes)
      .set({ status: 'pending', error: null, commandId: null, startedAt: null, appliedAt: null })
      .where(inArray(agentRolloutNodes.id, failed.map((n) => n.id)))
    // a retried node in an earlier stage is started by walking back to it; stages already
    // soaked pass straight through again
    currentStage = Math.min(currentStage, ...failed.map((n) => n.stage))
  }
  await db
    .update(agentRollouts)
    .set({ status: 'running', statusReason: null, maxFailures, currentStage })
    .where(eq(agentRollouts.id, id))
  await writeAudit({
    workspaceId,
    actorId: userId,
    action: 'agent_rollout.resume',
    resourceType: 'agent_rollout',
    resourceId: id,
    metadata: { maxFailures, retried: body.retryFailed ? failed.length : 0 },
    ip,
  })
  await withRolloutLock(redis, id, () => advanceRollout(redis, id, { type: 'user', id: userId }))
  return loadRolloutDetail(workspaceId, id)
}

export async function cancelRollout(workspaceId: string, id: string, userId: string, ip?: string) {
  const row = await loadRolloutRow(workspaceId, id)
  if (row.status !== 'running' && row.status !== 'paused') {
    throw errors.conflict('rollout_finished', `rollout is already ${row.status}`)
  }
  const now = new Date().toISOString()
  await db
    .update(agentRollouts)
    .set({ status: 'cancelled', statusReason: 'Cancelled by an admin', completedAt: now })
    .where(eq(agentRollouts.id, id))
  // an upgrade already issued keeps going on its host — the tick still settles it, so the
  // node's status and this ledger stay truthful after the cancel
  await db
    .update(agentRolloutNodes)
    .set({ status: 'skipped', error: 'rollout cancelled before this node’s stage' })
    .where(and(eq(agentRolloutNodes.rolloutId, id), eq(agentRolloutNodes.status, 'pending')))
  await writeAudit({ workspaceId, actorId: userId, action: 'agent_rollout.cancel', resourceType: 'agent_rollout', resourceId: id, ip })
  return loadRolloutDetail(workspaceId, id)
}

// ---- engine ------------------------------------------------------------------------------------

const LOCK_KEY = (id: string) => `infra:agent-rollout-lock:${id}`

/** One advance per rollout at a time, across API and worker processes. A held lock is a skip. */
async function withRolloutLock(redis: Redis, id: string, fn: () => Promise<void>): Promise<void> {
  const token = newId()
  if ((await redis.set(LOCK_KEY(id), token, 'PX', 60_000, 'NX')) !== 'OK') return
  try {
    await fn()
  } finally {
    if ((await redis.get(LOCK_KEY(id))) === token) await redis.del(LOCK_KEY(id))
  }
}

async function updateNode(rn: AgentRolloutNodeRow, patch: Partial<AgentRolloutNodeRow>): Promise<void> {
  await db.update(agentRolloutNodes).set(patch).where(eq(agentRolloutNodes.id, rn.id))
  Object.assign(rn, patch)
}

/** Put a node that is still marked `upgrading` back to what its heartbeat says. */
async function releaseNodeStatus(nodeId: string): Promise<void> {
  await db
    .update(infraNodes)
    .set({ status: 'online' })
    .where(and(eq(infraNodes.id, nodeId), eq(infraNodes.status, 'upgrading')))
}

/** The outcome of one in-flight upgrade, or null while it is still in flight. */
async function settleUpgrade(
  rollout: AgentRolloutRow,
  rn: AgentRolloutNodeRow,
  node: InfraNodeRow | undefined,
  now: number,
): Promise<Partial<AgentRolloutNodeRow> | null> {
  if (!node) return { status: 'failed', error: 'node was deleted during the upgrade' }
  const started = ms(rn.startedAt)
  if (node.agentVersion === rollout.targetVersion && ms(node.lastSeenAt) >= started) {
    return { status: 'applied', appliedAt: new Date(now).toISOString(), error: null }
  }
  if (rn.commandId) {
    const [result] = await db
      .select({ status: infraCommandResults.status, stderr: infraCommandResults.stderr })
      .from(infraCommandResults)
      .where(eq(infraCommandResults.commandId, rn.commandId))
      .limit(1)
    if (result && (result.status === 'failed' || result.status === 'rejected')) {
      const stderr = (result.stderr ?? '').trim()
      const rolledBack = stderr.startsWith(ROLLED_BACK_PREFIX)
      return {
        status: rolledBack ? 'rolled_back' : 'failed',
        error: (rolledBack ? stderr.slice(ROLLED_BACK_PREFIX.length).trim() : stderr).slice(0, 2000) || `agent answered ${result.status}`,
      }
    }
  }
  if (Number.isFinite(started) && now > started + rollout.upgradeTimeoutSeconds * 1000) {
    return {
      status: 'failed',
      error: `no heartbeat on ${rollout.targetVersion} within ${rollout.upgradeTimeoutSeconds}s (still reporting ${node.agentVersion ?? 'nothing'})`,
    }
  }
  return null
}

async function startStageNodes(
  redis: Redis,
  rollout: AgentRolloutRow,
  pending: AgentRolloutNodeRow[],
  actor: CommandActor,
): Promise<'started' | 'halted'> {
  const manifest = releaseManifestSchema.parse(rollout.manifest)
  // re-verified per stage: the snapshot is only trusted while this plane's key still vouches for it
  if (!verifyManifest(manifest, rollout.manifestSignature, await releasePublicKey())) {
    await finishRollout(rollout, 'failed', 'The release manifest no longer verifies against this plane’s release key')
    return 'halted'
  }
  const release = { manifest, signature: rollout.manifestSignature }
  const fleet = new Map((await loadFleet(rollout.workspaceId, pending.map((n) => n.nodeId))).map((n) => [n.nodeId, n]))
  const now = new Date().toISOString()

  for (const rn of pending) {
    const node = fleet.get(rn.nodeId)
    if (!node) {
      await updateNode(rn, { status: 'skipped', error: 'node was deleted' })
      continue
    }
    if (node.agentVersion === manifest.version) {
      await updateNode(rn, { status: 'applied', appliedAt: now, error: null })
      continue
    }
    if (node.status === 'offline') {
      await updateNode(rn, { status: 'skipped', error: `offline when stage ${rn.stage + 1} started` })
      continue
    }
    // eligibility can change between creation and this stage (a policy edit, a reinstall)
    const reason = nodeIneligibility(node, manifest)
    if (reason) {
      await updateNode(rn, { status: 'skipped', error: reason })
      continue
    }
    try {
      const params = await upgradeParams(release, node.host!.agentOs!, node.host!.agentArch!, rollout.upgradeTimeoutSeconds)
      const { row } = await issueCommand({
        redis,
        workspaceId: rollout.workspaceId,
        nodeId: rn.nodeId,
        action: AGENT_UPGRADE_ACTION,
        params,
        actor,
        timeoutMs: Math.min(rollout.upgradeTimeoutSeconds * 1000, 600_000),
        fromRollout: true,
      })
      await updateNode(rn, { status: 'upgrading', commandId: row.id, startedAt: new Date().toISOString(), fromVersion: node.agentVersion, error: null })
      await db.update(infraNodes).set({ status: 'upgrading' }).where(eq(infraNodes.id, rn.nodeId))
    } catch (err) {
      const code = (err as AppError).code
      if (code === 'actuation_halted') {
        // the kill-switch stops automated actuation; the stage waits instead of failing
        await db
          .update(agentRollouts)
          .set({ statusReason: 'Automated actuation is halted (kill-switch) — the stage waits until it is lifted' })
          .where(eq(agentRollouts.id, rollout.id))
        return 'halted'
      }
      if (code === 's3_not_configured') {
        await finishRollout(rollout, 'failed', 'Object storage is not configured, so the release binaries cannot be served')
        return 'halted'
      }
      await updateNode(rn, { status: 'failed', error: (err as Error).message.slice(0, 2000) })
    }
  }
  if (rollout.statusReason) {
    await db.update(agentRollouts).set({ statusReason: null }).where(eq(agentRollouts.id, rollout.id))
  }
  return 'started'
}

async function finishRollout(rollout: AgentRolloutRow, status: 'completed' | 'failed', reason: string | null): Promise<void> {
  await db
    .update(agentRollouts)
    .set({ status, statusReason: reason, completedAt: new Date().toISOString() })
    .where(eq(agentRollouts.id, rollout.id))
  await writeAudit({
    workspaceId: rollout.workspaceId,
    actorId: null,
    action: `agent_rollout.${status}`,
    resourceType: 'agent_rollout',
    resourceId: rollout.id,
    metadata: { targetVersion: rollout.targetVersion, reason },
  })
}

export async function advanceRollout(redis: Redis, rolloutId: string, actor: CommandActor): Promise<void> {
  const [rollout] = await db.select().from(agentRollouts).where(eq(agentRollouts.id, rolloutId)).limit(1)
  if (!rollout) return
  const nodes = await db.select().from(agentRolloutNodes).where(eq(agentRolloutNodes.rolloutId, rolloutId))
  const nodeRows = nodes.length
    ? await db.select().from(infraNodes).where(inArray(infraNodes.id, nodes.map((n) => n.nodeId)))
    : []
  const nodeById = new Map(nodeRows.map((r) => [r.id, r]))
  const now = Date.now()

  // 1 — settle in-flight upgrades, whatever the rollout's status: a paused or cancelled
  //     rollout still has hosts mid-swap whose outcome must land somewhere
  for (const rn of nodes.filter((n) => n.status === 'upgrading')) {
    const outcome = await settleUpgrade(rollout, rn, nodeById.get(rn.nodeId), now)
    if (!outcome) continue
    await updateNode(rn, outcome)
    await releaseNodeStatus(rn.nodeId)
  }
  if (rollout.status !== 'running') return

  const stages = rollout.stages as number[]
  let stage = rollout.currentStage

  // 2 — the soak is "heartbeats healthy", not "a timer ran": an applied node of the stage
  //     being soaked that went quiet is a failure of this release
  for (const rn of nodes.filter((n) => n.stage === stage && n.status === 'applied')) {
    const node = nodeById.get(rn.nodeId)
    const soakEnds = ms(rn.appliedAt) + rollout.soakMinutes * 60_000
    if (node && now < soakEnds && effectiveStatus(node) === 'offline') {
      await updateNode(rn, { status: 'failed', error: `stopped heartbeating on ${rollout.targetVersion} during the soak` })
    }
  }

  // 3 — the failure budget
  const failures = nodes.filter((n) => FAILED.has(n.status)).length
  if (failures > rollout.maxFailures) {
    const reason = `${failures} node${failures === 1 ? '' : 's'} failed (limit ${rollout.maxFailures}) — paused; the rest of the fleet is untouched`
    await db.update(agentRollouts).set({ status: 'paused', statusReason: reason }).where(eq(agentRollouts.id, rollout.id))
    await writeAudit({
      workspaceId: rollout.workspaceId,
      actorId: null,
      action: 'agent_rollout.auto_pause',
      resourceType: 'agent_rollout',
      resourceId: rollout.id,
      metadata: { failures, maxFailures: rollout.maxFailures, stage },
    })
    return
  }

  // 4 — progress through stages
  for (;;) {
    const inStage = nodes.filter((n) => n.stage === stage)
    const pending = inStage.filter((n) => n.status === 'pending')
    if (pending.length > 0) {
      await startStageNodes(redis, rollout, pending, actor)
      return // outcomes are read on the next tick
    }
    if (inStage.some((n) => n.status === 'upgrading')) return
    const appliedAt = inStage.filter((n) => n.status === 'applied').map((n) => ms(n.appliedAt)).filter(Number.isFinite)
    if (appliedAt.length > 0 && now < Math.max(...appliedAt) + rollout.soakMinutes * 60_000) return
    if (stage >= stages.length - 1) {
      await finishRollout(rollout, 'completed', null)
      return
    }
    stage += 1
    await db.update(agentRollouts).set({ currentStage: stage }).where(eq(agentRollouts.id, rollout.id))
    rollout.currentStage = stage
  }
}

/** Worker entry: every running rollout, plus any other rollout still holding an in-flight upgrade. */
export async function tickAgentRollouts(redis: Redis): Promise<{ rollouts: number }> {
  const running = await db.select({ id: agentRollouts.id }).from(agentRollouts).where(eq(agentRollouts.status, 'running'))
  const settling = await db
    .selectDistinct({ id: agentRolloutNodes.rolloutId })
    .from(agentRolloutNodes)
    .where(eq(agentRolloutNodes.status, 'upgrading'))
  const ids = [...new Set([...running, ...settling].map((r) => r.id))]
  for (const id of ids) {
    await withRolloutLock(redis, id, () => advanceRollout(redis, id, { type: 'schedule', id })).catch((err) => {
      // one broken rollout must not stop the others from advancing
      console.error(`agent rollout ${id} advance failed`, err)
    })
  }
  return { rollouts: ids.length }
}
