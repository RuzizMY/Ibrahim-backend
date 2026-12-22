import { alternativesForLine, lowest, summarizeProviders } from './alternatives.js'
import { round2 } from './ccc/mapper.js'
import { sameSkuFor, sourcesOf, worst, type PriceBook } from './pricing.js'
import {
  extractProject,
  type Chargeable,
  type ExtractOptions,
  type ProjectModel,
  type SourceFile,
} from './terraform/resource-mapper.js'
import { STATIC_AS_OF, STATIC_RATES } from './terraform/static-prices.js'
import type {
  CloudProvider,
  Confidence,
  Estimate,
  EstimateLine,
  LineAlternatives,
  PricingAnswer,
  PricingRecord,
  UnpricedResource,
} from './types.js'
import { regionKey } from './regions.js'

/**
 * docs/CCC.md §6–§8 — a monthly estimate for a Terraform/OpenTofu project, plus
 * cross-cloud candidates for its compute. Deterministic: no model is consulted
 * (doc §21). Every number is an on-demand LIST price; what could not be priced
 * is listed with the reason and never counted as zero.
 */

export interface EstimateOptions extends ExtractOptions {
  alternatives?: boolean
  targets?: CloudProvider[]
}

const sameSku = (provider: CloudProvider | 'other', a: string, b: string) =>
  provider !== 'other' && sameSkuFor(provider, a, b)

interface Priced {
  line: EstimateLine
  record?: PricingRecord
}

async function priceCharge(book: PriceBook, c: Chargeable, gaps: PricingAnswer['gaps']): Promise<Priced | UnpricedResource> {
  const res = c.resource
  const quantity = res.quantity * c.units
  const base = {
    address: res.address,
    component: c.component,
    provider: res.provider,
    category: res.category,
    resourceType: res.resourceType,
    region: res.region ?? null,
    quantity,
  }

  if (c.charge.kind === 'static') {
    const rate = STATIC_RATES[c.charge.rate]
    const caveats = [...res.caveats, ...c.caveats]
    if (rate.usage) caveats.push(rate.usage)
    let confidence: Confidence = 'high'
    if (rate.region !== 'any' && res.region && regionKey(res.region) !== rate.region) {
      caveats.push(`Priced at the ${rate.region} rate (${STATIC_AS_OF}); ${res.region} may differ`)
      confidence = 'medium'
    }
    if (!res.region && rate.region !== 'any') {
      caveats.push(`No region — priced at the ${rate.region} rate`)
      confidence = 'medium'
    }
    const unit = rate.monthlyUsd ?? (rate.perGbMonthUsd ?? 0) * (c.charge.gb ?? 0)
    return {
      line: {
        ...base,
        sku: c.charge.gb ? `${c.charge.gb} GB` : null,
        unitMonthlyUsd: round2(unit),
        monthlyUsd: round2(unit * quantity),
        source: 'static',
        freshness: 'fresh',
        confidence,
        vcpu: null,
        memoryGb: null,
        caveats,
      },
    }
  }

  if (res.provider === 'other') {
    return {
      address: res.address,
      resourceType: res.resourceType,
      reason: 'unrecognized',
      detail: 'Provider is not priced',
    }
  }
  if (!res.region) {
    return {
      address: res.address,
      resourceType: res.resourceType,
      reason: 'unresolved',
      detail: `${c.component}: no region in the source — choose a default region`,
    }
  }
  const answer = await book.price({
    category: c.charge.category,
    provider: [res.provider],
    region: res.region,
    sku: c.charge.sku,
    variant: c.charge.variant,
  })
  gaps.push(...answer.gaps)
  const record = answer.records.find(
    (r) => r.provider === res.provider && sameSku(res.provider, r.sku, c.charge.kind === 'catalog' ? c.charge.sku : ''),
  )
  if (!record) {
    const why = answer.gaps.map((g) => g.reason).join('; ')
    return {
      address: res.address,
      resourceType: res.resourceType,
      reason: 'not_in_catalog',
      detail: `${c.component}: ${c.charge.sku} in ${res.region} has no list price${why ? ` (${why})` : ''}`,
    }
  }
  const caveats = [...res.caveats, ...c.caveats]
  if (record.freshness === 'stale') caveats.push(`Price retrieved ${record.retrievedAt} — stale copy`)
  if (record.note) caveats.push(record.note)
  return {
    record,
    line: {
      ...base,
      sku: c.charge.sku,
      unitMonthlyUsd: record.monthlyUsd,
      monthlyUsd: round2(record.monthlyUsd * quantity),
      source: record.source,
      freshness: record.freshness,
      // exact SKU + provider + region (doc §14); a caveat about the source lowers it
      confidence: res.attributes.assumed ? 'medium' : 'high',
      vcpu: record.vcpu,
      memoryGb: record.memoryGb,
      caveats,
    },
  }
}

