import { StringDecoder } from 'node:string_decoder'
import type { Redis } from 'ioredis'
import { config } from '../../config.js'

/**
 * The Vantage instance catalogue (instances.vantage.sh) as a REFERENCE: public
 * specifications and list prices, never anybody's bill. Everything this file
 * returns carries `source` + `fetchedAt`, and the UI labels it "reference list
 * price, not your billed cost" — the provider billing in `cloud-accounts` stays
 * the only financial source of truth.
 *
 * The EC2 feed is ~320 MB of pretty-printed JSON, so it is never `JSON.parse`d
 * whole: `splitTopLevelArray` streams it and hands over one instance object at
 * a time, and `projectEc2`/`projectRds` keep only the specs and the handful of
 * prices a comparison shows. What lands in Redis is a few MB.
 *
 * It is a cache, not a store: no table, no migration, and nothing to keep in
 * sync — the next refresh replaces it wholesale.
 */

export const CATALOG_KINDS = ['ec2', 'rds', 'azure', 'gcp'] as const
export type CatalogKind = (typeof CATALOG_KINDS)[number]

/** Which connected-account provider a catalogue prices. */
export const CATALOG_PROVIDER: Record<CatalogKind, 'aws' | 'azure' | 'gcp'> = {
  ec2: 'aws',
  rds: 'aws',
  azure: 'azure',
  gcp: 'gcp',
}

/**
 * Hourly USD list prices for one region × variant. `null` = the feed has no
 * such price. The commitment columns mean DIFFERENT things per provider — an
 * AWS reservation, an Azure reservation, a GCP committed-use discount — so the
 * exact purchase assumption behind each is `CATALOG_TERMS[kind]`, and every
 * answer carries it. Never compare `commit1y` across kinds without reading it.
 */
export interface CatalogPrice {
  onDemand: number | null
  commit1y: number | null
  commit3y: number | null
  spot: number | null
}

/** The purchase assumption behind each price column, said in full. */
export interface CatalogTerms {
  onDemand: string
  commit1y: string | null
  commit3y: string | null
  spot: string | null
}

export const CATALOG_TERMS: Record<CatalogKind, CatalogTerms> = {
  ec2: {
    onDemand: 'On-demand',
    commit1y: '1-year standard reserved, no upfront',
    commit3y: '3-year standard reserved, partial upfront',
    spot: 'Spot (Vantage average)',
  },
  // RDS publishes no 3-year no-upfront term and has no spot market.
  rds: {
    onDemand: 'On-demand',
    commit1y: '1-year standard reserved, no upfront',
    commit3y: '3-year standard reserved, partial upfront',
    spot: null,
  },
  // Azure's feed carries all-upfront reservations only, as an effective hourly rate.
  azure: {
    onDemand: 'Pay-as-you-go',
    commit1y: '1-year reservation, all upfront (effective hourly)',
    commit3y: '3-year reservation, all upfront (effective hourly)',
    spot: 'Spot (lowest observed)',
  },
  gcp: {
    onDemand: 'On-demand',
    commit1y: '1-year committed use discount',
    commit3y: '3-year committed use discount',
    spot: 'Spot',
  },
}

export interface CatalogSku {
  type: string
  prettyName: string
  family: string
  vcpu: number
  memoryGb: number
  arch: string[]
  gpu: number
  processor: string | null
  network: string | null
  /** `previous` generation types still run but are usually slower per dollar */
  generation: 'current' | 'previous'
  /** local instance storage, e.g. "1 x 75 NVMe SSD"; `null` = EBS only */
  storage: string | null
  /** t-family: CPU credits, not a dedicated core */
  burstable: boolean
  /** region → variant → price. Variant is an OS for EC2/Azure/GCP, an engine (+ `:multi_az`) for RDS. */
  prices: Record<string, Record<string, CatalogPrice>>
}

export interface Catalog {
  kind: CatalogKind
  source: string
  fetchedAt: string
  /** the feed's own Last-Modified, when it sent one — the dataset's version */
  sourceLastModified: string | null
  regions: string[]
  variants: string[]
  /**
   * Another spelling of a region → the feed's key. Azure's API says `eastus`
   * where Vantage says `us-east`; the display name ("East US") is the bridge.
   */
  regionAliases: Record<string, string>
  skus: CatalogSku[]
}

