import { type CloudProvider, type PricingCategory, type PricingRecord } from '../types.js'

/**
 * CCC response → PricingRecord. What CCC documents (frontend repo
 * docs/comparecloudcosts-api-integration.md, scraped 2026-11-25): a 200 is a
 * JSON list of records, USD, on-demand, hourly for compute, monthly = hourly ×
 * 730, columns aligned with FinOps FOCUS (`ProviderName`, `ServiceCategory`,
 * `PricingUnit`, `ListUnitPrice` …) and specs in an `attributes` object (vCPU,
 * RAM, engine, GPU). What it does NOT publish is a schema for a 200, so the
 * mapper reads the FOCUS names first and every plausible spelling after, and
 * DROPS a record it cannot read whole — counted in `unmapped`, so a schema
 * change shows up as a number on the status route rather than as wrong prices.
 *
 * A record is usable only with a provider we know, a SKU, a region and an
 * hourly (or monthly) USD price. Anything in another currency is dropped too:
 * conversion is not this adapter's job (doc §16).
 */

export const HOURS_PER_MONTH = 730

type Raw = Record<string, unknown>

const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)

/** CCC keeps specs in an `attributes` JSONB beside the price columns */
const NESTED = ['attributes', 'Attributes', 'specs', 'specifications', 'x_attributes']

function pickFlat(raw: Raw, keys: string[]): unknown {
  for (const k of keys) {
    if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') return raw[k]
  }
  return undefined
}

function pick(raw: Raw, keys: string[]): unknown {
  const top = pickFlat(raw, keys)
  if (top !== undefined) return top
  for (const n of NESTED) {
    const inner = raw[n]
    if (isObj(inner)) {
      const v = pickFlat(inner, keys)
      if (v !== undefined) return v
    }
  }
  return undefined
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.replace(/[$,\s]/g, ''))
    return Number.isFinite(n) ? n : null
  }
  return null
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null

const PROVIDER_ALIASES: Record<string, CloudProvider> = {
  aws: 'aws',
  amazon: 'aws',
  'amazon web services': 'aws',
  azure: 'azure',
  microsoft: 'azure',
  'microsoft azure': 'azure',
  gcp: 'gcp',
  google: 'gcp',
  'google cloud': 'gcp',
  'google cloud platform': 'gcp',
  'amazon web services (aws)': 'aws',
  'google cloud platform (gcp)': 'gcp',
  digitalocean: 'digitalocean',
  'digital ocean': 'digitalocean',
  do: 'digitalocean',
}

export function providerOf(v: unknown): CloudProvider | null {
  const s = str(v)?.toLowerCase()
  if (!s) return null
  return PROVIDER_ALIASES[s] ?? null
}

/** The array of records, wherever the envelope put it. */
export function recordsOf(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body
  if (!isObj(body)) return null
  for (const k of ['data', 'results', 'items', 'prices', 'pricing', 'records']) {
    const v = body[k]
    if (Array.isArray(v)) return v
    if (isObj(v)) {
      const inner = recordsOf(v)
      if (inner) return inner
    }
  }
  return null
}

/**
 * A unit that is not time-based is not an instance price: storage is GB-month,
 * AI is per 1M tokens, serverless per request. Reading any of those as hourly
 * would price a VM at a storage rate, so such a record is unusable here.
 */
function unitOf(raw: Raw): string {
  return str(pick(raw, ['PricingUnit', 'pricingUnit', 'pricing_unit', 'unit', 'priceUnit', 'price_unit', 'billingUnit']))?.toLowerCase() ?? ''
}
const NON_TIME_UNIT = /gb|gib|tb|token|request|invocation|call|million|1m\b|per\s*1k/

function hourlyOf(raw: Raw): number | null {
  const unit = unitOf(raw)
  if (unit && NON_TIME_UNIT.test(unit)) return null
  const direct = num(
    pick(raw, ['pricePerHour', 'price_per_hour', 'hourlyUsd', 'hourly_usd', 'hourlyCost', 'hourly_cost', 'hourlyPrice', 'hourly_price', 'hourly', 'onDemandHourly', 'on_demand_hourly']),
  )
  if (direct !== null) return direct
  const nested = pick(raw, ['price', 'pricing', 'onDemand', 'on_demand'])
  if (isObj(nested)) {
    const h = num(pick(nested, ['hourly', 'perHour', 'per_hour', 'onDemand', 'on_demand', 'usd']))
    if (h !== null) return h
    const m = num(pick(nested, ['monthly', 'perMonth', 'per_month']))
    if (m !== null) return m / HOURS_PER_MONTH
  }
  // a bare price (FOCUS ListUnitPrice) is read as hourly only when the unit is hourly or unstated
  const bare = num(nested) ?? num(pick(raw, ['ListUnitPrice', 'listUnitPrice', 'list_unit_price', 'unitPrice', 'unit_price']))
  if (bare !== null && (unit === '' || /hour|hr/.test(unit))) return bare
  if (bare !== null && /month|mo/.test(unit)) return bare / HOURS_PER_MONTH
  const monthly = num(
    pick(raw, ['pricePerMonth', 'price_per_month', 'monthlyPrice', 'monthly_price', 'monthlyUsd', 'monthly_usd', 'monthlyCost', 'monthly']),
  )
  return monthly !== null ? monthly / HOURS_PER_MONTH : null
}

