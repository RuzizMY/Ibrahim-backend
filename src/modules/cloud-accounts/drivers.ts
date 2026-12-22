import { createSign } from 'node:crypto'
import { config } from '../../config.js'
import { listAwsResourcesDeep, resolveAwsCreds } from './aws-deep.js'
import {
  awsCostBreakdown,
  awsCostExtras,
  awsDimensionValues,
  azureCostBreakdown,
  doCostBreakdown,
} from './cost-detail.js'
import { signRequest, type AwsCreds } from './aws-sigv4.js'
import { listDigitalOceanResourcesDeep } from './digitalocean-deep.js'
import type { MetricPoint } from './aws-deep.js'
import { azureCpuSeries, gcpCpuSeries, type CpuWindow } from './cpu.js'
import { listAzureRelations, listCloudflareRelations, listGcpRelations, listLinodeRelations, type JsonGet } from './relations.js'
import type { Provider } from './registry.js'

/**
 * §14.2 cloud provider drivers. Uniform interface over each provider's live API
 * (all JSON — no XML/SDK dependency). `ping` re-validates credentials; the
 * resource/cost enumerators talk to the provider directly. All calls are
 * wall-clock bounded and normalize provider errors into `ProviderError` so the
 * route layer can map them to the documented status codes.
 */

export type Config = Record<string, string>
export type Secrets = Record<string, string>

export interface PingResult {
  ok: boolean
  latencyMs: number
  message: string
}

/** provider-normalized resource type buckets */
export type ResourceType =
  | 'compute'
  | 'database'
  | 'storage'
  | 'loadbalancer'
  | 'network'
  | 'cdn'
  | 'serverless'
  | 'other'

export interface CloudResource {
  id: string
  type: ResourceType
  name: string
  region: string
  status: string
  metadata: Record<string, unknown>
}

export interface CostItem {
  service: string
  sku: string
  cost: number
  currency: string
  unit: string
}

export interface BudgetInfo {
  name: string
  type: string // COST | USAGE | ...
  timeUnit: string // MONTHLY | QUARTERLY | ANNUALLY | DAILY
  limit: number
  actual: number
  forecast: number | null
  currency: string
}

export interface CostReport {
  provider: Provider
  currency: string
  total: number
  items: CostItem[]
  period: { from: string; to: string }
  /** AWS only — configured budgets with actual/forecasted spend (best-effort) */
  budgets?: BudgetInfo[]
}

export interface ResourceFilter {
  type?: string
  region?: string
}

export interface CostPeriod {
  from: string
  to: string
}

// --- cost detail (the dimension under a summary line item) -----------------

/**
 * A dimension a bill can be sliced by. Not every provider can group by every
 * one — `COST_CAPABILITIES` in cost-detail.ts says which, and a dimension a
 * provider cannot express is REFUSED rather than approximated with a near-miss.
 */
export type CostGroupBy =
  | 'service'
  | 'usage_type'
  | 'region'
  | 'instance_type'
  | 'linked_account'
  | 'record_type'
  | 'operation'
  | 'purchase_type'
  | 'resource_group'
  | 'resource'
  | 'tag'

export type CostGranularity = 'DAILY' | 'MONTHLY'

export interface CostBreakdownQuery {
  from: string
  to: string
  groupBy: CostGroupBy
  /** required when groupBy is 'tag' */
  tagKey?: string
  granularity: CostGranularity
  /** narrow to one service — this is the drill-down from a summary row */
  service?: string
  /** how many groups are named before the rest fold into `truncated` */
  limit: number
  /** also read the preceding window of equal length, for a per-key delta */
  compare: boolean
}

export interface CostGroupRow {
  key: string
  cost: number
  /** fraction of the window's total, 0..1 */
  share: number
  /** null when no comparison was asked for */
  prevCost: number | null
  /** null when there is nothing to compare against — "new", not "+infinity%" */
  changePct: number | null
}

export interface CostSeriesPoint {
  start: string
  end: string
  groups: Array<{ key: string; cost: number }>
}

