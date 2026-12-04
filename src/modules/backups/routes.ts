import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { backupDestinations, backupPolicies } from '../../db/schema/backups.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { getNodePolicy } from '../infra/command-service.js'
import { AGE_RECIPIENT_RE, BACKUP_KINDS, backupTarget } from '../infra/protocol.js'
import { loadNode, type InfraNodeRow } from '../infra/service.js'
import {
  BACKUP_MIN_VERSION,
  agentPartUrls,
  backupSupport,
  decideRestore,
  downloadUrl,
  loadDestination,
  loadPolicy,
  loadRestore,
  loadRun,
  nextRun,
  nodeBackups,
  policiesUsing,
  requestRestore,
  requireBackupSupport,
  startRun,
  swapRestore,
  validCron,
  type PolicyRow,
  type RestoreRow,
  type RunRow,
} from './service.js'
import { testDestination, type DestinationRow } from './storage.js'

/**
 * docs/BARE_HOST.md BK — routes. Destinations are workspace settings (admin: they hold a
 * credential), policies and restores live on a node. Reading a backup's contents — a download
 * or a restore — is admin; "Run now" is editor, since it only copies data into the
 * workspace's own bucket.
 */

const PROVIDERS = ['s3', 'r2', 'wasabi', 'minio'] as const

const destinationInput = z.object({
  name: z.string().trim().min(1).max(80),
  provider: z.enum(PROVIDERS).default('s3'),
  endpoint: z
    .string()
    .trim()
    .url()
    .max(300)
    .refine((u) => u.startsWith('https://') || u.startsWith('http://'), 'an http(s) URL')
    .nullable()
    .optional(),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'an S3 bucket name'),
  prefix: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9._/-]*$/, 'letters, digits, . _ - /')
    .default(''),
  region: z.string().regex(/^[a-z0-9-]{2,32}$/).default('us-east-1'),
  forcePathStyle: z.boolean().default(false),
  accessKeyId: z.string().trim().min(3).max(200).optional(),
  secretAccessKey: z.string().trim().min(3).max(400).optional(),
})

const policyInput = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'lowercase letters, digits and -'),
  destinationId: z.string().uuid(),
  kind: z.enum(BACKUP_KINDS),
  target: backupTarget,
  cron: z.string().trim().max(100),
  keepLast: z.number().int().min(1).max(1000).nullable().optional(),
  keepDays: z.number().int().min(1).max(3650).nullable().optional(),
  encryptTo: z.string().trim().regex(AGE_RECIPIENT_RE, 'an age public key (age1…)').nullable().optional(),
  enabled: z.boolean().default(true),
})