export type CatalogState = 'ready' | 'stale' | 'loading' | 'missing' | 'failed' | 'disabled'

export interface CatalogStatus {
  kind: CatalogKind
  state: CatalogState
  source: string
  fetchedAt: string | null
  sourceLastModified: string | null
  count: number
  error: string | null
}

export const CATALOG_ATTRIBUTION =
  'Reference list prices and specifications from Vantage (instances.vantage.sh), not your billed cost. ' +
  'Vantage does not guarantee the data is current or accurate — review before changing anything.'

/** EC2 operating systems we keep (feed key → our variant name). */
const EC2_VARIANTS: Record<string, string> = { linux: 'linux', mswin: 'windows', rhel: 'rhel', sles: 'sles' }

/** RDS engine names as the feed spells them. The numeric keys beside them are the same prices under codes. */
const RDS_ENGINES = [
  'PostgreSQL',
  'MySQL',
  'MariaDB',
  'Aurora PostgreSQL',
  'Aurora MySQL',
  'Oracle',
  'SQL Server',
  'Db2',
] as const

export const HOURS_PER_MONTH = 730

const FEED_PATH: Record<CatalogKind, string> = {
  ec2: 'instances.json',
  rds: 'rds/instances.json',
  azure: 'azure/instances.json',
  gcp: 'gcp/instances.json',
}

export function sourceUrl(kind: CatalogKind): string {
  const base = config.CLOUD_CATALOG_BASE_URL.replace(/\/+$/, '')
  return `${base}/${FEED_PATH[kind]}`
}

// --- streaming -------------------------------------------------------------

/**
 * Splits a JSON array of objects into its elements' raw text without holding
 * the whole document. Tracks depth outside strings only, so a `{` inside a
 * string value never counts. Each element is handed to `onElement` as soon as
 * its closing brace arrives.
 */
export function createArraySplitter(onElement: (raw: string) => void): {
  push(chunk: string): void
  end(): void
} {
  let depth = 0
  let inString = false
  let escaped = false
  let pending = ''
  let start = -1

  return {
    push(chunk: string) {
      const text = pending + chunk
      // `start` indexes into `pending` from the previous call; it maps to the
      // same offset in `text` because `text` begins with `pending`.
      let i = pending.length
      pending = ''
      for (; i < text.length; i++) {
        const c = text.charCodeAt(i)
        if (inString) {
          if (escaped) escaped = false
          else if (c === 92 /* \ */) escaped = true
          else if (c === 34 /* " */) inString = false
          continue
        }
        if (c === 34) inString = true
        else if (c === 123 /* { */ || c === 91 /* [ */) {
          depth++
          if (depth === 2 && c === 123) start = i
        } else if (c === 125 /* } */ || c === 93 /* ] */) {
          if (depth === 2 && c === 125 && start >= 0) {
            onElement(text.slice(start, i + 1))
            start = -1
          }
          depth--
        }
      }
      if (start >= 0) {
        pending = text.slice(start)
        start = 0
      }
    },
    end() {
      if (depth !== 0 || pending) throw new Error('catalog feed ended mid-document')
    },
  }
}

// --- projection ------------------------------------------------------------

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number.parseFloat(String(v))
  return Number.isFinite(n) && n > 0 ? n : null
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

function priceOf(entry: Record<string, unknown>): CatalogPrice | null {
  const reserved = rec(entry.reserved)
  const price: CatalogPrice = {
    onDemand: num(entry.ondemand),
    commit1y: num(reserved['yrTerm1Standard.noUpfront']),
    commit3y: num(reserved['yrTerm3Standard.partialUpfront']),
    spot: num(entry.spot_avg),
  }
  return price.onDemand === null && price.commit1y === null ? null : price
}

function azurePriceOf(entry: Record<string, unknown>): CatalogPrice | null {
  const reserved = rec(entry.reserved)
  const price: CatalogPrice = {
    onDemand: num(entry.ondemand),
    commit1y: num(reserved['yrTerm1Standard.allUpfront']),
    commit3y: num(reserved['yrTerm3Standard.allUpfront']),
    spot: num(entry.spot_min),
  }
  return price.onDemand === null ? null : price
}

