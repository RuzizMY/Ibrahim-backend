import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { errors } from '../../lib/errors.js'
import { createRedis } from '../../redis.js'
import { deterministicSignals } from '../cloud-accounts/cost-analyze.js'
import { cachedCostRead, costCapabilities } from '../cloud-accounts/cost-detail.js'
import { defaultCostPeriod, driverFor, type Config as DriverConfig } from '../cloud-accounts/drivers.js'
import type { Provider } from '../cloud-accounts/registry.js'
import { loadAccount, loadAccountSecrets, type CloudAccountRow } from '../cloud-accounts/service.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * The cloud COST read tools.
 *
 * `listCloudResources` already told the assistant which accounts exist; it could
 * not say what any of them cost, so "why did the bill go up" had no answer that
 * did not start with the operator pasting a screenshot. These four give it one:
 * the bill (`getCloudCost`), one dimension under a line of it
 * (`getCloudCostBreakdown`), what the account actually runs
 * (`listCloudAccountResources`), and the deterministic waste signals plus the
 * provider's own rightsizing recommendations (`getCloudCostSignals`).
 *
 * Reads only, and that is a decision. There is no cloud write path in the
 * platform at all, and the first one must not be a model asking to terminate an
 * instance — a cost recommendation is something a person acts on in their own
 * console (`AI_ASSISTANT_TOOLS.md` §8, the same line the agent command channel
 * sits behind).
 *
 * Every read goes through the SAME cache the `/cloud-accounts/:id/cost/*` routes
 * use, because Cost Explorer bills per request: a reader who opens the Cost tab
 * and then asks the assistant about it pays once, not twice.
 */

let toolRedis: Redis | null = null
const redis = (): Redis => {
  if (!toolRedis) toolRedis = createRedis('assistant-cloud')
  return toolRedis
}

