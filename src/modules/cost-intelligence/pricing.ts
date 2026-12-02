import type { Redis } from 'ioredis'
import { normalizeType } from '../cloud/catalog.js'
import { cachedPricing } from './ccc/cache.js'
import { cccFetchOf, createCccClient, type CccClient } from './ccc/client.js'
import { regionKey } from './regions.js'
import { catalogPricing } from './catalog-adapter.js'
import type { Freshness, PricingAnswer, PricingQuery, PricingRecord, PricingSource } from './types.js'

/**
 * docs/CCC.md §2 — the Cost Intelligence pricing façade. Callers ask a
 * PricingQuery and get normalized records plus the gaps; they never learn which
 * HTTP API answered beyond the `source` on each record.
 *
 * Order per provider: CCC (cached, stale-on-failure, filtered locally — see
 * `matchesQuery`) when configured, then the
 * reference catalogue for any provider CCC returned nothing for. Both are
 * on-demand LIST prices.
 */

export interface PriceBook {
  price(q: PricingQuery): Promise<PricingAnswer>
}

export interface PriceBookOptions {
  ccc?: CccClient | null
  log?: { warn(o: unknown, m: string): void }
  /** test seam: replaces the catalogue adapter */
  catalog?: (q: PricingQuery) => Promise<{ records: PricingRecord[]; gaps: PricingAnswer['gaps'] }>
}

export function createPriceBook(redis: Redis, opts: PriceBookOptions = {}): PriceBook {
  const ccc = opts.ccc === undefined ? createCccClient() : opts.ccc
  const catalog = opts.catalog ?? ((q: PricingQuery) => catalogPricing(redis, q, opts.log))
  // one estimate asks the same question many times (four instances of one type)
  const memo = new Map<string, Promise<PricingAnswer>>()

  async function answer(q: PricingQuery): Promise<PricingAnswer> {
    const gaps: PricingAnswer['gaps'] = []
    let records: PricingRecord[] = []
    if (ccc?.configured) {
      try {
        const fetch = cccFetchOf(q)
        const got = await cachedPricing(redis, { ...fetch, category: q.category }, () => ccc.getPricing(fetch, q.category))
        records = got.records.filter((r) => matchesQuery(r, q))
        if (got.error)
          gaps.push({
            source: 'ccc',
            reason: `CCC unavailable (${got.error}) — answered from the last copy`,
          })
      } catch (err) {
        gaps.push({ source: 'ccc', reason: (err as Error).message })
      }
    }
    const answered = new Set(records.map((r) => r.provider))
    const rest = q.provider.filter((p) => !answered.has(p))
    if (rest.length) {
      const fb = await catalog({ ...q, provider: rest })
      records = records.concat(fb.records)
      gaps.push(...fb.gaps)
    }
    return { records, gaps, freshness: worst(records.map((r) => r.freshness)) }
  }

  return {
    price(q) {
      const key = JSON.stringify(q)
      let p = memo.get(key)
      if (!p) {
        p = answer(q)
        memo.set(key, p)
      }
      return p
    },
  }
}

/**
 * CCC is asked only by product + provider (the documented filters), so every
 * other constraint of the question is applied here. A record without a vCPU or
 * memory figure cannot satisfy a shape range and is left out of one.
 */
export function matchesQuery(r: PricingRecord, q: PricingQuery): boolean {
  if (!q.provider.includes(r.provider)) return false
  if (q.region && regionKey(r.region) !== regionKey(q.region)) return false
  if (q.sku && !sameSkuFor(r.provider, r.sku, q.sku)) return false
  if (q.minVcpu != null && (r.vcpu == null || r.vcpu < q.minVcpu)) return false
  if (q.maxVcpu != null && (r.vcpu == null || r.vcpu > q.maxVcpu)) return false
  if (q.minMemoryGb != null && (r.memoryGb == null || r.memoryGb < q.minMemoryGb)) return false
  if (q.maxMemoryGb != null && (r.memoryGb == null || r.memoryGb > q.maxMemoryGb)) return false
  return true
}

/** Azure spells a size several ways (Standard_D4s_v5 · D4s v5); the catalogue's normalizer is the one answer */
export function sameSkuFor(provider: PricingRecord['provider'], a: string, b: string): boolean {
  if (provider === 'azure') return normalizeType('azure', a) === normalizeType('azure', b)
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

export const worst = (xs: Freshness[]): Freshness => (xs.includes('stale') ? 'stale' : 'fresh')

export function sourcesOf(records: { source: PricingSource }[]): PricingSource[] {
  return [...new Set(records.map((r) => r.source))].sort()
}
