import { createHash } from 'node:crypto'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { hostProcesses } from '../../db/schema/infra.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { awaitCommandResult, issueCommand } from './command-service.js'
import { requireActions, type Approval } from './host-web.js'
import { canonicalJson } from './protocol.js'
import { loadNode } from './service.js'

/**
 * docs/BARE_HOST.md W4 — processes on a host without a pipeline: a command run as a
 * systemd unit, as a non-root user (agent-go/processes.go).
 *
 * A start command is arbitrary code, so this is DUAL CONTROL in the shape the agent
 * deploy target already uses: somebody saves the process, a different admin approves the
 * exact {name, user, cwd, command, env} they see (its hash), and approving is what sends
 * it — as requested by the author, approved by the admin. Any later edit leaves the
 * approval in place but no longer matching, so nothing changes on the host until it is
 * approved again. Start/stop/restart/remove run nothing new and are not dual control.
 *
 * The hash covers env VALUES as well as keys (the plan said keys): a value like
 * NODE_OPTIONS=--require /tmp/x.js is code, and an approval must not survive it changing.
 * Values are stored in the clear — the UI says they are not for secrets.
 */

const PROCESS_WAIT_SECONDS = 60
const nameRe = /^[a-z0-9][a-z0-9-]{0,27}$/
const WORK_ROOTS = ['/srv/www', '/var/www', '/srv/ibrahim']

const cwdSchema = z
  .string()
  .max(255)
  .regex(/^\/[A-Za-z0-9._/-]+$/, 'an absolute path of letters, digits, . _ - /')
  .refine((p) => !p.split('/').some((s) => s === '.' || s === '..') && !p.endsWith('/') && !p.includes('//'), 'a clean path')
  .refine((p) => WORK_ROOTS.some((b) => p.startsWith(`${b}/`)), `under ${WORK_ROOTS.join(', ')}`)

const envSchema = z
  .record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/, 'KEY in capitals, digits and _'), z.string().max(4096).regex(/^[^\n\r\0]*$/, 'one line'))
  .refine((e) => Object.keys(e).length <= 64, 'at most 64 variables')

const createSchema = z.object({
  name: z.string().regex(nameRe, 'lowercase letters, digits and -, up to 28'),
  user: z
    .string()
    .regex(/^[a-z_][a-z0-9_-]{0,31}$/)
    .refine((u) => u !== 'root', 'never root')
    .optional(),
  cwd: cwdSchema,
  command: z.string().trim().min(1).max(4096),
  env: envSchema.default({}),
})
const updateSchema = createSchema.omit({ name: true }).partial()

type Row = typeof hostProcesses.$inferSelect

export const processHash = (r: Pick<Row, 'name' | 'user' | 'cwd' | 'command' | 'env'>) =>
  createHash('sha256')
    .update(canonicalJson({ name: r.name, user: r.user ?? null, cwd: r.cwd, command: r.command, env: r.env ?? {} }))
    .digest('hex')

function serialize(row: Row) {
  const approval = row.approval as Approval | null
  const hash = processHash(row)
  return {
    id: row.id,
    nodeId: row.nodeId,
    name: row.name,
    user: row.user ?? `web-${row.name}`,
    userSet: Boolean(row.user),
    cwd: row.cwd,
    command: row.command,
    env: row.env as Record<string, string>,
    hash,
    approved: approval?.hash === hash,
    approvedBy: approval?.approvedBy ?? null,
    approvedAt: approval?.approvedAt ?? null,
    editedBy: row.updatedBy,
    inSync: row.appliedHash === hash,
    status: row.status,
    lastError: row.lastError,
    appliedAt: row.appliedAt,
    updatedAt: row.updatedAt,
  }
}

