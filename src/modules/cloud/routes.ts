import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import {
  CATALOG_ATTRIBUTION,
  CATALOG_KINDS,
  CATALOG_TERMS,
  catalogFor,
  catalogStatus,
  normalizeRegion,
  normalizeType,
  rdsVariantFor,
  startRefresh,
  type Catalog,
  type CatalogKind,
} from './catalog.js'
import { alternativesFor, filterInstances, rowFor } from './compare.js'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { cloudSavedViews } from '../../db/schema/cloud-workspace.js'
import { cloudOverview, type OverviewFilter } from './overview.js'
import {
  assertAccountsInWorkspace,
  createViewSchema,
  fingerprintSchema,
  listReviews,
  listViews,
  loadView,
  reviewBodySchema,
  reviewMap,
  searchResources,
  serializeView,
  setReview,
  updateViewSchema,
} from './workspace.js'

/**
 * docs/CLOUD.md — the Cloud workspace's cross-account reads: the one-glance
 * overview, and the Vantage reference catalogue behind "Compare & plan".
 * Same gates as the account routes (`read:infra`); refreshing the catalogue is
 * an admin action because it pulls ~320 MB on the server's bandwidth.
 */

const kindSchema = z.enum(CATALOG_KINDS)
const intParam = z.coerce.number().int().min(0).optional()
const numParam = z.coerce.number().min(0).optional()