function gcpPriceOf(entry: Record<string, unknown>): CatalogPrice | null {
  const price: CatalogPrice = {
    onDemand: num(entry.ondemand),
    commit1y: num(entry.cud_1yr),
    commit3y: num(entry.cud_3yr),
    spot: num(entry.spot),
  }
  return price.onDemand === null ? null : price
}

function storageText(v: unknown): string | null {
  if (typeof v === 'string') return v === 'EBS Only' ? null : str(v)
  const s = rec(v)
  const devices = num(s.devices)
  const size = num(s.size)
  if (!devices || !size) return null
  return `${devices} × ${size} GB${s.nvme_ssd ? ' NVMe SSD' : s.ssd ? ' SSD' : ''}`
}

export function projectEc2(raw: Record<string, unknown>): CatalogSku | null {
  const type = str(raw.instance_type)
  const vcpu = num(raw.vCPU)
  const memoryGb = num(raw.memory)
  if (!type || !vcpu || !memoryGb) return null
  const prices: CatalogSku['prices'] = {}
  for (const [region, byOs] of Object.entries(rec(raw.pricing))) {
    const out: Record<string, CatalogPrice> = {}
    for (const [feedKey, variant] of Object.entries(EC2_VARIANTS)) {
      const p = priceOf(rec(rec(byOs)[feedKey]))
      if (p) out[variant] = p
    }
    if (Object.keys(out).length) prices[region] = out
  }
  return {
    type,
    prettyName: str(raw.pretty_name) ?? type,
    family: str(raw.family) ?? 'Other',
    vcpu,
    memoryGb,
    arch: Array.isArray(raw.arch) ? raw.arch.map(String) : [],
    gpu: num(raw.GPU) ?? 0,
    processor: str(raw.physical_processor),
    network: str(raw.network_performance),
    generation: raw.generation === 'previous' ? 'previous' : 'current',
    storage: storageText(raw.storage),
    burstable: /^t\d/.test(type),
    prices,
  }
}

export function projectRds(raw: Record<string, unknown>): CatalogSku | null {
  const type = str(raw.instance_type)
  const vcpu = num(raw.vcpu)
  const memoryGb = num(raw.memory)
  if (!type || !vcpu || !memoryGb) return null
  const prices: CatalogSku['prices'] = {}
  for (const [region, byEngine] of Object.entries(rec(raw.pricing))) {
    const out: Record<string, CatalogPrice> = {}
    for (const engine of RDS_ENGINES) {
      const entry = rec(rec(byEngine)[engine])
      const single = priceOf(entry)
      if (single) out[engine] = single
      const multi = priceOf(rec(entry.multi_az))
      if (multi) out[`${engine}:multi_az`] = multi
    }
    if (Object.keys(out).length) prices[region] = out
  }
  const arch = str(raw.processorArchitecture)
  return {
    type,
    prettyName: str(raw.pretty_name) ?? type,
    family: str(raw.family) ?? 'Other',
    vcpu,
    memoryGb,
    arch: arch ? [arch] : [],
    gpu: 0,
    processor: str(raw.physicalProcessor),
    network: str(raw.network_performance) ?? str(raw.networkPerformance),
    generation: raw.currentGeneration === 'No' ? 'previous' : 'current',
    storage: storageText(raw.storage),
    burstable: /^db\.t\d/.test(type),
    prices,
  }
}

/**
 * Azure's feed key (`d4sv5`) is the ARM size (`Standard_D4s_v5`) lowercased
 * with the prefix and underscores dropped — `azureSizeKey` is that mapping.
 */
export function azureSizeKey(vmSize: string): string {
  return vmSize.toLowerCase().replace(/^(standard|basic)_/, '').replace(/[_\s-]/g, '')
}

