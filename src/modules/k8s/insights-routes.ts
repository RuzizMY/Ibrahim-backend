import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { k8sCostRates } from '../../db/schema/k8s.js'
import { writeAudit } from '../../lib/audit.js'
import { capacityForecast } from './capacity.js'
import { clusterCost, loadCostRate } from './cost.js'
import { workloadInsights } from './insights.js'
import {
  createOwner,
  createOwnerSchema,
  deleteOwner,
  listOwners,
  listOwnersQuerySchema,
  serializeOwner,
  updateOwner,
  updateOwnerSchema,
} from './ownership.js'
import type { ClusterRow } from './service.js'

/**
 * docs/KUBE.md phase 5 + data enhancements — workload insights, cost
 * attribution, capacity forecast, ownership. Reads ride `read:k8s`; ownership
 * is editor work; a cost rate is admin, because it changes the number every
 * cost screen shows for the cluster. Every write is audited.
 */

const insightsQuerySchema = z.object({ namespace: z.string().max(63).optional() })
const forecastQuerySchema = z.object({ days: z.coerce.number().int().min(3).max(180).default(30) })
const costRateSchema = z
  .object({
    costPerCoreHour: z.number().min(0).max(100),
    costPerGibHour: z.number().min(0).max(100),
    currency: z.string().regex(/^[A-Z]{3}$/, 'a three-letter currency code').default('USD'),
  })
  .strict()

export function registerK8sInsightRoutes(
  app: FastifyInstance,
  guards: { read: preHandlerHookHandler[]; write: preHandlerHookHandler[]; admin: preHandlerHookHandler[] },
  clusterOf: (req: FastifyRequest) => Promise<ClusterRow>,
): void {
  const { read, write, admin } = guards

  app.get('/k8s/clusters/:id/workload-insights', { preHandler: read }, async (req) => {
    const q = insightsQuerySchema.parse(req.query)
    return workloadInsights(await clusterOf(req), q.namespace || undefined)
  })

  app.get('/k8s/clusters/:id/cost', { preHandler: read }, async (req) => clusterCost(app.redis, await clusterOf(req)))

  app.get('/k8s/clusters/:id/cost-rate', { preHandler: read }, async (req) => ({ rate: await loadCostRate((await clusterOf(req)).id) }))

  app.put('/k8s/clusters/:id/cost-rate', { preHandler: admin, config: { requireIdempotency: true } }, async (req) => {
    const cluster = await clusterOf(req)
    const body = costRateSchema.parse(req.body)
    await db
      .insert(k8sCostRates)
      .values({ clusterId: cluster.id, workspaceId: cluster.workspaceId, ...body, updatedBy: req.auth!.userId })
      .onConflictDoUpdate({ target: k8sCostRates.clusterId, set: { ...body, updatedBy: req.auth!.userId, updatedAt: new Date().toISOString() } })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'k8s.cost_rate_set',
      resourceType: 'k8s_cluster',
      resourceId: cluster.id,
      metadata: body,
      ip: req.ip,
    })
    return { rate: body }
  })

  app.delete('/k8s/clusters/:id/cost-rate', { preHandler: admin }, async (req, reply) => {
    const cluster = await clusterOf(req)
    await db.delete(k8sCostRates).where(eq(k8sCostRates.clusterId, cluster.id))
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'k8s.cost_rate_cleared',
      resourceType: 'k8s_cluster',
      resourceId: cluster.id,
      ip: req.ip,
    })
    return reply.code(204).send()
  })

  app.get('/k8s/clusters/:id/capacity/forecast', { preHandler: read }, async (req) => {
    const q = forecastQuerySchema.parse(req.query)
    return capacityForecast(await clusterOf(req), q.days)
  })

  // ---- ownership ----

  app.get('/k8s/owners', { preHandler: read }, async (req) => {
    const q = listOwnersQuerySchema.parse(req.query)
    return { items: (await listOwners(req.workspaceId!, q)).map(serializeOwner) }
  })

  app.post('/k8s/owners', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const body = createOwnerSchema.parse(req.body)
    const row = await createOwner(req.workspaceId!, req.auth!.userId, body)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'k8s.owner_create',
      resourceType: 'k8s_owner',
      resourceId: row.id,
      metadata: { clusterId: row.clusterId, namespace: row.namespace, kind: row.kind, name: row.name, team: row.team },
      ip: req.ip,
    })
    return reply.code(201).send(serializeOwner(row))
  })

  app.patch('/k8s/owners/:ownerId', { preHandler: write, config: { requireIdempotency: true } }, async (req) => {
    const { ownerId } = req.params as { ownerId: string }
    const patch = updateOwnerSchema.parse(req.body)
    const row = await updateOwner(req.workspaceId!, req.auth!.userId, ownerId, patch)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'k8s.owner_update',
      resourceType: 'k8s_owner',
      resourceId: row.id,
      metadata: { fields: Object.keys(patch) },
      ip: req.ip,
    })
    return serializeOwner(row)
  })

  app.delete('/k8s/owners/:ownerId', { preHandler: write }, async (req, reply) => {
    const { ownerId } = req.params as { ownerId: string }
    const row = await deleteOwner(req.workspaceId!, ownerId)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'k8s.owner_delete',
      resourceType: 'k8s_owner',
      resourceId: row.id,
      metadata: { namespace: row.namespace, kind: row.kind, name: row.name },
      ip: req.ip,
    })
    return reply.code(204).send()
  })
}