export function closeAssistantCloudTools(): void {
  toolRedis?.disconnect()
  toolRedis = null
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Accounts are named in the UI ("prod-aws"), so a model will say the name. */
async function resolveAccount(ctx: ToolContext, ref: string): Promise<CloudAccountRow> {
  const [byName] = await db
    .select()
    .from(cloudAccounts)
    .where(and(eq(cloudAccounts.name, ref), eq(cloudAccounts.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (byName) return byName
  if (UUID_RE.test(ref)) return loadAccount(ctx.workspaceId, ref)
  throw errors.notFound('cloud_account', ref)
}

/** Sole account when the model did not name one — the common single-account case. */
async function resolveOrOnly(ctx: ToolContext, ref: string | undefined): Promise<CloudAccountRow> {
  if (ref) return resolveAccount(ctx, ref)
  const rows = await db
    .select()
    .from(cloudAccounts)
    .where(eq(cloudAccounts.workspaceId, ctx.workspaceId))
    .orderBy(desc(cloudAccounts.createdAt))
    .limit(2)
  if (rows.length === 1) return rows[0]!
  if (rows.length === 0) throw errors.notFound('cloud_account', 'none connected')
  // Picking one of several would be inventing an answer (the PLAN_13 resolver's rule).
  throw errors.badRequest('account_required', 'This workspace has several cloud accounts; name the one you mean.')
}

const periodOf = (from?: string, to?: string) => ({
  ...defaultCostPeriod(),
  ...(from ? { from } : {}),
  ...(to ? { to } : {}),
})

const accountField = { type: 'string', description: 'cloud account name or id; omit when the workspace has only one' }
const windowFields = {
  from: { type: 'string', description: 'window start, YYYY-MM-DD (defaults to the start of this month)' },
  to: { type: 'string', description: 'window end, YYYY-MM-DD, exclusive (defaults to today)' },
}

const accountCitation = (row: { id: string; name: string }) => [
  { kind: 'document' as const, label: row.name, href: `/cloud?tab=cost&account=${row.id}`, resourceId: row.id },
]

// ---- the bill --------------------------------------------------------------

const getCloudCostInput = z.object({
  account: z.string().max(200).optional(),
  from: z.string().max(32).optional(),
  to: z.string().max(32).optional(),
})

const getCloudCost: AssistantTool<z.infer<typeof getCloudCostInput>> = {
  name: 'getCloudCost',
  description:
    "One cloud account's bill for a window: total, cost per service, and any configured budgets with their actual and forecast spend.",
  risk: 'read',
  input: getCloudCostInput,
  parameters: objectSchema({ account: accountField, ...windowFields }),
  async run(ctx, input) {
    const row = await resolveOrOnly(ctx, input.account)
    const period = periodOf(input.from, input.to)
    const secrets = await loadAccountSecrets(row.id)
    const report = await cachedCostRead(redis(), ['summary', row.id, period], config.CLOUD_COST_CACHE_TTL_SECONDS, () =>
      driverFor(row.provider as Provider).getCost(row.config as DriverConfig, secrets, period),
    )
    return {
      account: { id: row.id, name: row.name, provider: row.provider },
      period,
      currency: report.currency,
      total: report.total,
      // The tail of a long bill is noise in a prompt; the biggest lines are the answer.
      items: [...report.items].sort((a, b) => b.cost - a.cost).slice(0, 25),
      budgets: report.budgets ?? [],
    }
  },
  cite: (_input, output) => accountCitation((output as { account: { id: string; name: string } }).account),
}

// ---- one dimension under it ------------------------------------------------

const getCloudCostBreakdownInput = z.object({
  account: z.string().max(200).optional(),
  groupBy: z
    .enum(['service', 'usage_type', 'region', 'instance_type', 'linked_account', 'record_type', 'operation', 'purchase_type', 'resource_group', 'resource', 'tag'])
    .default('service'),
  tagKey: z.string().max(128).optional(),
  service: z.string().max(200).optional(),
  granularity: z.enum(['DAILY', 'MONTHLY']).default('MONTHLY'),
  from: z.string().max(32).optional(),
  to: z.string().max(32).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const getCloudCostBreakdown: AssistantTool<z.infer<typeof getCloudCostBreakdownInput>> = {
  name: 'getCloudCostBreakdown',
  description:
    'Slice a cloud bill by one dimension (service, usage type, region, instance type, tag, ...), optionally narrowed to a single service, with each group compared against the previous window of equal length. Use this to answer "what inside <service> got more expensive".',
  risk: 'read',
  input: getCloudCostBreakdownInput,
  parameters: objectSchema({
    account: accountField,
    groupBy: {
      type: 'string',
      enum: ['service', 'usage_type', 'region', 'instance_type', 'linked_account', 'record_type', 'operation', 'purchase_type', 'resource_group', 'resource', 'tag'],
      description: 'the dimension to group by; not every provider supports every one',
    },
    tagKey: { type: 'string', description: 'required when groupBy is "tag"' },
    service: { type: 'string', description: 'narrow to one service, exactly as it is named on the bill' },
    granularity: { type: 'string', enum: ['DAILY', 'MONTHLY'], description: 'DAILY gives the day-by-day shape' },
    ...windowFields,
    limit: { type: 'integer', minimum: 1, maximum: 100, description: 'groups to name before the rest are folded together' },
  }),
  async run(ctx, input) {
    const row = await resolveOrOnly(ctx, input.account)
    const provider = row.provider as Provider
    const driver = driverFor(provider)
    const caps = costCapabilities(provider)
    // Say what this provider cannot do rather than returning an empty slice the
    // model would read as "nothing costs anything on that dimension".
    if (!driver.getCostBreakdown) {
      throw errors.badRequest('cost_breakdown_unsupported', caps.reason ?? `${provider} exposes no cost breakdown API`)
    }
    if (!caps.dimensions.includes(input.groupBy)) {
      throw errors.badRequest(
        'dimension_unsupported',
        `${provider} cannot group cost by "${input.groupBy}" (supported: ${caps.dimensions.join(', ')})`,
      )
    }
    const period = periodOf(input.from, input.to)
    const query = {
      ...period,
      groupBy: input.groupBy,
      ...(input.tagKey ? { tagKey: input.tagKey } : {}),
      ...(input.service ? { service: input.service } : {}),
      granularity: input.granularity,
      limit: clampLimit(input.limit, 20),
      compare: true,
    }
    const secrets = await loadAccountSecrets(row.id)
    const report = await cachedCostRead(redis(), ['breakdown', row.id, query], config.CLOUD_COST_CACHE_TTL_SECONDS, () =>
      driver.getCostBreakdown!(row.config as DriverConfig, secrets, query),
    )
    return {
      account: { id: row.id, name: row.name, provider: row.provider },
      dimension: report.dimension,
      service: report.service,
      period: report.period,
      currency: report.currency,
      total: report.total,
      previousTotal: report.prevTotal,
      // The series is the shape, not the answer, and would spend the turn's
      // byte budget saying what the ranked groups already say.
      groups: report.items.map((i) => ({
        key: i.key,
        cost: i.cost,
        sharePct: Number((i.share * 100).toFixed(1)),
        previousCost: i.prevCost,
        changePct: i.changePct == null ? null : Number(i.changePct.toFixed(1)),
      })),
      truncated: report.truncated,
    }
  },
  cite: (_input, output) => accountCitation((output as { account: { id: string; name: string } }).account),
}

// ---- what the account runs -------------------------------------------------

const listCloudAccountResourcesInput = z.object({
  account: z.string().max(200).optional(),
  type: z.enum(['compute', 'database', 'storage', 'loadbalancer', 'network', 'cdn', 'serverless', 'other']).optional(),
  region: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})

const listCloudAccountResources: AssistantTool<z.infer<typeof listCloudAccountResourcesInput>> = {
  name: 'listCloudAccountResources',
  description:
    'Live inventory inside one cloud account — instances, databases, load balancers, storage — with their type, region, status and size. This is what the provider currently runs, not what the platform deployed.',
  risk: 'read',
  input: listCloudAccountResourcesInput,
  parameters: objectSchema({
    account: accountField,
    type: {
      type: 'string',
      enum: ['compute', 'database', 'storage', 'loadbalancer', 'network', 'cdn', 'serverless', 'other'],
      description: 'optional resource kind filter',
    },
    region: { type: 'string', description: 'optional region filter' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'how many resources to return' },
  }),
  async run(ctx, input) {
    const row = await resolveOrOnly(ctx, input.account)
    const secrets = await loadAccountSecrets(row.id)
    const items = await driverFor(row.provider as Provider).listResources(row.config as DriverConfig, secrets, {
      ...(input.type ? { type: input.type } : {}),
      ...(input.region ? { region: input.region } : {}),
    })
    const limit = clampLimit(input.limit, 40)
    return {
      account: { id: row.id, name: row.name, provider: row.provider },
      total: items.length,
      truncated: Math.max(0, items.length - limit),
      // Full metadata is megabytes of security groups and listener rules; the
      // shape a cost question needs is what it is, where, and how big.
      items: items.slice(0, limit).map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        region: r.region,
        status: r.status,
        service: typeof r.metadata?.service === 'string' ? r.metadata.service : null,
        size:
          (typeof r.metadata?.instanceType === 'string' && r.metadata.instanceType) ||
          (typeof r.metadata?.instanceClass === 'string' && r.metadata.instanceClass) ||
          null,
      })),
    }
  },
  cite: (_input, output) => accountCitation((output as { account: { id: string; name: string } }).account),
}

// ---- the deterministic half ------------------------------------------------

const getCloudCostSignalsInput = z.object({
  account: z.string().max(200).optional(),
  from: z.string().max(32).optional(),
  to: z.string().max(32).optional(),
})

const getCloudCostSignals: AssistantTool<z.infer<typeof getCloudCostSignalsInput>> = {
  name: 'getCloudCostSignals',
  description:
    "Waste signals the platform derived from this account's own inventory (stopped instances still holding disks, load balancers with no healthy targets, NAT gateways) plus the provider's own rightsizing recommendations, commitment utilization, credits and anomaly findings. Prefer these over guessing: the priced ones are priced by the provider.",
  risk: 'read',
  input: getCloudCostSignalsInput,
  parameters: objectSchema({ account: accountField, ...windowFields }),
  async run(ctx, input) {
    const row = await resolveOrOnly(ctx, input.account)
    const provider = row.provider as Provider
    const driver = driverFor(provider)
    const period = periodOf(input.from, input.to)
    const secrets = await loadAccountSecrets(row.id)
    const [resources, extras] = await Promise.all([
      driver.listResources(row.config as DriverConfig, secrets, {}).catch(() => []),
      driver.getCostExtras
        ? cachedCostRead(redis(), ['extras', row.id, period], config.CLOUD_COST_EXTRAS_TTL_SECONDS, () =>
            driver.getCostExtras!(row.config as DriverConfig, secrets, period),
          ).catch(() => null)
        : Promise.resolve(null),
    ])
    return {
      account: { id: row.id, name: row.name, provider: row.provider },
      period,
      signals: deterministicSignals(resources, extras?.rightsizing ?? []),
      // null is "the provider would not tell us", which is not the same as zero.
      commitments: extras ? { savingsPlans: extras.savingsPlans, reservations: extras.reservations } : null,
      credits: extras?.credits ?? null,
      anomalies: extras?.anomalies ?? [],
      forecast: extras?.forecast ?? null,
      unavailable: driver.getCostExtras ? [] : [`${provider} exposes no credits, commitments or recommendations`],
    }
  },
  cite: (_input, output) => accountCitation((output as { account: { id: string; name: string } }).account),
}

export const ASSISTANT_CLOUD_TOOLS = [
  getCloudCost,
  getCloudCostBreakdown,
  listCloudAccountResources,
  getCloudCostSignals,
] as unknown as AssistantTool<never>[]
