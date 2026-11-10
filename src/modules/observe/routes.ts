import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { listScope } from '../teams/list-scope.js'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { monitoredServices, slos } from '../../db/schema/observe.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import {
  createServiceSchema,
  eventsQuerySchema,
  metricKeySchema,
  metricsBatchQuerySchema,
  metricsQuerySchema,
  normalizeDashboard,
  normalizeMapping,
  patchServiceSchema,
  scrapeSchema,
  summaryQuerySchema,
  unmappedPanelKeys,
  EMPTY_DASHBOARD,
  MAX_BATCH_METRICS,
  type DashboardConfig,
  type MetricDef,
  type ScrapeConfig,
} from './schemas.js'
import { removeScrapeSchedule, syncScrapeSchedule } from './scheduling.js'
import {
  assertScrapeSource,
  getEvents,
  getMetricSeries,
  getMetricSeriesMulti,
  getSummary,
  loadService,
  persistScrapeSecrets,
  splitScrapeSecrets,
  uniqueServiceSlug,
  type MonitoredServiceRow,
} from './service.js'
import { BROWSABLE_DRIVERS, browseTarget, evaluateExpr } from './browse.js'
import { TESTABLE_DRIVERS, testScrape } from './test-scrape.js'
import {
  OBSERVE_TEMPLATES,
  defaultDashboardForScrape,
  findTemplate,
  templateDashboard,
} from './templates.js'

/** Observe / service-monitoring API (§11.1, plan 15). */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

/** The browser's target, without a mapping — there is nothing mapped yet. */
const browseBodySchema = z.object({
  scrape: z.record(z.string(), z.unknown()),
  serviceId: z.string().uuid().optional(),
})