export interface CostBreakdownReport {
  provider: Provider
  dimension: CostGroupBy
  tagKey: string | null
  granularity: CostGranularity
  currency: string
  total: number
  prevTotal: number | null
  items: CostGroupRow[]
  series: CostSeriesPoint[]
  period: { from: string; to: string }
  /** the tail the caller's limit cut off — named, never silently dropped */
  truncated: { count: number; cost: number } | null
  /** the service this drill was narrowed to, if any */
  service: string | null
}

export interface CostAnomaly {
  id: string
  service: string
  region: string | null
  usageType: string | null
  startDate: string
  endDate: string | null
  totalImpact: number
  impactPct: number | null
}

export interface RightsizingRec {
  resourceId: string
  name: string
  service: string
  region: string | null
  action: 'terminate' | 'modify'
  currentType: string | null
  recommendedType: string | null
  monthlyCost: number | null
  estimatedMonthlySaving: number | null
  currency: string
}

/**
 * The parts of an invoice the per-service summary never showed. Every field is
 * independently degradable: `null` means the provider would not tell us, which
 * is a different answer from zero and must render differently.
 */
export interface CostExtras {
  credits: CostItem[] | null
  savingsPlans: {
    utilizationPct: number
    totalCommitment: number
    usedCommitment: number
    unusedCommitment: number
    netSavings: number | null
  } | null
  reservations: {
    utilizationPct: number
    purchasedHours: number
    usedHours: number
    netSavings: number | null
  } | null
  anomalies: CostAnomaly[]
  rightsizing: RightsizingRec[]
  forecast: { amount: number; currency: string; from: string; to: string } | null
}

/** Provider failure kind → route status mapping (§14.2). */
export type ProviderErrorKind = 'unreachable' | 'wrong_credentials' | 'billing_scope_missing'

export class ProviderError extends Error {
  constructor(
    public readonly kind: ProviderErrorKind,
    message: string,
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

export interface CloudDriver {
  ping(config: Config, secrets: Secrets): Promise<PingResult>
  listResources(config: Config, secrets: Secrets, filter: ResourceFilter): Promise<CloudResource[]>
  getCost(config: Config, secrets: Secrets, period: CostPeriod): Promise<CostReport>
  /**
   * One dimension under the summary. OPTIONAL on purpose: a provider with no
   * cost dimension API has no honest answer here, and the route turns the
   * missing method into `cost_breakdown_unsupported` rather than an empty chart
   * that reads like "this cost nothing".
   */
  getCostBreakdown?(config: Config, secrets: Secrets, query: CostBreakdownQuery): Promise<CostBreakdownReport>
  /** credits, commitments, anomalies, rightsizing, forecast — all best-effort */
  getCostExtras?(config: Config, secrets: Secrets, period: CostPeriod): Promise<CostExtras>
  /** real values a dimension took in the window, for the drill picker */
  getCostDimensionValues?(
    config: Config,
    secrets: Secrets,
    period: CostPeriod,
    dimension: CostGroupBy,
  ): Promise<string[]>
  /**
   * Hourly CPU % for one VM (docs/CLOUD.md Phase 6 sizing). OPTIONAL: only a
   * provider with a platform CPU metric answers; AWS goes through CloudWatch.
   */
  getCpuUtilization?(config: Config, secrets: Secrets, resourceId: string, window: CpuWindow): Promise<MetricPoint[]>
}

// --- shared helpers -------------------------------------------------------

export async function timedFetch(url: string, init: RequestInit): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), config.CLOUD_PROVIDER_TIMEOUT_MS)
  try {
    return await fetch(url, { ...init, signal: ctrl.signal })
  } catch (err) {
    throw new ProviderError('unreachable', err instanceof Error ? err.message : String(err))
  } finally {
    clearTimeout(timer)
  }
}

