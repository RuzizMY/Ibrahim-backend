import { CATALOG_TERMS, HOURS_PER_MONTH, type Catalog, type CatalogPrice, type CatalogSku } from './catalog.js'

/**
 * Comparison over the reference catalogue. Every number here is a LIST price
 * for a stated region + variant + purchase option — what the instance would
 * cost at the published rate, not what this organisation pays (credits,
 * private pricing, savings plans and the rest live in the real bill).
 *
 * Nothing is recommended on price alone: each alternative carries the
 * trade-offs a person has to accept to take it, and a smaller size is only
 * offered when the caller brings OBSERVED usage that says it would fit.
 */

export interface SkuRow {
  type: string
  prettyName: string
  family: string
  vcpu: number
  memoryGb: number
  arch: string[]
  gpu: number
  processor: string | null
  network: string | null
  generation: 'current' | 'previous'
  storage: string | null
  burstable: boolean
  price: CatalogPrice | null
  /** on-demand × 730h; `null` when the type is not sold in this region/variant */
  monthlyOnDemand: number | null
}

export function rowFor(sku: CatalogSku, region: string, variant: string): SkuRow {
  const { prices: _prices, ...spec } = sku
  const price = sku.prices[region]?.[variant] ?? null
  return {
    ...spec,
    price,
    monthlyOnDemand: price?.onDemand != null ? round2(price.onDemand * HOURS_PER_MONTH) : null,
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100

export interface InstanceFilter {
  region: string
  variant: string
  q?: string
  minVcpu?: number
  maxVcpu?: number
  minMemoryGb?: number
  maxMemoryGb?: number
  arch?: string
  family?: string
  currentOnly?: boolean
  sort?: 'price' | 'vcpu' | 'memory' | 'type'
  limit: number
}

/** Types sold in the region/variant that pass the filter. Unpriced types are excluded — a comparison needs a price. */
export function filterInstances(catalog: Catalog, f: InstanceFilter): { items: SkuRow[]; total: number } {
  const q = f.q?.trim().toLowerCase()
  const rows: SkuRow[] = []
  for (const sku of catalog.skus) {
    if (q && !sku.type.toLowerCase().includes(q) && !sku.prettyName.toLowerCase().includes(q)) continue
    if (f.minVcpu != null && sku.vcpu < f.minVcpu) continue
    if (f.maxVcpu != null && sku.vcpu > f.maxVcpu) continue
    if (f.minMemoryGb != null && sku.memoryGb < f.minMemoryGb) continue
    if (f.maxMemoryGb != null && sku.memoryGb > f.maxMemoryGb) continue
    if (f.arch && !sku.arch.some((a) => a.toLowerCase().includes(f.arch!.toLowerCase()))) continue
    if (f.family && sku.family !== f.family) continue
    if (f.currentOnly && sku.generation === 'previous') continue
    const row = rowFor(sku, f.region, f.variant)
    if (row.price?.onDemand == null) continue
    rows.push(row)
  }
  const sort = f.sort ?? 'price'
  rows.sort((a, b) =>
    sort === 'vcpu'
      ? a.vcpu - b.vcpu || a.memoryGb - b.memoryGb
      : sort === 'memory'
        ? a.memoryGb - b.memoryGb || a.vcpu - b.vcpu
        : sort === 'type'
          ? a.type.localeCompare(b.type, 'en', { numeric: true })
          : (a.price!.onDemand ?? 0) - (b.price!.onDemand ?? 0),
  )
  return { items: rows.slice(0, f.limit), total: rows.length }
}

export interface Alternative {
  row: SkuRow
  /** `equivalent`: at least the same vCPU and memory · `smaller`: fits the observed usage */
  relation: 'equivalent' | 'smaller'
  monthlySaving: number
  savingPct: number
  /** what someone has to accept to take it — never empty for a different architecture or a burstable type */
  tradeoffs: string[]
}

export interface Usage {
  /** observed peak (or p95) CPU %, 0..100 */
  cpuPeakPct?: number
  /** observed peak memory %, 0..100 — EC2 publishes none by default, so this is usually absent */
  memPeakPct?: number
}

export interface AlternativesResult {
  current: SkuRow
  purchaseOptions: Array<{ option: string; hourly: number; monthly: number; savingPct: number }>
  alternatives: Alternative[]
  /** why the list is shorter than it could be — shown, never hidden */
  notes: string[]
}

/** Head-room kept above the observed peak before a smaller size counts as fitting. */
const HEADROOM = 1.3

/** "Up to 12.5 Gigabit" → 12.5; the feed's words for the old tiers → a rough Gbit figure; unknown → null (never a trade-off). */
export function networkRank(network: string | null): number | null {
  if (!network) return null
  const m = /([\d.]+)\s*Gigabit/i.exec(network)
  if (m) return Number.parseFloat(m[1]!)
  const words: Record<string, number> = { 'very low': 0.05, low: 0.1, 'low to moderate': 0.3, moderate: 0.5, high: 1 }
  return words[network.trim().toLowerCase()] ?? null
}

function tradeoffs(current: CatalogSku, alt: CatalogSku): string[] {
  const out: string[] = []
  const curArm = current.arch.some((a) => /arm|graviton/i.test(a))
  const altArm = alt.arch.some((a) => /arm|graviton/i.test(a))
  if (curArm !== altArm) {
    out.push(
      altArm
        ? 'ARM (Graviton) — software and container images must be built for arm64'
        : 'x86 — an arm64-only build will not run here',
    )
  }
  if (alt.burstable && !current.burstable) out.push('Burstable — sustained CPU above the baseline uses credits and then slows down')
  if (alt.generation === 'previous') out.push('Previous generation — usually slower per vCPU and retired first')
  if (/^e2-/.test(alt.type) && !/^e2-/.test(current.type)) out.push('E2 — cost-optimised; the CPU platform is not guaranteed')
  if (current.storage && !alt.storage) out.push(`No local instance storage (current has ${current.storage})`)
  const curNet = networkRank(current.network)
  const altNet = networkRank(alt.network)
  if (curNet != null && altNet != null && altNet < curNet) out.push(`Slower network: ${alt.network} (current ${current.network})`)
  if (alt.memoryGb < current.memoryGb) out.push(`Less memory: ${alt.memoryGb} GiB (current ${current.memoryGb} GiB)`)
  if (alt.vcpu < current.vcpu) out.push(`Fewer vCPUs: ${alt.vcpu} (current ${current.vcpu})`)
  return out
}

export function alternativesFor(
  catalog: Catalog,
  type: string,
  region: string,
  variant: string,
  usage: Usage = {},
  limit = 8,
): AlternativesResult | null {
  const current = catalog.skus.find((s) => s.type === type)
  if (!current) return null
  const currentRow = rowFor(current, region, variant)
  const notes: string[] = []
  const curPrice = currentRow.price?.onDemand ?? null

  const purchaseOptions: AlternativesResult['purchaseOptions'] = []
  if (currentRow.price && curPrice != null) {
    const p = currentRow.price
    const terms = CATALOG_TERMS[catalog.kind]
    const opts: Array<[string | null, number | null]> = [
      [terms.onDemand, p.onDemand],
      [terms.commit1y, p.commit1y],
      [terms.commit3y, p.commit3y],
      [terms.spot, p.spot],
    ]
    for (const [option, hourly] of opts) {
      if (hourly == null || option == null) continue
      purchaseOptions.push({
        option,
        hourly,
        monthly: round2(hourly * HOURS_PER_MONTH),
        savingPct: Math.round((1 - hourly / curPrice) * 100),
      })
    }
    if (p.spot != null) notes.push('Spot capacity can be reclaimed at short notice — only for interruptible work.')
  } else {
    notes.push(`${type} has no ${variant} list price in ${region}, so nothing can be priced against it.`)
    return { current: currentRow, purchaseOptions, alternatives: [], notes }
  }

  const fits = (sku: CatalogSku): 'equivalent' | 'smaller' | null => {
    if (sku.vcpu >= current.vcpu && sku.memoryGb >= current.memoryGb) return 'equivalent'
    if (usage.cpuPeakPct == null) return null
    const neededVcpu = (current.vcpu * usage.cpuPeakPct * HEADROOM) / 100
    const neededMem = usage.memPeakPct != null ? (current.memoryGb * usage.memPeakPct * HEADROOM) / 100 : current.memoryGb
    return sku.vcpu >= Math.max(1, neededVcpu) && sku.memoryGb >= neededMem ? 'smaller' : null
  }

  const alternatives: Alternative[] = []
  for (const sku of catalog.skus) {
    // A GPU type is not a like-for-like replacement in either direction.
    if (sku.type === current.type || sku.gpu !== current.gpu) continue
    const relation = fits(sku)
    if (!relation) continue
    const row = rowFor(sku, region, variant)
    const price = row.price?.onDemand
    if (price == null || price >= curPrice) continue
    alternatives.push({
      row,
      relation,
      monthlySaving: round2((curPrice - price) * HOURS_PER_MONTH),
      savingPct: Math.round((1 - price / curPrice) * 100),
      tradeoffs: tradeoffs(current, sku),
    })
  }
  // Fewest trade-offs first among the cheaper ones, then the biggest saving:
  // the top line is the one somebody could take tomorrow, not the one that
  // saves the most by moving to a different CPU architecture.
  alternatives.sort((a, b) => a.tradeoffs.length - b.tradeoffs.length || b.monthlySaving - a.monthlySaving)

  if (usage.cpuPeakPct == null) {
    notes.push('Smaller sizes are not offered: no observed CPU usage was supplied, and a cheaper size that does not fit is not a saving.')
  } else if (usage.memPeakPct == null) {
    notes.push('Memory usage was not observed (most providers publish none without an in-guest agent), so smaller sizes keep the current memory.')
  }
  return { current: currentRow, purchaseOptions, alternatives: alternatives.slice(0, limit), notes }
}