function serializeDestination(row: DestinationRow, hasKey: boolean) {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    endpoint: row.endpoint,
    bucket: row.bucket,
    prefix: row.prefix,
    region: row.region,
    forcePathStyle: row.forcePathStyle,
    /** the key never leaves the vault; the UI only needs to know there is one */
    hasKey,
    lastTest: row.lastTest,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function serializePolicy(row: PolicyRow) {
  return {
    id: row.id,
    nodeId: row.nodeId,
    destinationId: row.destinationId,
    name: row.name,
    kind: row.kind,
    target: row.target,
    cron: row.cron,
    keepLast: row.keepLast,
    keepDays: row.keepDays,
    encryptTo: row.encryptTo,
    enabled: row.enabled,
    nextRunAt: row.nextRunAt,
    lastSuccessAt: row.lastSuccessAt,
    createdAt: row.createdAt,
  }
}

export function serializeRun(row: RunRow) {
  return {
    id: row.id,
    policyId: row.policyId,
    kind: row.kind,
    target: row.target,
    trigger: row.trigger,
    status: row.status,
    objectKey: row.objectKey,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    encrypted: row.encrypted,
    format: row.format,
    error: row.error,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    durationMs: row.durationMs,
  }
}

export function serializeRestore(row: RestoreRow) {
  return {
    id: row.id,
    runId: row.runId,
    kind: row.kind,
    status: row.status,
    requestedBy: row.requestedBy,
    approvedBy: row.approvedBy,
    into: row.into,
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function hasKey(id: string) {
  const keys = await vault.listKeys('backup_destination', id)
  return keys.some((k) => k.key === 'accessKeyId') && keys.some((k) => k.key === 'secretAccessKey')
}

export function registerBackupRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; write: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
  authAgent: (req: FastifyRequest) => Promise<InfraNodeRow>,
): void {
  const actor = (req: FastifyRequest) => ({ workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip })
  const audit = (req: FastifyRequest, action: string, type: string, id: string, metadata: Record<string, unknown>) =>
    writeAudit({ workspaceId: req.workspaceId!, actorId: req.auth!.userId, action, resourceType: type, resourceId: id, metadata, ip: req.ip })

  // ---- destinations (Settings → Backup destinations) ----------------------------------------

  app.get('/backup-destinations', { preHandler: guards.read }, async (req) => {
    const rows = await db.select().from(backupDestinations).where(eq(backupDestinations.workspaceId, req.workspaceId!)).orderBy(backupDestinations.name)
    return { items: await Promise.all(rows.map(async (r) => ({ ...serializeDestination(r, await hasKey(r.id)), usedBy: await policiesUsing(req.workspaceId!, r.id) }))) }
  })

  app.post('/backup-destinations', { preHandler: guards.admin, config: { requireIdempotency: true } }, async (req, reply) => {
    const body = destinationInput.parse(req.body ?? {})
    if (!body.accessKeyId || !body.secretAccessKey) throw errors.badRequest('key_required', 'A destination needs an access key id and secret')
    const [exists] = await db
      .select({ id: backupDestinations.id })
      .from(backupDestinations)
      .where(and(eq(backupDestinations.workspaceId, req.workspaceId!), eq(backupDestinations.name, body.name)))
      .limit(1)
    if (exists) throw errors.conflict('destination_exists', `A destination named ${body.name} already exists`)
    const [row] = await db
      .insert(backupDestinations)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        provider: body.provider,
        endpoint: body.endpoint ?? null,
        bucket: body.bucket,
        prefix: body.prefix,
        region: body.region,
        forcePathStyle: body.forcePathStyle,
        createdBy: req.auth!.userId,
      })
      .returning()
    await vault.put(req.workspaceId!, 'backup_destination', row!.id, 'accessKeyId', body.accessKeyId)
    await vault.put(req.workspaceId!, 'backup_destination', row!.id, 'secretAccessKey', body.secretAccessKey)
    await audit(req, 'backup_destination.create', 'backup_destination', row!.id, { bucket: body.bucket, endpoint: body.endpoint ?? null })
    return reply.status(201).send(serializeDestination(row!, true))
  })

  app.patch('/backup-destinations/:id', { preHandler: guards.admin }, async (req) => {
    const { id } = req.params as { id: string }
    const body = destinationInput.partial().parse(req.body ?? {})
    const current = await loadDestination(req.workspaceId!, id)
    const [row] = await db
      .update(backupDestinations)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.provider !== undefined ? { provider: body.provider } : {}),
        ...(body.endpoint !== undefined ? { endpoint: body.endpoint ?? null } : {}),
        ...(body.bucket !== undefined ? { bucket: body.bucket } : {}),
        ...(body.prefix !== undefined ? { prefix: body.prefix } : {}),
        ...(body.region !== undefined ? { region: body.region } : {}),
        ...(body.forcePathStyle !== undefined ? { forcePathStyle: body.forcePathStyle } : {}),
        // where it points changed: the last Test no longer speaks for it
        lastTest: null,
      })
      .where(eq(backupDestinations.id, current.id))
      .returning()
    if (body.accessKeyId) await vault.put(req.workspaceId!, 'backup_destination', id, 'accessKeyId', body.accessKeyId)
    if (body.secretAccessKey) await vault.put(req.workspaceId!, 'backup_destination', id, 'secretAccessKey', body.secretAccessKey)
    await audit(req, 'backup_destination.update', 'backup_destination', id, { keyChanged: Boolean(body.accessKeyId || body.secretAccessKey) })
    return serializeDestination(row!, await hasKey(id))
  })

  app.delete('/backup-destinations/:id', { preHandler: guards.admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const current = await loadDestination(req.workspaceId!, id)
    const used = await policiesUsing(req.workspaceId!, id)
    if (used.length)
      throw errors.conflict('destination_in_use', `Used by ${used.map((u) => `${u.name} on ${u.nodeName ?? u.nodeId}`).join(', ')} — move or delete those policies first`)
    await db.delete(backupDestinations).where(eq(backupDestinations.id, current.id))
    await vault.removeAll('backup_destination', id)
    await audit(req, 'backup_destination.delete', 'backup_destination', id, { bucket: current.bucket })
    return reply.status(204).send()
  })

  /** Write, read and delete a probe object; each step reported on its own. */
  app.post('/backup-destinations/:id/test', { preHandler: guards.admin }, async (req) => {
    const { id } = req.params as { id: string }
    const dest = await loadDestination(req.workspaceId!, id)
    const steps = await testDestination(dest)
    const lastTest = { at: new Date().toISOString(), ok: steps.length === 4 && steps.every((s) => s.ok), steps }
    await db.update(backupDestinations).set({ lastTest }).where(eq(backupDestinations.id, id))
    return lastTest
  })

  // ---- per node ------------------------------------------------------------------------------

  app.get('/infra/nodes/:id/backups', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    const node = await loadNode(req.workspaceId!, id)
    const policy = await getNodePolicy(req.workspaceId!, id)
    const { policies, runs, restores } = await nodeBackups(req.workspaceId!, id)
    return {
      support: { ...backupSupport(node, policy.allowedActions), minVersion: BACKUP_MIN_VERSION },
      policies: policies.map(serializePolicy),
      runs: runs.map(serializeRun),
      restores: restores.map(serializeRestore),
    }
  })

  app.post('/infra/nodes/:id/backups/policies', { preHandler: guards.admin, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = policyInput.parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireBackupSupport(req.workspaceId!, node)
    await loadDestination(req.workspaceId!, body.destinationId)
    checkPolicy(body.kind, body.target, body.cron)
    const [dup] = await db
      .select({ id: backupPolicies.id })
      .from(backupPolicies)
      .where(and(eq(backupPolicies.nodeId, id), eq(backupPolicies.name, body.name)))
      .limit(1)
    if (dup) throw errors.conflict('policy_exists', `A backup policy named ${body.name} already exists on this host`)
    const [row] = await db
      .insert(backupPolicies)
      .values({
        workspaceId: req.workspaceId!,
        nodeId: id,
        destinationId: body.destinationId,
        name: body.name,
        kind: body.kind,
        target: body.target,
        cron: body.cron,
        keepLast: body.keepLast ?? null,
        keepDays: body.keepDays ?? null,
        encryptTo: body.encryptTo ?? null,
        enabled: body.enabled,
        nextRunAt: body.enabled ? nextRun(body.cron) : null,
        createdBy: req.auth!.userId,
      })
      .returning()
    await audit(req, 'backup.policy_create', 'node', id, { policy: body.name, kind: body.kind, destinationId: body.destinationId })
    return reply.status(201).send(serializePolicy(row!))
  })

  app.patch('/infra/nodes/:id/backups/policies/:pid', { preHandler: guards.admin }, async (req) => {
    const { id, pid } = req.params as { id: string; pid: string }
    const body = policyInput.omit({ name: true }).partial().parse(req.body ?? {})
    await loadNode(req.workspaceId!, id)
    const current = await loadPolicy(req.workspaceId!, id, pid)
    if (body.destinationId) await loadDestination(req.workspaceId!, body.destinationId)
    const kind = body.kind ?? (current.kind as (typeof BACKUP_KINDS)[number])
    const target = body.target ?? (current.target as z.infer<typeof backupTarget>)
    const cron = body.cron ?? current.cron
    checkPolicy(kind, target, cron)
    const enabled = body.enabled ?? current.enabled
    const [row] = await db
      .update(backupPolicies)
      .set({
        ...(body.destinationId ? { destinationId: body.destinationId } : {}),
        kind,
        target,
        cron,
        ...(body.keepLast !== undefined ? { keepLast: body.keepLast } : {}),
        ...(body.keepDays !== undefined ? { keepDays: body.keepDays } : {}),
        ...(body.encryptTo !== undefined ? { encryptTo: body.encryptTo } : {}),
        enabled,
        nextRunAt: enabled ? nextRun(cron) : null,
      })
      .where(eq(backupPolicies.id, current.id))
      .returning()
    await audit(req, 'backup.policy_update', 'node', id, { policy: current.name })
    return serializePolicy(row!)
  })

  /** Deleting a policy keeps its runs and the objects they wrote: backups outlive the schedule. */
  app.delete('/infra/nodes/:id/backups/policies/:pid', { preHandler: guards.admin }, async (req, reply) => {
    const { id, pid } = req.params as { id: string; pid: string }
    const current = await loadPolicy(req.workspaceId!, id, pid)
    await db.update(backupPolicies).set({ enabled: false, nextRunAt: null }).where(eq(backupPolicies.id, current.id))
    await db.delete(backupPolicies).where(eq(backupPolicies.id, current.id))
    await audit(req, 'backup.policy_delete', 'node', id, { policy: current.name })
    return reply.status(204).send()
  })

  app.post('/infra/nodes/:id/backups/policies/:pid/run', { preHandler: guards.write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id, pid } = req.params as { id: string; pid: string }
    const node = await loadNode(req.workspaceId!, id)
    await requireBackupSupport(req.workspaceId!, node)
    const policy = await loadPolicy(req.workspaceId!, id, pid)
    const run = await startRun(app.redis, policy, 'manual', req.auth!.userId, req.ip)
    await audit(req, 'backup.run_now', 'node', id, { policy: policy.name, runId: run.id, status: run.status })
    return reply.status(202).send(serializeRun(run))
  })

  app.get('/infra/nodes/:id/backups/runs/:runId/download', { preHandler: guards.admin }, async (req) => {
    const { id, runId } = req.params as { id: string; runId: string }
    const run = await loadRun(req.workspaceId!, id, runId)
    const out = await downloadUrl(run)
    await audit(req, 'backup.download', 'node', id, { runId })
    return out
  })

  app.post('/infra/nodes/:id/backups/runs/:runId/restore', { preHandler: guards.admin, config: { requireIdempotency: true } }, async (req) => {
    const { id, runId } = req.params as { id: string; runId: string }
    const body = z.object({ confirm: z.string().max(100) }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireBackupSupport(req.workspaceId!, node)
    const run = await loadRun(req.workspaceId!, id, runId)
    return serializeRestore(await requestRestore(app.redis, actor(req), run, body.confirm))
  })

  app.post('/infra/nodes/:id/backups/restores/:rid/:decision', { preHandler: guards.admin }, async (req) => {
    const { id, rid, decision } = req.params as { id: string; rid: string; decision: string }
    if (decision !== 'approve' && decision !== 'reject') throw errors.notFound('route', decision)
    const body = z.object({ confirm: z.string().max(100).default('') }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    const restore = await loadRestore(req.workspaceId!, id, rid)
    const run = await loadRun(req.workspaceId!, id, restore.runId)
    if (decision === 'approve') await requireBackupSupport(req.workspaceId!, node)
    return serializeRestore(await decideRestore(app.redis, actor(req), restore, run, decision, body.confirm))
  })

  app.post('/infra/nodes/:id/backups/restores/:rid/swap', { preHandler: guards.admin }, async (req) => {
    const { id, rid } = req.params as { id: string; rid: string }
    const body = z.object({ confirm: z.string().max(100) }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireBackupSupport(req.workspaceId!, node)
    const restore = await loadRestore(req.workspaceId!, id, rid)
    const run = await loadRun(req.workspaceId!, id, restore.runId)
    return serializeRestore(await swapRestore(app.redis, actor(req), restore, run, body.confirm))
  })

  // ---- agent → plane -------------------------------------------------------------------------

  /** More part URLs for a run in progress — the dump's size is not known up front. */
  app.post('/infra/agent/backups/:runId/parts', async (req) => {
    const node = await authAgent(req)
    const { runId } = req.params as { runId: string }
    if (!z.string().uuid().safeParse(runId).success) throw errors.badRequest('invalid_run', 'runId must be a uuid')
    const body = z.object({ from: z.number().int().min(1).max(10_000), count: z.number().int().min(1).max(32).default(8) }).parse(req.body ?? {})
    return { parts: await agentPartUrls(node.id, runId, body.from, body.count) }
  })
}

function checkPolicy(kind: string, target: { database?: string; paths?: string[] }, cron: string) {
  if (kind === 'files' ? !target.paths : !target.database)
    throw errors.badRequest('invalid_target', kind === 'files' ? 'A files backup names the paths to copy' : 'A database backup names the database')
  if (!validCron(cron)) throw errors.badRequest('invalid_cron', 'A 5-field cron (UTC) that runs at most once an hour, e.g. "15 3 * * *"')
}