/** 401/403 → wrong_credentials; other non-2xx → unreachable (carries provider message). */
async function assertOk(res: Response, provider: Provider): Promise<void> {
  if (res.ok) return
  const text = await res.text().catch(() => '')
  const msg = `${provider} responded ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`
  if (res.status === 401 || res.status === 403) throw new ProviderError('wrong_credentials', msg)
  throw new ProviderError('unreachable', msg)
}

async function jsonFetch<T>(provider: Provider, url: string, init: RequestInit): Promise<T> {
  const res = await timedFetch(url, init)
  await assertOk(res, provider)
  return (await res.json()) as T
}

function requireSecrets(secrets: Secrets, keys: string[]): void {
  const missing = keys.filter((k) => !secrets[k])
  if (missing.length > 0) {
    throw new ProviderError('wrong_credentials', `Missing credential(s): ${missing.join(', ')}`)
  }
}

/** wrap a ping body: measure latency, translate ProviderError into a failed PingResult. */
async function measurePing(fn: () => Promise<string>): Promise<PingResult> {
  const start = Date.now()
  try {
    const message = await fn()
    return { ok: true, latencyMs: Date.now() - start, message }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, latencyMs: Date.now() - start, message }
  }
}

const monthStartISO = (): string => {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10)
}
const todayISO = (): string => new Date().toISOString().slice(0, 10)

// --- DigitalOcean ---------------------------------------------------------

const doDriver: CloudDriver = {
  async ping(_config, secrets) {
    return measurePing(async () => {
      requireSecrets(secrets, ['token'])
      const body = await jsonFetch<{ account: { status?: string; email?: string } }>(
        'digitalocean',
        `${config.DO_API_BASE}/v2/account`,
        { headers: { authorization: `Bearer ${secrets.token!}` } },
      )
      return `account ${body.account?.email ?? 'ok'} (${body.account?.status ?? 'active'})`
    })
  },
  async listResources(_config, secrets, filter) {
    requireSecrets(secrets, ['token'])
    const out = await listDigitalOceanResourcesDeep(secrets.token!)
    return applyFilter(out, filter)
  },
  async getCost(_config, secrets, period) {
    requireSecrets(secrets, ['token'])
    const bal = await jsonFetch<{ month_to_date_usage?: string; month_to_date_balance?: string }>(
      'digitalocean',
      `${config.DO_API_BASE}/v2/customers/my/balance`,
      { headers: { authorization: `Bearer ${secrets.token!}` } },
    )
    const total = Number(bal.month_to_date_usage ?? bal.month_to_date_balance ?? 0)
    return {
      provider: 'digitalocean',
      currency: 'USD',
      total,
      items: [{ service: 'all', sku: 'month-to-date', cost: total, currency: 'USD', unit: 'USD' }],
      period,
    }
  },
  async getCostBreakdown(_config, secrets, query) {
    requireSecrets(secrets, ['token'])
    return doCostBreakdown(secrets.token!, query)
  },
}

// --- Linode ---------------------------------------------------------------

const linodeDriver: CloudDriver = {
  async ping(_config, secrets) {
    return measurePing(async () => {
      requireSecrets(secrets, ['token'])
      const body = await jsonFetch<{ email?: string; company?: string }>(
        'linode',
        `${config.LINODE_API_BASE}/v4/account`,
        { headers: { authorization: `Bearer ${secrets.token!}` } },
      )
      return `account ${body.email ?? body.company ?? 'ok'}`
    })
  },
  async listResources(_config, secrets, filter) {
    requireSecrets(secrets, ['token'])
    const h = { authorization: `Bearer ${secrets.token!}` }
    const get: JsonGet = (url, init) => jsonFetch('linode', url, { ...init, headers: { ...h, ...(init?.headers ?? {}) } })
    return applyFilter(await listLinodeRelations(get, config.LINODE_API_BASE), filter)
  },
  async getCost(_config, secrets, period) {
    requireSecrets(secrets, ['token'])
    const inv = await jsonFetch<{ data: Array<{ label: string; total: number }> }>(
      'linode',
      `${config.LINODE_API_BASE}/v4/account/invoices`,
      { headers: { authorization: `Bearer ${secrets.token!}` } },
    )
    const items: CostItem[] = (inv.data ?? []).map((i) => ({
      service: i.label,
      sku: i.label,
      cost: Number(i.total ?? 0),
      currency: 'USD',
      unit: 'USD',
    }))
    return {
      provider: 'linode',
      currency: 'USD',
      total: items.reduce((s, i) => s + i.cost, 0),
      items,
      period,
    }
  },
}

