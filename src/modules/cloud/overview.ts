import { createHash } from 'node:crypto'
import { and, eq, notInArray } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { deterministicSignals, type CostSignal } from '../cloud-accounts/cost-analyze.js'
import { cachedCostRead } from '../cloud-accounts/cost-detail.js'
import {
  defaultCostPeriod,
  driverFor,
  type BudgetInfo,
  type CloudResource,
  type Config as DriverConfig,
  type CostExtras,
  type CostReport,
} from '../cloud-accounts/drivers.js'
import type { Provider } from '../cloud-accounts/registry.js'
import { loadAccountSecrets, type CloudAccountRow } from '../cloud-accounts/service.js'

/**
 * The one-glance Cloud overview (docs/CLOUD.md "One-glance Cloud overview").
 * A READ over what the provider connections already return — inventory, the
 * bill, budgets, forecast and the deterministic signals — folded into
 * plain-language findings, each carrying the evidence it was built from.
 *
 * Plain language first, evidence second: `title` is what a non-technical
 * reader sees, `evidence` is the ids, regions and numbers behind it. Nothing
 * here is inferred from telemetry we do not collect, and a source that could
 * not be read is a GAP on the account, never a zero.
 *
 * Every finding carries a `fingerprint` derived from what it is ABOUT, so a
 * review decision (approve · assign · dismiss) stored against it survives the
 * recompute on the next read — see `workspace.ts`.
 */

export type Tone = 'ok' | 'warn' | 'error' | 'unknown'

const OK = new Set([
  'running', 'available', 'active', 'healthy', 'online', 'in-use', 'attached', 'assigned', 'up', 'ready',
  'provisioned', 'succeeded', 'deployed', 'enabled', 'issued', 'inservice', 'runnable',
])
const WARN = new Set([
  'stopped', 'stopping', 'pending', 'provisioning', 'creating', 'modifying', 'updating', 'rebooting',
  'maintenance', 'backing-up', 'upgrading', 'deploying', 'building', 'paused', 'suspended', 'shutting-down',
  'initializing', 'migrating', 'deallocated', 'deallocating', 'terminated', 'staging', 'reconciling',
  'booting', 'offline', 'off',
])
const ERROR = new Set([
  'error', 'failed', 'failure', 'unhealthy', 'impaired', 'down', 'degraded', 'inaccessible',
  'incompatible-network', 'incompatible-parameters', 'storage-full', 'insufficient-capacity', 'crashed',
])

export function statusTone(status: string | null | undefined): Tone {
  const s = (status ?? '').trim().toLowerCase().replace(/[_\s]+/g, '-')
  if (OK.has(s)) return 'ok'
  if (ERROR.has(s)) return 'error'
  if (WARN.has(s)) return 'warn'
  return 'unknown'
}

export type FindingArea = 'reliability' | 'cost' | 'optimisation' | 'freshness' | 'connection'

export const REVIEW_STATES = ['open', 'approved', 'assigned', 'scheduled', 'implemented', 'verified', 'dismissed'] as const
export type ReviewStateName = (typeof REVIEW_STATES)[number]

export interface ReviewState {
  state: ReviewStateName
  assigneeId: string | null
  note: string
  snoozedUntil: string | null
  decidedBy: string | null
  decidedAt: string | null
  scheduledFor: string | null
  implementedAt: string | null
  verifiedAt: string | null
  estimatedMonthlySaving: number | null
  realizedMonthlySaving: number | null
  savingCurrency: string | null
}

export interface OverviewFinding {
  /** stable across recomputes: what the finding is about, never when it was read */
  fingerprint: string
  area: FindingArea
  severity: 'error' | 'warn' | 'info'
  /** plain language — the sentence a non-technical reader acts on */
  title: string
  detail: string | null
  /** the technical half: ids, regions, numbers, where they came from */
  evidence: string[]
  accountId: string
  accountName: string
  provider: Provider
  resourceId: string | null
  /** provider · monitored metric · deterministic rule — never "the model" */
  source: string
  observedAt: string
  /** a provider-priced saving, only ever from the provider's own recommendation */
  estimatedMonthlySaving: number | null
  currency: string | null
  /** the stored review decision; `null` = nobody has looked at it yet */
  review: ReviewState | null
}

export interface ResourceProblem {
  id: string
  name: string
  type: string
  region: string
  status: string
  tone: Tone
  service: string | null
}

