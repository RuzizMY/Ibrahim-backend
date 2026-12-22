/**
 * docs/CCC.md — Cost Intelligence's own vocabulary. Nothing outside this module
 * sees a CCC (or Vantage) field name: every source is mapped into these shapes
 * first, so a source can be replaced without the estimator, the routes or the
 * UI learning about it (doc §2).
 *
 * All money is USD (doc §16 — conversion is a separate FX concern, not ours).
 */

export type CloudProvider = 'aws' | 'azure' | 'gcp' | 'digitalocean'
export const CLOUD_PROVIDERS: readonly CloudProvider[] = ['aws', 'azure', 'gcp', 'digitalocean']

export type PricingCategory = 'compute' | 'database' | 'cache'

/** Where a price came from. `static` = Ibrahim's dated table of fixed AWS charges. */
export type PricingSource = 'ccc' | 'vantage' | 'static'

/** fresh = inside its TTL; stale = served from a copy kept while the source was unreachable or past refresh */
export type Freshness = 'fresh' | 'stale'

export type Confidence = 'high' | 'medium' | 'low'

export interface PricingQuery {
  category: PricingCategory
  provider: CloudProvider[]
  /** provider's own spelling (ap-southeast-5, malaysiawest, asia-southeast1, sgp1) */
  region?: string
  sku?: string
  minVcpu?: number
  maxVcpu?: number
  minMemoryGb?: number
  maxMemoryGb?: number
  /** OS for compute, engine for databases */
  variant?: string
}

/** One normalized price. Hourly on-demand list price, never a bill. */
export interface PricingRecord {
  provider: CloudProvider
  category: PricingCategory
  sku: string
  region: string
  hourlyUsd: number
  monthlyUsd: number
  currency: 'USD'
  pricingModel: 'on-demand'
  vcpu: number | null
  memoryGb: number | null
  arch: string[]
  gpu: number
  burstable: boolean
  /** previous-generation family, still sold */
  previousGeneration: boolean
  source: PricingSource
  retrievedAt: string
  freshness: Freshness
  note?: string
}

export interface PricingAnswer {
  records: PricingRecord[]
  freshness: Freshness
  /** sources that were asked and could not answer, with why — never silently dropped */
  gaps: { source: PricingSource; reason: string }[]
}

/** doc §6 — the internal normalized model a parsed resource becomes. */
export interface InfrastructureResource {
  /** Terraform address, e.g. aws_instance.api or module-less aws_instance.web[0] */
  address: string
  provider: CloudProvider | 'other'
  category: 'compute' | 'database' | 'cache' | 'kubernetes' | 'storage' | 'network' | 'usage' | 'free' | 'unknown'
  resourceType: string
  sku?: string
  region?: string
  quantity: number
  variant?: string
  attributes: Record<string, unknown>
  /** what we could not read off the source, said in words */
  caveats: string[]
}

export interface EstimateLine {
  address: string
  /** a resource can produce several lines (an instance and its root volume) */
  component: string
  provider: CloudProvider | 'other'
  category: InfrastructureResource['category']
  resourceType: string
  sku: string | null
  region: string | null
  quantity: number
  unitMonthlyUsd: number
  monthlyUsd: number
  source: PricingSource
  freshness: Freshness
  confidence: Confidence
  vcpu: number | null
  memoryGb: number | null
  caveats: string[]
}

export interface UnpricedResource {
  address: string
  resourceType: string
  reason: 'usage_based' | 'not_in_catalog' | 'unresolved' | 'unrecognized' | 'module'
  detail: string
}

export interface Alternative {
  provider: CloudProvider
  sku: string
  region: string
  /** the region asked for had no equivalent; this one is nearby (doc §15 — always said) */
  regionChanged: boolean
  regionNote: string | null
  vcpu: number | null
  memoryGb: number | null
  unitMonthlyUsd: number
  monthlyUsd: number
  savingsMonthlyUsd: number
  savingsPercent: number
  confidence: Confidence
  reasons: string[]
  caveats: string[]
  source: PricingSource
  freshness: Freshness
}

export interface LineAlternatives {
  address: string
  component: string
  current: {
    provider: string
    sku: string | null
    region: string | null
    monthlyUsd: number
  }
  candidates: Alternative[]
  /** providers we asked and could not offer anything from, with why */
  missing: { provider: CloudProvider; reason: string }[]
}

export interface ProviderSummary {
  provider: CloudProvider
  /** sum over the compute lines this provider could match — compare against `comparedCurrentUsd` */
  computeMonthlyUsd: number
  comparedCurrentUsd: number
  matchedLines: number
  unmatchedLines: number
  regionChanged: boolean
  confidence: Confidence
}

export interface Estimate {
  basis: 'on_demand_list_price'
  currency: 'USD'
  monthlyUsd: number
  annualUsd: number
  lines: EstimateLine[]
  unpriced: UnpricedResource[]
  freeResources: number
  alternatives: LineAlternatives[]
  providers: ProviderSummary[]
  pricingFreshness: Freshness
  sources: PricingSource[]
  gaps: { source: PricingSource; reason: string }[]
  warnings: string[]
  confidence: Confidence
}
