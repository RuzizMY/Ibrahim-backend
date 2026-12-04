import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import { resolveAwsCreds } from './aws-deep.js'
import {
  ProviderError,
  awsPost,
  timedFetch,
  type Config,
  type CostBreakdownQuery,
  type CostBreakdownReport,
  type CostExtras,
  type CostGroupBy,
  type CostGroupRow,
  type CostItem,
  type CostPeriod,
  type CostSeriesPoint,
  type Secrets,
} from './drivers.js'
import type { Provider } from './registry.js'

/**
 * Cost DETAIL — the dimension under a summary line item.
 *
 * `getCost` answers "what did this account cost, by service". That is one
 * question with one shape, and every caller already pays for it. A drill-down
 * asks a different question — one dimension, optionally narrowed to one service,
 * at a granularity the caller picked — so it is a separate driver method and a
 * separate route rather than a growing summary.
 *
 * Three providers can answer it and three cannot, which is why the methods are
 * OPTIONAL on `CloudDriver`: a provider with no dimension API must say so (the
 * route turns a missing method into `cost_breakdown_unsupported`), because
 * "this provider exposes no breakdown" and "this service cost nothing" must
 * never render as the same empty chart.
 */

// --- read cache -----------------------------------------------------------

/**
 * Cost-detail read cache. AWS Cost Explorer bills $0.01 PER REQUEST and refreshes
 * its data once or twice a day, so re-asking the same question inside the TTL
 * bills the customer for an answer that cannot have changed.
 *
 * It is a CACHE, never a store: nothing here is the record of anybody's bill, a
 * miss just costs a provider call, and a Redis failure is invisible. The route
 * layer and the assistant's cost tools both go through it, so a reader who
 * clicks and then asks the assistant the same thing pays once.
 */
export async function cachedCostRead<T>(
  redis: Redis,
  parts: unknown[],
  ttlSeconds: number,
  load: () => Promise<T>,
): Promise<T> {
  if (ttlSeconds <= 0) return load()
  const key = `cloudcost:${createHash('sha1').update(JSON.stringify(parts)).digest('hex')}`
  const hit = await redis.get(key).catch(() => null)
  if (hit) {
    try {
      return JSON.parse(hit) as T
    } catch {
      // a poisoned entry is not worth a 500 — fall through and re-read
    }
  }
  const fresh = await load()
  await redis.set(key, JSON.stringify(fresh), 'EX', ttlSeconds).catch(() => {})
  return fresh
}

// --- capabilities ---------------------------------------------------------

export interface CostCapabilities {
  breakdown: boolean
  dimensions: CostGroupBy[]
  granularities: Array<'DAILY' | 'MONTHLY'>
  /** dimension values can be enumerated for a picker without guessing */
  dimensionValues: boolean
  extras: {
    credits: boolean
    commitments: boolean
    anomalies: boolean
    rightsizing: boolean
    forecast: boolean
  }
  /** why a `false` above is false, for the UI to show instead of an empty panel */
  reason: string | null
}

const NO_DETAIL = (reason: string): CostCapabilities => ({
  breakdown: false,
  dimensions: [],
  granularities: [],
  dimensionValues: false,
  extras: { credits: false, commitments: false, anomalies: false, rightsizing: false, forecast: false },
  reason,
})