export interface AccountOverview {
  id: string
  name: string
  provider: Provider
  status: string
  statusMessage: string | null
  lastCheckedAt: string | null
  inventory: {
    state: 'ok' | 'error'
    error: string | null
    readAt: string | null
    total: number
    /** before the view's filter — so "3 of 140 match" can be said */
    unfilteredTotal: number
    byType: Record<string, number>
    healthy: number
    problems: ResourceProblem[]
  }
  cost: {
    state: 'ok' | 'error'
    error: string | null
    currency: string | null
    total: number | null
    period: { from: string; to: string }
    /** month-end forecast from the provider, `null` = the provider would not say */
    forecast: number | null
    budgets: BudgetInfo[]
  }
  signals: CostSignal[]
  /** what this connection cannot tell us, said plainly — "unavailable is not zero" */
  gaps: string[]
}

export interface OverviewFilter {
  accountIds?: string[]
  /** a region matches its AZs/zones too (`ap-southeast-1` ⊃ `ap-southeast-1a`) */
  regions?: string[]
  types?: string[]
  /** environment · application · owner are tag filters; `value` absent = has the key */
  tags?: Array<{ key: string; value?: string }>
}

export interface CloudOverview {
  headline: { state: 'healthy' | 'attention' | 'unknown' | 'empty'; text: string }
  counts: { reliability: number; cost: number; optimisation: number; freshness: number; connection: number }
  findings: OverviewFinding[]
  /** dismissed and still inside their snooze — shown on request, never counted */
  dismissed: OverviewFinding[]
  accounts: AccountOverview[]
  /** totals per currency — two currencies are never summed into one number */
  spend: Array<{ currency: string; total: number; forecast: number | null; accounts: number }>
  /** the tags seen in the inventory, so a view's tag filter offers real keys */
  tagKeys: Array<{ key: string; values: string[] }>
  filter: OverviewFilter
  generatedAt: string
}

const PROBLEM_LIMIT = 25
const SIGNAL_FINDINGS_PER_ACCOUNT = 20
const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))
const money = (n: number, currency: string) => `${currency} ${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}`
const shortHash = (parts: string[]) => createHash('sha1').update(parts.sort().join('|')).digest('hex').slice(0, 12)

// --- inventory (shared with resource search) ----------------------------------

export interface InventoryRead {
  items: CloudResource[]
  readAt: string
}

/** One account's inventory, cached `CLOUD_OVERVIEW_TTL_SECONDS` — the overview and search share it. */
export async function readInventory(redis: Redis, row: CloudAccountRow, refresh = false): Promise<InventoryRead> {
  const driver = driverFor(row.provider as Provider)
  const secrets = await loadAccountSecrets(row.id)
  return cachedCostRead(redis, ['overview-resources', row.id], refresh ? 0 : config.CLOUD_OVERVIEW_TTL_SECONDS, async () => ({
    items: await driver.listResources(row.config as DriverConfig, secrets, {}),
    readAt: new Date().toISOString(),
  }))
}

export function resourceTags(r: CloudResource): Record<string, string> {
  const t = r.metadata?.tags
  if (!t || typeof t !== 'object' || Array.isArray(t)) return {}
  return Object.fromEntries(Object.entries(t as Record<string, unknown>).map(([k, v]) => [k, String(v ?? '')]))
}

export function matchesFilter(r: CloudResource, f: OverviewFilter): boolean {
  if (f.types?.length && !f.types.includes(r.type)) return false
  if (f.regions?.length) {
    const region = (r.region ?? '').toLowerCase()
    if (!f.regions.some((want) => region.startsWith(want.toLowerCase()))) return false
  }
  if (f.tags?.length) {
    const tags = Object.fromEntries(Object.entries(resourceTags(r)).map(([k, v]) => [k.toLowerCase(), v]))
    for (const want of f.tags) {
      const have = tags[want.key.toLowerCase()]
      if (have === undefined) return false
      if (want.value !== undefined && have.toLowerCase() !== want.value.toLowerCase()) return false
    }
  }
  return true
}

const narrowsResources = (f: OverviewFilter) => !!(f.regions?.length || f.types?.length || f.tags?.length)