function memoryGbOf(raw: Raw): number | null {
  const gb = num(pick(raw, ['memoryGb', 'memory_gb', 'memoryGB', 'ramGb', 'ram_gb', 'ramGB', 'memoryGiB', 'memory_gib']))
  if (gb !== null) return gb
  const mib = num(pick(raw, ['memoryMb', 'memory_mb', 'memoryMiB', 'ramMb']))
  if (mib !== null) return mib / 1024
  return num(pick(raw, ['memory', 'ram']))
}

/** a GPU named but not counted (`gpu: "H100"`) is at least one — never read as a CPU-only size */
function gpuOf(raw: Raw): number {
  const n = num(pick(raw, ['gpuCount', 'gpu_count', 'gpus', 'gpu']))
  if (n !== null) return n
  const named = str(pick(raw, ['gpu', 'gpuModel', 'gpu_model']))
  return named && !/^(none|no|0|false)$/i.test(named) ? 1 : 0
}

export interface MapResult {
  records: PricingRecord[]
  unmapped: number
}

export function mapCccRecords(body: unknown, category: PricingCategory, retrievedAt: string): MapResult {
  const list = recordsOf(body)
  if (!list) return { records: [], unmapped: 0 }
  const records: PricingRecord[] = []
  let unmapped = 0
  for (const item of list) {
    const r = isObj(item) ? mapOne(item, category, retrievedAt) : null
    if (r) records.push(r)
    else unmapped++
  }
  return { records, unmapped }
}

function mapOne(raw: Raw, category: PricingCategory, retrievedAt: string): PricingRecord | null {
  const provider = providerOf(
    pick(raw, ['ProviderName', 'providerName', 'provider_name', 'provider', 'providerId', 'provider_id', 'vendor', 'cloud']),
  )
  const sku = str(
    pick(raw, [
      'instanceType', 'instance_type', 'machineType', 'machine_type', 'vmSize', 'size',
      'sku', 'skuName', 'sku_name', 'SkuId', 'skuId', 'name', 'type',
    ]),
  )
  // the provider's region ID (ap-southeast-1) before any display name (Singapore), which would never match
  const region = str(
    pick(raw, ['RegionId', 'regionId', 'region_id', 'regionCode', 'region_code', 'region', 'location', 'RegionName', 'regionName']),
  )
  const hourly = hourlyOf(raw)
  const currency = (
    str(pick(raw, ['PricingCurrency', 'pricingCurrency', 'BillingCurrency', 'billingCurrency', 'currency', 'currencyCode'])) ?? 'USD'
  ).toUpperCase()
  if (!provider || !sku || !region || hourly === null || hourly < 0 || currency !== 'USD') return null
  const archRaw = pick(raw, ['arch', 'architecture', 'cpuArchitecture'])
  const arch = Array.isArray(archRaw) ? archRaw.map(String) : str(archRaw) ? [str(archRaw)!] : []
  return {
    provider,
    category,
    sku,
    region: region.toLowerCase(),
    hourlyUsd: hourly,
    monthlyUsd: round2(hourly * HOURS_PER_MONTH),
    currency: 'USD',
    pricingModel: 'on-demand',
    vcpu: num(pick(raw, ['vcpu', 'vcpus', 'vCPU', 'vCPUs', 'vcpuCount', 'cpu', 'cores'])),
    memoryGb: memoryGbOf(raw),
    arch,
    gpu: gpuOf(raw),
    burstable: pick(raw, ['burstable', 'isBurstable']) === true,
    previousGeneration: pick(raw, ['previousGeneration', 'previous_generation']) === true,
    source: 'ccc',
    retrievedAt,
    freshness: 'fresh',
  }
}

export const round2 = (n: number) => Math.round(n * 100) / 100
