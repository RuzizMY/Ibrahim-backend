import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { maintenanceWindows, remediationExecutions, remediationPolicies } from '../../db/schema/remediation.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, encodeCursor, toPage } from '../../lib/pagination.js'
import { getMemberRole } from '../../plugins/auth.js'
import { loadNode } from '../infra/service.js'
import { openStream } from '../realtime/routes.js'
import { remediationChannel } from './engine.js'
import { fanOut } from './runner.js'
import {
  createPolicySchema,
  createWindowSchema,
  patchPolicySchema,
  patchWindowSchema,
  runPolicyBodySchema,
  settingsSchema,
  STEP_ACTIONS,
  VERIFY_ACTIONS,
  type RemediationTarget,
} from './schemas.js'
import { enqueuePolicyRun, removePolicySchedule, syncPolicySchedule } from './scheduling.js'
import {
  getSettings,
  listExecutions,
  loadPolicy,
  resolveTargetNodes,
  serializeExecution,
  serializePolicy,
  serializeWindow,
  setKillSwitch,
  windowOpenAt,
} from './service.js'

/**
 * PLAN_2 P4 API. Reads Viewer+, policy writes Editor+, and the two things that
 * change what the fleet does on its own — the kill-switch and a manual run —
 * are Admin+. A policy is an automated-RCE definition; editing one is not a
 * viewer-grade operation and running one is not an editor-grade one.
 */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const executionQuerySchema = listQuerySchema.extend({
  policyId: z.string().uuid().optional(),
  nodeId: z.string().uuid().optional(),
  status: z.enum(['running', 'succeeded', 'failed', 'skipped', 'escalated']).optional(),
})

const previewBodySchema = z.object({ target: z.custom<RemediationTarget>() })