export function projectAzure(raw: Record<string, unknown>): CatalogSku | null {
  const type = str(raw.instance_type)
  const vcpu = num(raw.vcpu)
  const memoryGb = num(raw.memory)
  if (!type || !vcpu || !memoryGb) return null
  const prices: CatalogSku['prices'] = {}
  for (const [region, byOs] of Object.entries(rec(raw.pricing))) {
    const out: Record<string, CatalogPrice> = {}
    for (const os of ['linux', 'windows']) {
      const p = azurePriceOf(rec(rec(byOs)[os]))
      if (p) out[os] = p
    }
    if (Object.keys(out).length) prices[region] = out
  }
  const name = str(raw.pretty_name_azure) ?? str(raw.pretty_name) ?? type
  const s = rec(raw.storage)
  // Azure lists the temp disk in MiB; 0 means none.
  const tempGb = num(s.size) ? Math.round(num(s.size)! / 1024) : null
  return {
    type,
    prettyName: name,
    family: str(raw.category) ?? str(raw.family) ?? 'Other',
    vcpu,
    memoryGb,
    arch: Array.isArray(raw.arch) ? raw.arch.map(String) : [],
    gpu: num(raw.GPU) ?? 0,
    processor: null,
    network: raw.accelerated_networking === true ? 'Accelerated networking' : null,
    generation: 'current',
    storage: tempGb ? `${tempGb} GB temp disk` : null,
    // B-series is Azure's burstable family
    burstable: /^b\d/.test(type),
    prices,
  }
}

export function projectGcp(raw: Record<string, unknown>): CatalogSku | null {
  const type = str(raw.instance_type)
  const vcpu = num(raw.vCPU)
  const memoryGb = num(raw.memory)
  if (!type || !vcpu || !memoryGb) return null
  const prices: CatalogSku['prices'] = {}
  for (const [region, byOs] of Object.entries(rec(raw.pricing))) {
    const out: Record<string, CatalogPrice> = {}
    for (const os of ['linux', 'windows']) {
      const p = gcpPriceOf(rec(rec(byOs)[os]))
      if (p) out[os] = p
    }
    if (Object.keys(out).length) prices[region] = out
  }
  return {
    type,
    prettyName: str(raw.pretty_name) ?? type,
    family: str(raw.family) ?? 'Other',
    vcpu,
    memoryGb,
    // the feed carries no architecture; Google's Arm families end in `a` (Tau T2A, Axion C4A/N4A)
    arch: /^(t2a|c4a|n4a)-/.test(type) ? ['arm64'] : ['x86_64'],
    gpu: num(raw.GPU) ?? 0,
    processor: null,
    network: str(raw.network_performance),
    generation: raw.generation === 'previous' ? 'previous' : 'current',
    storage: raw.local_ssd === true ? `${num(raw.local_ssd_size) ?? '?'} GB local SSD` : null,
    // shared-core e2-micro/small/medium, f1, g1
    burstable: raw.shared_cpu === true,
    prices,
  }
}

const PROJECT: Record<CatalogKind, (raw: Record<string, unknown>) => CatalogSku | null> = {
  ec2: projectEc2,
  rds: projectRds,
  azure: projectAzure,
  gcp: projectGcp,
}

/** Display name → alias, so `eastus` (Azure API) finds `us-east` (feed). */
function collectAliases(kind: CatalogKind, raw: Record<string, unknown>, into: Record<string, string>): void {
  if (kind !== 'azure') return
  for (const [key, display] of Object.entries(rec(raw.regions))) {
    if (typeof display === 'string') into[display.toLowerCase().replace(/\s+/g, '')] = key
  }
}

function finish(
  kind: CatalogKind,
  skus: CatalogSku[],
  lastModified: string | null,
  regionAliases: Record<string, string> = {},
): Catalog {
  const regions = new Set<string>()
  const variants = new Set<string>()
  for (const s of skus) {
    for (const [region, byVariant] of Object.entries(s.prices)) {
      regions.add(region)
      for (const v of Object.keys(byVariant)) variants.add(v)
    }
  }
  skus.sort((a, b) => a.type.localeCompare(b.type, 'en', { numeric: true }))
  return {
    kind,
    source: sourceUrl(kind),
    fetchedAt: new Date().toISOString(),
    sourceLastModified: lastModified,
    regions: [...regions].sort(),
    variants: [...variants].sort(),
    regionAliases,
    skus,
  }
}

