import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { servicePriority } from '../../db/schema/shedding.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { loadNode } from '../infra/service.js'
import { evaluateNodeById } from './controller.js'
import {
  createPrioritySchema,
  eventQuerySchema,
  patchPrioritySchema,
  patchSheddingSettingsSchema,
  SERVICE_KINDS,
  SERVICE_TIERS,
} from './schemas.js'
import {
  assertDependenciesKnown,
  assertNoCycle,
  buildPlan,
  getSheddingSettings,
  getSheddingState,
  listPriorities,
  listSheddingEvents,
  loadPriority,
  putSheddingSettings,
  serializeEvent,
  serializePriority,
  serializeState,
  type PriorityRow,
} from './service.js'

/**
 * PLAN_2 P5 API. Reads Viewer+, priority-graph edits Editor+, and the two things
 * that change what the controller does on its own — the settings row and a manual
 * evaluation — are Admin+. Enabling shedding hands a robot permission to stop
 * services; that is not an editor-grade decision.
 */

const nodeQuerySchema = z.object({ nodeId: z.string().uuid().optional() })

export async function sheddingRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:infra')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:infra')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    nodeId: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'node',
      resourceId: nodeId,
      metadata,
      ip: req.ip,
    })

  /**
   * Validate the whole node's graph, not just the row being written: a cycle and a
   * dangling dependency are both properties of the graph, and neither is visible
   * from one row.
   */
  const assertGraphValid = (rows: PriorityRow[], replacement?: { id?: string; service: string; dependsOn: string[] }) => {
    const merged = rows
      .filter((r) => !replacement?.id || r.id !== replacement.id)
      .map((r) => ({ service: r.service, dependsOn: r.dependsOn as string[] }))
    if (replacement) merged.push({ service: replacement.service, dependsOn: replacement.dependsOn })
    assertDependenciesKnown(merged)
    assertNoCycle(merged)
  }

  // ---- capability discovery -------------------------------------------------------------

  app.get('/shedding/meta', { preHandler: read }, async () => ({ tiers: SERVICE_TIERS, kinds: SERVICE_KINDS }))

  // ---- priority graph -------------------------------------------------------------------

  app.get('/shedding/services', { preHandler: read }, async (req) => {
    const { nodeId } = nodeQuerySchema.parse(req.query)
    const rows = await listPriorities(req.workspaceId!, nodeId)
    return { items: rows.map(serializePriority) }
  })

  app.post('/shedding/services', { preHandler: write }, async (req, reply) => {
    const body = createPrioritySchema.parse(req.body)
    await loadNode(req.workspaceId!, body.nodeId)
    const existing = await listPriorities(req.workspaceId!, body.nodeId)
    if (existing.some((r) => r.service === body.service)) {
      throw errors.conflict('service_exists', `"${body.service}" already has a priority row on this node`)
    }
    assertGraphValid(existing, { service: body.service, dependsOn: body.dependsOn })
    const [row] = await db
      .insert(servicePriority)
      .values({
        workspaceId: req.workspaceId!,
        nodeId: body.nodeId,
        service: body.service,
        kind: body.kind,
        tier: body.tier,
        dependsOn: body.dependsOn,
        description: body.description,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('service priority insert failed')
    await audit(req, 'shedding.priority_create', row.nodeId, { service: row.service, tier: row.tier })
    return reply.status(201).send(serializePriority(row))
  })

  app.patch('/shedding/services/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchPrioritySchema.parse(req.body ?? {})
    const existing = await loadPriority(req.workspaceId!, id)
    const siblings = await listPriorities(req.workspaceId!, existing.nodeId)
    assertGraphValid(siblings, {
      id: existing.id,
      service: body.service ?? existing.service,
      dependsOn: body.dependsOn ?? (existing.dependsOn as string[]),
    })
    const [row] = await db
      .update(servicePriority)
      .set(body)
      .where(and(eq(servicePriority.id, id), eq(servicePriority.workspaceId, req.workspaceId!)))
      .returning()
    if (!row) throw errors.notFound('service priority', id)
    await audit(req, 'shedding.priority_update', row.nodeId, { service: row.service, fields: Object.keys(body) })
    return serializePriority(row)
  })

  app.delete('/shedding/services/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const existing = await loadPriority(req.workspaceId!, id)
    const siblings = await listPriorities(req.workspaceId!, existing.nodeId)
    // deleting a row that others depend on would leave dangling edges — refuse it
    // here rather than silently producing an unresolvable graph on the next tick
    const dependants = siblings.filter((r) => r.id !== id && (r.dependsOn as string[]).includes(existing.service))
    if (dependants.length > 0) {
      throw errors.conflict(
        'dependency_in_use',
        `${dependants.map((d) => `"${d.service}"`).join(', ')} still depend on "${existing.service}"`,
      )
    }
    await db.delete(servicePriority).where(and(eq(servicePriority.id, id), eq(servicePriority.workspaceId, req.workspaceId!)))
    await audit(req, 'shedding.priority_delete', existing.nodeId, { service: existing.service })
    return reply.status(204).send()
  })

  // ---- per-node settings / state / plan --------------------------------------------------

  app.get('/shedding/nodes/:nodeId/settings', { preHandler: read }, async (req) => {
    const { nodeId } = req.params as { nodeId: string }
    await loadNode(req.workspaceId!, nodeId)
    return getSheddingSettings(req.workspaceId!, nodeId)
  })

  app.put('/shedding/nodes/:nodeId/settings', { preHandler: admin }, async (req) => {
    const { nodeId } = req.params as { nodeId: string }
    const body = patchSheddingSettingsSchema.parse(req.body ?? {})
    await loadNode(req.workspaceId!, nodeId)
    const before = await getSheddingSettings(req.workspaceId!, nodeId)
    const settings = await putSheddingSettings(req.workspaceId!, nodeId, body, req.auth!.userId)
    // going live is the moment the controller becomes able to stop a service —
    // call it out rather than burying it in a list of changed field names
    await audit(req, 'shedding.settings_update', nodeId, {
      fields: Object.keys(body),
      enabled: settings.enabled,
      dryRun: settings.dryRun,
      wentLive: before.dryRun && settings.dryRun === false ? true : undefined,
    })
    return settings
  })

  app.get('/shedding/nodes/:nodeId/state', { preHandler: read }, async (req) => {
    const { nodeId } = req.params as { nodeId: string }
    await loadNode(req.workspaceId!, nodeId)
    return serializeState(await getSheddingState(req.workspaceId!, nodeId))
  })

  /** Shed order with blocked reasons — the priority editor's preview, and the tick's own view. */
  app.get('/shedding/nodes/:nodeId/plan', { preHandler: read }, async (req) => {
    const { nodeId } = req.params as { nodeId: string }
    await loadNode(req.workspaceId!, nodeId)
    const [rows, state] = await Promise.all([
      listPriorities(req.workspaceId!, nodeId),
      getSheddingState(req.workspaceId!, nodeId),
    ])
    return buildPlan(nodeId, rows, state.shed as never)
  })

  /**
   * Run one controller tick now. Admin+, and it bypasses the schedule, not the
   * guards: thresholds, dwell, kill-switch, and maintenance windows all still apply.
   */
  app.post('/shedding/nodes/:nodeId/evaluate', { preHandler: admin }, async (req) => {
    const { nodeId } = req.params as { nodeId: string }
    await loadNode(req.workspaceId!, nodeId)
    const outcome = await evaluateNodeById(req.workspaceId!, nodeId, { force: true })
    await audit(req, 'shedding.evaluate', nodeId, { outcome: outcome.action, reason: outcome.reason })
    return outcome
  })

  // ---- event log --------------------------------------------------------------------------

  app.get('/shedding/events', { preHandler: read }, async (req) => {
    const query = eventQuerySchema.parse(req.query)
    const rows = await listSheddingEvents(req.workspaceId!, query.nodeId, query.limit)
    return { items: rows.map(serializeEvent) }
  })
}