export const COST_CAPABILITIES: Record<Provider, CostCapabilities> = {
  aws: {
    breakdown: true,
    dimensions: ['service', 'usage_type', 'region', 'instance_type', 'linked_account', 'record_type', 'operation', 'purchase_type', 'tag'],
    granularities: ['DAILY', 'MONTHLY'],
    dimensionValues: true,
    extras: { credits: true, commitments: true, anomalies: true, rightsizing: true, forecast: true },
    reason: null,
  },
  azure: {
    breakdown: true,
    // Cost Management groups by its own dimension names; the ones with an honest
    // mapping are offered and the rest are refused rather than approximated.
    dimensions: ['service', 'usage_type', 'region', 'resource_group', 'resource', 'record_type', 'linked_account'],
    granularities: ['DAILY', 'MONTHLY'],
    dimensionValues: false,
    extras: { credits: false, commitments: false, anomalies: false, rightsizing: false, forecast: false },
    reason: null,
  },
  digitalocean: {
    // Invoice line items, not a query API: no region on a line, and the smallest
    // window an invoice describes is a billing period.
    breakdown: true,
    dimensions: ['service', 'usage_type', 'resource'],
    granularities: ['MONTHLY'],
    dimensionValues: false,
    extras: { credits: false, commitments: false, anomalies: false, rightsizing: false, forecast: false },
    reason: null,
  },
  linode: NO_DETAIL('Linode invoices expose totals per invoice, not a cost dimension API'),
  hetzner: NO_DETAIL('Hetzner exposes no billing API'),
  vultr: NO_DETAIL('Vultr exposes account balance and invoices, not a cost dimension API'),
  gcp: NO_DETAIL('GCP cost requires a BigQuery billing export; there is no live cost API to break down'),
  cloudflare: NO_DETAIL('Cloudflare exposes no per-account billing API on the standard plan'),
}

export const costCapabilities = (provider: Provider): CostCapabilities => COST_CAPABILITIES[provider]

/** Refuse a dimension the provider cannot group by, naming the ones it can. */
export function assertDimension(provider: Provider, groupBy: CostGroupBy): void {
  const caps = COST_CAPABILITIES[provider]
  if (!caps.breakdown) throw new ProviderError('billing_scope_missing', caps.reason ?? `${provider} has no cost breakdown`)
  if (!caps.dimensions.includes(groupBy)) {
    throw new ProviderError(
      'billing_scope_missing',
      `${provider} cannot group cost by "${groupBy}" (supported: ${caps.dimensions.join(', ')})`,
    )
  }
}

// --- shared shaping -------------------------------------------------------

const DAY_MS = 86_400_000

const dayISO = (d: Date): string => d.toISOString().slice(0, 10)

/** The window of equal length immediately before [from, to). */
export function previousWindow(period: CostPeriod): CostPeriod {
  const from = Date.parse(`${period.from}T00:00:00Z`)
  const to = Date.parse(`${period.to}T00:00:00Z`)
  const span = Math.max(DAY_MS, to - from)
  return { from: dayISO(new Date(from - span)), to: period.from }
}

/**
 * Sum a series into ranked groups. `limit` names how many groups are reported
 * individually; the rest are folded into `truncated` rather than silently
 * dropped, because a chart missing a row it did not mention is a wrong answer.
 */
export function shapeGroups(
  series: CostSeriesPoint[],
  prev: Map<string, number> | null,
  limit: number,
): { items: CostGroupRow[]; total: number; truncated: { count: number; cost: number } | null } {
  const sums = new Map<string, number>()
  for (const point of series) {
    for (const g of point.groups) sums.set(g.key, (sums.get(g.key) ?? 0) + g.cost)
  }
  const total = [...sums.values()].reduce((s, v) => s + v, 0)
  const ranked = [...sums.entries()].sort((a, b) => b[1] - a[1])
  const head = ranked.slice(0, limit)
  const tail = ranked.slice(limit)
  const items: CostGroupRow[] = head.map(([key, cost]) => {
    const prevCost = prev ? (prev.get(key) ?? 0) : null
    return {
      key,
      cost,
      share: total > 0 ? cost / total : 0,
      prevCost,
      // A new line item has no percentage change — 0 → $40 is not "+∞%", it is
      // "new". The UI says so; inventing a number here would hide that.
      changePct: prevCost === null || prevCost === 0 ? null : ((cost - prevCost) / prevCost) * 100,
    }
  })
  const truncated = tail.length > 0 ? { count: tail.length, cost: tail.reduce((s, [, v]) => s + v, 0) } : null
  return { items, total, truncated }
}

// --- AWS ------------------------------------------------------------------