// --- Hetzner + Vultr (docs/BARE_HOST.md C2) ------------------------------------
// Read drivers only: ping and an inventory of servers and firewalls. Neither exposes a
// cost dimension API, so getCost says so rather than drawing zero.

const hetznerDriver: CloudDriver = {
  async ping(_config, secrets) {
    return measurePing(async () => {
      requireSecrets(secrets, ['token'])
      const body = await jsonFetch<{ meta?: { pagination?: { total_entries?: number } } }>(
        'hetzner',
        `${config.HETZNER_API_BASE}/v1/servers?per_page=1`,
        { headers: { authorization: `Bearer ${secrets.token!}` } },
      )
      return `project ok · ${body.meta?.pagination?.total_entries ?? 0} servers`
    })
  },
  async listResources(_config, secrets, filter) {
    requireSecrets(secrets, ['token'])
    const h = { authorization: `Bearer ${secrets.token!}` }
    const servers = await jsonFetch<{ servers?: Array<{ id: number; name: string; status: string; server_type?: { name?: string }; datacenter?: { location?: { name?: string } }; labels?: Record<string, string>; public_net?: { ipv4?: { ip?: string } } }> }>(
      'hetzner',
      `${config.HETZNER_API_BASE}/v1/servers?per_page=50`,
      { headers: h },
    )
    const firewalls = await jsonFetch<{ firewalls?: Array<{ id: number; name: string; labels?: Record<string, string>; applied_to?: unknown[] }> }>(
      'hetzner',
      `${config.HETZNER_API_BASE}/v1/firewalls?per_page=50`,
      { headers: h },
    ).catch(() => ({ firewalls: [] }))
    const out: CloudResource[] = [
      ...(servers.servers ?? []).map((v) => ({
        id: String(v.id),
        type: 'compute' as const,
        name: v.name,
        region: v.datacenter?.location?.name ?? '',
        status: v.status,
        metadata: { serverType: v.server_type?.name, publicIp: v.public_net?.ipv4?.ip ?? null, labels: v.labels ?? {} },
      })),
      ...(firewalls.firewalls ?? []).map((f) => ({
        id: `firewall:${f.id}`,
        type: 'network' as const,
        name: f.name,
        region: 'global',
        status: 'active',
        metadata: { kind: 'firewall', labels: f.labels ?? {}, appliedTo: (f.applied_to ?? []).length },
      })),
    ]
    return applyFilter(out, filter)
  },
  async getCost() {
    throw new ProviderError('billing_scope_missing', 'Hetzner exposes no billing API')
  },
}

