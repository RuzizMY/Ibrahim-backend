import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { z } from 'zod'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { cacheStats } from './ccc/cache.js'
import { cccConfigured, cccStats, createCccClient } from './ccc/client.js'
import { diffTerraform, estimateTerraform } from './estimator.js'
import { createPriceBook } from './pricing.js'
import { GEOGRAPHIES } from './regions.js'
import { CLOUD_PROVIDERS, type CloudProvider } from './types.js'

/**
 * docs/CCC.md — Cost Intelligence routes. Read-only: nothing here changes
 * infrastructure (doc §22, advisory by default), so they ride `read:infra`.
 * The CCC key is server config and never appears in a response.
 */

const MAX_FILES = 200
const MAX_TOTAL_BYTES = 2 * 1024 * 1024

const providerSchema = z.enum(['aws', 'azure', 'gcp', 'digitalocean'] as const satisfies readonly CloudProvider[])

const fileSchema = z.object({
  name: z.string().trim().min(1).max(300),
  content: z.string().max(MAX_TOTAL_BYTES),
})

const filesSchema = z
  .array(fileSchema)
  .min(1)
  .max(MAX_FILES)
  .refine((fs) => fs.reduce((s, f) => s + Buffer.byteLength(f.content), 0) <= MAX_TOTAL_BYTES, {
    message: `Files may total at most ${MAX_TOTAL_BYTES / 1024 / 1024} MB`,
  })

const optionsSchema = z.object({
  defaultRegion: z.string().trim().min(1).max(40).optional(),
  variables: z.record(z.string().max(100), z.union([z.string().max(1000), z.number(), z.boolean()])).optional(),
  targets: z.array(providerSchema).max(CLOUD_PROVIDERS.length).optional(),
  alternatives: z.boolean().optional(),
})

const estimateSchema = optionsSchema.extend({ files: filesSchema })
const diffSchema = optionsSchema.extend({
  before: filesSchema.or(z.array(fileSchema).max(0)),
  after: filesSchema,
})

const csv = z
  .string()
  .max(200)
  .optional()
  .transform((v) =>
    v
      ? v
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
      : undefined,
  )

const pricingQuerySchema = z.object({
  category: z.enum(['compute', 'database', 'cache']).default('compute'),
  provider: csv.pipe(z.array(providerSchema).max(CLOUD_PROVIDERS.length).optional()),
  region: z.string().trim().min(1).max(40),
  sku: z.string().trim().max(80).optional(),
  variant: z.string().trim().max(60).optional(),
  minVcpu: z.coerce.number().min(0).max(1024).optional(),
  maxVcpu: z.coerce.number().min(0).max(1024).optional(),
  minMemoryGb: z.coerce.number().min(0).max(32_768).optional(),
  maxMemoryGb: z.coerce.number().min(0).max(32_768).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
})

export async function costIntelligenceRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const ccc = createCccClient()
  const book = () => createPriceBook(app.redis, { ccc, log: app.log })

  app.get('/cost-intelligence/status', { preHandler: read }, async () => ({
    ccc: {
      configured: cccConfigured(),
      baseUrl: config.CCC_API_BASE_URL,
      circuit: ccc.breaker.currentState,
      cacheTtlSeconds: config.CCC_CACHE_TTL_SECONDS,
      staleTtlSeconds: config.CCC_STALE_TTL_SECONDS,
      stats: {
        requests: cccStats.requests,
        errors: cccStats.errors,
        avgLatencyMs: cccStats.requests ? Math.round(cccStats.latencyMsTotal / cccStats.requests) : null,
        lastLatencyMs: cccStats.lastLatencyMs,
        rateLimitRemaining: cccStats.rateLimitRemaining,
        unmappedRecords: cccStats.unmappedRecords,
        lastError: cccStats.lastError,
        lastErrorAt: cccStats.lastErrorAt,
      },
      cache: { ...cacheStats },
    },
    catalog: { enabled: config.CLOUD_CATALOG_ENABLED },
    providers: CLOUD_PROVIDERS,
    basis: 'on_demand_list_price',
    currency: 'USD',
  }))

  app.get('/cost-intelligence/regions', { preHandler: read }, async () => ({
    geographies: GEOGRAPHIES.map((g) => ({
      id: g.id,
      name: g.name,
      regions: g.regions,
      fallback: g.fallback ?? null,
    })),
  }))

  /** doc §28 Phase 1 — `GET /cost/pricing`, normalized. */
  app.get('/cost-intelligence/pricing', { preHandler: read }, async (req) => {
    const q = pricingQuerySchema.parse(req.query)
    const started = Date.now()
    const answer = await book().price({
      category: q.category,
      provider: q.provider ?? [...CLOUD_PROVIDERS],
      region: q.region,
      sku: q.sku,
      variant: q.variant,
      minVcpu: q.minVcpu,
      maxVcpu: q.maxVcpu,
      minMemoryGb: q.minMemoryGb,
      maxMemoryGb: q.maxMemoryGb,
    })
    const items = [...answer.records].sort((a, b) => a.hourlyUsd - b.hourlyUsd)
    req.log.info(
      {
        workspaceId: req.workspaceId,
        queryType: 'pricing',
        region: q.region,
        providers: q.provider,
        cccConfigured: ccc.configured,
        latencyMs: Date.now() - started,
        records: items.length,
      },
      'cost-intelligence pricing',
    )
    return {
      items: items.slice(0, q.limit),
      total: items.length,
      pricingFreshness: answer.freshness,
      gaps: answer.gaps,
      basis: 'on_demand_list_price',
      currency: 'USD',
    }
  })

  app.post('/cost-intelligence/terraform/estimate', { preHandler: read, bodyLimit: MAX_TOTAL_BYTES * 2 }, async (req) => {
    const body = estimateSchema.parse(req.body)
    const started = Date.now()
    const estimate = await estimateTerraform(book(), body.files, body)
    req.log.info(
      {
        workspaceId: req.workspaceId,
        queryType: 'terraform_estimate',
        files: body.files.length,
        lines: estimate.lines.length,
        unpriced: estimate.unpriced.length,
        freshness: estimate.pricingFreshness,
        durationMs: Date.now() - started,
      },
      'cost-intelligence estimate',
    )
    return estimate
  })

  app.post('/cost-intelligence/terraform/diff', { preHandler: read, bodyLimit: MAX_TOTAL_BYTES * 4 }, async (req) => {
    const body = diffSchema.parse(req.body)
    if (!body.after.length) throw errors.badRequest('after_required', 'The "after" side needs at least one file')
    const started = Date.now()
    const diff = await diffTerraform(book(), body.before, body.after, body)
    req.log.info(
      {
        workspaceId: req.workspaceId,
        queryType: 'terraform_diff',
        deltaMonthlyUsd: diff.deltaMonthlyUsd,
        durationMs: Date.now() - started,
      },
      'cost-intelligence diff',
    )
    return diff
  })
}