/** Parse a whole feed text — tests and small feeds; the loader streams. */
export function parseCatalog(kind: CatalogKind, text: string): Catalog {
  const skus: CatalogSku[] = []
  const aliases: Record<string, string> = {}
  const splitter = createArraySplitter((raw) => {
    const obj = JSON.parse(raw) as Record<string, unknown>
    collectAliases(kind, obj, aliases)
    const sku = PROJECT[kind](obj)
    if (sku) skus.push(sku)
  })
  splitter.push(text)
  splitter.end()
  return finish(kind, skus, null, aliases)
}

export async function downloadCatalog(kind: CatalogKind): Promise<Catalog> {
  const url = sourceUrl(kind)
  const res = await fetch(url, { signal: AbortSignal.timeout(config.CLOUD_CATALOG_TIMEOUT_MS) })
  if (!res.ok || !res.body) throw new Error(`catalog feed answered ${res.status}`)
  const skus: CatalogSku[] = []
  const aliases: Record<string, string> = {}
  const splitter = createArraySplitter((raw) => {
    const obj = JSON.parse(raw) as Record<string, unknown>
    collectAliases(kind, obj, aliases)
    const sku = PROJECT[kind](obj)
    if (sku) skus.push(sku)
  })
  const decoder = new StringDecoder('utf8')
  let bytes = 0
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength
    if (bytes > config.CLOUD_CATALOG_MAX_BYTES) throw new Error(`catalog feed exceeds ${config.CLOUD_CATALOG_MAX_BYTES} bytes`)
    splitter.push(decoder.write(Buffer.from(chunk)))
  }
  splitter.push(decoder.end())
  splitter.end()
  if (skus.length === 0) throw new Error('catalog feed held no instance types')
  return finish(kind, skus, res.headers.get('last-modified'), aliases)
}

// --- cache + single-flight refresh -----------------------------------------

// v2: the price columns were generalized (commit1y/commit3y/spot) for Azure + GCP
const dataKey = (kind: CatalogKind) => `cloudcatalog:v2:${kind}`
const lockKey = (kind: CatalogKind) => `cloudcatalog:lock:${kind}`
const errorKey = (kind: CatalogKind) => `cloudcatalog:error:${kind}`

// Parsing a few MB of JSON on every request would be the slow part, so each
// process keeps the last catalog it read and re-reads Redis only when another
// process may have refreshed it.
const memory = new Map<CatalogKind, { catalog: Catalog; checkedAt: number }>()
const inFlight = new Map<CatalogKind, Promise<void>>()
const MEMORY_RECHECK_MS = 60_000

function isStale(catalog: Catalog): boolean {
  return Date.now() - Date.parse(catalog.fetchedAt) > config.CLOUD_CATALOG_TTL_SECONDS * 1000
}

export async function readCatalog(redis: Redis, kind: CatalogKind): Promise<Catalog | null> {
  const hit = memory.get(kind)
  if (hit && Date.now() - hit.checkedAt < MEMORY_RECHECK_MS) return hit.catalog
  const raw = await redis.get(dataKey(kind)).catch(() => null)
  if (!raw) return hit?.catalog ?? null
  try {
    const catalog = JSON.parse(raw) as Catalog
    memory.set(kind, { catalog, checkedAt: Date.now() })
    return catalog
  } catch {
    return hit?.catalog ?? null
  }
}

/**
 * Starts a refresh unless one is already running anywhere (a Redis lock, so
 * two API replicas never both pull 320 MB). Never awaited by a request: the
 * download takes tens of seconds, and the caller answers with the status.
 */
export function startRefresh(redis: Redis, kind: CatalogKind, log?: { warn(o: unknown, m: string): void }): void {
  if (!config.CLOUD_CATALOG_ENABLED || inFlight.has(kind)) return
  const run = (async () => {
    const got = await redis.set(lockKey(kind), String(Date.now()), 'EX', 900, 'NX').catch(() => null)
    if (got !== 'OK') return
    try {
      const catalog = await downloadCatalog(kind)
      await redis.set(dataKey(kind), JSON.stringify(catalog))
      await redis.del(errorKey(kind))
      memory.set(kind, { catalog, checkedAt: Date.now() })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await redis.set(errorKey(kind), JSON.stringify({ message, at: new Date().toISOString() }), 'EX', 3600).catch(() => {})
      log?.warn({ err, kind }, 'cloud catalog refresh failed')
    } finally {
      await redis.del(lockKey(kind)).catch(() => {})
    }
  })().finally(() => inFlight.delete(kind))
  inFlight.set(kind, run)
}

