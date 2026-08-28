import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { vault } from '../../lib/vault.js'
import { getAwsMetrics } from './aws-deep.js'
import {
  ProviderError,
  defaultCostPeriod,
  driverFor,
  type Config as DriverConfig,
} from './drivers.js'
import { PROVIDERS, providerSpec, type Provider } from './registry.js'
import {
  findAccountDependents,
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
  const secrets = await loadAccountSecrets(row.id)
  const result = await driverFor(row.provider as Provider).ping(row.config as DriverConfig, secrets)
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

  app.post('/cloud-accounts', { preHandler: write }, async (req, reply) => {
    const body = createSchema.parse(req.body)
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
    await loadAccount(req.workspaceId!, id) // 404 outside workspace before touching the vault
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