export async function estimateModel(book: PriceBook, model: ProjectModel, opts: EstimateOptions = {}): Promise<Estimate> {
  const gaps: PricingAnswer['gaps'] = []
  const priced = await Promise.all(model.chargeables.map((c) => priceCharge(book, c, gaps)))
  const lines: EstimateLine[] = []
  const records = new Map<string, PricingRecord>()
  const unpriced = [...model.unpriced]
  for (const p of priced) {
    if ('line' in p) {
      lines.push(p.line)
      if (p.record) records.set(`${p.line.address}|${p.line.component}`, p.record)
    } else unpriced.push(p)
  }

  let alternatives: LineAlternatives[] = []
  if (opts.alternatives !== false) {
    const computeLines = lines.filter(
      (l) =>
        records.has(`${l.address}|${l.component}`) && l.vcpu != null && (l.category === 'compute' || l.category === 'kubernetes'),
    )
    alternatives = await Promise.all(
      computeLines.map((l) => alternativesForLine(book, l, records.get(`${l.address}|${l.component}`), opts.targets)),
    )
  }

  const monthly = round2(lines.reduce((s, l) => s + l.monthlyUsd, 0))
  const hardGaps = unpriced.filter((u) => u.reason !== 'usage_based').length
  const confidence: Confidence =
    hardGaps > 0 ? 'low' : lowest([...lines.map((l) => l.confidence), ...(unpriced.length ? (['medium'] as Confidence[]) : [])])
  const dedupGaps = [...new Map(gaps.map((g) => [`${g.source}|${g.reason}`, g])).values()]

  return {
    basis: 'on_demand_list_price',
    currency: 'USD',
    monthlyUsd: monthly,
    annualUsd: round2(monthly * 12),
    lines: lines.sort((a, b) => b.monthlyUsd - a.monthlyUsd),
    unpriced,
    freeResources: model.freeResources,
    alternatives,
    providers: summarizeProviders(lines, alternatives),
    pricingFreshness: worst(lines.map((l) => l.freshness)),
    sources: sourcesOf(lines),
    gaps: dedupGaps,
    warnings: model.warnings,
    confidence,
  }
}

export async function estimateTerraform(book: PriceBook, files: SourceFile[], opts: EstimateOptions = {}): Promise<Estimate> {
  return estimateModel(book, extractProject(files, opts), opts)
}

// --- diff (doc §9 / §20) ---------------------------------------------------------

export interface DiffChange {
  address: string
  component: string
  status: 'added' | 'removed' | 'changed'
  beforeMonthlyUsd: number
  afterMonthlyUsd: number
  deltaMonthlyUsd: number
  before: { sku: string | null; quantity: number } | null
  after: { sku: string | null; quantity: number } | null
}

export interface CostDiff {
  before: Estimate
  after: Estimate
  deltaMonthlyUsd: number
  deltaAnnualUsd: number
  deltaPercent: number | null
  changes: DiffChange[]
  topDrivers: DiffChange[]
  newlyUnpriced: UnpricedResource[]
  confidence: Confidence
  markdown: string
}

export async function diffTerraform(
  book: PriceBook,
  before: SourceFile[],
  after: SourceFile[],
  opts: EstimateOptions = {},
): Promise<CostDiff> {
  const [b, a] = await Promise.all([
    estimateTerraform(book, before, { ...opts, alternatives: false }),
    estimateTerraform(book, after, opts),
  ])
  return diffEstimates(b, a)
}