export async function catalogStatus(redis: Redis, kind: CatalogKind): Promise<CatalogStatus> {
  const base = { kind, source: sourceUrl(kind) }
  if (!config.CLOUD_CATALOG_ENABLED) {
    return { ...base, state: 'disabled', fetchedAt: null, sourceLastModified: null, count: 0, error: null }
  }
  const [catalog, locked, errRaw] = await Promise.all([
    readCatalog(redis, kind),
    redis.exists(lockKey(kind)).catch(() => 0),
    redis.get(errorKey(kind)).catch(() => null),
  ])
  let error: string | null = null
  try {
    error = errRaw ? (JSON.parse(errRaw) as { message: string }).message : null
  } catch {
    error = null
  }
  const loading = locked === 1 || inFlight.has(kind)
  const state: CatalogState = catalog
    ? isStale(catalog)
      ? loading
        ? 'loading'
        : 'stale'
      : 'ready'
    : loading
      ? 'loading'
      : error
        ? 'failed'
        : 'missing'
  return {
    ...base,
    state,
    fetchedAt: catalog?.fetchedAt ?? null,
    sourceLastModified: catalog?.sourceLastModified ?? null,
    count: catalog?.skus.length ?? 0,
    error,
  }
}

/** The catalog to answer from, kicking off a refresh when it is missing or stale. */
export async function catalogFor(
  redis: Redis,
  kind: CatalogKind,
  log?: { warn(o: unknown, m: string): void },
): Promise<Catalog | null> {
  const catalog = await readCatalog(redis, kind)
  if (!catalog || isStale(catalog)) startRefresh(redis, kind, log)
  return catalog
}

// --- identifiers -------------------------------------------------------------

/**
 * A region as the provider's API spelled it → the catalogue's key.
 * AWS `ap-southeast-1a` (an AZ) → `ap-southeast-1`; GCP `us-central1-a` (a
 * zone) → `us-central1`; Azure `eastus` → `us-east` through the feed's own
 * display names. Without a catalogue only the AZ/zone suffix is dropped.
 */
export function normalizeRegion(region: string | null | undefined, catalog?: Catalog | null): string | null {
  if (!region) return null
  const r = region.trim().toLowerCase()
  const aws = /^([a-z]{2}(?:-gov)?-[a-z]+-\d+)[a-z]$/.exec(r)
  if (aws) return aws[1]!
  const gcp = /^([a-z]+-[a-z]+\d+)-[a-z]$/.exec(r)
  if (gcp) return gcp[1]!
  if (catalog && !catalog.regions.includes(r)) {
    const alias = catalog.regionAliases?.[r.replace(/\s+/g, '')]
    if (alias) return alias
  }
  return r
}

/** An instance type as the provider's API spelled it → the catalogue's key. */
export function normalizeType(kind: CatalogKind, type: string): string {
  return kind === 'azure' ? azureSizeKey(type) : type.trim()
}

/** An RDS `Engine` (as DescribeDBInstances spells it) → the feed's engine variant. */
export function rdsVariantFor(engine: string | null | undefined, multiAz = false): string | null {
  const e = (engine ?? '').toLowerCase()
  const name = e.startsWith('aurora-postgresql')
    ? 'Aurora PostgreSQL'
    : e.startsWith('aurora')
      ? 'Aurora MySQL'
      : e.startsWith('postgres')
        ? 'PostgreSQL'
        : e.startsWith('mysql')
          ? 'MySQL'
          : e.startsWith('mariadb')
            ? 'MariaDB'
            : e.startsWith('oracle')
              ? 'Oracle'
              : e.startsWith('sqlserver')
                ? 'SQL Server'
                : e.startsWith('db2')
                  ? 'Db2'
                  : null
  if (!name) return null
  // Aurora storage is shared by design; the feed prices no Multi-AZ variant for it.
  return multiAz && !name.startsWith('Aurora') ? `${name}:multi_az` : name
}