const vultrDriver: CloudDriver = {
  async ping(_config, secrets) {
    return measurePing(async () => {
      requireSecrets(secrets, ['token'])
      const body = await jsonFetch<{ account?: { email?: string; name?: string } }>(
        'vultr',
        `${config.VULTR_API_BASE}/v2/account`,
        { headers: { authorization: `Bearer ${secrets.token!}` } },
      )
      return `account ${body.account?.name || body.account?.email || 'ok'}`
    })
  },
  async listResources(_config, secrets, filter) {
    requireSecrets(secrets, ['token'])
    const h = { authorization: `Bearer ${secrets.token!}` }
    const inst = await jsonFetch<{ instances?: Array<{ id: string; label: string; region: string; status: string; power_status?: string; plan?: string; main_ip?: string; tags?: string[] }> }>(
      'vultr',
      `${config.VULTR_API_BASE}/v2/instances?per_page=100`,
      { headers: h },
    )
    const fws = await jsonFetch<{ firewall_groups?: Array<{ id: string; description?: string; instance_count?: number }> }>(
      'vultr',
      `${config.VULTR_API_BASE}/v2/firewalls?per_page=100`,
      { headers: h },
    ).catch(() => ({ firewall_groups: [] }))
    const out: CloudResource[] = [
      ...(inst.instances ?? []).map((v) => ({
        id: v.id,
        type: 'compute' as const,
        name: v.label || v.id,
        region: v.region,
        status: v.status === 'active' ? (v.power_status ?? 'running') : v.status,
        metadata: { plan: v.plan, publicIp: v.main_ip ?? null, tags: v.tags ?? [] },
      })),
      ...(fws.firewall_groups ?? []).map((f) => ({
        id: `firewall:${f.id}`,
        type: 'network' as const,
        name: f.description || f.id,
        region: 'global',
        status: 'active',
        metadata: { kind: 'firewall', instances: f.instance_count ?? 0 },
      })),
    ]
    return applyFilter(out, filter)
  },
  async getCost() {
    throw new ProviderError('billing_scope_missing', 'Vultr exposes no cost dimension API for this account')
  },
}

// --- Cloudflare -----------------------------------------------------------

const cloudflareDriver: CloudDriver = {
  async ping(cfg, secrets) {
    return measurePing(async () => {
      requireSecrets(secrets, ['apiToken'])
      const body = await jsonFetch<{ success: boolean; result?: { name?: string } }>(
        'cloudflare',
        `${config.CLOUDFLARE_API_BASE}/client/v4/accounts/${encodeURIComponent(cfg.accountId!)}`,
        { headers: { authorization: `Bearer ${secrets.apiToken!}` } },
      )
      if (!body.success) throw new ProviderError('wrong_credentials', 'cloudflare token rejected')
      return `account ${body.result?.name ?? cfg.accountId}`
    })
  },
  async listResources(cfg, secrets, filter) {
    requireSecrets(secrets, ['apiToken'])
    const h = { authorization: `Bearer ${secrets.apiToken!}` }
    const get: JsonGet = (url, init) => jsonFetch('cloudflare', url, { ...init, headers: { ...h, ...(init?.headers ?? {}) } })
    return applyFilter(await listCloudflareRelations(get, config.CLOUDFLARE_API_BASE, cfg.accountId!), filter)
  },
  async getCost() {
    // Cloudflare exposes no per-account cost/billing API on the standard plan.
    throw new ProviderError('billing_scope_missing', 'Cloudflare does not expose a cost API for this account')
  },
}

// --- Azure ----------------------------------------------------------------