async function accountOverview(
  redis: Redis,
  row: CloudAccountRow,
  refresh: boolean,
  filter: OverviewFilter,
): Promise<{ account: AccountOverview; all: CloudResource[] }> {
  const provider = row.provider as Provider
  const driver = driverFor(provider)
  const cfg = row.config as DriverConfig
  const period = defaultCostPeriod()
  const gaps: string[] = []

  const [inv, cost, extras] = await Promise.allSettled([
    readInventory(redis, row, refresh),
    // The bill is cached exactly as long as the drill-down's: AWS Cost Explorer
    // charges per request, and the overview is the page everyone opens.
    loadAccountSecrets(row.id).then(
      (secrets) =>
        cachedCostRead(redis, ['overview-cost', row.id, period], config.CLOUD_COST_CACHE_TTL_SECONDS, () =>
          driver.getCost(cfg, secrets, period),
        ) as Promise<CostReport>,
    ),
    // Same key as /cost/extras and /cost/signals, so the three share one read.
    driver.getCostExtras
      ? loadAccountSecrets(row.id).then(
          (secrets) =>
            cachedCostRead(redis, ['extras', row.id, period], config.CLOUD_COST_EXTRAS_TTL_SECONDS, () =>
              driver.getCostExtras!(cfg, secrets, period),
            ) as Promise<CostExtras>,
        )
      : Promise.resolve(null),
  ])

  const all: CloudResource[] = inv.status === 'fulfilled' ? inv.value.items : []
  const resources = all.filter((r) => matchesFilter(r, filter))
  const byType: Record<string, number> = {}
  const problems: ResourceProblem[] = []
  let healthy = 0
  for (const r of resources) {
    byType[r.type] = (byType[r.type] ?? 0) + 1
    const tone = statusTone(r.status)
    if (tone === 'ok') healthy++
    else if (tone === 'error' || tone === 'warn') {
      problems.push({
        id: r.id,
        name: r.name,
        type: r.type,
        region: r.region,
        status: r.status,
        tone,
        service: typeof r.metadata?.service === 'string' ? r.metadata.service : null,
      })
    }
  }
  problems.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'error' ? -1 : 1))

  const extrasValue = extras.status === 'fulfilled' ? extras.value : null
  if (!driver.getCostExtras) gaps.push('Forecast, anomalies and rightsizing are not available from this provider connection.')
  else if (extras.status === 'rejected') gaps.push(`Forecast and recommendations could not be read: ${errMessage(extras.reason)}`)
  else if (extrasValue && !extrasValue.forecast) gaps.push('The provider returned no month-end forecast for this window.')
  if (provider !== 'aws') gaps.push('Budgets are only read from AWS Budgets.')
  if (narrowsResources(filter)) gaps.push('Spend is account-wide: a region, type or tag filter narrows resources, not the bill.')
  // The relationship enumerators record a layer they could not read on the account root.
  for (const r of all) {
    const g = r.metadata?.gaps
    if (Array.isArray(g)) for (const x of g) gaps.push(`Not read: ${String(x)}`)
  }

  const visible = new Set(resources.map((r) => r.id))
  const signals =
    inv.status === 'fulfilled'
      ? deterministicSignals(all, extrasValue?.rightsizing ?? []).filter((s) => visible.has(s.resourceId) || !narrowsResources(filter))
      : []

  return {
    all,
    account: {
      id: row.id,
      name: row.name,
      provider,
      status: row.status,
      statusMessage: row.statusMessage,
      lastCheckedAt: row.lastCheckedAt ? new Date(row.lastCheckedAt).toISOString() : null,
      inventory: {
        state: inv.status === 'fulfilled' ? 'ok' : 'error',
        error: inv.status === 'rejected' ? errMessage(inv.reason) : null,
        readAt: inv.status === 'fulfilled' ? inv.value.readAt : null,
        total: resources.length,
        unfilteredTotal: all.length,
        byType,
        healthy,
        problems: problems.slice(0, PROBLEM_LIMIT),
      },
      cost: {
        state: cost.status === 'fulfilled' ? 'ok' : 'error',
        error: cost.status === 'rejected' ? errMessage(cost.reason) : null,
        currency: cost.status === 'fulfilled' ? cost.value.currency : null,
        total: cost.status === 'fulfilled' ? cost.value.total : null,
        period,
        forecast: extrasValue?.forecast?.amount ?? null,
        budgets: cost.status === 'fulfilled' ? (cost.value.budgets ?? []) : [],
      },
      signals,
      gaps,
    },
  }
}