export async function remediationRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:infra')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:infra')]

  // live execution feed for the workspace — membership is the whole check
  app.realtime.registerAuthorizer('remediation', async (channel, ctx) => {
    const workspaceId = channel.slice('remediation:'.length)
    return (await getMemberRole(workspaceId, ctx.userId)) !== null
  })

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'remediation_policy',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- capability discovery ------------------------------------------------------------

  // the builder needs the action set without hardcoding a copy of protocol.ts
  app.get('/remediation/actions', { preHandler: read }, async () => ({
    stepActions: STEP_ACTIONS,
    verifyActions: VERIFY_ACTIONS,
  }))

  // ---- settings / kill-switch (§2.6) ----------------------------------------------------

  app.get('/remediation/settings', { preHandler: read }, async (req) => getSettings(req.workspaceId!))

  app.put('/remediation/settings', { preHandler: admin }, async (req) => {
    const body = settingsSchema.parse(req.body ?? {})
    const settings = await setKillSwitch(req.workspaceId!, body.killSwitch, req.auth!.userId, body.reason)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: body.killSwitch ? 'remediation.kill_switch_on' : 'remediation.kill_switch_off',
      resourceType: 'workspace',
      resourceId: req.workspaceId!,
      metadata: { reason: body.reason ?? null },
      ip: req.ip,
    })
    return settings
  })

  // ---- policies -------------------------------------------------------------------------

  app.get('/remediation/policies', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(remediationPolicies.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(remediationPolicies.createdAt, c.createdAt),
          and(eq(remediationPolicies.createdAt, c.createdAt), lt(remediationPolicies.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(remediationPolicies)
      .where(and(...conds))
      .orderBy(desc(remediationPolicies.createdAt), desc(remediationPolicies.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializePolicy), nextCursor: page.nextCursor }
  })

  app.post('/remediation/policies', { preHandler: write }, async (req, reply) => {
    const body = createPolicySchema.parse(req.body)
    const [row] = await db
      .insert(remediationPolicies)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        description: body.description,
        enabled: body.enabled,
        dryRun: body.dryRun,
        trigger: body.trigger,
        target: body.target,
        steps: body.steps,
        escalation: body.escalation,
        cooldownSeconds: body.cooldownSeconds,
        maxPerWindow: body.maxPerWindow,
        windowSeconds: body.windowSeconds,
        maxNodes: body.maxNodes,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('remediation policy insert failed')
    await syncPolicySchedule(row)
    await audit(req, 'remediation.policy_create', row.id, { name: row.name, dryRun: row.dryRun, trigger: row.trigger })
    return reply.status(201).send(serializePolicy(row))
  })

  app.get('/remediation/policies/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializePolicy(await loadPolicy(req.workspaceId!, id))
  })

  app.patch('/remediation/policies/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchPolicySchema.parse(req.body ?? {})
    const existing = await loadPolicy(req.workspaceId!, id)
    const patch: Partial<typeof remediationPolicies.$inferInsert> = {}
    for (const key of [
      'name',
      'description',
      'enabled',
      'dryRun',
      'trigger',
      'target',
      'steps',
      'escalation',
      'cooldownSeconds',
      'maxPerWindow',
      'windowSeconds',
      'maxNodes',
    ] as const) {
      if (body[key] !== undefined) (patch as Record<string, unknown>)[key] = body[key]
    }
    let row = existing
    if (Object.keys(patch).length > 0) {
      const [updated] = await db
        .update(remediationPolicies)
        .set(patch)
        .where(and(eq(remediationPolicies.id, id), eq(remediationPolicies.workspaceId, req.workspaceId!)))
        .returning()
      row = updated ?? existing
    }
    await syncPolicySchedule(row)
    // turning shadow mode off is the moment a policy becomes able to change a
    // host — call it out in the audit record rather than hiding it in `fields`
    await audit(req, 'remediation.policy_update', id, {
      fields: Object.keys(body),
      wentLive: existing.dryRun && row.dryRun === false ? true : undefined,
    })
    return serializePolicy(row)
  })

  app.delete('/remediation/policies/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const policy = await loadPolicy(req.workspaceId!, id)
    await removePolicySchedule(id)
    await db
      .delete(remediationPolicies)
      .where(and(eq(remediationPolicies.id, id), eq(remediationPolicies.workspaceId, req.workspaceId!)))
    await audit(req, 'remediation.policy_delete', id, { name: policy.name })
    return reply.status(204).send()
  })

  /** Which hosts this target resolves to right now — the builder's blast-radius preview. */
  app.post('/remediation/policies/preview-target', { preHandler: read }, async (req) => {
    const body = previewBodySchema.parse(req.body ?? {})
    const nodes = await resolveTargetNodes(req.workspaceId!, body.target)
    return { items: nodes.map((n) => ({ id: n.id, name: n.name, roleTags: n.roleTags, status: n.status })) }
  })

  /**
   * Run a policy now. Admin+ — a manual run bypasses the trigger, not the guards:
   * the kill-switch, maintenance windows, cooldown, and rate window all still apply
   * inside the engine.
   */
  app.post('/remediation/policies/:id/run', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = runPolicyBodySchema.parse(req.body ?? {})
    const policy = await loadPolicy(req.workspaceId!, id)
    const trigger = { kind: 'manual', actorId: req.auth!.userId }

    if (body.nodeId) {
      const node = await loadNode(req.workspaceId!, body.nodeId)
      const allowed = await resolveTargetNodes(req.workspaceId!, policy.target as RemediationTarget)
      if (!allowed.some((n) => n.id === node.id)) {
        throw errors.badRequest('node_not_targeted', "Node is not selected by this policy's target")
      }
      await enqueuePolicyRun({ policy, nodeId: node.id, trigger, dryRunOverride: body.dryRun })
      await audit(req, 'remediation.policy_run', id, { nodeId: node.id, dryRun: body.dryRun ?? policy.dryRun })
      return reply.status(202).send({ enqueued: 1 })
    }

    const enqueued = await fanOut(policy, trigger)
    await audit(req, 'remediation.policy_run', id, { nodes: enqueued, dryRun: policy.dryRun })
    return reply.status(202).send({ enqueued })
  })

  // ---- executions -------------------------------------------------------------------------

  app.get('/remediation/executions', { preHandler: read }, async (req) => {
    const query = executionQuerySchema.parse(req.query)
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined
    const rows = await listExecutions(req.workspaceId!, {
      policyId: query.policyId,
      nodeId: query.nodeId,
      status: query.status,
      limit: query.limit + 1,
      cursor: cursor ? { startedAt: cursor.createdAt, id: cursor.id } : undefined,
    })
    const items = rows.slice(0, query.limit)
    const last = items[items.length - 1]
    return {
      items: items.map(serializeExecution),
      nextCursor:
        rows.length > query.limit && last ? encodeCursor({ id: last.id, createdAt: last.startedAt }) : null,
    }
  })

  app.get('/remediation/executions/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(remediationExecutions)
      .where(and(eq(remediationExecutions.id, id), eq(remediationExecutions.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('remediation execution', id)
    return serializeExecution(row)
  })

  // live: started → finished/skipped for every policy in the workspace
  app.get('/remediation/stream', { preHandler: read }, async (req, reply) => {
    await openStream(app, req, reply, remediationChannel(req.workspaceId!))
  })

  // ---- maintenance windows -----------------------------------------------------------------

  app.get('/remediation/windows', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(maintenanceWindows)
      .where(eq(maintenanceWindows.workspaceId, req.workspaceId!))
      .orderBy(desc(maintenanceWindows.createdAt))
    const now = new Date()
    return { items: rows.map((row) => ({ ...serializeWindow(row), open: row.enabled && windowOpenAt(row, now) })) }
  })

  app.post('/remediation/windows', { preHandler: write }, async (req, reply) => {
    const body = createWindowSchema.parse(req.body)
    const [row] = await db
      .insert(maintenanceWindows)
      .values({ workspaceId: req.workspaceId!, ...body, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('maintenance window insert failed')
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'remediation.window_create',
      resourceType: 'maintenance_window',
      resourceId: row.id,
      metadata: { name: row.name, cron: row.cron },
      ip: req.ip,
    })
    return reply.status(201).send(serializeWindow(row))
  })

  app.patch('/remediation/windows/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchWindowSchema.parse(req.body ?? {})
    const [row] = await db
      .update(maintenanceWindows)
      .set(body)
      .where(and(eq(maintenanceWindows.id, id), eq(maintenanceWindows.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.notFound('maintenance window', id)
    return serializeWindow(row)
  })

  app.delete('/remediation/windows/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const rows = await db
      .delete(maintenanceWindows)
      .where(and(eq(maintenanceWindows.id, id), eq(maintenanceWindows.workspaceId, req.workspaceId!)))
      .returning({ id: maintenanceWindows.id })
    if (rows.length === 0) throw errors.notFound('maintenance window', id)
    return reply.status(204).send()
  })
}