async function azureToken(config_: Config, secrets: Secrets): Promise<string> {
  requireSecrets(secrets, ['tenantId', 'clientId', 'clientSecret'])
  const params = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: secrets.clientId!,
    client_secret: secrets.clientSecret!,
    scope: `${config.AZURE_API_BASE}/.default`,
  })
  const res = await timedFetch(`${config.AZURE_LOGIN_BASE}/${encodeURIComponent(secrets.tenantId!)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  })
  await assertOk(res, 'azure')
  const body = (await res.json()) as { access_token?: string }
  if (!body.access_token) throw new ProviderError('wrong_credentials', 'azure returned no access_token')
  return body.access_token
}

const azureDriver: CloudDriver = {
  async ping(cfg, secrets) {
    return measurePing(async () => {
      const token = await azureToken(cfg, secrets)
      await jsonFetch(
        'azure',
        `${config.AZURE_API_BASE}/subscriptions/${encodeURIComponent(cfg.subscriptionId!)}?api-version=2020-01-01`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      return `subscription ${cfg.subscriptionId}`
    })
  },
  async listResources(cfg, secrets, filter) {
    const token = await azureToken(cfg, secrets)
    const h = { authorization: `Bearer ${token}` }
    const get: JsonGet = (url, init) => jsonFetch('azure', url, { ...init, headers: { ...h, ...(init?.headers ?? {}) } })
    return applyFilter(await listAzureRelations(get, config.AZURE_API_BASE, cfg.subscriptionId!), filter)
  },
  async getCost(cfg, secrets, period) {
    const token = await azureToken(cfg, secrets)
    const body = await jsonFetch<{ properties: { columns: Array<{ name: string }>; rows: Array<Array<string | number>> } }>(
      'azure',
      `${config.AZURE_API_BASE}/subscriptions/${encodeURIComponent(cfg.subscriptionId!)}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'ActualCost',
          timeframe: 'Custom',
          timePeriod: { from: period.from, to: period.to },
          dataset: {
            granularity: 'None',
            aggregation: { totalCost: { name: 'Cost', function: 'Sum' } },
            grouping: [{ type: 'Dimension', name: 'ServiceName' }],
          },
        }),
      },
    )
    const cols = body.properties?.columns?.map((c) => c.name) ?? []
    const costIdx = cols.findIndex((c) => /cost/i.test(c))
    const svcIdx = cols.findIndex((c) => /service/i.test(c))
    const curIdx = cols.findIndex((c) => /currency/i.test(c))
    const items: CostItem[] = (body.properties?.rows ?? []).map((row) => ({
      service: String(svcIdx >= 0 ? row[svcIdx] : 'all'),
      sku: String(svcIdx >= 0 ? row[svcIdx] : 'all'),
      cost: Number(costIdx >= 0 ? row[costIdx] : 0),
      currency: String(curIdx >= 0 ? row[curIdx] : 'USD'),
      unit: String(curIdx >= 0 ? row[curIdx] : 'USD'),
    }))
    return {
      provider: 'azure',
      currency: items[0]?.currency ?? 'USD',
      total: items.reduce((s, i) => s + i.cost, 0),
      items,
      period,
    }
  },
  async getCostBreakdown(cfg, secrets, query) {
    return azureCostBreakdown(cfg, query, await azureToken(cfg, secrets))
  },
  async getCpuUtilization(cfg, secrets, resourceId, window) {
    const token = await azureToken(cfg, secrets)
    const get: JsonGet = (url, init) => jsonFetch('azure', url, { ...init, headers: { authorization: `Bearer ${token}` } })
    return azureCpuSeries(get, config.AZURE_API_BASE, cfg.subscriptionId!, resourceId, window)
  },
}

// --- AWS ------------------------------------------------------------------

// Credential resolution (static keys OR cross-account role assume) lives in
// aws-deep.ts (resolveAwsCreds) and is shared by ping/resources/cost/metrics.

/** Endpoint for an AWS service+region, honoring the AWS_API_BASE test override. */
function awsEndpoint(service: string, region: string): string {
  if (config.AWS_API_BASE) return config.AWS_API_BASE.replace(/\/$/, '')
  return `https://${service}.${region}.amazonaws.com`
}

export async function awsPost(
  service: string,
  region: string,
  creds: AwsCreds,
  body: string,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const url = awsEndpoint(service, region)
  const headers = signRequest(creds, { method: 'POST', url, region, service, body, headers: extraHeaders })
  return timedFetch(url, { method: 'POST', headers, body })
}

/** Caller's AWS account id via STS GetCallerIdentity (XML — regex the <Account> tag). */
async function awsAccountId(creds: AwsCreds, region: string): Promise<string | null> {
  const res = await awsPost('sts', region, creds, 'Action=GetCallerIdentity&Version=2011-06-15', {
    'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
  })
  if (!res.ok) return null
  const text = await res.text()
  return text.match(/<Account>(\d+)<\/Account>/)?.[1] ?? null
}