const SIGNAL_TITLES: Record<string, (s: CostSignal) => string> = {
  stopped_instance: (s) => `${s.name} is stopped but still holds storage you pay for.`,
  idle_load_balancer: (s) => `${s.name} is a load balancer with nothing behind it.`,
  rightsizing: (s) => `${s.name} may be larger than it needs to be.`,
}

/** The plain-language findings. Pure, so the wording is testable without a provider. */
export function buildFindings(accounts: AccountOverview[], now = Date.now()): OverviewFinding[] {
  const out: OverviewFinding[] = []
  const staleMs = config.CLOUD_OVERVIEW_STALE_MINUTES * 60_000

  for (const a of accounts) {
    const base = {
      accountId: a.id,
      accountName: a.name,
      provider: a.provider,
      estimatedMonthlySaving: null,
      currency: null,
      review: null,
    }
    const at = a.inventory.readAt ?? new Date(now).toISOString()

    if (a.status === 'error' || a.inventory.state === 'error') {
      out.push({
        ...base,
        fingerprint: `connection:${a.id}`,
        area: 'connection',
        severity: 'error',
        title: `${a.name} cannot be read right now.`,
        detail: 'Nothing below includes this account until its connection works again.',
        evidence: [a.inventory.error ?? a.statusMessage ?? 'credential test failed'].filter(Boolean),
        resourceId: null,
        source: `${a.provider} API`,
        observedAt: at,
      })
    } else if (!a.lastCheckedAt || now - Date.parse(a.lastCheckedAt) > staleMs) {
      out.push({
        ...base,
        fingerprint: `freshness:${a.id}`,
        area: 'freshness',
        severity: 'info',
        title: a.lastCheckedAt
          ? `${a.name}'s credentials have not been re-tested recently.`
          : `${a.name}'s credentials have never been tested.`,
        detail: 'Inventory still reads, but a revoked key would only show up on the next test.',
        evidence: [a.lastCheckedAt ? `last tested ${a.lastCheckedAt}` : 'never tested'],
        resourceId: null,
        source: 'credential test',
        observedAt: at,
      })
    }

    const errors = a.inventory.problems.filter((p) => p.tone === 'error')
    const warns = a.inventory.problems.filter((p) => p.tone === 'warn')
    for (const p of errors.slice(0, 5)) {
      out.push({
        ...base,
        fingerprint: `status:${a.id}:${p.id}`,
        area: 'reliability',
        severity: 'error',
        title: `${p.name} is reporting "${p.status}".`,
        detail: null,
        evidence: [`${p.type}${p.service ? ` · ${p.service}` : ''}`, p.id, p.region].filter(Boolean),
        resourceId: p.id,
        source: `${a.provider} resource status`,
        observedAt: at,
      })
    }
    if (warns.length > 0) {
      out.push({
        ...base,
        // the SET of resources: a new one stopping re-opens a dismissed group
        fingerprint: `not-running:${a.id}:${shortHash(warns.map((w) => w.id))}`,
        area: 'reliability',
        severity: 'warn',
        title: `${warns.length} resource${warns.length === 1 ? ' is' : 's are'} not running normally in ${a.name}.`,
        detail: 'Stopped, pending or under maintenance — expected if somebody did it on purpose.',
        evidence: warns.slice(0, 6).map((p) => `${p.name} (${p.status})`),
        resourceId: warns.length === 1 ? warns[0]!.id : null,
        source: `${a.provider} resource status`,
        observedAt: at,
      })
    }

    for (const s of a.signals.filter((x) => x.kind === 'unhealthy_targets')) {
      out.push({
        ...base,
        fingerprint: `signal:${a.id}:unhealthy_targets:${s.resourceId}`,
        area: 'reliability',
        severity: 'error',
        title: `${s.name} has no healthy servers behind it.`,
        detail: 'Traffic arriving at this load balancer has nowhere to go.',
        evidence: [s.detail, s.resourceId, s.region],
        resourceId: s.resourceId,
        source: 'load balancer target health',
        observedAt: at,
      })
    }

    // One finding per signal, so each can be approved, assigned or dismissed on its own.
    const opt = a.signals.filter((x) => x.kind !== 'unhealthy_targets' && x.kind !== 'nat_gateway')
    for (const s of opt.slice(0, SIGNAL_FINDINGS_PER_ACCOUNT)) {
      const priced = s.estimatedMonthlySaving != null
      out.push({
        ...base,
        fingerprint: `signal:${a.id}:${s.kind}:${s.resourceId}`,
        area: 'optimisation',
        severity: 'warn',
        title:
          (SIGNAL_TITLES[s.kind]?.(s) ?? `${s.name}: ${s.detail}.`) +
          (priced ? ` The provider estimates ${money(s.estimatedMonthlySaving!, s.currency ?? a.cost.currency ?? 'USD')}/month.` : ''),
        detail: priced ? null : 'Not priced — only the provider’s own recommendations carry a saving.',
        evidence: [s.detail, s.resourceId, s.region, s.service].filter(Boolean),
        resourceId: s.resourceId,
        source: s.kind === 'rightsizing' ? `${a.provider} rightsizing recommendation` : 'inventory rule',
        observedAt: at,
        estimatedMonthlySaving: s.estimatedMonthlySaving,
        currency: s.currency,
      })
    }
    if (opt.length > SIGNAL_FINDINGS_PER_ACCOUNT) {
      out.push({
        ...base,
        fingerprint: `signal-overflow:${a.id}`,
        area: 'optimisation',
        severity: 'info',
        title: `${opt.length - SIGNAL_FINDINGS_PER_ACCOUNT} more optimisation leads in ${a.name} are not listed.`,
        detail: 'The Costs tab lists every signal.',
        evidence: opt.slice(SIGNAL_FINDINGS_PER_ACCOUNT, SIGNAL_FINDINGS_PER_ACCOUNT + 6).map((x) => `${x.name}: ${x.detail}`),
        resourceId: null,
        source: 'inventory rules',
        observedAt: at,
      })
    }

    for (const b of a.cost.budgets) {
      const projected = b.forecast ?? b.actual
      if (b.limit > 0 && projected > b.limit) {
        out.push({
          ...base,
          // per budget per billing window: next month starts unreviewed
          fingerprint: `budget:${a.id}:${b.name}:${a.cost.period.from.slice(0, 7)}`,
          area: 'cost',
          severity: b.actual > b.limit ? 'error' : 'warn',
          title:
            b.actual > b.limit
              ? `Budget "${b.name}" is already over by ${money(b.actual - b.limit, b.currency)}.`
              : `Budget "${b.name}" is forecast to be exceeded by ${money(projected - b.limit, b.currency)}.`,
          detail: null,
          evidence: [`limit ${money(b.limit, b.currency)}`, `actual ${money(b.actual, b.currency)}`, b.forecast != null ? `forecast ${money(b.forecast, b.currency)}` : 'no forecast', b.timeUnit],
          resourceId: null,
          source: 'AWS Budgets',
          observedAt: at,
        })
      }
    }
    if (a.cost.state === 'error') {
      out.push({
        ...base,
        fingerprint: `cost-missing:${a.id}`,
        area: 'cost',
        severity: 'info',
        title: `${a.name}'s spend could not be read.`,
        detail: 'This is missing data, not zero spend.',
        evidence: [a.cost.error ?? 'billing read failed'],
        resourceId: null,
        source: `${a.provider} billing API`,
        observedAt: at,
      })
    }
  }

  const rank = { error: 0, warn: 1, info: 2 } as const
  return out.sort((x, y) => rank[x.severity] - rank[y.severity])
}