async function loadProcess(workspaceId: string, nodeId: string, pid: string): Promise<Row> {
  if (!z.string().uuid().safeParse(pid).success) throw errors.notFound('process', pid)
  const [row] = await db
    .select()
    .from(hostProcesses)
    .where(and(eq(hostProcesses.id, pid), eq(hostProcesses.nodeId, nodeId), eq(hostProcesses.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('process', pid)
  return row
}

interface ProcessAnswer {
  state?: { active?: string; sub?: string }
  log?: string[]
}

export function registerProcessRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; write: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
): void {
  const audit = (req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string }, action: string, nodeId: string, metadata: Record<string, unknown>) =>
    writeAudit({ workspaceId: req.workspaceId!, actorId: req.auth!.userId, action, resourceType: 'node', resourceId: nodeId, metadata, ip: req.ip })

  /** Send the approved definition; the result decides the row's status. */
  async function send(req: { workspaceId?: string | null; ip: string }, row: Row, approval: Approval) {
    const { row: cmd } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: row.nodeId,
      action: 'host-process',
      params: {
        name: row.name,
        ...(row.user ? { user: row.user } : {}),
        cwd: row.cwd,
        command: row.command,
        env: row.env,
      },
      // requested by whoever wrote it, approved by the admin who read it
      actor: { type: 'user', id: row.updatedBy ?? row.createdBy },
      approvedBy: approval.approvedBy,
      timeoutMs: PROCESS_WAIT_SECONDS * 1000,
      ip: req.ip,
      fromHostRoute: true,
    })
    const res = await awaitCommandResult(cmd.id, PROCESS_WAIT_SECONDS + 5)
    let answer: ProcessAnswer = {}
    try {
      answer = JSON.parse(res.stdout) as ProcessAnswer
    } catch {
      /* a refusal has no JSON */
    }
    const now = new Date().toISOString()
    const status = res.status === 'ok' ? 'applied' : res.status === 'timeout' ? 'unknown' : 'failed'
    // a unit that does not stay up is written (so it can be inspected) but reported failed
    const lastError =
      status === 'applied'
        ? null
        : res.status === 'timeout'
          ? 'The agent has not answered yet; the approved process is queued.'
          : answer.log?.length
            ? `The process did not stay running (${answer.state?.active ?? 'unknown'}):\n${answer.log.slice(-15).join('\n')}`
            : res.stderr || res.status
    const written = res.status === 'ok' || Boolean(answer.state)
    const [updated] = await db
      .update(hostProcesses)
      .set({
        approval,
        status,
        lastError,
        ...(written ? { appliedHash: approval.hash, appliedAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(hostProcesses.id, row.id))
      .returning()
    return updated!
  }

  app.get('/infra/nodes/:id/web/processes', { preHandler: guards.read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadNode(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(hostProcesses)
      .where(and(eq(hostProcesses.nodeId, id), eq(hostProcesses.workspaceId, req.workspaceId!)))
      .orderBy(hostProcesses.name)
    return { items: rows.map(serialize) }
  })

  /** Save a draft. Nothing reaches the host until a second admin approves it. */
  app.post('/infra/nodes/:id/web/processes', { preHandler: guards.write, config: { requireIdempotency: true } }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createSchema.parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireActions(req.workspaceId!, node, ['host-process', 'host-process-control'])
    const [exists] = await db
      .select({ id: hostProcesses.id })
      .from(hostProcesses)
      .where(and(eq(hostProcesses.nodeId, id), eq(hostProcesses.name, body.name)))
      .limit(1)
    if (exists) throw errors.conflict('process_exists', `A process named ${body.name} already exists on this host`)
    const [row] = await db
      .insert(hostProcesses)
      .values({
        workspaceId: req.workspaceId!,
        nodeId: id,
        name: body.name,
        user: body.user ?? null,
        cwd: body.cwd,
        command: body.command,
        env: body.env,
        status: 'draft',
        createdBy: req.auth!.userId,
        updatedBy: req.auth!.userId,
      })
      .returning()
    await audit(req, 'node.process_create', id, { process: body.name, hash: processHash(row!) })
    return reply.status(201).send(serialize(row!))
  })

  /** Edit. The stored approval stays but stops matching: the host keeps the approved version. */
  app.patch('/infra/nodes/:id/web/processes/:pid', { preHandler: guards.write }, async (req) => {
    const { id, pid } = req.params as { id: string; pid: string }
    const body = updateSchema.parse(req.body ?? {})
    await loadNode(req.workspaceId!, id)
    const current = await loadProcess(req.workspaceId!, id, pid)
    const [row] = await db
      .update(hostProcesses)
      .set({
        ...(body.user !== undefined ? { user: body.user ?? null } : {}),
        ...(body.cwd !== undefined ? { cwd: body.cwd } : {}),
        ...(body.command !== undefined ? { command: body.command } : {}),
        ...(body.env !== undefined ? { env: body.env } : {}),
        updatedBy: req.auth!.userId,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(hostProcesses.id, current.id))
      .returning()
    await audit(req, 'node.process_edit', id, { process: current.name, hash: processHash(row!) })
    return serialize(row!)
  })

  /**
   * A second admin approves exactly what they read (the hash they send must match) and
   * that sends it. The admin who last edited it cannot approve it.
   */
  app.post('/infra/nodes/:id/web/processes/:pid/approve', { preHandler: guards.admin }, async (req) => {
    const { id, pid } = req.params as { id: string; pid: string }
    const body = z.object({ hash: z.string().length(64) }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireActions(req.workspaceId!, node, ['host-process', 'host-process-control'])
    const current = await loadProcess(req.workspaceId!, id, pid)
    const hash = processHash(current)
    if (body.hash !== hash) throw errors.conflict('process_changed', 'The process changed since you read it — review it again')
    if (current.updatedBy === req.auth!.userId)
      throw errors.conflict('approval_self', 'Somebody other than the person who last edited it must approve it')
    const approval: Approval = { approvedBy: req.auth!.userId, approvedAt: new Date().toISOString(), hash }
    const row = await send(req, current, approval)
    await audit(req, 'node.process_approve', id, { process: current.name, hash, author: current.updatedBy, status: row.status })
    return serialize(row)
  })

  /** Send the approved definition again (after `unknown`, or after a reboot lost it). */
  app.post('/infra/nodes/:id/web/processes/:pid/apply', { preHandler: guards.write }, async (req) => {
    const { id, pid } = req.params as { id: string; pid: string }
    const node = await loadNode(req.workspaceId!, id)
    await requireActions(req.workspaceId!, node, ['host-process', 'host-process-control'])
    const current = await loadProcess(req.workspaceId!, id, pid)
    const approval = current.approval as Approval | null
    if (!approval || approval.hash !== processHash(current))
      throw errors.conflict('approval_required', 'This version of the process has not been approved by a second admin')
    return serialize(await send(req, current, approval))
  })

  /** start · stop · restart · remove — runs nothing that was not approved. */
  app.post('/infra/nodes/:id/web/processes/:pid/control', { preHandler: guards.write }, async (req) => {
    const { id, pid } = req.params as { id: string; pid: string }
    const body = z.object({ op: z.enum(['start', 'stop', 'restart']) }).parse(req.body ?? {})
    const node = await loadNode(req.workspaceId!, id)
    await requireActions(req.workspaceId!, node, ['host-process-control'])
    const current = await loadProcess(req.workspaceId!, id, pid)
    if (!current.appliedHash) throw errors.conflict('not_applied', 'This process has never been approved and applied')
    const { row: cmd } = await issueCommand({
      redis: app.redis,
      workspaceId: req.workspaceId!,
      nodeId: id,
      action: 'host-process-control',
      params: { name: current.name, op: body.op },
      actor: { type: 'user', id: req.auth!.userId },
      timeoutMs: 60_000,
      ip: req.ip,
    })
    const res = await awaitCommandResult(cmd.id, 65)
    await audit(req, 'node.process_control', id, { process: current.name, op: body.op, status: res.status })
    let answer: ProcessAnswer = {}
    try {
      answer = JSON.parse(res.stdout) as ProcessAnswer
    } catch {
      /* none */
    }
    if (res.status !== 'ok' && !answer.state) throw errors.conflict('process_control_failed', res.stderr || res.status)
    return { ok: res.status === 'ok', state: answer.state ?? null, log: answer.log ?? [] }
  })

  app.delete('/infra/nodes/:id/web/processes/:pid', { preHandler: guards.write }, async (req, reply) => {
    const { id, pid } = req.params as { id: string; pid: string }
    const node = await loadNode(req.workspaceId!, id)
    const current = await loadProcess(req.workspaceId!, id, pid)
    if (current.appliedHash) {
      await requireActions(req.workspaceId!, node, ['host-process-control'])
      const { row: cmd } = await issueCommand({
        redis: app.redis,
        workspaceId: req.workspaceId!,
        nodeId: id,
        action: 'host-process-control',
        params: { name: current.name, op: 'remove' },
        actor: { type: 'user', id: req.auth!.userId },
        timeoutMs: 60_000,
        ip: req.ip,
      })
      const res = await awaitCommandResult(cmd.id, 65)
      if (res.status !== 'ok') throw errors.conflict('process_remove_failed', res.stderr || `the agent answered ${res.status}`)
    }
    await db.delete(hostProcesses).where(eq(hostProcesses.id, current.id))
    await audit(req, 'node.process_delete', id, { process: current.name })
    return reply.status(204).send()
  })
}