export function diffEstimates(b: Estimate, a: Estimate): CostDiff {
  const key = (l: EstimateLine) => `${l.address}|${l.component}`
  const bm = new Map(b.lines.map((l) => [key(l), l]))
  const am = new Map(a.lines.map((l) => [key(l), l]))
  const changes: DiffChange[] = []
  for (const k of new Set([...bm.keys(), ...am.keys()])) {
    const x = bm.get(k)
    const y = am.get(k)
    const before = x?.monthlyUsd ?? 0
    const after = y?.monthlyUsd ?? 0
    if (x && y && x.sku === y.sku && x.quantity === y.quantity && before === after) continue
    const ref = (y ?? x)!
    changes.push({
      address: ref.address,
      component: ref.component,
      status: !x ? 'added' : !y ? 'removed' : 'changed',
      beforeMonthlyUsd: before,
      afterMonthlyUsd: after,
      deltaMonthlyUsd: round2(after - before),
      before: x ? { sku: x.sku, quantity: x.quantity } : null,
      after: y ? { sku: y.sku, quantity: y.quantity } : null,
    })
  }
  changes.sort((p, q) => Math.abs(q.deltaMonthlyUsd) - Math.abs(p.deltaMonthlyUsd))
  const beforeUnpriced = new Set(b.unpriced.map((u) => u.address))
  const delta = round2(a.monthlyUsd - b.monthlyUsd)
  const diff: Omit<CostDiff, 'markdown'> = {
    before: b,
    after: a,
    deltaMonthlyUsd: delta,
    deltaAnnualUsd: round2(delta * 12),
    deltaPercent: b.monthlyUsd > 0 ? Math.round((delta / b.monthlyUsd) * 1000) / 10 : null,
    changes,
    topDrivers: changes.filter((c) => c.deltaMonthlyUsd !== 0).slice(0, 5),
    newlyUnpriced: a.unpriced.filter((u) => !beforeUnpriced.has(u.address)),
    confidence: lowest([b.confidence, a.confidence]),
  }
  return { ...diff, markdown: renderPrComment(diff) }
}

const usd = (n: number) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const signed = (n: number) => (n > 0 ? `+${usd(n)}` : usd(n))
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** doc §20 — the PR comment, as Markdown. Says what it is: an on-demand list-price estimate. */
export function renderPrComment(d: Omit<CostDiff, 'markdown'>): string {
  const lines: string[] = ['### Ibrahim infrastructure cost review', '']
  lines.push(`**Monthly cost:** ${usd(d.before.monthlyUsd)} → ${usd(d.after.monthlyUsd)}`)
  lines.push(
    `**Change:** ${signed(d.deltaMonthlyUsd)}/month · ${signed(d.deltaAnnualUsd)}/year${d.deltaPercent != null ? ` (${d.deltaPercent > 0 ? '+' : ''}${d.deltaPercent}%)` : ''}`,
  )
  lines.push('')
  if (d.topDrivers.length) {
    lines.push('**Top cost drivers**', '', '| Resource | Change | Monthly |', '|---|---|---:|')
    for (const c of d.topDrivers) {
      const what =
        c.status === 'added'
          ? `added ${c.after!.quantity} × ${c.after!.sku ?? c.component}`
          : c.status === 'removed'
            ? `removed ${c.before!.quantity} × ${c.before!.sku ?? c.component}`
            : `${c.before!.quantity} × ${c.before!.sku ?? '—'} → ${c.after!.quantity} × ${c.after!.sku ?? '—'}`
      lines.push(`| \`${c.address}\` ${c.component} | ${what} | ${signed(c.deltaMonthlyUsd)} |`)
    }
    lines.push('')
  } else lines.push('No priced change.', '')
  const current = d.after.providers.find((p) => d.after.lines.some((l) => l.provider === p.provider && l.category === 'compute'))
  const cheaper = d.after.providers.find(
    (p) =>
      current && p.provider !== current.provider && p.unmatchedLines === 0 && p.computeMonthlyUsd < current.computeMonthlyUsd,
  )
  if (cheaper && current) {
    lines.push(
      `**Cheaper candidate for the compute:** ${cap(cheaper.provider)} — ${usd(cheaper.computeMonthlyUsd)} vs ${usd(current.computeMonthlyUsd)}/month (confidence ${cheaper.confidence}${cheaper.regionChanged ? ', different region' : ''})`,
      '',
    )
  }
  if (d.newlyUnpriced.length) {
    lines.push(
      `**Not priced (${d.newlyUnpriced.length}):** ${d.newlyUnpriced
        .slice(0, 6)
        .map((u) => `\`${u.address}\``)
        .join(', ')}${d.newlyUnpriced.length > 6 ? ', …' : ''}`,
      '',
    )
  }
  lines.push(`**Confidence:** ${cap(d.confidence)}`, '')
  const stale = d.after.pricingFreshness === 'stale' ? ' Some prices are from a stale copy.' : ''
  lines.push(`_On-demand list-price estimate (USD), not your bill. Sources: ${d.after.sources.join(', ') || 'none'}.${stale}_`)
  return lines.join('\n')
}
