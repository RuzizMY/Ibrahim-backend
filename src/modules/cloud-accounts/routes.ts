import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import { config } from '../../config.js'
import { getAwsMetrics } from './aws-deep.js'
import { isAzureVmId, isGcpInstanceId } from './cpu.js'
import { analyzeAccountCost, deterministicSignals, type CostAnalysis } from './cost-analyze.js'
import { COST_CAPABILITIES, cachedCostRead, costCapabilities } from './cost-detail.js'
import {
  ProviderError,
  defaultCostPeriod,
  driverFor,
  type Config as DriverConfig,
  type CostGroupBy,
} from './drivers.js'
import { PROVIDERS, providerSpec, type Provider } from './registry.js'
import {
  findAccountDependents,
  isConnectedAccount,
  isStackConnectedAccount,
  loadAccount,
  loadAccountSecrets,
  serializeAccount,
  type CloudAccountRow,
} from './service.js'

const providerEnum = z.enum(PROVIDERS)

/** create: secrets are plain strings; patch: string|null (absent=keep, null=clear, string=replace) */
const createSchema = z.object({
  name: z.string().min(1).max(120),
  provider: providerEnum,
  config: z.record(z.unknown()).default({}),
  secrets: z.record(z.string()).default({}),
})

const patchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  config: z.record(z.unknown()).optional(),
  secrets: z.record(z.union([z.string(), z.null()])).optional(),
})

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
  provider: providerEnum.optional(),
})

const resourcesQuerySchema = z.object({
  type: z.string().optional(),
  region: z.string().optional(),
})

const costQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
})

const COST_GROUP_BY = [
  'service',
  'usage_type',
  'region',
  'instance_type',
  'linked_account',
  'record_type',
  'operation',
  'purchase_type',
  'resource_group',
  'resource',
  'tag',
] as const satisfies readonly CostGroupBy[]

const breakdownQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  groupBy: z.enum(COST_GROUP_BY).default('service'),
  tagKey: z.string().min(1).max(128).optional(),
  granularity: z.enum(['DAILY', 'MONTHLY']).default('MONTHLY'),
  /** the drill: narrow the whole window to one service's line items */
  service: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  compare: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .default(true)
    .transform((v) => v === true || v === 'true'),
})

const analyzeBodySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  /** override the workspace assistant model for this one call */
  modelId: z.string().uuid().nullish(),
  /** re-run instead of returning the cached answer for this window */
  force: z.boolean().default(false),
})

const dimensionValuesQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  dimension: z.enum(COST_GROUP_BY).default('service'),
})

const RANGE_SECONDS: Record<string, number> = { '15m': 900, '1h': 3600, '6h': 21600, '24h': 86400, '7d': 604800 }

const metricsQuerySchema = z.object({
  namespace: z.string().min(1).default('AWS/EC2'),
  metric: z.string().min(1).default('CPUUtilization'),
  stat: z.enum(['Average', 'Sum', 'Minimum', 'Maximum', 'SampleCount']).default('Average'),
  dimensionName: z.string().min(1).optional(),
  dimensionValue: z.string().min(1).optional(),
  range: z.enum(['15m', '1h', '6h', '24h', '7d']).default('1h'),
  period: z.coerce.number().int().min(60).max(86400).optional(),
})

const observedCpuQuerySchema = z.object({
  resourceId: z.string().min(1).max(512),
  /** AWS only: which CloudWatch namespace the id belongs to */
  service: z.enum(['ec2', 'rds']).optional(),
  range: z.enum(['24h', '7d']).default('7d'),
})

/** Only the connect flow may say an account was connected: that is what its credential handling reads. */
function refuseConnectedVia(raw: Record<string, unknown> | undefined): void {
  if (raw && 'connectedVia' in raw) throw errors.badRequest('invalid_config', 'connectedVia is set by Connect, not by hand')
}

function parseConfig(provider: Provider, raw: unknown): Record<string, string> {
  const spec = providerSpec(provider)!
  const parsed = spec.config.safeParse(raw ?? {})
  if (!parsed.success) {
    throw errors.badRequest('invalid_config', `Invalid ${provider} config`, { issues: parsed.error.issues })
  }
  return parsed.data
}

