import { createHash, generateKeyPairSync } from 'node:crypto'
import type { Redis } from 'ioredis'
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraCommandResults, infraCommands, infraNodePolicy } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { vault } from '../../lib/vault.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { isActuationHalted } from '../remediation/service.js'
import { pushCommand, pushCommandToSocket } from './commands.js'
import {
  AGENT_UPGRADE_ACTION,
  ALWAYS_DUAL_ACTIONS,
  BACKUP_ACTIONS,
  DATABASE_ACTIONS,
  HOST_HARDEN_ACTION,
  ALWAYS_ALLOWED_ACTIONS,
  DUAL_CONTROL_ACTIONS,
  PATH_ACTIONS,
  SERVICE_ACTIONS,
  canonicalJson,
  parseParams,
  signCommand,
  type CommandAction,
  type CommandActor,
  type CommandEnvelope,
  type CommandPayload,
  type CommandResult,
} from './protocol.js'

/**
 * PLAN_2 P0 — command lifecycle. Everything an actuation request passes through
 * before it reaches Redis:
 *
 *   policy allowlist → dual-control check → DB row → ed25519 signature → queue → audit
 *
 * and on the way back: result → dedupe by command id → DB → status → audit → SSE.
 *
 * A command never reaches the agent without a persisted row and an audit entry, so
 * "what ran on this host and who asked for it" is answerable from Postgres alone.
 */

export type InfraCommandRow = typeof infraCommands.$inferSelect
export type InfraCommandResultRow = typeof infraCommandResults.$inferSelect

export const commandChannel = (nodeId: string): string => `node-commands:${nodeId}`

// ---- signing key (§2.2) ---------------------------------------------------------------

const SIGNING_KEY = 'command_signing_keypair'

interface SigningKeys {
  privateKey: string
  publicKey: string
}

/**
 * Per-workspace Ed25519 keypair, lazily created in the vault. Stored as one JSON
 * secret so an upsert can never interleave two generations into a mismatched pair.
 */
