import type { Redis } from 'ioredis'
import { CronExpressionParser } from 'cron-parser'
import { and, desc, eq, inArray, lte, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { backupDestinations, backupPolicies, backupRestores, backupRuns } from '../../db/schema/backups.js'
import { infraCommandResults, infraCommands, infraNodes } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { newId } from '../../lib/ids.js'
import { awaitCommandResult, getNodePolicy, issueCommand } from '../infra/command-service.js'
import { osSupported } from '../infra/host.js'
import { type BackupKind } from '../infra/protocol.js'
import { versionAtLeast } from '../infra/releases.js'
import type { HostReport } from '../infra/schemas.js'
import { effectiveStatus, type InfraNodeRow } from '../infra/service.js'
import {
  abortUpload,
  clientFor,
  completeUpload,
  deleteKey,
  objectKeyFor,
  signGet,
  signParts,
  startUpload,
  type DestinationRow,
} from './storage.js'

/**
 * docs/BARE_HOST.md BK — scheduled backups of a host's databases and files into the
 * customer's own bucket, and restores from them.
 *
 * A run is: open a multipart upload with the customer's key → send `host-backup` with the
 * first part URLs → the agent streams the dump and asks for more URLs as it grows → its
 * result names every part → the plane completes the upload. The completion is done by the
 * backup tick reading the command's RESULT ROW, not by whoever issued it, so a run survives
 * an API restart and a backup that takes six hours needs no request held open.
 *
 * Unknown is not ok: a run nobody answered is `failed` with that reason once its deadline
 * passed, never left `running` forever; a policy that never succeeded counts its age from
 * when it was made, so "backups stopped" and "backups never started" both alert.
 */

export const BACKUP_MIN_VERSION = '2.14.0'
/** the longest one dump may take; the command carries it as its timeout */
export const BACKUP_TIMEOUT_MS = 6 * 3600_000
const INITIAL_PARTS = 8
const RESTORE_TIMEOUT_MS = 6 * 3600_000

export type PolicyRow = typeof backupPolicies.$inferSelect
export type RunRow = typeof backupRuns.$inferSelect
export type RestoreRow = typeof backupRestores.$inferSelect

export interface BackupTarget {
  database?: string
  paths?: string[]
}

export interface Actor {
  workspaceId: string
  userId: string
  ip?: string
}

const audit = (a: Actor, action: string, resourceType: string, id: string, metadata?: Record<string, unknown>) =>
  writeAudit({ workspaceId: a.workspaceId, actorId: a.userId, action, resourceType, resourceId: id, metadata, ip: a.ip })

// ---- support -----------------------------------------------------------------------------

export interface BackupSupport {
  ok: boolean
  /** agent_too_old · offline · backup_not_enabled · unsupported_os · os_not_reported · policy */
  block: { code: string; message: string; missingActions?: string[] } | null
}

export function backupSupport(node: InfraNodeRow, allowedActions: string[]): BackupSupport {
  const host = (node.host ?? null) as HostReport | null
  const caps = host?.capabilities ?? []
  const block = (code: string, message: string, missingActions?: string[]): BackupSupport => ({
    ok: false,
    block: { code, message, ...(missingActions ? { missingActions } : {}) },
  })
  if (!node.agentTokenHash) return block('offline', 'No agent is enrolled on this node.')
  if (effectiveStatus(node) === 'offline') return block('offline', 'The agent is offline.')
  if (!versionAtLeast(node.agentVersion, BACKUP_MIN_VERSION))
    return block(
      'agent_too_old',
      `The agent is ${node.agentVersion ?? 'unknown'}; backups need ${BACKUP_MIN_VERSION} or later. Update it from Fleet Agents → Updates.`,
    )
  if (!caps.includes('host.backup'))
    return block(
      'backup_not_enabled',
      'The host owner has not allowed backups. Re-run the install command on the host with --allow-backup (keep any other --allow-* flags it already had).',
    )
  const os = osSupported(host)
  if (!os.ok) return os.reason ? block('unsupported_os', os.reason) : block('os_not_reported', 'The agent has not reported this host’s distribution yet.')
  const missing = ['host-backup', 'host-restore'].filter((a) => !allowedActions.includes(a))
  if (missing.length) return block('policy', `This node’s command policy does not allow ${missing.join(', ')}.`, missing)
  return { ok: true, block: null }
}

export async function requireBackupSupport(workspaceId: string, node: InfraNodeRow): Promise<void> {
  const policy = await getNodePolicy(workspaceId, node.id)
  const s = backupSupport(node, policy.allowedActions)
  if (s.block) throw errors.conflict(s.block.code, s.block.message)
}

// ---- cron --------------------------------------------------------------------------------

export function nextRun(cron: string, from = new Date()): string {
  return CronExpressionParser.parse(cron, { currentDate: from, tz: 'UTC' }).next().toDate().toISOString()
}

export function validCron(cron: string): boolean {
  if (cron.trim().split(/\s+/).length !== 5) return false
  try {
    const it = CronExpressionParser.parse(cron, { tz: 'UTC' })
    const a = it.next().toDate().getTime()
    const b = it.next().toDate().getTime()
    // more often than hourly would stack dumps on a busy database
    return b - a >= 3600_000
  } catch {
    return false
  }
}

// ---- loads ---------------------------------------------------------------------------------

export async function loadDestination(workspaceId: string, id: string): Promise<DestinationRow> {
  const [row] = await db
    .select()
    .from(backupDestinations)
    .where(and(eq(backupDestinations.id, id), eq(backupDestinations.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('backup destination', id)
  return row
}

export async function loadPolicy(workspaceId: string, nodeId: string, id: string): Promise<PolicyRow> {
  const [row] = await db
    .select()
    .from(backupPolicies)
    .where(and(eq(backupPolicies.id, id), eq(backupPolicies.nodeId, nodeId), eq(backupPolicies.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('backup policy', id)
  return row
}

export async function loadRun(workspaceId: string, nodeId: string, id: string): Promise<RunRow> {
  const [row] = await db
    .select()
    .from(backupRuns)
    .where(and(eq(backupRuns.id, id), eq(backupRuns.nodeId, nodeId), eq(backupRuns.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('backup run', id)
  return row
}

export async function loadRestore(workspaceId: string, nodeId: string, id: string): Promise<RestoreRow> {
  const [row] = await db
    .select()
    .from(backupRestores)
    .where(and(eq(backupRestores.id, id), eq(backupRestores.nodeId, nodeId), eq(backupRestores.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('restore', id)
  return row
}

// ---- runs ----------------------------------------------------------------------------------

const EXT: Record<BackupKind, string> = { mysql: 'sql.gz', postgres: 'dump.gz', files: 'tar.gz' }

const failRun = async (id: string, error: string) => {
  const [row] = await db
    .update(backupRuns)
    .set({ status: 'failed', error: error.slice(0, 2000), finishedAt: new Date().toISOString() })
    .where(and(eq(backupRuns.id, id), eq(backupRuns.status, 'running')))
    .returning()
  return row
}

/**
 * Start one run of a policy: open the upload, write the row, send the command. Any refusal
 * before the agent has it — storage unreachable, kill switch, policy — is a FAILED run with
 * the reason, so a schedule that cannot run shows up as failures, not as silence.
 */
export async function startRun(
  redis: Redis,
  policy: PolicyRow,
  trigger: 'schedule' | 'manual',
  actorUserId: string | null,
  ip?: string,
): Promise<RunRow> {
  const runId = newId()
  const dest = await loadDestination(policy.workspaceId, policy.destinationId)
  const objectKey = objectKeyFor(dest, policy.id, runId, `${EXT[policy.kind as BackupKind]}${policy.encryptTo ? '.age' : ''}`)
  const [row] = await db
    .insert(backupRuns)
    .values({
      id: runId,
      workspaceId: policy.workspaceId,
      policyId: policy.id,
      nodeId: policy.nodeId,
      destinationId: dest.id,
      kind: policy.kind,
      target: policy.target,
      trigger,
      status: 'running',
      objectKey,
      encrypted: Boolean(policy.encryptTo),
      requestedBy: actorUserId,
    })
    .returning()
  if (!row) throw errors.internal('backup run insert failed')

  const [running] = await db
    .select({ id: backupRuns.id })
    .from(backupRuns)
    .where(and(eq(backupRuns.policyId, policy.id), eq(backupRuns.status, 'running'), sql`${backupRuns.id} <> ${runId}`))
    .limit(1)
  if (running) return (await failRun(runId, 'Skipped: the previous backup of this policy is still running.')) ?? row

  let uploadId: string | null = null
  let client: Awaited<ReturnType<typeof clientFor>> | null = null
  try {
    client = await clientFor(dest)
    uploadId = await startUpload(client, dest.bucket, objectKey)
    await db.update(backupRuns).set({ uploadId }).where(eq(backupRuns.id, runId))
    const parts = await signParts(client, dest.bucket, objectKey, uploadId, 1, INITIAL_PARTS)
    const { row: cmd } = await issueCommand({
      redis,
      workspaceId: policy.workspaceId,
      nodeId: policy.nodeId,
      action: 'host-backup',
      params: {
        runId,
        kind: policy.kind,
        target: policy.target,
        ...(policy.encryptTo ? { encryptTo: policy.encryptTo } : {}),
        parts,
      },
      // a schedule is a robot: the workspace kill switch stops it
      actor: trigger === 'schedule' ? { type: 'schedule', id: policy.id } : { type: 'user', id: actorUserId },
      timeoutMs: BACKUP_TIMEOUT_MS,
      ip,
      fromHostRoute: true,
    })
    const [updated] = await db.update(backupRuns).set({ commandId: cmd.id }).where(eq(backupRuns.id, runId)).returning()
    return updated ?? row
  } catch (err) {
    if (client && uploadId) await abortUpload(client, dest.bucket, objectKey, uploadId)
    const msg = err instanceof Error ? err.message : String(err)
    return (await failRun(runId, `Could not start: ${msg}`)) ?? row
  }
}

/** Agent → plane: more part URLs for a run this node is running right now. */
export async function agentPartUrls(nodeId: string, runId: string, from: number, count: number) {
  const [run] = await db
    .select()
    .from(backupRuns)
    .where(and(eq(backupRuns.id, runId), eq(backupRuns.nodeId, nodeId)))
    .limit(1)
  if (!run) throw errors.notFound('backup run', runId)
  if (run.status !== 'running' || !run.uploadId) throw errors.conflict('run_not_running', 'This backup run is no longer running')
  const [dest] = await db.select().from(backupDestinations).where(eq(backupDestinations.id, run.destinationId)).limit(1)
  if (!dest) throw errors.conflict('destination_gone', 'The backup destination was deleted')
  const client = await clientFor(dest)
  return signParts(client, dest.bucket, run.objectKey, run.uploadId, from, Math.min(Math.max(count, 1), 32))
}

interface AgentBackupResult {
  parts?: Array<{ n: number; etag: string }>
  bytes?: number
  sha256?: string
  encrypted?: boolean
  format?: string
}

/** Settle one run from its command's result. Returns true when the run left `running`. */
export async function settleRun(run: RunRow, now = Date.now()): Promise<boolean> {
  if (!run.commandId) {
    // a row whose command was never written: give the start path a minute, then fail it
    if (now - new Date(run.startedAt).getTime() > 5 * 60_000) await failRun(run.id, 'The backup never reached the agent.')
    return true
  }
  const [res] = await db.select().from(infraCommandResults).where(eq(infraCommandResults.commandId, run.commandId)).limit(1)
  const [dest] = await db.select().from(backupDestinations).where(eq(backupDestinations.id, run.destinationId)).limit(1)
  if (!res) {
    // the command row may say `timeout` long before the agent finishes; only the deadline decides
    if (now - new Date(run.startedAt).getTime() < BACKUP_TIMEOUT_MS + 10 * 60_000) return false
    if (dest && run.uploadId) await clientFor(dest).then((c) => abortUpload(c, dest.bucket, run.objectKey, run.uploadId!)).catch(() => {})
    await failRun(run.id, 'The agent never answered within the backup’s time limit.')
    return true
  }
  const durationMs = res.durationMs ?? now - new Date(run.startedAt).getTime()
  if (res.status !== 'ok') {
    if (dest && run.uploadId) await clientFor(dest).then((c) => abortUpload(c, dest.bucket, run.objectKey, run.uploadId!)).catch(() => {})
    await db
      .update(backupRuns)
      .set({ durationMs })
      .where(eq(backupRuns.id, run.id))
    await failRun(run.id, res.stderr || res.stdout || `the agent answered ${res.status}`)
    return true
  }
  let parsed: AgentBackupResult = {}
  try {
    parsed = JSON.parse(res.stdout ?? '') as AgentBackupResult
  } catch {
    /* handled below */
  }
  if (!parsed.parts?.length || !parsed.sha256 || !dest || !run.uploadId) {
    await failRun(run.id, dest ? 'The agent answered without the parts it uploaded.' : 'The backup destination was deleted.')
    return true
  }
  try {
    const client = await clientFor(dest)
    await completeUpload(client, dest.bucket, run.objectKey, run.uploadId, parsed.parts)
  } catch (err) {
    await failRun(run.id, `Storage refused to complete the upload: ${err instanceof Error ? err.message : String(err)}`)
    return true
  }
  const finishedAt = new Date(now).toISOString()
  const [done] = await db
    .update(backupRuns)
    .set({
      status: 'succeeded',
      sizeBytes: parsed.bytes ?? null,
      sha256: parsed.sha256,
      format: parsed.format ?? null,
      encrypted: Boolean(parsed.encrypted),
      finishedAt,
      durationMs,
      error: null,
    })
    .where(and(eq(backupRuns.id, run.id), eq(backupRuns.status, 'running')))
    .returning()
  if (done) {
    await db.update(backupPolicies).set({ lastSuccessAt: finishedAt }).where(eq(backupPolicies.id, run.policyId))
    const [policy] = await db.select().from(backupPolicies).where(eq(backupPolicies.id, run.policyId)).limit(1)
    if (policy) await applyRetention(policy).catch(() => 0)
  }
  return true
}

/**
 * Keep a run when it is one of the newest `keepLast` successful runs OR younger than
 * `keepDays`; with neither set, keep everything. The newest successful run is always kept.
 * Only objects THIS policy's own run rows wrote are deleted — never a listing of the prefix.
 */
export function runsToDelete(runs: Array<Pick<RunRow, 'id' | 'startedAt'>>, keepLast: number | null, keepDays: number | null, now = Date.now()) {
  if (keepLast == null && keepDays == null) return []
  const sorted = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  return sorted.filter((r, i) => {
    if (i === 0) return false
    const byCount = keepLast != null && i < keepLast
    const byAge = keepDays != null && now - new Date(r.startedAt).getTime() < keepDays * 86_400_000
    return !byCount && !byAge
  })
}

export async function applyRetention(policy: PolicyRow, now = Date.now()): Promise<number> {
  const runs = await db
    .select()
    .from(backupRuns)
    .where(and(eq(backupRuns.policyId, policy.id), eq(backupRuns.status, 'succeeded')))
  const doomed = runsToDelete(runs, policy.keepLast, policy.keepDays, now)
  if (doomed.length === 0) return 0
  const [dest] = await db.select().from(backupDestinations).where(eq(backupDestinations.id, policy.destinationId)).limit(1)
  if (!dest) return 0
  const client = await clientFor(dest)
  let deleted = 0
  for (const r of doomed) {
    const run = runs.find((x) => x.id === r.id)!
    // defence in depth: a key outside this policy's own segment is never ours to delete
    if (!run.objectKey.includes(`/ibrahim-backups/${policy.id}/`) && !run.objectKey.startsWith(`ibrahim-backups/${policy.id}/`)) continue
    try {
      await deleteKey(client, dest.bucket, run.objectKey)
      await db.update(backupRuns).set({ status: 'deleted' }).where(eq(backupRuns.id, run.id))
      deleted++
    } catch {
      /* try again after the next run */
    }
  }
  return deleted
}

// ---- tick ----------------------------------------------------------------------------------

/**
 * The backup scheduler, once a minute: start what is due, settle what finished, settle
 * restores. Each due policy is CLAIMED by moving its next_run_at forward in a conditional
 * UPDATE first, so two ticks (or two workers) never start the same run twice.
 */
export async function tickBackups(redis: Redis, now = new Date()): Promise<{ started: number; settled: number; restores: number }> {
  let started = 0
  const due = await db
    .select()
    .from(backupPolicies)
    .where(and(eq(backupPolicies.enabled, true), lte(backupPolicies.nextRunAt, now.toISOString())))
    .limit(50)
  for (const p of due) {
    const next = nextRun(p.cron, now)
    const [claimed] = await db
      .update(backupPolicies)
      .set({ nextRunAt: next })
      .where(and(eq(backupPolicies.id, p.id), eq(backupPolicies.nextRunAt, p.nextRunAt!)))
      .returning()
    if (!claimed) continue
    await startRun(redis, claimed, 'schedule', null).catch(() => null)
    started++
  }

  let settled = 0
  const running = await db.select().from(backupRuns).where(eq(backupRuns.status, 'running')).limit(200)
  for (const r of running) if (await settleRun(r, now.getTime()).catch(() => false)) settled++

  let restores = 0
  const active = await db
    .select()
    .from(backupRestores)
    .where(inArray(backupRestores.status, ['running', 'swapping']))
    .limit(100)
  for (const r of active) if (await settleRestore(r, now.getTime())) restores++
  return { started, settled, restores }
}

// ---- restores ------------------------------------------------------------------------------

async function sendRestore(redis: Redis, restore: RestoreRow, run: RunRow, op: 'restore' | 'swap', actorId: string, approvedBy: string | null, ip?: string) {
  let url: string | undefined
  if (op === 'restore') {
    const dest = await loadDestination(run.workspaceId, run.destinationId)
    url = await signGet(await clientFor(dest), dest.bucket, run.objectKey)
  }
  const { row: cmd } = await issueCommand({
    redis,
    workspaceId: run.workspaceId,
    nodeId: run.nodeId,
    action: 'host-restore',
    params: {
      runId: run.id,
      kind: run.kind,
      target: run.target,
      op,
      ...(url ? { url, sha256: run.sha256! } : {}),
      ...(run.encrypted ? { encrypted: true } : {}),
    },
    actor: { type: 'user', id: actorId },
    approvedBy,
    timeoutMs: RESTORE_TIMEOUT_MS,
    ip,
    fromHostRoute: true,
  })
  return cmd.id
}

/** Wait briefly so a small restore answers in the request; the tick settles longer ones. */
async function settleSoon(restoreId: string): Promise<RestoreRow> {
  const [r] = await db.select().from(backupRestores).where(eq(backupRestores.id, restoreId)).limit(1)
  const commandId = r?.status === 'swapping' ? r.swapCommandId : r?.commandId
  if (r && commandId) {
    await awaitCommandResult(commandId, 20)
    await settleRestore(r)
  }
  const [after] = await db.select().from(backupRestores).where(eq(backupRestores.id, restoreId)).limit(1)
  return after!
}

export async function settleRestore(r: RestoreRow, now = Date.now()): Promise<boolean> {
  const swapping = r.status === 'swapping'
  const commandId = swapping ? r.swapCommandId : r.commandId
  if (!commandId) return false
  const [res] = await db.select().from(infraCommandResults).where(eq(infraCommandResults.commandId, commandId)).limit(1)
  if (!res) {
    if (now - new Date(r.updatedAt).getTime() < RESTORE_TIMEOUT_MS + 10 * 60_000) return false
    await db.update(backupRestores).set({ status: 'failed', error: 'The agent never answered.' }).where(eq(backupRestores.id, r.id))
    return true
  }
  if (res.status !== 'ok') {
    await db
      .update(backupRestores)
      .set({
        // a failed swap leaves the restored copy where it was: back to `restored`
        status: swapping ? 'restored' : 'failed',
        error: (res.stderr || res.stdout || res.status).slice(0, 2000),
      })
      .where(eq(backupRestores.id, r.id))
    return true
  }
  let into: string[] = []
  try {
    into = (JSON.parse(res.stdout ?? '{}') as { into?: string[] }).into ?? []
  } catch {
    /* keep empty */
  }
  await db
    .update(backupRestores)
    .set({ status: swapping ? 'swapped' : 'restored', error: null, ...(swapping ? {} : { into }) })
    .where(eq(backupRestores.id, r.id))
  return true
}

/**
 * Ask for a restore. A database restore overwrites live data, so it waits for a SECOND admin
 * (who types the database name back too); a file restore only writes beside the live files,
 * so an admin starts it directly. An encrypted run is refused: we never hold the private key.
 */
export async function requestRestore(redis: Redis, actor: Actor, run: RunRow, confirm: string): Promise<RestoreRow> {
  if (run.status !== 'succeeded') throw errors.conflict('run_not_restorable', 'Only a successful backup can be restored')
  if (run.encrypted)
    throw errors.conflict(
      'encrypted_backup',
      'This backup is encrypted to your age key. Ibrahim never holds the private key — download it, decrypt it with `age -d -i key.txt`, and restore it by hand.',
    )
  const target = run.target as BackupTarget
  const expected = run.kind === 'files' ? 'restore' : target.database!
  if (confirm !== expected) throw errors.badRequest('confirm_mismatch', `Type ${expected} to confirm`)
  const [busy] = await db
    .select({ id: backupRestores.id })
    .from(backupRestores)
    .where(and(eq(backupRestores.runId, run.id), inArray(backupRestores.status, ['pending_approval', 'running', 'swapping'])))
    .limit(1)
  if (busy) throw errors.conflict('restore_in_progress', 'A restore of this backup is already waiting or running')
  const dual = run.kind !== 'files'
  const [row] = await db
    .insert(backupRestores)
    .values({
      workspaceId: run.workspaceId,
      runId: run.id,
      nodeId: run.nodeId,
      kind: run.kind,
      status: dual ? 'pending_approval' : 'running',
      requestedBy: actor.userId,
    })
    .returning()
  await audit(actor, 'backup.restore_request', 'node', run.nodeId, { runId: run.id, kind: run.kind, restoreId: row!.id })
  if (dual) return row!
  try {
    const commandId = await sendRestore(redis, row!, run, 'restore', actor.userId, null, actor.ip)
    await db.update(backupRestores).set({ commandId }).where(eq(backupRestores.id, row!.id))
  } catch (err) {
    await db.update(backupRestores).set({ status: 'failed', error: err instanceof Error ? err.message : String(err) }).where(eq(backupRestores.id, row!.id))
    throw err
  }
  return settleSoon(row!.id)
}

export async function decideRestore(
  redis: Redis,
  actor: Actor,
  restore: RestoreRow,
  run: RunRow,
  decision: 'approve' | 'reject',
  confirm: string,
): Promise<RestoreRow> {
  if (restore.status !== 'pending_approval') throw errors.conflict('nothing_to_decide', 'This restore is not waiting for approval')
  if (restore.requestedBy === actor.userId)
    throw errors.conflict('approval_self', 'Somebody other than the person who asked for the restore must approve it')
  if (decision === 'reject') {
    const [r] = await db
      .update(backupRestores)
      .set({ status: 'rejected', approvedBy: actor.userId })
      .where(and(eq(backupRestores.id, restore.id), eq(backupRestores.status, 'pending_approval')))
      .returning()
    await audit(actor, 'backup.restore_reject', 'node', run.nodeId, { restoreId: restore.id })
    return r ?? restore
  }
  const db_ = (run.target as BackupTarget).database!
  if (confirm !== db_) throw errors.badRequest('confirm_mismatch', `Type ${db_} to confirm — this overwrites that database`)
  const [claimed] = await db
    .update(backupRestores)
    .set({ status: 'running', approvedBy: actor.userId })
    .where(and(eq(backupRestores.id, restore.id), eq(backupRestores.status, 'pending_approval')))
    .returning()
  if (!claimed) throw errors.conflict('already_decided', 'Somebody decided this restore a moment ago')
  await audit(actor, 'backup.restore_approve', 'node', run.nodeId, { restoreId: restore.id, runId: run.id })
  try {
    // requested by the person who asked, approved by the admin who read it
    const commandId = await sendRestore(redis, claimed, run, 'restore', restore.requestedBy, actor.userId, actor.ip)
    await db.update(backupRestores).set({ commandId }).where(eq(backupRestores.id, restore.id))
  } catch (err) {
    await db.update(backupRestores).set({ status: 'failed', error: err instanceof Error ? err.message : String(err) }).where(eq(backupRestores.id, restore.id))
    throw err
  }
  return settleSoon(restore.id)
}

/** Files only: put the restored copy in place of the live one (which is kept beside it). */
export async function swapRestore(redis: Redis, actor: Actor, restore: RestoreRow, run: RunRow, confirm: string): Promise<RestoreRow> {
  if (run.kind !== 'files') throw errors.badRequest('not_files', 'Only a file restore is swapped in')
  if (restore.status !== 'restored') throw errors.conflict('not_restored', 'Restore the files first; then swap them in')
  if (confirm !== 'swap') throw errors.badRequest('confirm_mismatch', 'Type swap to confirm')
  const [claimed] = await db
    .update(backupRestores)
    .set({ status: 'swapping' })
    .where(and(eq(backupRestores.id, restore.id), eq(backupRestores.status, 'restored')))
    .returning()
  if (!claimed) throw errors.conflict('already_swapping', 'This restore is already being swapped in')
  const commandId = await sendRestore(redis, claimed, run, 'swap', actor.userId, null, actor.ip)
  await db.update(backupRestores).set({ swapCommandId: commandId }).where(eq(backupRestores.id, restore.id))
  await audit(actor, 'backup.restore_swap', 'node', run.nodeId, { restoreId: restore.id })
  return settleSoon(restore.id)
}

export async function downloadUrl(run: RunRow): Promise<{ url: string; expiresInSeconds: number; encrypted: boolean }> {
  if (run.status !== 'succeeded') throw errors.conflict('run_not_downloadable', 'Only a successful backup can be downloaded')
  const dest = await loadDestination(run.workspaceId, run.destinationId)
  const name = run.objectKey.split('/').pop()!
  return { url: await signGet(await clientFor(dest), dest.bucket, run.objectKey, name), expiresInSeconds: 3600, encrypted: run.encrypted }
}

// ---- alert condition -----------------------------------------------------------------------

/**
 * The `backup` alert condition. `hours-since-success` is the OLDEST "last good backup" among
 * the matching enabled policies — a policy that never succeeded counts from when it was made,
 * so a schedule that never ran alerts as surely as one that stopped. `failed-runs` counts
 * failed runs in the window. No matching policy THROWS: no answer, never a pass.
 */
export async function evaluateBackupCheck(
  workspaceId: string,
  q: { check: 'hours-since-success' | 'failed-runs'; policyId?: string; nodeId?: string; windowMs: number },
  now = Date.now(),
): Promise<number> {
  const filters = [eq(backupPolicies.workspaceId, workspaceId), eq(backupPolicies.enabled, true)]
  if (q.policyId) filters.push(eq(backupPolicies.id, q.policyId))
  if (q.nodeId) filters.push(eq(backupPolicies.nodeId, q.nodeId))
  const policies = await db.select().from(backupPolicies).where(and(...filters))
  if (policies.length === 0) throw new Error('no enabled backup policy matches this rule')
  if (q.check === 'hours-since-success') {
    const ages = policies.map((p) => (now - new Date(p.lastSuccessAt ?? p.createdAt).getTime()) / 3600_000)
    return Math.round(Math.max(...ages) * 10) / 10
  }
  const since = new Date(now - q.windowMs).toISOString()
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(backupRuns)
    .where(
      and(
        inArray(
          backupRuns.policyId,
          policies.map((p) => p.id),
        ),
        eq(backupRuns.status, 'failed'),
        sql`${backupRuns.startedAt} >= ${since}`,
      ),
    )
  return row?.n ?? 0
}

// ---- reads ---------------------------------------------------------------------------------

export async function nodeBackups(workspaceId: string, nodeId: string) {
  const [policies, runs, restores] = await Promise.all([
    db
      .select()
      .from(backupPolicies)
      .where(and(eq(backupPolicies.nodeId, nodeId), eq(backupPolicies.workspaceId, workspaceId)))
      .orderBy(backupPolicies.name),
    db
      .select()
      .from(backupRuns)
      .where(and(eq(backupRuns.nodeId, nodeId), eq(backupRuns.workspaceId, workspaceId)))
      .orderBy(desc(backupRuns.startedAt))
      .limit(100),
    db
      .select()
      .from(backupRestores)
      .where(and(eq(backupRestores.nodeId, nodeId), eq(backupRestores.workspaceId, workspaceId)))
      .orderBy(desc(backupRestores.createdAt))
      .limit(50),
  ])
  return { policies, runs, restores }
}

/** Node names for the destinations page ("used by"). */
export async function policiesUsing(workspaceId: string, destinationId: string) {
  return db
    .select({ id: backupPolicies.id, name: backupPolicies.name, nodeId: backupPolicies.nodeId, nodeName: infraNodes.name })
    .from(backupPolicies)
    .leftJoin(infraNodes, eq(infraNodes.id, backupPolicies.nodeId))
    .where(and(eq(backupPolicies.workspaceId, workspaceId), eq(backupPolicies.destinationId, destinationId)))
}

/** The command row behind a run, for "what did the agent say". */
export async function runCommandStatus(commandId: string | null) {
  if (!commandId) return null
  const [c] = await db.select({ status: infraCommands.status }).from(infraCommands).where(eq(infraCommands.id, commandId)).limit(1)
  return c?.status ?? null
}