const serialize = (row: MonitoredServiceRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  slug: row.slug,
  name: row.name,
  env: row.env,
  team: row.team,
  scrape: row.scrape,
  slo: row.slo,
  dashboard: normalizeDashboard(row.dashboard),
  retentionDays: row.retentionDays,
  enabled: row.enabled,
  status: row.computedStatus,
  lastScrapeStatus: row.lastScrapeStatus,
  lastScrapeAt: row.lastScrapeAt,
  lastScrapeError: row.lastScrapeError,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Panels plotting keys the scrape does not collect would render permanently
 * empty, so they are rejected at write time rather than silently accepted. */
function assertPanelsMapped(dashboard: DashboardConfig, mapping: Record<string, MetricDef>): void {
  const missing = unmappedPanelKeys(dashboard, mapping)
  if (missing.length > 0) {
    throw errors.badRequest(
      'unmapped_panel_metric',
      `Panels reference metrics that are not in scrape.mapping: ${missing.join(', ')}`,
    )
  }
}

export async function observeRoutes(app: FastifyInstance): Promise<void> {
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
      resourceType: 'monitored_service',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- CRUD (§11.1) -----------------------------------------------------------------

  app.get('/services', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(monitoredServices.workspaceId, req.workspaceId!), ...(await listScope(req, 'monitored_service', monitoredServices.id))]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(monitoredServices.createdAt, c.createdAt),
          and(eq(monitoredServices.createdAt, c.createdAt), lt(monitoredServices.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(monitoredServices)
      .where(and(...conds))
      .orderBy(desc(monitoredServices.createdAt), desc(monitoredServices.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serialize), nextCursor: page.nextCursor }
  })

  /**
   * Test connection: one scrape of the form's target with nothing stored. Editor-gated
   * like create, since it makes the SERVER fetch a URL. `serviceId` lets an edit test
   * against the credential already vaulted when the form leaves the secret blank.
   */
  app.post('/services/test', { preHandler: write }, async (req) => {
    const body = z
      .object({ scrape: scrapeSchema, serviceId: z.string().uuid().optional() })
      .parse(req.body)
    if (!(TESTABLE_DRIVERS as readonly string[]).includes(body.scrape.type)) {
      throw errors.badRequest('test_unsupported', `A ${body.scrape.type} service reads the platform's own store — there is no target to test`)
    }
    // ownership check before a vaulted credential is read on the caller's behalf
    if (body.serviceId) await loadService(req.workspaceId!, body.serviceId)
    if (body.scrape.type === 'elasticsearch') await assertScrapeSource(req.workspaceId!, body.scrape.sourceId)
    const split = splitScrapeSecrets(body.scrape)
    return testScrape(
      { workspaceId: req.workspaceId!, serviceId: body.serviceId ?? '', secrets: split.secrets },
      split.scrape,
    )
  })

  /**
   * The metric browser: read the target's catalog so a mapping can be assembled from
   * what is on the page rather than typed from memory. Editor-gated and SSRF-guarded
   * like `/test` — same reason, it makes the SERVER fetch a URL — and stores nothing.
   *
   * `scrape.mapping` is required by the schema and irrelevant here (there is nothing
   * to map yet), so the body takes the target fields and a placeholder mapping is
   * filled in before validation.
   */
  app.post('/services/browse', { preHandler: write }, async (req) => {
    const body = browseBodySchema.parse(req.body)
    const scrape = scrapeSchema.parse({ ...body.scrape, mapping: { placeholder: 'placeholder' } })
    if (!(BROWSABLE_DRIVERS as readonly string[]).includes(scrape.type)) {
      throw errors.badRequest('browse_unsupported', `A ${scrape.type} service has no metrics page to browse`)
    }
    if (body.serviceId) await loadService(req.workspaceId!, body.serviceId)
    const split = splitScrapeSecrets(scrape)
    return browseTarget(
      { workspaceId: req.workspaceId!, serviceId: body.serviceId ?? '', secrets: split.secrets },
      split.scrape,
    )
  })

  /** Evaluate ONE expression against the target right now — the metric browser's
   * "does this read anything" button, per row, with nothing stored. */
  app.post('/services/evaluate', { preHandler: write }, async (req) => {
    const body = browseBodySchema.extend({ expr: z.string().min(1).max(4000) }).parse(req.body)
    const scrape = scrapeSchema.parse({ ...body.scrape, mapping: { placeholder: 'placeholder' } })
    if (!(BROWSABLE_DRIVERS as readonly string[]).includes(scrape.type)) {
      throw errors.badRequest('browse_unsupported', `A ${scrape.type} service has no expression to evaluate here`)
    }
    if (body.serviceId) await loadService(req.workspaceId!, body.serviceId)
    const split = splitScrapeSecrets(scrape)
    return evaluateExpr(
      { workspaceId: req.workspaceId!, serviceId: body.serviceId ?? '', secrets: split.secrets },
      split.scrape,
      body.expr,
    )
  })

  app.post('/services', { preHandler: write }, async (req, reply) => {
    const body = createServiceSchema.parse(req.body)
    if (body.scrape.type === 'elasticsearch') await assertScrapeSource(req.workspaceId!, body.scrape.sourceId)
    const dashboard = body.dashboard ?? defaultDashboardForScrape(body.scrape) ?? EMPTY_DASHBOARD
    assertPanelsMapped(dashboard, body.scrape.mapping)
    // auth material is vaulted, never stored in the scrape jsonb (§22.1)
    const split = splitScrapeSecrets(body.scrape)
    const [row] = await db
      .insert(monitoredServices)
      .values({
        workspaceId: req.workspaceId!,
        slug: await uniqueServiceSlug(req.workspaceId!, body.name),
        name: body.name,
        env: body.env,
        team: body.team ?? null,
        scrape: split.scrape,
        slo: body.slo,
        dashboard,
        retentionDays: body.retentionDays,
        enabled: body.enabled,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('service insert failed')
    await persistScrapeSecrets(req.workspaceId!, row.id, split)
    await syncScrapeSchedule(row)
    await audit(req, 'monitored_service.create', row.id, { name: row.name, env: row.env })
    return reply.status(201).send(serialize(row))
  })

  app.get('/services/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serialize(await loadService(req.workspaceId!, id))
  })

  app.patch('/services/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchServiceSchema.parse(req.body)
    const existing = await loadService(req.workspaceId!, id)
    if (body.scrape?.type === 'elasticsearch') await assertScrapeSource(req.workspaceId!, body.scrape.sourceId)

    // omitting `auth.token`/`auth.password` on a PATCH keeps whatever is vaulted;
    // switching scheme (or driver) clears the material the new config cannot use
    const split = body.scrape ? splitScrapeSecrets(body.scrape) : null
    const scrape = (split?.scrape ?? existing.scrape) as ScrapeConfig
    // a patch may change either half — validate panels against whichever mapping ends up stored
    assertPanelsMapped(body.dashboard ?? normalizeDashboard(existing.dashboard), normalizeMapping(scrape.mapping))
    if (split) await persistScrapeSecrets(req.workspaceId!, id, split)

    const patch: Partial<typeof monitoredServices.$inferInsert> = { ...body, ...(split ? { scrape: split.scrape } : {}) }
    if (body.name && body.name !== existing.name) {
      patch.slug = await uniqueServiceSlug(req.workspaceId!, body.name, existing.id)
    }
    if (Object.keys(patch).length === 0) return serialize(existing)
    const [row] = await db
      .update(monitoredServices)
      .set(patch)
      .where(and(eq(monitoredServices.id, id), eq(monitoredServices.workspaceId, req.workspaceId!)))
      .returning()
    const updated = row ?? existing
    // re-sync: interval, enabled, or driver may have changed
    await syncScrapeSchedule({ ...updated, scrape })
    await audit(req, 'monitored_service.update', id, { fields: Object.keys(body) })
    return serialize(updated)
  })

  app.delete('/services/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const service = await loadService(req.workspaceId!, id)
    await removeScrapeSchedule(id)
    await vault.removeAll('monitored_service', id)
    // an SLO has nothing to measure without its service (P4)
    await db.delete(slos).where(and(eq(slos.serviceId, id), eq(slos.workspaceId, req.workspaceId!)))
    await db.delete(monitoredServices).where(and(eq(monitoredServices.id, id), eq(monitoredServices.workspaceId, req.workspaceId!)))
    await audit(req, 'monitored_service.delete', id, { name: service.name })
    return reply.status(204).send()
  })

  // ---- summary / timeseries / events (§11.1) ----------------------------------------

  app.get('/services/:id/summary', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = summaryQuerySchema.parse(req.query)
    const row = await loadService(req.workspaceId!, id)
    return { range: query.range, ...(await getSummary(row, query.range, { buckets: true })) }
  })

  /** Batch read for a user-built dashboard — one request per render, not one per panel. */
  app.get('/services/:id/metrics', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = metricsBatchQuerySchema.parse(req.query)
    const row = await loadService(req.workspaceId!, id)
    const mapping = normalizeMapping((row.scrape as ScrapeConfig).mapping)

    // no explicit keys → everything the service maps, capped so a wide service
    // can't turn one request into an unbounded agg
    const keys = query.keys.length > 0 ? query.keys : Object.keys(mapping).slice(0, MAX_BATCH_METRICS)
    const unknown = keys.filter((k) => !mapping[k])
    if (unknown.length > 0) {
      throw errors.badRequest('invalid_metric', `Service does not map: ${unknown.join(', ')}`)
    }

    const { series, step } = await getMetricSeriesMulti(
      req.workspaceId!,
      id,
      keys.map((key) => ({ key, agg: mapping[key]!.agg })),
      query.range,
      query.step,
    )
    return {
      range: query.range,
      step,
      metrics: Object.fromEntries(keys.map((key) => [key, mapping[key]!])),
      series,
    }
  })

  app.get('/services/:id/metrics/:metric', { preHandler: read }, async (req) => {
    const { id, metric } = req.params as { id: string; metric: string }
    const parsedMetric = metricKeySchema.safeParse(metric)
    if (!parsedMetric.success) throw errors.badRequest('invalid_metric', `Unknown metric "${metric}"`)
    const query = metricsQuerySchema.parse(req.query)
    const row = await loadService(req.workspaceId!, id)
    const def = normalizeMapping((row.scrape as ScrapeConfig).mapping)[parsedMetric.data]
    const { points, step } = await getMetricSeries(req.workspaceId!, id, parsedMetric.data, query.range, query.step, def?.agg ?? 'avg')
    return { metric: parsedMetric.data, range: query.range, step, points, definition: def ?? null }
  })

  app.get('/services/:id/events', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = eventsQuerySchema.parse(req.query)
    const row = await loadService(req.workspaceId!, id)
    return { range: query.range, items: await getEvents(row, query.range) }
  })

  // ---- dashboard templates (§11.3) ---------------------------------------------------

  /** Catalog listing — summaries only, so the picker doesn't ship every panel. */
  app.get('/observe/templates', { preHandler: read }, async () => ({
    items: OBSERVE_TEMPLATES.map((t) => ({
      id: t.id,
      name: t.name,
      description: t.description,
      category: t.category,
      driver: t.driver,
      requires: t.requires,
      urlHint: t.urlHint,
      ...(t.urlTemplate ? { urlTemplate: t.urlTemplate } : {}),
      ...(t.auth ? { auth: t.auth } : {}),
      metricCount: Object.keys(t.mapping).length,
      panelCount: t.panels.length,
    })),
  }))

  /** Full template — the mapping/panels/SLO the create form seeds itself from. */
  app.get('/observe/templates/:templateId', { preHandler: read }, async (req) => {
    const { templateId } = req.params as { templateId: string }
    const template = findTemplate(templateId)
    if (!template) throw errors.notFound('observe template', templateId)
    return { ...template, dashboard: templateDashboard(template) }
  })

  /** Apply a template to an existing service: replaces mapping and panels in one
   * call, keeping the scrape target, auth and SLO already configured. */
  app.post('/services/:id/apply-template', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const { templateId } = z.object({ templateId: z.string().min(1).max(100) }).parse(req.body)
    const template = findTemplate(templateId)
    if (!template) throw errors.notFound('observe template', templateId)

    const existing = await loadService(req.workspaceId!, id)
    const scrape = existing.scrape as ScrapeConfig
    if (scrape.type !== template.driver) {
      throw errors.badRequest(
        'template_driver_mismatch',
        `Template "${template.id}" targets the ${template.driver} driver; this service uses ${scrape.type}.`,
      )
    }

    const [row] = await db
      .update(monitoredServices)
      .set({ scrape: { ...scrape, mapping: template.mapping }, dashboard: templateDashboard(template) })
      .where(and(eq(monitoredServices.id, id), eq(monitoredServices.workspaceId, req.workspaceId!)))
      .returning()
    const updated = row ?? existing
    await audit(req, 'monitored_service.apply_template', id, { templateId: template.id })
    return serialize(updated)
  })
}