function validateSecretKeys(provider: Provider, secretsBody: Record<string, string | null>): void {
  const spec = providerSpec(provider)!
  const unknown = Object.keys(secretsBody).filter((k) => !spec.secretKeys.includes(k))
  if (unknown.length > 0) {
    throw errors.badRequest('unknown_secret_keys', `Unknown secret keys for ${provider}: ${unknown.join(', ')}`, {
      allowed: [...spec.secretKeys],
    })
  }
  // per-key value validators (e.g. gcp serviceAccountJson must be JSON)
  for (const [key, value] of Object.entries(secretsBody)) {
    if (typeof value !== 'string') continue
    const validate = spec.secretValidators?.[key]
    if (validate) {
      try {
        validate(value)
      } catch (err) {
        throw errors.badRequest('invalid_secret', `Invalid secret "${key}": ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
}

async function applySecretWrites(
  workspaceId: string,
  accountId: string,
  writes: Record<string, string | null>,
): Promise<void> {
  for (const [key, value] of Object.entries(writes)) {
    if (value === null) await vault.remove('cloud', accountId, key)
    else if (value !== '') await vault.put(workspaceId, 'cloud', accountId, key, value)
  }
}

/** Run a provider PingResult and persist fresh health onto the row. */
async function pingAndPersist(row: CloudAccountRow): Promise<Awaited<ReturnType<ReturnType<typeof driverFor>['ping']>>> {
  const result = await loadAccountSecrets(row.id).then(
    (secrets) => driverFor(row.provider as Provider).ping(row.config as DriverConfig, secrets),
    // a grant that can no longer be refreshed is this account's health, not a failed request
    (err: unknown) => {
      if (err instanceof AppError && err.code === 'oauth_reconnect_required') return { ok: false, latencyMs: 0, message: err.message }
      throw err
    },
  )
  await db
    .update(cloudAccounts)
    .set({
      status: result.ok ? 'connected' : 'error',
      statusMessage: result.message,
      lastCheckedAt: new Date().toISOString(),
    })
    .where(eq(cloudAccounts.id, row.id))
  return result
}


const analysisKey = (accountId: string, period: { from: string; to: string }): string =>
  `cloudcost:analysis:${accountId}:${period.from}:${period.to}`

/** Map a provider driver failure to the documented HTTP error (§14.2). */
function mapProviderError(err: unknown): AppError {
  if (err instanceof ProviderError) {
    if (err.kind === 'wrong_credentials') return errors.badRequest('wrong_credentials', err.message)
    if (err.kind === 'billing_scope_missing') return errors.forbidden(err.message)
    return new AppError('provider_unreachable', err.message, 502)
  }
  return new AppError('provider_unreachable', err instanceof Error ? err.message : String(err), 502)
}

export async function cloudAccountRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:infra')]
  // reveal is credential-class: admin + session only (bearer tokens rejected)
  const revealGuard: preHandlerHookHandler[] = [
    app.requireRole('admin'),
    async (req) => {
      if (req.auth?.kind !== 'session') throw errors.forbidden('Credentials must be revealed with a session')
    },
  ]

  // --- CRUD ----------------------------------------------------------------

  app.get('/cloud-accounts', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(cloudAccounts.workspaceId, req.workspaceId!)]
    if (query.provider) conds.push(eq(cloudAccounts.provider, query.provider))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(cloudAccounts.createdAt, c.createdAt),
          and(eq(cloudAccounts.createdAt, c.createdAt), lt(cloudAccounts.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(cloudAccounts)
      .where(and(...conds))
      .orderBy(desc(cloudAccounts.createdAt), desc(cloudAccounts.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: await Promise.all(page.items.map(serializeAccount)), nextCursor: page.nextCursor }
  })

  app.post('/cloud-accounts', { preHandler: write, config: { requireIdempotency: true } }, async (req, reply) => {
    const body = createSchema.parse(req.body)
    refuseConnectedVia(body.config)
    const config = parseConfig(body.provider, body.config)
    validateSecretKeys(body.provider, body.secrets)

    const [row] = await db
      .insert(cloudAccounts)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        provider: body.provider,
        config,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('cloud account insert failed')

    await applySecretWrites(req.workspaceId!, row.id, body.secrets)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'cloud_account.create',
      resourceType: 'cloud_account',
      resourceId: row.id,
      metadata: { name: body.name, provider: body.provider },
      ip: req.ip,
    })
    // ping does not block creation — store the result (connected/error) on the row
    const fresh = await pingAndPersist(row).catch(() => undefined)
    if (fresh) {
      row.status = fresh.ok ? 'connected' : 'error'
      row.statusMessage = fresh.message
    }
    return reply.status(201).send(await serializeAccount(row))
  })

  app.get('/cloud-accounts/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeAccount(await loadAccount(req.workspaceId!, id))
  })

  app.patch('/cloud-accounts/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    if ('provider' in ((req.body ?? {}) as object)) {
      throw errors.badRequest('provider_immutable', 'Provider cannot be changed; create a new account')
    }
    const body = patchSchema.parse(req.body)
    const existing = await loadAccount(req.workspaceId!, id)
    const provider = existing.provider as Provider
    refuseConnectedVia(body.config)
    if (isConnectedAccount(existing) && (body.config !== undefined || (body.secrets && Object.keys(body.secrets).length > 0))) {
      throw errors.badRequest('account_connected', 'This account was connected by signing in. Connect it again to change its access.')
    }
    if (isStackConnectedAccount(existing)) {
      // the role and its external id are what the stack trusts; only the default region is the person's to move
      const keys = Object.keys(body.config ?? {})
      if (keys.some((k) => k !== 'region') || (body.secrets && Object.keys(body.secrets).length > 0)) {
        throw errors.badRequest('account_connected', 'This account was connected with a CloudFormation stack. Connect it again to change its access.')
      }
    }

    const set: Partial<typeof cloudAccounts.$inferInsert> = {}
    if (body.name !== undefined) set.name = body.name
    if (body.config !== undefined) {
      set.config = parseConfig(provider, { ...(existing.config as Record<string, unknown>), ...body.config })
    }
    const credentialsChanged = body.config !== undefined || (body.secrets && Object.keys(body.secrets).length > 0)
    if (credentialsChanged) {
      set.status = 'unknown'
      set.statusMessage = null
    }
    if (body.secrets) {
      validateSecretKeys(provider, body.secrets)
      await applySecretWrites(req.workspaceId!, id, body.secrets)
    }

    let row = existing
    if (Object.keys(set).length > 0) {
      const [updated] = await db
        .update(cloudAccounts)
        .set(set)
        .where(and(eq(cloudAccounts.id, id), eq(cloudAccounts.workspaceId, req.workspaceId!)))
        .returning()
      row = updated ?? existing
    }

    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'cloud_account.update',
      resourceType: 'cloud_account',
      resourceId: id,
      metadata: {
        fields: Object.keys(body).filter((k) => k !== 'secrets'),
        secretKeys: body.secrets ? Object.keys(body.secrets) : [],
      },
      ip: req.ip,
    })
    return serializeAccount(row)
  })

  app.delete('/cloud-accounts/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadAccount(req.workspaceId!, id)

    const dependents = await findAccountDependents(req.workspaceId!, id)
    if (dependents.length > 0) {
      throw errors.conflict('account_in_use', 'Cloud account is referenced by other resources', { dependents })
    }

    await db.delete(cloudAccounts).where(and(eq(cloudAccounts.id, id), eq(cloudAccounts.workspaceId, req.workspaceId!)))
    await vault.removeAll('cloud', id)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'cloud_account.delete',
      resourceType: 'cloud_account',
      resourceId: id,
      metadata: { name: row.name, provider: row.provider },
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  // --- test / reveal -------------------------------------------------------

  app.post('/cloud-accounts/:id/test', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadAccount(req.workspaceId!, id)
    return pingAndPersist(row)
  })

  app.post('/cloud-accounts/:id/reveal', { preHandler: revealGuard }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadAccount(req.workspaceId!, id) // 404 outside workspace before touching the vault
    if (isConnectedAccount(row)) {
      throw errors.badRequest('account_connected', 'This account was connected by signing in; there is no key to reveal.')
    }
    if (isStackConnectedAccount(row)) {
      throw errors.badRequest('account_connected', 'This account was connected with a CloudFormation stack; there is no key to reveal.')
    }
    const secrets = await loadAccountSecrets(id)
    if (Object.keys(secrets).length === 0) throw errors.notFound('cloud_account', id)

    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'cloud_account.reveal',
      resourceType: 'cloud_account',
      resourceId: id,
      metadata: { accountId: id, keys: Object.keys(secrets) },
      ip: req.ip,
    })
    return { secrets }
  })

  // --- live enumeration ----------------------------------------------------

  app.get('/cloud-accounts/:id/resources', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = resourcesQuerySchema.parse(req.query)
    const row = await loadAccount(req.workspaceId!, id)
    const secrets = await loadAccountSecrets(id)
    try {
      const items = await driverFor(row.provider as Provider).listResources(row.config as DriverConfig, secrets, query)
      return { items }
    } catch (err) {
      throw mapProviderError(err)
    }
  })

  app.get('/cloud-accounts/:id/cost', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = costQuerySchema.parse(req.query)
    const row = await loadAccount(req.workspaceId!, id)
    const secrets = await loadAccountSecrets(id)
    const period = { ...defaultCostPeriod(), ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) }
    try {
      return await driverFor(row.provider as Provider).getCost(row.config as DriverConfig, secrets, period)
    } catch (err) {
      throw mapProviderError(err)
    }
  })

  // What this provider can actually tell us about its bill. Static per provider
  // and free to call: the UI reads it BEFORE offering a drill control, so it
  // never renders a dimension switcher whose options the provider would refuse.
  app.get('/cloud-accounts/:id/cost/capabilities', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadAccount(req.workspaceId!, id)
    return { provider: row.provider, ...costCapabilities(row.provider as Provider) }
  })

  // The dimension under a summary line item. `service` is the drill itself: the
  // window narrowed to one service, grouped by something else.
  app.get('/cloud-accounts/:id/cost/breakdown', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const q = breakdownQuerySchema.parse(req.query)
    const row = await loadAccount(req.workspaceId!, id)
    const provider = row.provider as Provider
    const driver = driverFor(provider)
    if (!driver.getCostBreakdown) {
      throw errors.badRequest(
        'cost_breakdown_unsupported',
        COST_CAPABILITIES[provider].reason ?? `${provider} exposes no cost breakdown API`,
        { provider, capabilities: costCapabilities(provider) },
      )
    }
    if (q.groupBy === 'tag' && !q.tagKey) {
      throw errors.badRequest('tag_key_required', 'Grouping by tag needs a tagKey')
    }
    const period = { ...defaultCostPeriod(), ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}) }
    const query = { ...q, ...period }
    const secrets = await loadAccountSecrets(id)
    try {
      return await cachedCostRead(app.redis, ['breakdown', id, query], config.CLOUD_COST_CACHE_TTL_SECONDS, () =>
        driver.getCostBreakdown!(row.config as DriverConfig, secrets, query),
      )
    } catch (err) {
      throw mapProviderError(err)
    }
  })

  // Credits, refunds, tax, commitment utilization, the provider's own anomaly
  // and rightsizing findings, and the month-end forecast. Every field degrades
  // to null on its own, so one refused permission does not empty the panel.
  app.get('/cloud-accounts/:id/cost/extras', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = costQuerySchema.parse(req.query)
    const row = await loadAccount(req.workspaceId!, id)
    const provider = row.provider as Provider
    const driver = driverFor(provider)
    if (!driver.getCostExtras) {
      throw errors.badRequest(
        'cost_extras_unsupported',
        `${provider} exposes no credits, commitments or cost recommendations`,
        { provider, capabilities: costCapabilities(provider) },
      )
    }
    const period = { ...defaultCostPeriod(), ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) }
    const secrets = await loadAccountSecrets(id)
    try {
      return await cachedCostRead(app.redis, ['extras', id, period], config.CLOUD_COST_EXTRAS_TTL_SECONDS, () =>
        driver.getCostExtras!(row.config as DriverConfig, secrets, period),
      )
    } catch (err) {
      throw mapProviderError(err)
    }
  })

  // Real values a dimension took in the window — the drill picker is populated
  // from the bill, never from a hard-coded list of service names.
  app.get('/cloud-accounts/:id/cost/dimension-values', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const q = dimensionValuesQuerySchema.parse(req.query)
    const row = await loadAccount(req.workspaceId!, id)
    const provider = row.provider as Provider
    const driver = driverFor(provider)
    if (!driver.getCostDimensionValues) {
      throw errors.badRequest('cost_dimension_values_unsupported', `${provider} cannot enumerate cost dimension values`, {
        provider,
      })
    }
    const period = { ...defaultCostPeriod(), ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}) }
    const secrets = await loadAccountSecrets(id)
    try {
      const values = await cachedCostRead(app.redis, ['dimvalues', id, period, q.dimension], config.CLOUD_COST_CACHE_TTL_SECONDS, () =>
        driver.getCostDimensionValues!(row.config as DriverConfig, secrets, period, q.dimension),
      )
      return { dimension: q.dimension, values }
    } catch (err) {
      throw mapProviderError(err)
    }
  })

  // --- cost analysis (PLAN_12-style one-shot: the SERVER reads, the model reads
  // only what the server read) --------------------------------------------

  // The deterministic half, free and model-free: what the enumeration and the
  // provider's own recommendations already say. The UI shows this whether or
  // not the assistant is enabled, so a workspace with no model still gets the
  // findings that never needed one.
  app.get('/cloud-accounts/:id/cost/signals', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadAccount(req.workspaceId!, id)
    const provider = row.provider as Provider
    const driver = driverFor(provider)
    const secrets = await loadAccountSecrets(id)
    const period = { ...defaultCostPeriod(), ...costQuerySchema.parse(req.query) }
    const [resources, extras] = await Promise.all([
      driver.listResources(row.config as DriverConfig, secrets, {}).catch(() => []),
      driver.getCostExtras
        ? cachedCostRead(app.redis, ['extras', id, period], config.CLOUD_COST_EXTRAS_TTL_SECONDS, () =>
            driver.getCostExtras!(row.config as DriverConfig, secrets, period),
          ).catch(() => null)
        : Promise.resolve(null),
    ])
    return { signals: deterministicSignals(resources, extras?.rightsizing ?? []) }
  })

  // The last analysis for this window, if one was run. Free — never starts a
  // model call, so opening the tab costs nothing until somebody asks.
  app.get('/cloud-accounts/:id/cost/analysis', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const query = costQuerySchema.parse(req.query)
    await loadAccount(req.workspaceId!, id)
    const period = { ...defaultCostPeriod(), ...(query.from ? { from: query.from } : {}), ...(query.to ? { to: query.to } : {}) }
    const hit = await app.redis.get(analysisKey(id, period)).catch(() => null)
    return { analysis: hit ? (JSON.parse(hit) as CostAnalysis) : null, period }
  })

  // Runs a model turn, so it is an editor action and it is audited — the read
  // role can look at an analysis but cannot spend one.
  app.post('/cloud-accounts/:id/cost/analyze', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = analyzeBodySchema.parse(req.body ?? {})
    const row = await loadAccount(req.workspaceId!, id)
    const period = { ...defaultCostPeriod(), ...(body.from ? { from: body.from } : {}), ...(body.to ? { to: body.to } : {}) }
    const key = analysisKey(id, period)
    if (!body.force) {
      const hit = await app.redis.get(key).catch(() => null)
      if (hit) return { analysis: JSON.parse(hit) as CostAnalysis, cached: true, period }
    }
    const secrets = await loadAccountSecrets(id)
    let analysis: CostAnalysis
    try {
      analysis = await analyzeAccountCost({
        workspaceId: req.workspaceId!,
        provider: row.provider as Provider,
        config: row.config as DriverConfig,
        secrets,
        period,
        modelId: body.modelId ?? null,
      })
    } catch (err) {
      // AppError (assistant disabled, nothing readable) passes through as
      // itself; only a provider failure is mapped to the provider status.
      if (err instanceof AppError) throw err
      throw mapProviderError(err)
    }
    // An analysis is about a billing window and goes stale with it, so it is
    // cached, not stored: no table, no migration, and nothing to keep in sync
    // with a bill that changes underneath it.
    await app.redis.set(key, JSON.stringify(analysis), 'EX', config.CLOUD_COST_ANALYSIS_TTL_SECONDS).catch(() => {})
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'cloud_account.cost_analyze',
      resourceType: 'cloud_account',
      resourceId: id,
      metadata: { period, model: analysis.model, findings: analysis.findings.length, warnings: analysis.warnings.length },
      ip: req.ip,
    })
    return { analysis, cached: false, period }
  })

  // Observed CPU for one VM, one shape for every provider that publishes it
  // (docs/CLOUD.md Phase 6): hourly averages in PERCENT plus the peak, which is
  // what Compare & plan sizes a smaller alternative from. AWS reads CloudWatch,
  // Azure reads Azure Monitor, GCP reads Cloud Monitoring; anyone else is
  // refused by name rather than answered with an empty series that reads idle.
  app.get('/cloud-accounts/:id/observed-cpu', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const q = observedCpuQuerySchema.parse(req.query)
    const row = await loadAccount(req.workspaceId!, id)
    const cfg = row.config as DriverConfig
    const driver = driverFor(row.provider as Provider)
    if (row.provider !== 'aws' && !driver.getCpuUtilization) {
      throw errors.badRequest('cpu_metrics_unsupported', `${row.provider} publishes no platform CPU metric we read`)
    }
    if (row.provider === 'aws' && !q.service) throw errors.badRequest('service_required', 'service is ec2 or rds for aws')
    if (row.provider === 'azure' && !isAzureVmId(cfg.subscriptionId ?? '', q.resourceId)) {
      throw errors.badRequest('invalid_resource_id', 'resourceId must be a virtual machine id in this subscription')
    }
    if (row.provider === 'gcp' && !isGcpInstanceId(q.resourceId)) {
      throw errors.badRequest('invalid_resource_id', 'resourceId must be a numeric Compute Engine instance id')
    }
    const endTime = new Date()
    const window = { startTime: new Date(endTime.getTime() - RANGE_SECONDS[q.range]! * 1000), endTime, period: 3600 }
    const secrets = await loadAccountSecrets(id)
    let points
    try {
      points =
        row.provider === 'aws'
          ? await getAwsMetrics(cfg, secrets, cfg.region || 'us-east-1', {
              namespace: q.service === 'rds' ? 'AWS/RDS' : 'AWS/EC2',
              metric: 'CPUUtilization',
              stat: 'Average',
              dimensions: [{ Name: q.service === 'rds' ? 'DBInstanceIdentifier' : 'InstanceId', Value: q.resourceId }],
              ...window,
            })
          : await driver.getCpuUtilization!(cfg, secrets, q.resourceId, window)
    } catch (err) {
      throw mapProviderError(err)
    }
    const source = row.provider === 'aws' ? 'CloudWatch' : row.provider === 'azure' ? 'Azure Monitor' : 'Cloud Monitoring'
    return {
      provider: row.provider,
      source,
      range: q.range,
      period: window.period,
      points,
      // no datapoints is "not observed", never 0% busy
      peakPct: points.length ? Math.round(Math.max(...points.map((p) => p.value)) * 10) / 10 : null,
    }
  })

  // CloudWatch timeseries for one metric (AWS only). Point it at any namespace/
  // metric/dimension, e.g. AWS/EC2 CPUUtilization dimensionName=InstanceId.
  app.get('/cloud-accounts/:id/metrics', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const q = metricsQuerySchema.parse(req.query)
    const row = await loadAccount(req.workspaceId!, id)
    if (row.provider !== 'aws') {
      throw errors.badRequest('metrics_unsupported', `Metrics are only available for aws accounts (got ${row.provider})`)
    }
    const secrets = await loadAccountSecrets(id)
    const cfg = row.config as DriverConfig
    const region = cfg.region || 'us-east-1'
    const endTime = new Date()
    const startTime = new Date(endTime.getTime() - RANGE_SECONDS[q.range]! * 1000)
    // default period bounds the series to ~200 points, rounded to a 60s multiple
    const period = q.period ?? Math.max(60, Math.ceil(RANGE_SECONDS[q.range]! / 200 / 60) * 60)
    const dimensions =
      q.dimensionName && q.dimensionValue ? [{ Name: q.dimensionName, Value: q.dimensionValue }] : []
    try {
      const points = await getAwsMetrics(cfg, secrets, region, {
        namespace: q.namespace,
        metric: q.metric,
        stat: q.stat,
        dimensions,
        startTime,
        endTime,
        period,
      })
      return { namespace: q.namespace, metric: q.metric, stat: q.stat, range: q.range, period, points }
    } catch (err) {
      throw mapProviderError(err)
    }
  })
}