const CE_HEADERS = (target: string): Record<string, string> => ({
  'content-type': 'application/x-amz-json-1.1',
  'x-amz-target': `AWSInsightsIndexService.${target}`,
})

/** Cost Explorer is a global service pinned to us-east-1. */
const CE_REGION = 'us-east-1'

const AWS_DIMENSIONS: Partial<Record<CostGroupBy, string>> = {
  service: 'SERVICE',
  usage_type: 'USAGE_TYPE',
  region: 'REGION',
  instance_type: 'INSTANCE_TYPE',
  linked_account: 'LINKED_ACCOUNT',
  record_type: 'RECORD_TYPE',
  operation: 'OPERATION',
  purchase_type: 'PURCHASE_TYPE',
}

interface CeResult {
  ResultsByTime?: Array<{
    TimePeriod?: { Start?: string; End?: string }
    Groups?: Array<{ Keys?: string[]; Metrics?: Record<string, { Amount?: string; Unit?: string }> }>
    Total?: Record<string, { Amount?: string; Unit?: string }>
  }>
}

/** 403 from Cost Explorer is a permissions answer, not an outage. */
async function ceCall<T>(creds: Awaited<ReturnType<typeof resolveAwsCreds>>, target: string, body: unknown): Promise<T> {
  const res = await awsPost('ce', CE_REGION, creds, JSON.stringify(body), CE_HEADERS(target))
  if (res.status === 403) {
    throw new ProviderError('billing_scope_missing', `AWS Cost Explorer access denied for these credentials (${target})`)
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new ProviderError('unreachable', `aws ${target} responded ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`)
  }
  return (await res.json()) as T
}

const ceGroupBy = (q: CostBreakdownQuery) =>
  q.groupBy === 'tag'
    ? [{ Type: 'TAG', Key: q.tagKey! }]
    : [{ Type: 'DIMENSION', Key: AWS_DIMENSIONS[q.groupBy]! }]

const ceFilter = (service?: string) =>
  service ? { Dimensions: { Key: 'SERVICE', Values: [service], MatchOptions: ['EQUALS'] } } : undefined

/**
 * A TAG group key comes back as "env$prod" (and "env$" for untagged). Splitting
 * on the first `$` keeps the value; an empty value is named, since "untagged" is
 * usually the row somebody is looking for.
 */
const readKey = (q: CostBreakdownQuery, raw: string): string => {
  if (q.groupBy !== 'tag') return raw || 'unattributed'
  const idx = raw.indexOf('$')
  const value = idx === -1 ? raw : raw.slice(idx + 1)
  return value || `untagged (${q.tagKey})`
}

function ceSeries(body: CeResult, q: CostBreakdownQuery): { series: CostSeriesPoint[]; currency: string } {
  let currency = 'USD'
  const series: CostSeriesPoint[] = []
  for (const window of body.ResultsByTime ?? []) {
    const groups: Array<{ key: string; cost: number }> = []
    for (const g of window.Groups ?? []) {
      const metric = g.Metrics?.UnblendedCost
      if (metric?.Unit) currency = metric.Unit
      groups.push({ key: readKey(q, g.Keys?.[0] ?? ''), cost: Number(metric?.Amount ?? 0) })
    }
    series.push({
      start: window.TimePeriod?.Start ?? q.from,
      end: window.TimePeriod?.End ?? q.to,
      groups,
    })
  }
  return { series, currency }
}