const instancesQuerySchema = z.object({
  region: z.string().min(1).max(40).optional(),
  variant: z.string().min(1).max(60).optional(),
  q: z.string().max(80).optional(),
  minVcpu: intParam,
  maxVcpu: intParam,
  minMemoryGb: numParam,
  maxMemoryGb: numParam,
  arch: z.string().max(20).optional(),
  family: z.string().max(60).optional(),
  currentOnly: z.enum(['true', 'false']).optional(),
  sort: z.enum(['price', 'vcpu', 'memory', 'type']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
})

const compareQuerySchema = z.object({
  region: z.string().min(1).max(40).optional(),
  variant: z.string().min(1).max(60).optional(),
  types: z.string().min(1).max(400),
})

const alternativesQuerySchema = z.object({
  type: z.string().min(1).max(60),
  region: z.string().min(1).max(40),
  variant: z.string().min(1).max(60).optional(),
  /** RDS: the Engine as DescribeDBInstances spells it, mapped server-side */
  engine: z.string().max(60).optional(),
  multiAz: z.enum(['true', 'false']).optional(),
  cpuPeakPct: z.coerce.number().min(0).max(100).optional(),
  memPeakPct: z.coerce.number().min(0).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(30).default(8),
})

const DEFAULT_REGION: Record<CatalogKind, string> = {
  ec2: 'us-east-1',
  rds: 'us-east-1',
  azure: 'us-east',
  gcp: 'us-central1',
}

const defaultVariant = (kind: CatalogKind) => (kind === 'rds' ? 'PostgreSQL' : 'linux')

function meta(catalog: Catalog) {
  return {
    terms: CATALOG_TERMS[catalog.kind],
    source: catalog.source,
    fetchedAt: catalog.fetchedAt,
    sourceLastModified: catalog.sourceLastModified,
    attribution: CATALOG_ATTRIBUTION,
    basis: 'list_price' as const,
    currency: 'USD',
  }
}

const csv = z
  .string()
  .max(2000)
  .optional()
  .transform((v) => (v ? v.split(',').map((x) => x.trim()).filter(Boolean) : undefined))

/** `?accounts=a,b&regions=…&types=…&tags=env:prod,team` — a view's filter, as query params. */
const filterQuerySchema = z.object({
  accounts: csv,
  regions: csv,
  types: csv,
  tags: csv,
})

function toFilter(q: z.infer<typeof filterQuerySchema>): OverviewFilter {
  return {
    accountIds: q.accounts,
    regions: q.regions,
    types: q.types,
    tags: q.tags?.map((t) => {
      const i = t.indexOf(':')
      return i < 0 ? { key: t } : { key: t.slice(0, i), value: t.slice(i + 1) }
    }),
  }
}

export async function cloudRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:infra')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:infra')]

  app.get('/cloud/overview', { preHandler: read }, async (req) => {
    const q = filterQuerySchema.extend({ refresh: z.enum(['true', 'false']).optional() }).parse(req.query)
    return cloudOverview(app.redis, req.workspaceId!, {
      refresh: q.refresh === 'true',
      filter: toFilter(q),
      reviews: await reviewMap(req.workspaceId!),
    })
  })

  /** Searches the cached inventory of every account — never a provider call per keystroke. */
  app.get('/cloud/resources/search', { preHandler: read }, async (req) => {
    const q = filterQuerySchema
      .extend({ q: z.string().trim().min(1).max(120), limit: z.coerce.number().int().min(1).max(200).default(50) })
      .parse(req.query)
    return searchResources(app.redis, req.workspaceId!, q.q, toFilter(q), q.limit)
  })

  // --- saved views ------------------------------------------------------------

  app.get('/cloud/views', { preHandler: read }, async (req) => {
    return { items: await listViews(req.workspaceId!, req.auth!.userId) }
  })

  app.post('/cloud/views', { preHandler: write }, async (req, reply) => {
    const body = createViewSchema.parse(req.body)
    await assertAccountsInWorkspace(req.workspaceId!, body.filters.accountIds)
    const [row] = await db
      .insert(cloudSavedViews)
      .values({ ...body, workspaceId: req.workspaceId!, createdBy: req.auth!.userId })
      .onConflictDoNothing()
      .returning()
    if (!row) throw errors.conflict('view_name_taken', `A view called "${body.name}" already exists`)
    reply.code(201)
    return serializeView(row, req.auth!.userId)
  })

  app.patch('/cloud/views/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = updateViewSchema.parse(req.body)
    const view = await loadView(req.workspaceId!, req.auth!.userId, id)
    // a shared view is the workspace's; a private one only its author's
    if (!view.shared && view.createdBy !== req.auth!.userId) throw errors.notFound('cloud_view', id)
    await assertAccountsInWorkspace(req.workspaceId!, body.filters?.accountIds)
    try {
      const [row] = await db
        .update(cloudSavedViews)
        .set(body)
        .where(and(eq(cloudSavedViews.id, id), eq(cloudSavedViews.workspaceId, req.workspaceId!)))
        .returning()
      return serializeView(row!, req.auth!.userId)
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw errors.conflict('view_name_taken', `A view called "${body.name}" already exists`)
      throw err
    }
  })

  app.delete('/cloud/views/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const view = await loadView(req.workspaceId!, req.auth!.userId, id)
    // anyone may tidy their own; a shared view somebody else made needs an admin
    if (view.createdBy !== req.auth!.userId && req.memberRole !== 'admin' && req.memberRole !== 'owner') {
      throw errors.forbidden('Only the author or an admin can delete this view')
    }
    await db.delete(cloudSavedViews).where(eq(cloudSavedViews.id, id))
    reply.code(204)
  })

  // --- review state (approve · assign · dismiss) ---------------------------------

  app.get('/cloud/recommendations', { preHandler: read }, async (req) => {
    const q = z
      .object({ state: z.enum(['open', 'approved', 'assigned', 'scheduled', 'implemented', 'verified', 'dismissed']).optional(), assignee: z.string().optional() })
      .parse(req.query)
    const assigneeId = q.assignee === 'me' ? req.auth!.userId : q.assignee
    return { items: await listReviews(req.workspaceId!, { state: q.state, assigneeId }) }
  })

  app.put('/cloud/recommendations/:fingerprint', { preHandler: write }, async (req) => {
    const fingerprint = fingerprintSchema.parse(decodeURIComponent((req.params as { fingerprint: string }).fingerprint))
    const body = reviewBodySchema.parse(req.body)
    const row = await setReview(req.workspaceId!, req.auth!.userId, fingerprint, body)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: `cloud_recommendation.${body.state}`,
      resourceType: 'cloud_recommendation',
      resourceId: fingerprint,
      metadata: { kind: body.kind, title: body.title, assigneeId: row.assigneeId, snoozedUntil: row.snoozedUntil, note: body.note ?? '' },
      ip: req.ip,
    })
    return row
  })

  // --- reference catalogue ---------------------------------------------------

  /** Answers with the catalogue or a 503 that says it is on its way — never an empty list. */
  async function requireCatalog(kind: CatalogKind): Promise<Catalog> {
    const catalog = await catalogFor(app.redis, kind, app.log)
    if (catalog) return catalog
    const status = await catalogStatus(app.redis, kind)
    if (status.state === 'disabled') {
      throw new AppError('catalog_disabled', 'The reference instance catalogue is turned off on this deployment', 404, { status })
    }
    throw new AppError(
      status.state === 'failed' ? 'catalog_failed' : 'catalog_loading',
      status.state === 'failed'
        ? `The reference catalogue could not be downloaded: ${status.error}`
        : 'The reference catalogue is being downloaded — try again in a minute',
      503,
      { status },
    )
  }

  app.get('/cloud/catalog', { preHandler: read }, async () => {
    const kinds = await Promise.all(CATALOG_KINDS.map((k) => catalogStatus(app.redis, k)))
    return { kinds, attribution: CATALOG_ATTRIBUTION }
  })

  app.post('/cloud/catalog/refresh', { preHandler: admin }, async (req) => {
    const { kind } = z.object({ kind: kindSchema.optional() }).parse(req.body ?? {})
    const kinds = kind ? [kind] : [...CATALOG_KINDS]
    for (const k of kinds) startRefresh(app.redis, k, app.log)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'cloud_catalog.refresh',
      resourceType: 'cloud_catalog',
      resourceId: kinds.join(','),
      metadata: { kinds },
      ip: req.ip,
    })
    return { kinds: await Promise.all(kinds.map((k) => catalogStatus(app.redis, k))) }
  })

  /** Regions, variants and families — what the comparison's pickers offer. */
  app.get('/cloud/catalog/:kind/facets', { preHandler: read }, async (req) => {
    const kind = kindSchema.parse((req.params as { kind: string }).kind)
    const catalog = await requireCatalog(kind)
    const families = [...new Set(catalog.skus.map((s) => s.family))].sort()
    return {
      kind,
      regions: catalog.regions,
      variants: catalog.variants,
      families,
      defaultVariant: defaultVariant(kind),
      defaultRegion: DEFAULT_REGION[kind],
      ...meta(catalog),
    }
  })

  app.get('/cloud/catalog/:kind/instances', { preHandler: read }, async (req) => {
    const kind = kindSchema.parse((req.params as { kind: string }).kind)
    const q = instancesQuerySchema.parse(req.query)
    const catalog = await requireCatalog(kind)
    const region = normalizeRegion(q.region, catalog) ?? DEFAULT_REGION[kind]
    const variant = q.variant ?? defaultVariant(kind)
    const { items, total } = filterInstances(catalog, {
      ...q,
      region,
      variant,
      currentOnly: q.currentOnly === 'true',
    })
    return { kind, region, variant, items, total, ...meta(catalog) }
  })

  app.get('/cloud/catalog/:kind/compare', { preHandler: read }, async (req) => {
    const kind = kindSchema.parse((req.params as { kind: string }).kind)
    const q = compareQuerySchema.parse(req.query)
    const catalog = await requireCatalog(kind)
    const region = normalizeRegion(q.region, catalog) ?? DEFAULT_REGION[kind]
    const variant = q.variant ?? defaultVariant(kind)
    const wanted = [...new Set(q.types.split(',').map((t) => normalizeType(kind, t)).filter(Boolean))].slice(0, 6)
    const items = wanted.map((type) => {
      const sku = catalog.skus.find((s) => s.type === type)
      return sku ? rowFor(sku, region, variant) : null
    })
    const missing = wanted.filter((_, i) => !items[i])
    return { kind, region, variant, items: items.filter(Boolean), missing, ...meta(catalog) }
  })

  app.get('/cloud/catalog/:kind/alternatives', { preHandler: read }, async (req) => {
    const kind = kindSchema.parse((req.params as { kind: string }).kind)
    const q = alternativesQuerySchema.parse(req.query)
    const catalog = await requireCatalog(kind)
    const region = normalizeRegion(q.region, catalog)!
    const variant =
      q.variant ?? (kind === 'rds' ? rdsVariantFor(q.engine, q.multiAz === 'true') : null) ?? defaultVariant(kind)
    const result = alternativesFor(
      catalog,
      normalizeType(kind, q.type),
      region,
      variant,
      { cpuPeakPct: q.cpuPeakPct, memPeakPct: q.memPeakPct },
      q.limit,
    )
    if (!result) throw errors.notFound('catalog_instance_type', q.type)
    return { kind, region, variant, ...result, ...meta(catalog) }
  })
}