/**
 * Splits findings by their review: a dismissal still inside its snooze moves
 * the finding out of the count; an expired one counts again. Approved and
 * assigned findings stay — they are still true until the resource changes.
 */
export function applyReviews(
  findings: OverviewFinding[],
  reviews: Map<string, ReviewState>,
  now = Date.now(),
): { active: OverviewFinding[]; dismissed: OverviewFinding[] } {
  const active: OverviewFinding[] = []
  const dismissed: OverviewFinding[] = []
  for (const f of findings) {
    const review = reviews.get(f.fingerprint) ?? null
    const withReview = { ...f, review }
    const snoozed = review?.state === 'dismissed' && (!review.snoozedUntil || Date.parse(review.snoozedUntil) > now)
    ;(snoozed ? dismissed : active).push(withReview)
  }
  return { active, dismissed }
}

export function headlineFor(accounts: AccountOverview[], findings: OverviewFinding[]): CloudOverview['headline'] {
  if (accounts.length === 0) return { state: 'empty', text: 'No cloud account is connected yet.' }
  if (accounts.every((a) => a.inventory.state === 'error')) {
    return { state: 'unknown', text: 'None of the connected accounts could be read, so health is unknown.' }
  }
  const serious = findings.filter((f) => f.severity !== 'info')
  if (serious.length === 0) {
    const n = accounts.reduce((s, a) => s + a.inventory.total, 0)
    return { state: 'healthy', text: `All ${n} resources across ${accounts.length} account${accounts.length === 1 ? '' : 's'} look normal.` }
  }
  const count = (area: FindingArea) => serious.filter((f) => f.area === area).length
  const parts = [
    count('reliability') && `${count('reliability')} reliability issue${count('reliability') === 1 ? '' : 's'}`,
    count('cost') && `${count('cost')} cost change${count('cost') === 1 ? '' : 's'} to review`,
    count('optimisation') && `${count('optimisation')} optimisation lead${count('optimisation') === 1 ? '' : 's'}`,
    count('connection') && `${count('connection')} account${count('connection') === 1 ? '' : 's'} not readable`,
  ].filter(Boolean) as string[]
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}.` : `${parts[0]}.`
  return { state: 'attention', text: text.charAt(0).toUpperCase() + text.slice(1) }
}

function collectTagKeys(resources: CloudResource[]): CloudOverview['tagKeys'] {
  const keys = new Map<string, Set<string>>()
  for (const r of resources) {
    for (const [k, v] of Object.entries(resourceTags(r))) {
      if (k.startsWith('aws:') || k.startsWith('kubernetes.io')) continue
      const set = keys.get(k) ?? new Set<string>()
      if (set.size < 50) set.add(v)
      keys.set(k, set)
    }
  }
  return [...keys]
    .map(([key, values]) => ({ key, values: [...values].sort() }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, 100)
}

/**
 * Edge providers (Cloudflare) share the `cloud_accounts` credential store but run
 * no infrastructure: no servers, no bill we read, no catalogue. The cloud
 * workspace leaves them out — their own module (`/cloudflare`) manages them —
 * instead of drawing them as an account with "missing" spend and inventory.
 */
export const EDGE_PROVIDERS = ['cloudflare'] as const

/** This workspace's accounts that run infrastructure. */
export const infraAccountsOf = (workspaceId: string) =>
  and(eq(cloudAccounts.workspaceId, workspaceId), notInArray(cloudAccounts.provider, [...EDGE_PROVIDERS]))

export async function cloudOverview(
  redis: Redis,
  workspaceId: string,
  opts: { refresh?: boolean; filter?: OverviewFilter; reviews?: Map<string, ReviewState> } = {},
): Promise<CloudOverview> {
  const filter = opts.filter ?? {}
  let rows = await db.select().from(cloudAccounts).where(infraAccountsOf(workspaceId)).limit(50)
  if (filter.accountIds?.length) rows = rows.filter((r) => filter.accountIds!.includes(r.id))
  const reads = await Promise.all(rows.map((row) => accountOverview(redis, row, opts.refresh ?? false, filter)))
  const accounts = reads.map((r) => r.account)
  const { active, dismissed } = applyReviews(buildFindings(accounts), opts.reviews ?? new Map())

  const spendMap = new Map<string, { total: number; forecast: number | null; accounts: number }>()
  for (const a of accounts) {
    if (a.cost.total == null || !a.cost.currency) continue
    const s = spendMap.get(a.cost.currency) ?? { total: 0, forecast: 0, accounts: 0 }
    s.total += a.cost.total
    // one account without a forecast makes the sum a guess, so it becomes null
    s.forecast = s.forecast == null || a.cost.forecast == null ? null : s.forecast + a.cost.forecast
    s.accounts++
    spendMap.set(a.cost.currency, s)
  }

  const counts = { reliability: 0, cost: 0, optimisation: 0, freshness: 0, connection: 0 }
  for (const f of active) counts[f.area]++

  return {
    headline: headlineFor(accounts, active),
    counts,
    findings: active,
    dismissed,
    accounts,
    spend: [...spendMap].map(([currency, s]) => ({ currency, ...s })),
    // from the UNFILTERED inventory, so a narrowed view still offers the other values
    tagKeys: collectTagKeys(reads.flatMap((r) => r.all)),
    filter,
    generatedAt: new Date().toISOString(),
  }
}