export async function awsCostBreakdown(
  cfg: Config,
  secrets: Secrets,
  q: CostBreakdownQuery,
): Promise<CostBreakdownReport> {
  assertDimension('aws', q.groupBy)
  if (q.groupBy === 'tag' && !q.tagKey) {
    throw new ProviderError('billing_scope_missing', 'Grouping by tag needs a tag key')
  }
  const creds = await resolveAwsCreds(cfg, secrets, cfg.region || CE_REGION)

  // Cost Explorer bills per request, so the comparison window is ONE extra call
  // at MONTHLY granularity — the previous period's shape is not drawn, only its
  // per-key totals are subtracted.
  const body = await ceCall<CeResult>(creds, 'GetCostAndUsage', {
    TimePeriod: { Start: q.from, End: q.to },
    Granularity: q.granularity,
    Metrics: ['UnblendedCost'],
    GroupBy: ceGroupBy(q),
    ...(ceFilter(q.service) ? { Filter: ceFilter(q.service) } : {}),
  })
  const { series, currency } = ceSeries(body, q)

  let prev: Map<string, number> | null = null
  let prevTotal: number | null = null
  if (q.compare) {
    const window = previousWindow({ from: q.from, to: q.to })
    const prevBody = await ceCall<CeResult>(creds, 'GetCostAndUsage', {
      TimePeriod: { Start: window.from, End: window.to },
      Granularity: 'MONTHLY',
      Metrics: ['UnblendedCost'],
      GroupBy: ceGroupBy(q),
      ...(ceFilter(q.service) ? { Filter: ceFilter(q.service) } : {}),
    }).catch(() => null)
    if (prevBody) {
      prev = new Map()
      for (const w of prevBody.ResultsByTime ?? []) {
        for (const g of w.Groups ?? []) {
          const key = readKey(q, g.Keys?.[0] ?? '')
          prev.set(key, (prev.get(key) ?? 0) + Number(g.Metrics?.UnblendedCost?.Amount ?? 0))
        }
      }
      prevTotal = [...prev.values()].reduce((s, v) => s + v, 0)
    }
  }

  const { items, total, truncated } = shapeGroups(series, prev, q.limit)
  return {
    provider: 'aws',
    dimension: q.groupBy,
    tagKey: q.tagKey ?? null,
    granularity: q.granularity,
    currency,
    total,
    prevTotal,
    items,
    series,
    period: { from: q.from, to: q.to },
    truncated,
    service: q.service ?? null,
  }
}

/** Values a dimension actually took in the window — the drill picker, not a guess. */
export async function awsDimensionValues(
  cfg: Config,
  secrets: Secrets,
  period: CostPeriod,
  dimension: CostGroupBy,
): Promise<string[]> {
  assertDimension('aws', dimension)
  if (dimension === 'tag') throw new ProviderError('billing_scope_missing', 'Tag keys are listed by GetTags, not GetDimensionValues')
  const creds = await resolveAwsCreds(cfg, secrets, cfg.region || CE_REGION)
  const body = await ceCall<{ DimensionValues?: Array<{ Value?: string }> }>(creds, 'GetDimensionValues', {
    TimePeriod: { Start: period.from, End: period.to },
    Dimension: AWS_DIMENSIONS[dimension]!,
  })
  return (body.DimensionValues ?? []).map((d) => d.Value ?? '').filter(Boolean)
}

/** Tag keys in use in the window, so "group by tag" can offer real keys. */
export async function awsTagKeys(cfg: Config, secrets: Secrets, period: CostPeriod): Promise<string[]> {
  const creds = await resolveAwsCreds(cfg, secrets, cfg.region || CE_REGION)
  const body = await ceCall<{ Tags?: string[] }>(creds, 'GetTags', {
    TimePeriod: { Start: period.from, End: period.to },
  })
  return (body.Tags ?? []).filter(Boolean)
}

/**
 * The context a bill needs and the summary route never had: what was NOT usage
 * (credits, refunds, tax), how well the commitments are used, what Cost Explorer
 * itself flagged as anomalous, what it recommends resizing, and where the month
 * lands. Every one is best-effort and independently degradable — six Cost
 * Explorer calls, each of which can be refused by IAM without taking the others
 * down, and each `null` says "not available" rather than zero.
 */