export async function workspaceSigningKeys(workspaceId: string): Promise<SigningKeys> {
  const existing = await vault.get('workspace', workspaceId, SIGNING_KEY)
  if (existing) return JSON.parse(existing) as SigningKeys
  const pair = generateKeyPairSync('ed25519')
  const keys: SigningKeys = {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
  await vault.put(workspaceId, 'workspace', workspaceId, SIGNING_KEY, JSON.stringify(keys))
  // re-read: a concurrent create may have won the upsert, and the agent must see
  // the same public key the signature was produced with
  const settled = await vault.get('workspace', workspaceId, SIGNING_KEY)
  return settled ? (JSON.parse(settled) as SigningKeys) : keys
}

export async function workspacePublicKey(workspaceId: string): Promise<string> {
  return (await workspaceSigningKeys(workspaceId)).publicKey
}

// ---- per-node policy (§2.4) -----------------------------------------------------------

export interface EffectiveNodePolicy {
  nodeId: string
  allowedActions: CommandAction[]
  allowedPaths: string[]
  allowedServices: string[]
  requiresApproval: CommandAction[]
  /** false when no row exists — the UI shows "defaults (read-only)" */
  explicit: boolean
}

const defaultPolicy = (nodeId: string): EffectiveNodePolicy => ({
  nodeId,
  allowedActions: [...ALWAYS_ALLOWED_ACTIONS],
  allowedPaths: [],
  allowedServices: [],
  requiresApproval: [...DUAL_CONTROL_ACTIONS],
  explicit: false,
})

export async function getNodePolicy(workspaceId: string, nodeId: string): Promise<EffectiveNodePolicy> {
  const [row] = await db
    .select()
    .from(infraNodePolicy)
    .where(and(eq(infraNodePolicy.nodeId, nodeId), eq(infraNodePolicy.workspaceId, workspaceId)))
    .limit(1)
  if (!row) return defaultPolicy(nodeId)
  return {
    nodeId,
    // read-only actions stay available even if an operator saves an empty list
    allowedActions: [...new Set([...ALWAYS_ALLOWED_ACTIONS, ...(row.allowedActions as CommandAction[])])],
    allowedPaths: row.allowedPaths as string[],
    allowedServices: row.allowedServices as string[],
    requiresApproval: row.requiresApproval as CommandAction[],
    explicit: true,
  }
}

export async function putNodePolicy(
  workspaceId: string,
  nodeId: string,
  patch: Partial<Pick<EffectiveNodePolicy, 'allowedActions' | 'allowedPaths' | 'allowedServices' | 'requiresApproval'>>,
): Promise<EffectiveNodePolicy> {
  const current = await getNodePolicy(workspaceId, nodeId)
  const next = {
    allowedActions: patch.allowedActions ?? current.allowedActions,
    allowedPaths: patch.allowedPaths ?? current.allowedPaths,
    allowedServices: patch.allowedServices ?? current.allowedServices,
    requiresApproval: patch.requiresApproval ?? current.requiresApproval,
  }
  await db
    .insert(infraNodePolicy)
    .values({ workspaceId, nodeId, ...next })
    .onConflictDoUpdate({
      target: infraNodePolicy.nodeId,
      set: { ...next, updatedAt: new Date().toISOString() },
    })
  return { ...next, nodeId, explicit: true }
}

/** `/srv/app` allows `/srv/app` and `/srv/app/...`, never `/srv/apples`. */
const pathAllowed = (allowed: string[], target: string): boolean =>
  allowed.some((prefix) => {
    const p = prefix.replace(/[\\/]+$/, '')
    return target === p || target.startsWith(`${p}/`) || target.startsWith(`${p}\\`)
  })

/**
 * Server-side allowlist enforcement (§2.4). Throws before anything is persisted or
 * queued — a rejected command must never reach Redis.
 */
export function assertCommandAllowed(
  policy: EffectiveNodePolicy,
  action: CommandAction,
  params: Record<string, unknown>,
): void {
  if (!policy.allowedActions.includes(action)) {
    throw errors.forbidden(`Action "${action}" is not allowed on this node`)
  }
  if (SERVICE_ACTIONS.includes(action) && !ALWAYS_ALLOWED_ACTIONS.includes(action)) {
    const service = String(params.service ?? '')
    if (!policy.allowedServices.includes('*') && !policy.allowedServices.includes(service)) {
      throw errors.forbidden(`Service "${service}" is not in this node's allowlist`)
    }
  }
  if (PATH_ACTIONS.includes(action)) {
    const target = String(params.path ?? '')
    if (!pathAllowed(policy.allowedPaths, target)) {
      throw errors.forbidden(`Path "${target}" is not in this node's allowlist`)
    }
  }
}

// ---- issue ----------------------------------------------------------------------------

export interface IssueCommandArgs {
  redis: Redis
  workspaceId: string
  nodeId: string
  action: CommandAction
  params: unknown
  actor: CommandActor
  /** second approver id for dual-control actions; must differ from a `user` actor */
  approvedBy?: string | null
  timeoutMs?: number
  ip?: string
  /** skip the allowlist — reserved for the internal log-stream path, never a route */
  bypassPolicy?: boolean
  /**
   * DATADOG_IMPLT_2 O5 — `agent-upgrade` is refused unless the caller is the rollout engine.
   * Checked here, at the one choke point, so a workflow action or remediation step that lets
   * a user pick an action can never name it: its params must come from a verified release.
   */
  fromRollout?: boolean
  /** docs/BARE_HOST.md H1 — `host-harden` is refused unless the admin host route issues it */
  fromHostRoute?: boolean
}

export interface IssuedCommand {
  row: InfraCommandRow
  envelope: CommandEnvelope
}

export async function issueCommand(args: IssueCommandArgs): Promise<IssuedCommand> {
  if (args.action === AGENT_UPGRADE_ACTION && !args.fromRollout) {
    throw errors.badRequest('agent_upgrade_via_rollout', 'Agent upgrades are issued by a rollout — start one from Fleet Agents → Updates')
  }
  if (args.action === HOST_HARDEN_ACTION && !args.fromHostRoute) {
    throw errors.badRequest('host_harden_via_security', 'Host hardening is applied from the node\'s Security page')
  }
  if (BACKUP_ACTIONS.includes(args.action) && !args.fromHostRoute) {
    throw errors.badRequest('backup_via_backups', `"${args.action}" is run from the node's Backups page`)
  }
  if (DATABASE_ACTIONS.includes(args.action) && !args.fromHostRoute) {
    throw errors.badRequest('database_via_databases', `"${args.action}" is run from the node's Databases page`)
  }
  if (ALWAYS_DUAL_ACTIONS.includes(args.action) && !args.fromHostRoute) {
    throw errors.badRequest('host_action_via_approval', `"${args.action}" is applied through its approval on the node's Web or Processes page`)
  }
  if (ALWAYS_DUAL_ACTIONS.includes(args.action) && !args.approvedBy) {
    throw errors.conflict('approval_required', `Action "${args.action}" requires a second approver`)
  }
  const params = parseParams(args.action, args.params)

  /**
   * PLAN_2 §2.6 global kill-switch. Enforced at the single choke point every
   * actuation passes through, rather than in each caller — a rule-triggered
   * workflow action, a remediation step, and a scheduled command must all be
   * halted by one flag. Human-issued commands are deliberately unaffected: the
   * switch stops the robots so an operator can take over, not the other way round.
   */
  if (args.actor.type !== 'user' && (await isActuationHalted(args.workspaceId))) {
    throw errors.conflict('actuation_halted', 'Automated actuation is halted for this workspace (kill-switch)')
  }

  if (!args.bypassPolicy) {
    const policy = await getNodePolicy(args.workspaceId, args.nodeId)
    assertCommandAllowed(policy, args.action, params)
    if (policy.requiresApproval.includes(args.action)) {
      if (!args.approvedBy) {
        throw errors.conflict('approval_required', `Action "${args.action}" requires a second approver`)
      }
      if (args.actor.type === 'user' && args.approvedBy === args.actor.id) {
        throw errors.conflict('approval_self', 'The approver must be a different user than the requester')
      }
    }
  }

  const id = newId()
  const timeoutMs = args.timeoutMs ?? config.INFRA_COMMAND_DEFAULT_TIMEOUT_MS
  const issuedAt = new Date()
  const expiresAt = new Date(issuedAt.getTime() + config.INFRA_COMMAND_EXPIRY_SECONDS * 1000)

  const payload: CommandPayload = {
    id,
    nodeId: args.nodeId,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    actor: args.actor,
    action: args.action,
    params,
    timeoutMs,
  }
  const { privateKey } = await workspaceSigningKeys(args.workspaceId)
  const envelope: CommandEnvelope = { ...payload, signature: signCommand(payload, privateKey) }

  const [row] = await db
    .insert(infraCommands)
    .values({
      id,
      workspaceId: args.workspaceId,
      nodeId: args.nodeId,
      action: args.action,
      params,
      actorType: args.actor.type,
      actorId: args.actor.id,
      approvedBy: args.approvedBy ?? null,
      status: 'pending',
      timeoutMs,
      signature: envelope.signature,
      issuedAt: payload.issuedAt,
      expiresAt: payload.expiresAt,
    })
    .returning()
  if (!row) throw errors.internal('command insert failed')

  // Both paths, always: the WS push gives sub-second dispatch, the Redis list covers a
  // node that is mid-reconnect or stuck on the HTTP poll fallback. Double delivery is
  // expected and safe — the agent dedupes on command id.
  await pushCommand(args.redis, args.nodeId, envelope)
  await pushCommandToSocket(args.redis, args.nodeId, envelope)
  await writeAudit({
    workspaceId: args.workspaceId,
    // rule/schedule-triggered actuation records the rule id as actor (§2.5)
    actorId: args.actor.type === 'user' ? args.actor.id : null,
    action: 'node.command_issue',
    resourceType: 'node',
    resourceId: args.nodeId,
    metadata: {
      commandId: id,
      commandAction: args.action,
      actorType: args.actor.type,
      actorId: args.actor.id,
      approvedBy: args.approvedBy ?? null,
      // payload itself may hold a script body — hash it instead of copying it
      paramsHash: hashParams(params),
    },
    ip: args.ip,
  })
  await publishRealtimeEvent(args.redis, commandChannel(args.nodeId), serializeCommand(row), 'command')
  return { row, envelope }
}

/** Audit records the payload hash, not the payload — a run-script body is not audit data. */
const hashParams = (params: Record<string, unknown>): string =>
  createHash('sha256').update(canonicalJson(params)).digest('hex')

// ---- dispatch + result ----------------------------------------------------------------

/**
 * Mark drained commands as dispatched so a lost agent shows `dispatched`, not
 * `pending`. `logs` is the exception: it has no result POST — the lines flow over
 * the log relay and terminate with an `eof` SSE event — so handing it to the agent
 * *is* its outcome, and it settles `ok` here rather than aging into `timeout`.
 */
export async function markDispatched(commands: Array<{ id: string; action: string }>): Promise<void> {
  if (commands.length === 0) return
  const now = new Date().toISOString()
  const streaming = commands.filter((c) => c.action === 'logs').map((c) => c.id)
  const actuating = commands.filter((c) => c.action !== 'logs').map((c) => c.id)
  if (actuating.length > 0) {
    await db
      .update(infraCommands)
      .set({ dispatchedAt: now, status: 'dispatched' })
      .where(and(inArray(infraCommands.id, actuating), eq(infraCommands.status, 'pending')))
  }
  if (streaming.length > 0) {
    await db
      .update(infraCommands)
      .set({ dispatchedAt: now, settledAt: now, status: 'ok' })
      .where(and(inArray(infraCommands.id, streaming), eq(infraCommands.status, 'pending')))
  }
}

export interface RecordResultOutcome {
  row: InfraCommandRow
  /** true when this command already had a result — the POST is a no-op replay */
  duplicate: boolean
}

/**
 * Agent → plane. Idempotent by command id: the unique index on
 * `infra_command_results.command_id` makes a replayed POST a no-op, so an agent that
 * retries after a network drop cannot double-settle a command.
 */
export async function recordCommandResult(
  redis: Redis,
  nodeId: string,
  commandId: string,
  result: CommandResult,
): Promise<RecordResultOutcome> {
  const [row] = await db
    .select()
    .from(infraCommands)
    .where(and(eq(infraCommands.id, commandId), eq(infraCommands.nodeId, nodeId)))
    .limit(1)
  if (!row) throw errors.notFound('command', commandId)

  const cap = config.INFRA_COMMAND_OUTPUT_MAX_BYTES
  const truncate = (s?: string): string | null => (s === undefined ? null : s.length > cap ? `${s.slice(0, cap)}\n…truncated` : s)

  const inserted = await db
    .insert(infraCommandResults)
    .values({
      commandId,
      status: result.status,
      exitCode: result.exitCode ?? null,
      stdout: truncate(result.stdout),
      stderr: truncate(result.stderr),
      durationMs: result.durationMs ?? null,
      agentVersion: result.agentVersion ?? null,
    })
    .onConflictDoNothing({ target: infraCommandResults.commandId })
    .returning()

  if (inserted.length === 0) return { row, duplicate: true }

  const [settled] = await db
    .update(infraCommands)
    .set({ status: result.status, settledAt: new Date().toISOString() })
    .where(eq(infraCommands.id, commandId))
    .returning()

  await writeAudit({
    workspaceId: row.workspaceId,
    actorId: row.actorType === 'user' ? row.actorId : null,
    action: 'node.command_result',
    resourceType: 'node',
    resourceId: nodeId,
    metadata: {
      commandId,
      commandAction: row.action,
      status: result.status,
      exitCode: result.exitCode ?? null,
      durationMs: result.durationMs ?? null,
      agentVersion: result.agentVersion ?? null,
    },
  })
  const final = settled ?? row
  await publishRealtimeEvent(redis, commandChannel(nodeId), serializeCommand(final), 'command')
  return { row: final, duplicate: false }
}

/**
 * Sweep: a command whose expiry passed without a result settles as `timeout`.
 * Guarantees nothing is left `pending`/`dispatched` forever when a node dies
 * mid-command (P1 acceptance criterion, enforced from P0).
 */
export async function expireStaleCommands(): Promise<number> {
  const now = new Date().toISOString()
  const rows = await db
    .update(infraCommands)
    .set({ status: 'timeout', settledAt: now })
    .where(
      and(
        inArray(infraCommands.status, ['pending', 'dispatched']),
        lt(infraCommands.expiresAt, now),
        // give the agent its own timeout budget past expiry before we give up
        lt(infraCommands.expiresAt, new Date(Date.now() - config.INFRA_COMMAND_GRACE_MS).toISOString()),
      ),
    )
    .returning({ id: infraCommands.id })
  return rows.length
}

// ---- await a settled command -------------------------------------------------------------

export interface AwaitedResult {
  status: InfraCommandRow['status']
  exitCode: number | null
  stdout: string
  stderr: string
}

/**
 * Poll a command row until it leaves `pending`/`dispatched`. Polling rather than
 * subscribing on purpose: the result may be recorded by a different api process
 * or by the worker, and the DB row is the only thing every process agrees on.
 *
 * Shared by the remediation engine (P4), the file browser, and the shedding
 * controller (P5) so "wait for the host to answer" means one thing platform-wide.
 */
export async function awaitCommandResult(commandId: string, waitForSeconds: number): Promise<AwaitedResult> {
  const deadline = Date.now() + waitForSeconds * 1000
  for (;;) {
    const [row] = await db
      .select({ cmd: infraCommands, res: infraCommandResults })
      .from(infraCommands)
      .leftJoin(infraCommandResults, eq(infraCommandResults.commandId, infraCommands.id))
      .where(eq(infraCommands.id, commandId))
      .limit(1)
    const status = row?.cmd.status ?? 'timeout'
    if (status !== 'pending' && status !== 'dispatched') {
      return {
        status,
        exitCode: row?.res?.exitCode ?? null,
        stdout: row?.res?.stdout ?? '',
        stderr: row?.res?.stderr ?? '',
      }
    }
    if (Date.now() >= deadline) return { status: 'timeout', exitCode: null, stdout: '', stderr: 'wait budget elapsed' }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

// ---- reads -----------------------------------------------------------------------------

export function serializeCommand(row: InfraCommandRow, result?: InfraCommandResultRow | null) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    nodeId: row.nodeId,
    action: row.action,
    params: row.params,
    actor: { type: row.actorType, id: row.actorId },
    approvedBy: row.approvedBy,
    status: row.status,
    timeoutMs: row.timeoutMs,
    issuedAt: row.issuedAt,
    expiresAt: row.expiresAt,
    dispatchedAt: row.dispatchedAt,
    settledAt: row.settledAt,
    result: result
      ? {
          status: result.status,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          stdoutRef: result.stdoutRef,
          stderrRef: result.stderrRef,
          durationMs: result.durationMs,
          agentVersion: result.agentVersion,
          receivedAt: result.receivedAt,
        }
      : null,
  }
}

export async function loadCommand(workspaceId: string, commandId: string) {
  const [row] = await db
    .select()
    .from(infraCommands)
    .where(and(eq(infraCommands.id, commandId), eq(infraCommands.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('command', commandId)
  const [result] = await db
    .select()
    .from(infraCommandResults)
    .where(eq(infraCommandResults.commandId, commandId))
    .limit(1)
  return serializeCommand(row, result ?? null)
}

export async function listNodeCommands(
  workspaceId: string,
  nodeId: string,
  limit: number,
): Promise<ReturnType<typeof serializeCommand>[]> {
  const rows = await db
    .select({ cmd: infraCommands, res: infraCommandResults })
    .from(infraCommands)
    .leftJoin(infraCommandResults, eq(infraCommandResults.commandId, infraCommands.id))
    .where(and(eq(infraCommands.workspaceId, workspaceId), eq(infraCommands.nodeId, nodeId)))
    .orderBy(desc(infraCommands.issuedAt))
    .limit(limit)
  return rows.map((r) => serializeCommand(r.cmd, r.res))
}

/** In-flight depth for a node — surfaced on the node drawer, and a P4 guard input. */
export async function commandsPendingCount(nodeId: string): Promise<number> {
  const [res] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(infraCommands)
    .where(and(eq(infraCommands.nodeId, nodeId), inArray(infraCommands.status, ['pending', 'dispatched'])))
  return res?.count ?? 0
}