/** AWS Budgets DescribeBudgets → normalized BudgetInfo[] (best-effort; [] on no access). */
async function awsBudgets(creds: AwsCreds, accountId: string): Promise<BudgetInfo[]> {
  const res = await awsPost('budgets', 'us-east-1', creds, JSON.stringify({ AccountId: accountId, MaxResults: 100 }), {
    'content-type': 'application/x-amz-json-1.1',
    'x-amz-target': 'AWSBudgetServiceGateway.DescribeBudgets',
  })
  if (!res.ok) return [] // budgets access not granted → just omit them
  const body = (await res.json()) as {
    Budgets?: Array<{
      BudgetName?: string
      BudgetType?: string
      TimeUnit?: string
      BudgetLimit?: { Amount?: string; Unit?: string }
      CalculatedSpend?: { ActualSpend?: { Amount?: string; Unit?: string }; ForecastedSpend?: { Amount?: string } }
    }>
  }
  return (body.Budgets ?? []).map((b) => ({
    name: b.BudgetName ?? '',
    type: b.BudgetType ?? 'COST',
    timeUnit: b.TimeUnit ?? 'MONTHLY',
    limit: Number(b.BudgetLimit?.Amount ?? 0),
    actual: Number(b.CalculatedSpend?.ActualSpend?.Amount ?? 0),
    forecast: b.CalculatedSpend?.ForecastedSpend?.Amount ? Number(b.CalculatedSpend.ForecastedSpend.Amount) : null,
    currency: b.BudgetLimit?.Unit ?? 'USD',
  }))
}

const awsDriver: CloudDriver = {
  async ping(cfg, secrets) {
    return measurePing(async () => {
      const region = cfg.region || 'us-east-1'
      // resolves static keys OR assumes the configured role (both modes)
      const creds = await resolveAwsCreds(cfg, secrets, region)
      const res = await awsPost('sts', region, creds, 'Action=GetCallerIdentity&Version=2011-06-15', {
        'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
      })
      await assertOk(res, 'aws')
      return `sts caller identity ok (${region})`
    })
  },
  async listResources(cfg, secrets, filter) {
    const region = filter.region || cfg.region || 'us-east-1'
    // Deep enumeration via the AWS SDK v3 per-service clients + SigV4/fetch
    // (see aws-deep.ts); resolveAwsCreds handles static-key vs role-assume.
    const out = await listAwsResourcesDeep(cfg, secrets, region)
    return applyFilter(out, filter)
  },
  async getCost(cfg, secrets, period) {
    const creds = await resolveAwsCreds(cfg, secrets, cfg.region || 'us-east-1')
    // Cost Explorer is a global service pinned to us-east-1.
    const res = await awsPost(
      'ce',
      'us-east-1',
      creds,
      JSON.stringify({
        TimePeriod: { Start: period.from, End: period.to },
        Granularity: 'MONTHLY',
        Metrics: ['UnblendedCost'],
        GroupBy: [{ Type: 'DIMENSION', Key: 'SERVICE' }],
      }),
      { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSInsightsIndexService.GetCostAndUsage' },
    )
    if (res.status === 403) throw new ProviderError('billing_scope_missing', 'AWS Cost Explorer access denied for these credentials')
    await assertOk(res, 'aws')
    const body = (await res.json()) as {
      ResultsByTime?: Array<{ Groups?: Array<{ Keys: string[]; Metrics: { UnblendedCost: { Amount: string; Unit: string } } }> }>
    }
    const items: CostItem[] = []
    for (const window of body.ResultsByTime ?? []) {
      for (const g of window.Groups ?? []) {
        const m = g.Metrics.UnblendedCost
        items.push({ service: g.Keys[0] ?? 'all', sku: g.Keys[0] ?? 'all', cost: Number(m.Amount), currency: m.Unit, unit: m.Unit })
      }
    }
    // budgets are additive context — never let their failure break /cost
    const budgets = await awsAccountId(creds, cfg.region || 'us-east-1')
      .then((id) => (id ? awsBudgets(creds, id) : []))
      .catch(() => [])
    return {
      provider: 'aws',
      currency: items[0]?.currency ?? 'USD',
      total: items.reduce((s, i) => s + i.cost, 0),
      items,
      period,
      budgets,
    }
  },
  getCostBreakdown: awsCostBreakdown,
  getCostExtras: awsCostExtras,
  getCostDimensionValues: (cfg, secrets, period, dimension) =>
    awsDimensionValues(cfg, secrets, period, dimension),
}

// --- GCP ------------------------------------------------------------------

interface ServiceAccount {
  client_email: string
  private_key: string
}

function parseServiceAccount(secrets: Secrets): ServiceAccount {
  requireSecrets(secrets, ['serviceAccountJson'])
  let sa: ServiceAccount
  try {
    sa = JSON.parse(secrets.serviceAccountJson!)
  } catch {
    throw new ProviderError('wrong_credentials', 'serviceAccountJson is not valid JSON')
  }
  if (!sa.client_email || !sa.private_key) {
    throw new ProviderError('wrong_credentials', 'serviceAccountJson missing client_email/private_key')
  }
  return sa
}

const b64url = (input: Buffer | string): string =>
  Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function gcpToken(secrets: Secrets): Promise<string> {
  const sa = parseServiceAccount(secrets)
  const now = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claim = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/cloud-platform.read-only',
      aud: `${config.GCP_OAUTH_BASE}/token`,
      iat: now,
      exp: now + 3600,
    }),
  )
  const signingInput = `${header}.${claim}`
  let signature: string
  try {
    signature = b64url(createSign('RSA-SHA256').update(signingInput).sign(sa.private_key))
  } catch (err) {
    throw new ProviderError('wrong_credentials', `GCP JWT sign failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  const assertion = `${signingInput}.${signature}`
  const res = await timedFetch(`${config.GCP_OAUTH_BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
  })
  await assertOk(res, 'gcp')
  const body = (await res.json()) as { access_token?: string }
  if (!body.access_token) throw new ProviderError('wrong_credentials', 'GCP returned no access_token')
  return body.access_token
}