export async function awsCostExtras(cfg: Config, secrets: Secrets, period: CostPeriod): Promise<CostExtras> {
  const creds = await resolveAwsCreds(cfg, secrets, cfg.region || CE_REGION)
  const soft = <T>(p: Promise<T>, fallback: T): Promise<T> => p.catch(() => fallback)

  const [recordTypes, savings, reservations, anomalies, rightsizing, forecast] = await Promise.all([
    soft(
      ceCall<CeResult>(creds, 'GetCostAndUsage', {
        TimePeriod: { Start: period.from, End: period.to },
        Granularity: 'MONTHLY',
        Metrics: ['UnblendedCost'],
        GroupBy: [{ Type: 'DIMENSION', Key: 'RECORD_TYPE' }],
      }),
      null as CeResult | null,
    ),
    soft(
      ceCall<{
        Total?: {
          Utilization?: { TotalCommitment?: string; UsedCommitment?: string; UnusedCommitment?: string; UtilizationPercentage?: string }
          Savings?: { NetSavings?: string; OnDemandCostEquivalent?: string }
        }
      }>(creds, 'GetSavingsPlansUtilization', { TimePeriod: { Start: period.from, End: period.to } }),
      null,
    ),
    soft(
      ceCall<{
        Total?: { UtilizationPercentage?: string; PurchasedHours?: string; TotalActualHours?: string; NetRISavings?: string }
      }>(creds, 'GetReservationUtilization', { TimePeriod: { Start: period.from, End: period.to } }),
      null,
    ),
    soft(
      ceCall<{
        Anomalies?: Array<{
          AnomalyId?: string
          AnomalyStartDate?: string
          AnomalyEndDate?: string
          DimensionValue?: string
          Impact?: { TotalImpact?: number; TotalImpactPercentage?: number; MaxImpact?: number }
          RootCauses?: Array<{ Service?: string; Region?: string; UsageType?: string; LinkedAccount?: string }>
        }>
      }>(creds, 'GetAnomalies', { DateInterval: { StartDate: period.from, EndDate: period.to } }),
      null,
    ),
    soft(
      ceCall<{
        RightsizingRecommendations?: Array<{
          RightsizingType?: string
          CurrentInstance?: {
            ResourceId?: string
            InstanceName?: string
            MonthlyCost?: string
            CurrencyCode?: string
            ResourceDetails?: { EC2ResourceDetails?: { InstanceType?: string; Region?: string } }
          }
          TerminateRecommendationDetail?: { EstimatedMonthlySavings?: string; CurrencyCode?: string }
          ModifyRecommendationDetail?: {
            TargetInstances?: Array<{
              EstimatedMonthlySavings?: string
              CurrencyCode?: string
              ResourceDetails?: { EC2ResourceDetails?: { InstanceType?: string } }
            }>
          }
        }>
      }>(creds, 'GetRightsizingRecommendation', {
        Service: 'AmazonEC2',
        Configuration: { RecommendationTarget: 'SAME_INSTANCE_FAMILY', BenefitsConsidered: true },
        PageSize: 100,
      }),
      null,
    ),
    soft(awsForecast(creds, period), null),
  ])

  const credits: CostItem[] = []
  for (const w of recordTypes?.ResultsByTime ?? []) {
    for (const g of w.Groups ?? []) {
      const kind = g.Keys?.[0] ?? ''
      // Usage is the bill itself and is already the summary; everything else is
      // the part of the invoice the summary never showed.
      if (!kind || kind === 'Usage') continue
      const metric = g.Metrics?.UnblendedCost
      credits.push({
        service: kind,
        sku: kind,
        cost: Number(metric?.Amount ?? 0),
        currency: metric?.Unit ?? 'USD',
        unit: metric?.Unit ?? 'USD',
      })
    }
  }

  const sp = savings?.Total
  const ri = reservations?.Total

  return {
    // A record-type read that failed is not "no credits" — say nothing instead.
    credits: recordTypes ? credits : null,
    savingsPlans:
      sp?.Utilization && Number(sp.Utilization.TotalCommitment ?? 0) > 0
        ? {
            utilizationPct: Number(sp.Utilization.UtilizationPercentage ?? 0),
            totalCommitment: Number(sp.Utilization.TotalCommitment ?? 0),
            usedCommitment: Number(sp.Utilization.UsedCommitment ?? 0),
            unusedCommitment: Number(sp.Utilization.UnusedCommitment ?? 0),
            netSavings: sp.Savings?.NetSavings != null ? Number(sp.Savings.NetSavings) : null,
          }
        : null,
    reservations:
      ri && Number(ri.PurchasedHours ?? 0) > 0
        ? {
            utilizationPct: Number(ri.UtilizationPercentage ?? 0),
            purchasedHours: Number(ri.PurchasedHours ?? 0),
            usedHours: Number(ri.TotalActualHours ?? 0),
            netSavings: ri.NetRISavings != null ? Number(ri.NetRISavings) : null,
          }
        : null,
    anomalies: (anomalies?.Anomalies ?? []).map((a) => ({
      id: a.AnomalyId ?? '',
      service: a.RootCauses?.[0]?.Service ?? a.DimensionValue ?? 'unknown',
      region: a.RootCauses?.[0]?.Region ?? null,
      usageType: a.RootCauses?.[0]?.UsageType ?? null,
      startDate: a.AnomalyStartDate ?? period.from,
      endDate: a.AnomalyEndDate ?? null,
      totalImpact: Number(a.Impact?.TotalImpact ?? 0),
      impactPct: a.Impact?.TotalImpactPercentage != null ? Number(a.Impact.TotalImpactPercentage) : null,
    })),
    rightsizing: (rightsizing?.RightsizingRecommendations ?? []).flatMap((r) => {
      const terminate = (r.RightsizingType ?? '').toUpperCase() === 'TERMINATE'
      const target = r.ModifyRecommendationDetail?.TargetInstances?.[0]
      const saving = terminate
        ? r.TerminateRecommendationDetail?.EstimatedMonthlySavings
        : target?.EstimatedMonthlySavings
      const currency = terminate ? r.TerminateRecommendationDetail?.CurrencyCode : target?.CurrencyCode
      const resourceId = r.CurrentInstance?.ResourceId
      if (!resourceId) return []
      return [
        {
          resourceId,
          name: r.CurrentInstance?.InstanceName ?? resourceId,
          service: 'Amazon Elastic Compute Cloud - Compute',
          region: r.CurrentInstance?.ResourceDetails?.EC2ResourceDetails?.Region ?? null,
          action: terminate ? ('terminate' as const) : ('modify' as const),
          currentType: r.CurrentInstance?.ResourceDetails?.EC2ResourceDetails?.InstanceType ?? null,
          recommendedType: terminate ? null : (target?.ResourceDetails?.EC2ResourceDetails?.InstanceType ?? null),
          monthlyCost: r.CurrentInstance?.MonthlyCost != null ? Number(r.CurrentInstance.MonthlyCost) : null,
          // AWS priced this one, so it is a real number. Everything the platform
          // cannot price stays null — see the analyze route.
          estimatedMonthlySaving: saving != null ? Number(saving) : null,
          currency: currency ?? 'USD',
        },
      ]
    }),
    forecast,
  }
}

