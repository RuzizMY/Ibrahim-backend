import { config } from '../../../config.js'
import { breakerFor, type CircuitBreaker } from '../../../lib/breaker.js'
import type { PricingQuery, PricingRecord } from '../types.js'
import { mapCccRecords } from './mapper.js'

/**
 * docs/CCC.md §4 / §23 — the ONE place a CCC URL is built. Backend only: the
 * key is read from config, sent as `X-API-Key`, and never logged, returned or
 * put in an error message.
 *
 * Failure handling: a per-attempt timeout, retries with exponential backoff on
 * 429/5xx/network errors (honouring Retry-After, capped), and a circuit breaker
 * so an outage fails fast instead of holding every estimate for the timeout.
 * A 4xx other than 429 is an ANSWER (bad query, bad key) and is not retried or
 * counted against the breaker.
 */

export class CccError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'CccError'
  }
}

export interface CccStats {
  requests: number
  errors: number
  latencyMsTotal: number
  lastLatencyMs: number | null
  rateLimitRemaining: number | null
  unmappedRecords: number
  lastError: string | null
  lastErrorAt: string | null
}

export const cccStats: CccStats = {
  requests: 0,
  errors: 0,
  latencyMsTotal: 0,
  lastLatencyMs: null,
  rateLimitRemaining: null,
  unmappedRecords: 0,
  lastError: null,
  lastErrorAt: null,
}

export interface CccClientOptions {
  apiKey?: string
  baseUrl?: string
  timeoutMs?: number
  maxRetries?: number
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  breaker?: CircuitBreaker
}

/**
 * CCC's `product` slugs (docs/comparecloudcosts-api-integration.md §4). There is
 * no cache slug: managed in-memory stores are listed under `database`.
 */
export const PRODUCT: Record<PricingQuery['category'], string> = {
  compute: 'compute',
  database: 'database',
  cache: 'database',
}

/**
 * What one CCC call is keyed on. Only the DOCUMENTED filters are sent
 * (`product`, `provider`); region, SKU and the shape range have no published
 * parameter name, and an ignored filter would hand back every region's price
 * for the same SKU. So those are applied locally (`matchesQuery` in
 * pricing.ts), and every question about one product + provider set shares one
 * call and one cache entry — which also spends the key's quota once, not once
 * per instance type.
 */
export interface CccFetch {
  product: string
  provider: PricingQuery['provider']
}

export const cccFetchOf = (q: PricingQuery): CccFetch => ({
  product: PRODUCT[q.category],
  provider: [...q.provider].sort(),
})

const MAX_RETRY_AFTER_MS = 10_000

export function cccConfigured(apiKey = config.CCC_API_KEY): boolean {
  return !!apiKey && apiKey.trim().length > 0
}

export function pricingUrl(baseUrl: string, f: CccFetch): string {
  const url = new URL('/api/v1/pricing', baseUrl)
  url.searchParams.set('product', f.product)
  if (f.provider.length) url.searchParams.set('provider', f.provider.join(','))
  return url.toString()
}

/**
 * A preview key has a small quota and then answers 429 for good. Retrying that
 * (or asking again on the next estimate) only burns time, so a 429 with no
 * Retry-After and nothing remaining parks CCC for QUOTA_PAUSE_MS; the catalogue
 * answers meanwhile and the gap says why.
 */
const QUOTA_PAUSE_MS = 60 * 60_000
let quotaPausedUntil = 0
export const resetCccQuotaPause = () => {
  quotaPausedUntil = 0
}

async function errorText(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: unknown }
    return typeof body?.error === 'string' ? body.error.slice(0, 200) : null
  } catch {
    return null
  }
}

function retryAfterMs(res: Response, attempt: number): number {
  const header = res.headers.get('retry-after')
  const secs = header ? Number(header) : NaN
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_RETRY_AFTER_MS)
  return backoffMs(attempt)
}

