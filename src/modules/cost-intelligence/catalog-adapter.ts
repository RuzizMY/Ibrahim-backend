import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import { serverPrices } from '../capacity/prices.js'
import { catalogFor, normalizeRegion, normalizeType, type Catalog, type CatalogKind, type CatalogSku } from '../cloud/catalog.js'
import { HOURS_PER_MONTH, round2 } from './ccc/mapper.js'
import type { CloudProvider, PricingQuery, PricingRecord, PricingSource } from './types.js'

/**
 * The second pricing adapter: the Vantage reference catalogue already shipped
 * for Compare & plan (AWS EC2 · RDS · Azure VMs · GCP Compute), plus the dated
 * DigitalOcean basic-droplet table from capacity/prices.ts. It is what answers
 * when CCC is not configured, and what CCC falls back to when it cannot.
 */

const KIND: Partial<Record<`${CloudProvider}:${PricingQuery['category']}`, CatalogKind>> = {
  'aws:compute': 'ec2',
  'aws:database': 'rds',
  'azure:compute': 'azure',
  'gcp:compute': 'gcp',
}

export interface CatalogAnswer {
  records: PricingRecord[]
  gaps: { source: PricingSource; reason: string }[]
}

function staleCatalog(c: Catalog): boolean {
  return Date.now() - Date.parse(c.fetchedAt) > config.CLOUD_CATALOG_TTL_SECONDS * 1000
}

function matches(q: PricingQuery, vcpu: number, memoryGb: number): boolean {
  if (q.minVcpu != null && vcpu < q.minVcpu) return false
  if (q.maxVcpu != null && vcpu > q.maxVcpu) return false
  if (q.minMemoryGb != null && memoryGb < q.minMemoryGb) return false
  if (q.maxMemoryGb != null && memoryGb > q.maxMemoryGb) return false
  return true
}

function fromSku(
  provider: CloudProvider,
  q: PricingQuery,
  sku: CatalogSku,
  region: string,
  variant: string,
  catalog: Catalog,
): PricingRecord | null {
  const price = sku.prices[region]?.[variant]?.onDemand
  if (price == null) return null
  return {
    provider,
    category: q.category,
    sku: sku.type,
    region,
    hourlyUsd: price,
    monthlyUsd: round2(price * HOURS_PER_MONTH),
    currency: 'USD',
    pricingModel: 'on-demand',
    vcpu: sku.vcpu,
    memoryGb: sku.memoryGb,
    arch: sku.arch,
    gpu: sku.gpu,
    burstable: sku.burstable,
    previousGeneration: sku.generation === 'previous',
    source: 'vantage',
    retrievedAt: catalog.fetchedAt,
    freshness: staleCatalog(catalog) ? 'stale' : 'fresh',
  }
}

function digitalOcean(q: PricingQuery): PricingRecord[] {
  if (q.category !== 'compute') return []
  return serverPrices()
    .filter((p) => p.provider === 'digitalocean' && p.hourlyUsd != null)
    .filter((p) => !q.sku || p.name === q.sku.toLowerCase())
    .filter((p) => matches(q, p.vcpu, p.memoryGb))
    .map((p) => ({
      provider: 'digitalocean' as const,
      category: 'compute' as const,
      sku: p.name,
      // DO prices a droplet the same in every region
      region: q.region?.toLowerCase() ?? 'any',
      hourlyUsd: p.hourlyUsd!,
      monthlyUsd: round2(p.hourlyUsd! * HOURS_PER_MONTH),
      currency: 'USD' as const,
      pricingModel: 'on-demand' as const,
      vcpu: p.vcpu,
      memoryGb: p.memoryGb,
      arch: ['x86_64'],
      gpu: 0,
      burstable: false,
      previousGeneration: false,
      source: 'static' as const,
      retrievedAt: `${p.asOf}T00:00:00Z`,
      freshness: 'fresh' as const,
      note: `${p.note ?? 'Droplet'} — list price as of ${p.asOf}`,
    }))
}

export async function catalogPricing(
  redis: Redis,
  q: PricingQuery,
  log?: { warn(o: unknown, m: string): void },
): Promise<CatalogAnswer> {
  const records: PricingRecord[] = []
  const gaps: CatalogAnswer['gaps'] = []
  for (const provider of q.provider) {
    if (provider === 'digitalocean') {
      const rows = digitalOcean(q)
      if (!rows.length && q.category !== 'compute')
        gaps.push({
          source: 'static',
          reason: `No DigitalOcean ${q.category} prices in the reference table`,
        })
      records.push(...rows)
      continue
    }
    const kind = KIND[`${provider}:${q.category}`]
    if (!kind) {
      gaps.push({
        source: 'vantage',
        reason: `The reference catalogue has no ${provider} ${q.category} prices`,
      })
      continue
    }
    if (!config.CLOUD_CATALOG_ENABLED) {
      gaps.push({
        source: 'vantage',
        reason: 'The reference catalogue is turned off on this deployment',
      })
      continue
    }
    const catalog = await catalogFor(redis, kind, log)
    if (!catalog) {
      gaps.push({
        source: 'vantage',
        reason: `The ${kind} reference catalogue is still downloading — try again in a minute`,
      })
      continue
    }
    const region = normalizeRegion(q.region, catalog)
    if (!region || !catalog.regions.includes(region)) {
      gaps.push({
        source: 'vantage',
        reason: `The ${kind} catalogue has no prices for region ${q.region ?? '(none)'}`,
      })
      continue
    }
    const variant = q.variant ?? (kind === 'rds' ? 'PostgreSQL' : 'linux')
    const wanted = q.sku ? normalizeType(kind, q.sku) : null
    for (const sku of catalog.skus) {
      if (wanted && sku.type !== wanted) continue
      if (!matches(q, sku.vcpu, sku.memoryGb)) continue
      const r = fromSku(provider, q, sku, region, variant, catalog)
      if (r) records.push(r)
    }
  }
  return { records, gaps }
}