/** Month-end forecast. Cost Explorer refuses a start in the past, so it starts today. */
async function awsForecast(
  creds: Awaited<ReturnType<typeof resolveAwsCreds>>,
  period: CostPeriod,
): Promise<CostExtras['forecast']> {
  const now = new Date()
  const start = dayISO(now)
  const end = dayISO(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)))
  // A window that has already closed has nothing to forecast; say so with null.
  if (period.to <= start || end <= start) return null
  const body = await ceCall<{ Total?: { Amount?: string; Unit?: string } }>(creds, 'GetCostForecast', {
    TimePeriod: { Start: start, End: end },
    Metric: 'UNBLENDED_COST',
    Granularity: 'MONTHLY',
  })
  if (body.Total?.Amount == null) return null
  return { amount: Number(body.Total.Amount), currency: body.Total.Unit ?? 'USD', from: start, to: end }
}

// --- Azure ----------------------------------------------------------------

const AZURE_DIMENSIONS: Partial<Record<CostGroupBy, string>> = {
  service: 'ServiceName',
  usage_type: 'Meter',
  region: 'ResourceLocation',
  resource_group: 'ResourceGroupName',
  resource: 'ResourceId',
  record_type: 'ChargeType',
  linked_account: 'SubscriptionId',
}

export async function azureCostBreakdown(
  cfg: Config,
  q: CostBreakdownQuery,
  token: string,
): Promise<CostBreakdownReport> {
  assertDimension('azure', q.groupBy)
  const run = async (period: CostPeriod, granularity: 'Daily' | 'None') => {
    const res = await timedFetch(
      `${config.AZURE_API_BASE}/subscriptions/${encodeURIComponent(cfg.subscriptionId!)}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'ActualCost',
          timeframe: 'Custom',
          timePeriod: { from: period.from, to: period.to },
          dataset: {
            granularity,
            aggregation: { totalCost: { name: 'Cost', function: 'Sum' } },
            grouping: [{ type: 'Dimension', name: AZURE_DIMENSIONS[q.groupBy]! }],
            ...(q.service
              ? { filter: { dimensions: { name: 'ServiceName', operator: 'In', values: [q.service] } } }
              : {}),
          },
        }),
      },
    )
    if (res.status === 401 || res.status === 403) {
      throw new ProviderError('wrong_credentials', 'azure rejected the Cost Management query')
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new ProviderError('unreachable', `azure responded ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`)
    }
    return (await res.json()) as {
      properties?: { columns?: Array<{ name: string }>; rows?: Array<Array<string | number>> }
    }
  }

  const granularity = q.granularity === 'DAILY' ? 'Daily' : 'None'
  const body = await run({ from: q.from, to: q.to }, granularity)
  const cols = body.properties?.columns?.map((c) => c.name) ?? []
  const costIdx = cols.findIndex((c) => /^cost/i.test(c))
  const curIdx = cols.findIndex((c) => /currency/i.test(c))
  const dateIdx = cols.findIndex((c) => /usagedate/i.test(c))
  // The grouping column is whichever one is neither the metric, the currency nor
  // the date — Cost Management names it after the dimension, not "key".
  const keyIdx = cols.findIndex((_, i) => i !== costIdx && i !== curIdx && i !== dateIdx)
  let currency = 'USD'

  const byWindow = new Map<string, Array<{ key: string; cost: number }>>()
  for (const row of body.properties?.rows ?? []) {
    if (curIdx >= 0) currency = String(row[curIdx] ?? currency)
    // Daily rows carry the date as the integer 20260907.
    const raw = dateIdx >= 0 ? String(row[dateIdx] ?? '') : q.from
    const bucket = /^\d{8}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}` : q.from
    const list = byWindow.get(bucket) ?? []
    list.push({ key: String(keyIdx >= 0 ? (row[keyIdx] ?? 'unattributed') : 'all') || 'unattributed', cost: Number(row[costIdx] ?? 0) })
    byWindow.set(bucket, list)
  }
  const series: CostSeriesPoint[] = [...byWindow.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([start, groups]) => ({ start, end: start, groups }))

  let prev: Map<string, number> | null = null
  let prevTotal: number | null = null
  if (q.compare) {
    const window = previousWindow({ from: q.from, to: q.to })
    const prevBody = await run(window, 'None').catch(() => null)
    if (prevBody) {
      const pcols = prevBody.properties?.columns?.map((c) => c.name) ?? []
      const pCost = pcols.findIndex((c) => /^cost/i.test(c))
      const pCur = pcols.findIndex((c) => /currency/i.test(c))
      const pKey = pcols.findIndex((_, i) => i !== pCost && i !== pCur)
      prev = new Map()
      for (const row of prevBody.properties?.rows ?? []) {
        const key = String(pKey >= 0 ? (row[pKey] ?? 'unattributed') : 'all') || 'unattributed'
        prev.set(key, (prev.get(key) ?? 0) + Number(row[pCost] ?? 0))
      }
      prevTotal = [...prev.values()].reduce((s, v) => s + v, 0)
    }
  }

  const { items, total, truncated } = shapeGroups(series, prev, q.limit)
  return {
    provider: 'azure',
    dimension: q.groupBy,
    tagKey: null,
    granularity: q.granularity,
    currency,
    total,
    prevTotal,
    items,
    series,
    period: { from: q.from, to: q.to },
    truncated,
    service: q.service ?? null,
  }
}

// --- DigitalOcean ---------------------------------------------------------

interface DoInvoiceItem {
  product?: string
  group_description?: string
  description?: string
  amount?: string
  resource_id?: string
  resource_uuid?: string
}

/**
 * DO has no cost query API — it has invoices. The preview invoice is the current
 * period, so a month-to-date breakdown means reading the preview's line items;
 * anything older means the closed invoice for that period. Both are line items,
 * which is why DAILY is refused rather than spread evenly across the month.
 */
export async function doCostBreakdown(token: string, q: CostBreakdownQuery): Promise<CostBreakdownReport> {
  assertDimension('digitalocean', q.groupBy)
  if (q.granularity === 'DAILY') {
    throw new ProviderError('billing_scope_missing', 'DigitalOcean bills by invoice period; there is no daily cost detail')
  }
  const headers = { authorization: `Bearer ${token}` }
  const list = await doJson<{
    invoices?: Array<{ invoice_uuid?: string; invoice_period?: string; amount?: string }>
    invoice_preview?: { invoice_uuid?: string; invoice_period?: string; amount?: string }
  }>(`${config.DO_API_BASE}/v2/customers/my/invoices?per_page=50`, headers)

  const periods = [...(list.invoices ?? []), ...(list.invoice_preview ? [list.invoice_preview] : [])].filter((inv) => {
    // invoice_period is "YYYY-MM"; keep the ones the window touches.
    const p = inv.invoice_period
    return Boolean(p && inv.invoice_uuid && p >= q.from.slice(0, 7) && p <= q.to.slice(0, 7))
  })

  const series: CostSeriesPoint[] = []
  for (const inv of periods) {
    const detail = await doJson<{ invoice_items?: DoInvoiceItem[] }>(
      `${config.DO_API_BASE}/v2/customers/my/invoices/${encodeURIComponent(inv.invoice_uuid!)}?per_page=500`,
      headers,
    ).catch(() => ({ invoice_items: [] as DoInvoiceItem[] }))
    const groups = (detail.invoice_items ?? [])
      .filter((item) => !q.service || (item.product ?? '') === q.service)
      .map((item) => ({ key: doKey(item, q.groupBy), cost: Number(item.amount ?? 0) }))
    series.push({ start: `${inv.invoice_period}-01`, end: `${inv.invoice_period}-01`, groups })
  }

  const { items, total, truncated } = shapeGroups(series, null, q.limit)
  return {
    provider: 'digitalocean',
    dimension: q.groupBy,
    tagKey: null,
    granularity: 'MONTHLY',
    currency: 'USD',
    total,
    prevTotal: null,
    items,
    series,
    period: { from: q.from, to: q.to },
    truncated,
    service: q.service ?? null,
  }
}

const doKey = (item: DoInvoiceItem, groupBy: CostGroupBy): string => {
  if (groupBy === 'usage_type') return item.description || item.group_description || 'unattributed'
  if (groupBy === 'resource') return item.resource_id || item.resource_uuid || item.description || 'unattributed'
  return item.product || 'unattributed'
}

async function doJson<T>(url: string, headers: Record<string, string>): Promise<T> {
  const res = await timedFetch(url, { headers })
  if (res.status === 401 || res.status === 403) throw new ProviderError('wrong_credentials', 'digitalocean token rejected')
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new ProviderError('unreachable', `digitalocean responded ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`)
  }
  return (await res.json()) as T
}