const backoffMs = (attempt: number) => Math.min(250 * 2 ** attempt, 4_000) + Math.floor(Math.random() * 100)

function readRateLimit(res: Response): void {
  const v = res.headers.get('x-ratelimit-remaining') ?? res.headers.get('ratelimit-remaining')
  const n = v == null ? NaN : Number(v)
  if (Number.isFinite(n)) cccStats.rateLimitRemaining = n
}

export function createCccClient(opts: CccClientOptions = {}) {
  const apiKey = opts.apiKey ?? config.CCC_API_KEY ?? ''
  const baseUrl = opts.baseUrl ?? config.CCC_API_BASE_URL
  const timeoutMs = opts.timeoutMs ?? config.CCC_TIMEOUT_MS
  const maxRetries = opts.maxRetries ?? config.CCC_MAX_RETRIES
  const doFetch = opts.fetchImpl ?? fetch
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const breaker =
    opts.breaker ??
    breakerFor('ccc', {
      failureThreshold: 4,
      cooldownMs: 60_000,
      isFailure: (err) => !(err instanceof CccError) || err.retryable,
    })

  async function once(url: string): Promise<unknown> {
    let lastErr: CccError | null = null
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const started = Date.now()
      cccStats.requests++
      let res: Response
      try {
        res = await doFetch(url, {
          headers: { 'X-API-Key': apiKey, Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (err) {
        const timedOut = (err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError'
        lastErr = new CccError(timedOut ? `CCC did not answer within ${timeoutMs}ms` : 'CCC could not be reached', null, true)
        record(started, lastErr)
        if (attempt < maxRetries) await sleep(backoffMs(attempt))
        continue
      }
      readRateLimit(res)
      if (res.ok) {
        record(started, null)
        try {
          return await res.json()
        } catch {
          throw new CccError('CCC answered with a body that is not JSON', res.status, false)
        }
      }
      const quotaGone =
        res.status === 429 && !res.headers.get('retry-after') && cccStats.rateLimitRemaining === 0
      if (quotaGone) quotaPausedUntil = Date.now() + QUOTA_PAUSE_MS
      const retryable = (res.status === 429 && !quotaGone) || res.status >= 500
      const why = res.status === 401 || res.status === 403 ? await errorText(res) : null
      lastErr = new CccError(
        res.status === 401 || res.status === 403
          ? `CCC refused the API key (${res.status}${why ? `: ${why}` : ''})`
          : quotaGone
            ? 'CCC quota for this API key is used up'
            : res.status === 429
              ? 'CCC rate limit reached'
              : `CCC answered ${res.status}`,
        res.status,
        retryable,
      )
      record(started, lastErr)
      if (!retryable) throw lastErr
      if (attempt < maxRetries) await sleep(retryAfterMs(res, attempt))
    }
    throw lastErr ?? new CccError('CCC request failed', null, true)
  }

  return {
    configured: cccConfigured(apiKey),
    breaker,
    /** doc §4 — `getPricing(params)`; records CCC sent that we cannot read are counted, not returned */
    async getPricing(f: CccFetch, category: PricingQuery['category']): Promise<PricingRecord[]> {
      if (!cccConfigured(apiKey)) throw new CccError('CCC is not configured (CCC_API_KEY)', null, false)
      if (Date.now() < quotaPausedUntil) throw new CccError('CCC quota for this API key is used up', 429, false)
      const body = await breaker.exec(() => once(pricingUrl(baseUrl, f)))
      const { records, unmapped } = mapCccRecords(body, category, new Date().toISOString())
      cccStats.unmappedRecords += unmapped
      return records
    },
  }
}

function record(started: number, err: CccError | null): void {
  const ms = Date.now() - started
  cccStats.lastLatencyMs = ms
  cccStats.latencyMsTotal += ms
  if (err) {
    cccStats.errors++
    cccStats.lastError = err.message
    cccStats.lastErrorAt = new Date().toISOString()
  }
}

export type CccClient = ReturnType<typeof createCccClient>