const gcpDriver: CloudDriver = {
  async ping(cfg, secrets) {
    return measurePing(async () => {
      const token = await gcpToken(secrets)
      await jsonFetch(
        'gcp',
        `${config.GCP_API_BASE}/compute/v1/projects/${encodeURIComponent(cfg.projectId!)}`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      return `project ${cfg.projectId}`
    })
  },
  async listResources(cfg, secrets, filter) {
    const token = await gcpToken(secrets)
    const h = { authorization: `Bearer ${token}` }
    const get: JsonGet = (url, init) => jsonFetch('gcp', url, { ...init, headers: { ...h, ...(init?.headers ?? {}) } })
    return applyFilter(await listGcpRelations(get, config.GCP_API_BASE, config.GCP_CONTAINER_API_BASE, cfg.projectId!), filter)
  },
  async getCost() {
    // GCP billing requires a BigQuery billing-export dataset, not a live API.
    throw new ProviderError('billing_scope_missing', 'GCP cost requires a BigQuery billing export; no live cost API')
  },
  async getCpuUtilization(cfg, secrets, resourceId, window) {
    const token = await gcpToken(secrets)
    const get: JsonGet = (url, init) => jsonFetch('gcp', url, { ...init, headers: { authorization: `Bearer ${token}` } })
    return gcpCpuSeries(get, config.GCP_MONITORING_API_BASE, cfg.projectId!, resourceId, window)
  },
}

// --- registry + filter ----------------------------------------------------

function applyFilter(resources: CloudResource[], filter: ResourceFilter): CloudResource[] {
  return resources.filter(
    (r) => (!filter.type || r.type === filter.type) && (!filter.region || r.region === filter.region),
  )
}

const DRIVERS: Record<Provider, CloudDriver> = {
  aws: awsDriver,
  gcp: gcpDriver,
  azure: azureDriver,
  digitalocean: doDriver,
  linode: linodeDriver,
  hetzner: hetznerDriver,
  vultr: vultrDriver,
  cloudflare: cloudflareDriver,
}

export function driverFor(provider: Provider): CloudDriver {
  return DRIVERS[provider]
}

export const defaultCostPeriod = (): CostPeriod => ({ from: monthStartISO(), to: todayISO() })
