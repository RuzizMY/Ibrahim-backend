import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules } from '../../db/schema/alerts.js'
import { slos } from '../../db/schema/observe.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { createAlertRule } from '../alerts/create.js'
import { parseDuration, type AlertCondition } from '../alerts/schemas.js'
import { loadService } from '../observe/service.js'
import {
  BURN_RATE_TIERS,
  createSloAlertsSchema,
  createSloSchema,
  historyQuerySchema,
  listSlosQuerySchema,
  patchSloSchema,
  type BurnRateTier,
  type SliConfig,
} from './schemas.js'
import { assertSliMapped, burnRateThreshold, getSloHistory, getSloStatus, loadSlo, type SloRow } from './service.js'

/** P4 — SLO objects, their error budget, and the burn-rate alert rules built on them. */

const serialize = (row: SloRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  serviceId: row.serviceId,
  name: row.name,
  description: row.description,
  sli: row.sli,
  objectivePct: row.objectivePct,
  windowDays: row.windowDays,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

type RuleRef = { id: string; name: string; condition: unknown; labels: unknown }

/** Alert rules whose condition reads this SLO. */
async function rulesForSlo(workspaceId: string, sloId: string): Promise<RuleRef[]> {
  const rows = await db
    .select({ id: alertRules.id, name: alertRules.name, condition: alertRules.condition, labels: alertRules.labels })
    .from(alertRules)
    .where(eq(alertRules.workspaceId, workspaceId))
  return rows.filter((r) => {
    const query = (r.condition as AlertCondition).query
    return query.kind === 'slo' && query.sloId === sloId
  })
}

const ruleTier = (rule: RuleRef): BurnRateTier | null => {
  const tier = (rule.labels as Record<string, unknown> | null)?.sloTier
  return typeof tier === 'string' && tier in BURN_RATE_TIERS ? (tier as BurnRateTier) : null
}

const tierThreshold = (tier: BurnRateTier, windowDays: number): number => {
  const t = BURN_RATE_TIERS[tier]
  return burnRateThreshold(t.budgetPct, windowDays, parseDuration(t.longWindow))
}

export async function sloRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:observe')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:observe')]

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
      resourceType: 'slo',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  const assertNameFree = async (workspaceId: string, name: string, excludeId?: string) => {
    const [clash] = await db
      .select({ id: slos.id })
      .from(slos)
      .where(and(eq(slos.workspaceId, workspaceId), eq(slos.name, name)))
      .limit(1)
    if (clash && clash.id !== excludeId) throw errors.conflict('slo_name_taken', `An SLO named "${name}" already exists`)
  }

  app.get('/slos', { preHandler: read }, async (req) => {
    const query = listSlosQuerySchema.parse(req.query)
    const conds = [eq(slos.workspaceId, req.workspaceId!)]
    if (query.serviceId) conds.push(eq(slos.serviceId, query.serviceId))
    const rows = await db
      .select()
      .from(slos)
      .where(and(...conds))
      .orderBy(desc(slos.createdAt))
    return { items: rows.map(serialize) }
  })

  app.post('/slos', { preHandler: write }, async (req, reply) => {
    const body = createSloSchema.parse(req.body)
    const service = await loadService(req.workspaceId!, body.serviceId)
    assertSliMapped(service, body.sli)
    await assertNameFree(req.workspaceId!, body.name)
    const [row] = await db
      .insert(slos)
      .values({
        workspaceId: req.workspaceId!,
        serviceId: service.id,
        name: body.name,
        description: body.description,
        sli: body.sli,
        objectivePct: body.objectivePct,
        windowDays: body.windowDays,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('slo insert failed')
    await audit(req, 'slo.create', row.id, { name: row.name, serviceId: row.serviceId, objectivePct: row.objectivePct })
    return reply.status(201).send(serialize(row))
  })

  app.get('/slos/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serialize(await loadSlo(req.workspaceId!, id))
  })

  app.patch('/slos/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchSloSchema.parse(req.body)
    const existing = await loadSlo(req.workspaceId!, id)
    if (body.sli) assertSliMapped(await loadService(req.workspaceId!, existing.serviceId), body.sli as SliConfig)
    if (body.name && body.name !== existing.name) await assertNameFree(req.workspaceId!, body.name, id)
    if (Object.keys(body).length === 0) return serialize(existing)
    const [row] = await db
      .update(slos)
      .set(body)
      .where(and(eq(slos.id, id), eq(slos.workspaceId, req.workspaceId!)))
      .returning()
    const updated = row ?? existing
    // a generated tier's threshold is a function of the window; keep it saying "N% of the budget"
    if (updated.windowDays !== existing.windowDays) {
      for (const rule of await rulesForSlo(req.workspaceId!, id)) {
        const tier = ruleTier(rule)
        if (!tier) continue
        await db
          .update(alertRules)
          .set({ condition: { ...(rule.condition as AlertCondition), threshold: tierThreshold(tier, updated.windowDays) } })
          .where(eq(alertRules.id, rule.id))
      }
    }
    await audit(req, 'slo.update', id, { fields: Object.keys(body) })
    return serialize(updated)
  })

  app.delete('/slos/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const slo = await loadSlo(req.workspaceId!, id)
    // a rule over a deleted SLO would eval-error forever; refuse and name it, as a rule
    // used by a composite is refused
    const rules = await rulesForSlo(req.workspaceId!, id)
    if (rules.length) {
      throw errors.conflict(
        'slo_in_use',
        `Used by alert rule${rules.length === 1 ? '' : 's'}: ${rules.map((r) => r.name).join(', ')}`,
        { ruleIds: rules.map((r) => r.id) },
      )
    }
    await db.delete(slos).where(and(eq(slos.id, id), eq(slos.workspaceId, req.workspaceId!)))
    await audit(req, 'slo.delete', id, { name: slo.name })
    return reply.status(204).send()
  })

  // ---- error budget ---------------------------------------------------------------

  app.get('/slos/:id/status', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return getSloStatus(await loadSlo(req.workspaceId!, id))
  })

  app.get('/slos/:id/history', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = historyQuerySchema.parse(req.query)
    return getSloHistory(await loadSlo(req.workspaceId!, id), query.buckets)
  })

  // ---- burn-rate alerts -----------------------------------------------------------

  app.get('/slos/:id/alerts', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadSlo(req.workspaceId!, id)
    const rules = await rulesForSlo(req.workspaceId!, id)
    return { items: rules.map((r) => ({ id: r.id, name: r.name, tier: ruleTier(r), condition: r.condition })) }
  })

  /**
   * Create the recommended multi-window burn-rate rules. Each is an ordinary alert
   * rule — created through `createAlertRule`, so the role gate, reference checks and
   * audit row are the ones every rule gets. A tier that already has a rule is left
   * alone, so calling this twice does not page twice.
   */
  app.post('/slos/:id/alerts', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = createSloAlertsSchema.parse(req.body ?? {})
    const slo = await loadSlo(req.workspaceId!, id)
    const existing = new Map(
      (await rulesForSlo(req.workspaceId!, id)).flatMap((r) => {
        const tier = ruleTier(r)
        return tier ? [[tier, r] as const] : []
      }),
    )
    const created: Array<{ id: string; name: string; tier: BurnRateTier }> = []
    const skipped: Array<{ id: string; name: string; tier: BurnRateTier }> = []
    for (const tier of new Set(body.tiers)) {
      const prior = existing.get(tier)
      if (prior) {
        skipped.push({ id: prior.id, name: prior.name, tier })
        continue
      }
      const t = BURN_RATE_TIERS[tier]
      const threshold = tierThreshold(tier, slo.windowDays)
      const rule = await createAlertRule(
        { workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip },
        {
          name: `${slo.name} — ${tier} burn`,
          description: `${t.budgetPct}% of the ${slo.windowDays}d error budget spent within ${t.longWindow} (burn rate > ${threshold}×, confirmed over ${t.shortWindow}).`,
          severity: t.severity,
          enabled: true,
          condition: {
            query: { kind: 'slo', sloId: slo.id, check: 'burn-rate', longWindow: t.longWindow, shortWindow: t.shortWindow },
            operator: '>',
            threshold,
            forDuration: '0s',
            evaluateEvery: t.evaluateEvery,
            ...(body.openIncident ? { openIncident: true } : {}),
          },
          channels: body.channels,
          escalation: null,
          labels: { sloId: slo.id, sloTier: tier, serviceId: slo.serviceId },
          autoResolve: true,
        },
      )
      created.push({ id: rule.id, name: rule.name, tier })
    }
    return reply.status(created.length ? 201 : 200).send({ created, skipped })
  })
}
