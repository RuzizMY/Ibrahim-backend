import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, asc, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { machineHistory, machineInstances, stateMachines } from '../../db/schema/state-machines.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { createInstance, deliverEvent } from './engine.js'
import {
  createInstanceSchema,
  createMachineSchema,
  definitionSchema,
  deliverEventSchema,
  ingressEventSchema,
  patchMachineSchema,
  type MachineDefinition,
} from './schemas.js'
import {
  hashMachineToken,
  loadInstance,
  loadMachine,
  newMachineToken,
  uniqueSlug,
  validateActionRefs,
  validateDefinition,
  type InstanceRow,
  type MachineRow,
} from './service.js'

/** State machine CRUD + instances + event ingress (§17.2). Reads Viewer+, writes Editor+. */

const listQuerySchema = z.object({
  status: z.enum(['active', 'paused']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const instancesQuerySchema = z.object({
  state: z.string().max(120).optional(),
  status: z.enum(['running', 'completed', 'failed']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const serializeMachine = (row: MachineRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  slug: row.slug,
  name: row.name,
  description: row.description,
  definition: row.definition,
  layout: row.layout,
  status: row.status,
  autoCreateInstances: row.autoCreateInstances,
  webhookUrl: `${config.PUBLIC_URL}/api/v1/hooks/state-machines/${row.webhookToken}`,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeInstance = (row: InstanceRow) => ({
  id: row.id,
  machineId: row.machineId,
  businessKey: row.businessKey,
  currentState: row.currentState,
  context: row.context,
  status: row.status,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeHistory = (row: typeof machineHistory.$inferSelect) => ({
  id: row.id,
  kind: row.kind,
  from: row.fromState,
  to: row.toState,
  event: row.event,
  at: row.createdAt,
  payload: row.payload,
  transitionId: row.transitionId,
  conditionsEvaluated: row.conditionsEvaluated,
  actionsRun: (row.actions as unknown[]).map((action, i) => ({
    index: i,
    action,
    result: (row.actionsResult as Record<string, unknown>)[String(i)] ?? null,
  })),
})

export async function stateMachineRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:state-machines')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:state-machines')]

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
      resourceType: 'state_machine',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- definitions (task 1) ---------------------------------------------------

  app.get('/state-machines', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(stateMachines.workspaceId, req.workspaceId!)]
    if (query.status) conds.push(eq(stateMachines.status, query.status))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(stateMachines.createdAt, c.createdAt), and(eq(stateMachines.createdAt, c.createdAt), lt(stateMachines.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(stateMachines)
      .where(and(...conds))
      .orderBy(desc(stateMachines.createdAt), desc(stateMachines.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeMachine), nextCursor: page.nextCursor }
  })

  app.post('/state-machines', { preHandler: write }, async (req, reply) => {
    const body = createMachineSchema.parse(req.body)
    const token = newMachineToken()
    const [row] = await db
      .insert(stateMachines)
      .values({
        workspaceId: req.workspaceId!,
        slug: await uniqueSlug(req.workspaceId!, body.name),
        name: body.name,
        description: body.description,
        definition: body.definition,
        layout: body.layout,
        status: body.status,
        autoCreateInstances: body.autoCreateInstances,
        webhookToken: token,
        webhookTokenHash: hashMachineToken(token),
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('state machine insert failed')
    await audit(req, 'state_machine.create', row.id, { name: row.name })
    return reply.status(201).send(serializeMachine(row))
  })

  app.get('/state-machines/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeMachine(await loadMachine(req.workspaceId!, id))
  })

  app.patch('/state-machines/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchMachineSchema.parse(req.body)
    const existing = await loadMachine(req.workspaceId!, id)

    const patch: Partial<typeof stateMachines.$inferInsert> = { ...body }
    if (body.name && body.name !== existing.name) {
      patch.slug = await uniqueSlug(req.workspaceId!, body.name, existing.id)
    }
    if (Object.keys(patch).length === 0) return serializeMachine(existing)

    const [row] = await db
      .update(stateMachines)
      .set(patch)
      .where(and(eq(stateMachines.id, id), eq(stateMachines.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'state_machine.update', id, { fields: Object.keys(body) })
    return serializeMachine(row ?? existing)
  })

  app.delete('/state-machines/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadMachine(req.workspaceId!, id)
    await db.delete(machineHistory).where(eq(machineHistory.machineId, id))
    await db.delete(machineInstances).where(eq(machineInstances.machineId, id))
    await db.delete(stateMachines).where(and(eq(stateMachines.id, id), eq(stateMachines.workspaceId, req.workspaceId!)))
    await audit(req, 'state_machine.delete', id)
    return reply.status(204).send()
  })

  // structural + referential checks — { ok, errors } (§17.2)
  app.post('/state-machines/:id/validate', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const machine = await loadMachine(req.workspaceId!, id)
    const def = definitionSchema.parse(machine.definition) as MachineDefinition
    const errs = [...validateDefinition(def), ...(await validateActionRefs(req.workspaceId!, def))]
    return { ok: errs.length === 0, errors: errs }
  })

  // ---- instances (task 2) --------------------------------------------------------

  app.post('/state-machines/:id/instances', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createInstanceSchema.parse(req.body)
    const machine = await loadMachine(req.workspaceId!, id)
    const instance = await createInstance(machine, body)
    return reply.status(201).send(serializeInstance(instance))
  })

  app.get('/state-machines/:id/instances', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadMachine(req.workspaceId!, id)
    const query = instancesQuerySchema.parse(req.query)
    const conds = [eq(machineInstances.machineId, id), eq(machineInstances.workspaceId, req.workspaceId!)]
    if (query.state) conds.push(eq(machineInstances.currentState, query.state))
    if (query.status) conds.push(eq(machineInstances.status, query.status))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(machineInstances.createdAt, c.createdAt),
          and(eq(machineInstances.createdAt, c.createdAt), lt(machineInstances.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(machineInstances)
      .where(and(...conds))
      .orderBy(desc(machineInstances.createdAt), desc(machineInstances.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeInstance), nextCursor: page.nextCursor }
  })

  app.get('/instances/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const instance = await loadInstance(req.workspaceId!, id)
    const history = await db
      .select()
      .from(machineHistory)
      .where(eq(machineHistory.instanceId, id))
      .orderBy(asc(machineHistory.createdAt), asc(machineHistory.id))
    return { ...serializeInstance(instance), history: history.map(serializeHistory) }
  })

  app.post('/instances/:id/events', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = deliverEventSchema.parse(req.body)
    const instance = await loadInstance(req.workspaceId!, id)
    const machine = await loadMachine(req.workspaceId!, instance.machineId)
    const result = await deliverEvent(machine, instance.id, body.event, body.payload)
    return {
      transitioned: result.transitioned,
      from: result.from,
      to: result.to,
      historyId: result.history.id,
      instance: serializeInstance(result.instance),
    }
  })

  // ---- external event ingress (§17.2) — no session, token auth, rate-limited (§22.8)

  app.post(
    '/hooks/state-machines/:machineToken',
    {
      config: {
        rateLimit: {
          max: 240,
          timeWindow: '1 minute',
          keyGenerator: (req: { params?: unknown }) =>
            `smh:${(req.params as { machineToken?: string })?.machineToken ?? 'none'}`,
        },
      },
    },
    async (req) => {
      const { machineToken } = req.params as { machineToken: string }
      // constant-time in effect: lookup is by sha256 digest, never by raw token
      const [machine] = await db
        .select()
        .from(stateMachines)
        .where(eq(stateMachines.webhookTokenHash, hashMachineToken(machineToken)))
        .limit(1)
      if (!machine) throw errors.notFound('state machine hook')
      if (machine.status !== 'active') throw errors.conflict('machine_paused', 'State machine is paused and rejects events')

      const body = ingressEventSchema.parse(req.body)
      let [instance] = await db
        .select()
        .from(machineInstances)
        .where(and(eq(machineInstances.machineId, machine.id), eq(machineInstances.businessKey, body.businessKey)))
        .limit(1)
      if (!instance) {
        if (!machine.autoCreateInstances) throw errors.notFound('machine instance', body.businessKey)
        instance = await createInstance(machine, { businessKey: body.businessKey })
      }
      const result = await deliverEvent(machine, instance.id, body.event, body.payload)
      return {
        transitioned: result.transitioned,
        from: result.from,
        to: result.to,
        instanceId: result.instance.id,
        currentState: result.instance.currentState,
      }
    },
  )
}
