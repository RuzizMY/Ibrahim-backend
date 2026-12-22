import type { Redis } from 'ioredis'
import { createHash } from 'node:crypto'
import { config } from '../../config.js'
import { AppError } from '../../lib/errors.js'
import { createRedis } from '../../redis.js'

/**
 * CLOUDFLARE C0 — the one HTTP path to the Cloudflare REST API.
 *
 * Everything above this file (routes, service, later phases) goes through
 * `cfFetch`/`cfGet`. Three responsibilities live here and nowhere else:
 *
 *   1. **Envelope.** Cloudflare answers `{ success, result, errors[], result_info }`
 *      with a 200 even for some failures. Callers get `result` or an error — never
 *      the envelope.
 *   2. **Budget.** One token is shared by every user of a workspace and by the
 *      shipped DNS writes in `applications/domains.ts`. Cloudflare allows
 *      1200 requests / 5 min per token; we cap ourselves BELOW that and refuse
 *      locally, because a throttled token breaks the app-domain publish path too.
 *   3. **Cache.** Reads are cached in Redis by (accountId, path). The key is the
 *      cloud-account id, never the token — token material never touches a cache key.
 */

const CF_BASE = (): string => `${config.CLOUDFLARE_API_BASE.replace(/\/+$/, '')}/client/v4`

/** The one place the API base is assembled — `graphql.ts` posts to `${cfBaseUrl()}/graphql`. */
export function cfBaseUrl(): string {
  return CF_BASE()
}

// ---- errors -----------------------------------------------------------------------------------

/**
 * Cloudflare failure → our error envelope. The distinction that matters to the UI
 * is 403: with scoped API tokens a "missing permission" is indistinguishable from
 * a real authorization failure at the call site, so it gets its own code and the
 * capability probes in `service.ts` read it as "denied" rather than "broken".
 */
export function cfError(status: number, message: string, details?: Record<string, unknown>): AppError {
  if (status === 401) return new AppError('cloudflare_unauthorized', message, 400, details)
  if (status === 403) return new AppError('cloudflare_scope_missing', message, 403, details)
  if (status === 404) return new AppError('cloudflare_not_found', message, 404, details)
  if (status === 429) return new AppError('cloudflare_rate_limited', message, 429, details)
  return new AppError('cloudflare_unreachable', message, 502, details)
}

export function isScopeDenied(err: unknown): boolean {
  return err instanceof AppError && err.code === 'cloudflare_scope_missing'
}

// ---- redis ------------------------------------------------------------------------------------

let redis: Redis | null = null

function cfRedis(): Redis {
  if (!redis) redis = createRedis('cloudflare')
  return redis
}

/** Test seam — drops the lazy connection so a suite can close cleanly. */
export function closeCloudflareRedis(): void {
  redis?.disconnect()
  redis = null
}

// ---- call context -----------------------------------------------------------------------------

/** Resolved once per request by `service.ts`; every call in this file needs it. */
export interface CfContext {
  /** cloud_accounts.id — the cache + rate-limit partition key */
  accountId: string
  /** the Cloudflare account id from cloud_accounts.config */
  cfAccountId: string
  /** vault-held API token — never logged, never used in a cache key */
  token: string
  /** true = an OAuth access token ("Connect with Cloudflare"), which `/user/tokens/verify` is not about */
  oauth?: boolean
}

export interface CfPageInfo {
  page: number
  perPage: number
  total: number
  totalPages: number
}

// ---- rate limiting ----------------------------------------------------------------------------

/**
 * A fixed window matching Cloudflare's own (1200 / 5 min per token). Deliberately
 * approximate: the point is to stop a runaway UI from spending the whole budget,
 * not to meter precisely. Redis being down must not take the feature down, so a
 * failure here opens the gate and lets Cloudflare do the enforcing.
 */
export async function consumeBudget(accountId: string): Promise<void> {
  const limit = config.CLOUDFLARE_RATE_LIMIT
  if (limit <= 0) return
  const key = `cf:rl:${accountId}`
  try {
    const used = await cfRedis().incr(key)
    if (used === 1) await cfRedis().expire(key, 300)
    if (used > limit) {
      throw cfError(429, `Cloudflare request budget exhausted for this account (${limit} per 5 minutes). Retry shortly.`)
    }
  } catch (err) {
    if (err instanceof AppError) throw err
    // Redis unavailable — do not fail the read over an accounting problem.
  }
}

// ---- cache ------------------------------------------------------------------------------------

function cacheKey(accountId: string, path: string): string {
  return `cf:cache:${accountId}:${createHash('sha1').update(path).digest('hex')}`
}

async function cacheGet<T>(accountId: string, path: string): Promise<T | undefined> {
  try {
    const raw = await cfRedis().get(cacheKey(accountId, path))
    return raw ? (JSON.parse(raw) as T) : undefined
  } catch {
    return undefined
  }
}

async function cacheSet(accountId: string, path: string, value: unknown, ttlMs: number): Promise<void> {
  if (ttlMs <= 0) return
  try {
    await cfRedis().set(cacheKey(accountId, path), JSON.stringify(value), 'PX', ttlMs)
  } catch {
    // caching is an optimization, never a correctness requirement
  }
}

/**
 * Drop every cached read for an account. Called after a write so the next read
 * reflects it — Cloudflare is the source of truth and we hold no mirror, so a
 * stale cache is the only way the UI can lie about what a zone looks like.
 */
export async function invalidateAccountCache(accountId: string): Promise<void> {
  try {
    const client = cfRedis()
    let cursor = '0'
    do {
      const [next, keys] = await client.scan(cursor, 'MATCH', `cf:cache:${accountId}:*`, 'COUNT', 200)
      cursor = next
      if (keys.length > 0) await client.del(...keys)
    } while (cursor !== '0')
  } catch {
    // best effort
  }
}

/**
 * Read-through cache for a call this file does not make itself — GraphQL (C3) is
 * a POST with a body, so it cannot be keyed by path like `cfGet`. `cacheId` is
 * any stable string describing the call; it shares the `cf:cache:<account>:*`
 * namespace so a write still flushes analytics along with everything else.
 */
export async function cfCached<T>(
  accountId: string,
  cacheId: string,
  opts: { ttlMs?: number; refresh?: boolean },
  load: () => Promise<T>,
): Promise<T> {
  const ttlMs = opts.ttlMs ?? config.CLOUDFLARE_CACHE_TTL_MS
  if (!opts.refresh) {
    const hit = await cacheGet<T>(accountId, cacheId)
    if (hit !== undefined) return hit
  }
  const fresh = await load()
  await cacheSet(accountId, cacheId, fresh, ttlMs)
  return fresh
}

// ---- fetch ------------------------------------------------------------------------------------

interface CfEnvelope<T> {
  success?: boolean
  result?: T
  result_info?: { page?: number; per_page?: number; count?: number; total_count?: number; total_pages?: number }
  errors?: { code?: number; message?: string }[]
  messages?: { message?: string }[]
}

export interface CfResponse<T> {
  result: T
  info: CfPageInfo | null
}

function envelopeMessage(body: CfEnvelope<unknown>, fallback: string): string {
  const first = body.errors?.[0]
  if (!first) return fallback
  return first.code ? `${first.message ?? fallback} (Cloudflare error ${first.code})` : (first.message ?? fallback)
}

function pageInfo(body: CfEnvelope<unknown>): CfPageInfo | null {
  const info = body.result_info
  if (!info || info.page === undefined) return null
  const perPage = info.per_page ?? 0
  const total = info.total_count ?? info.count ?? 0
  return {
    page: info.page,
    perPage,
    total,
    totalPages: info.total_pages ?? (perPage > 0 ? Math.ceil(total / perPage) : 1),
  }
}

/** Uncached call. `path` starts with "/" and is relative to /client/v4. */
export async function cfFetch<T>(
  ctx: CfContext,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<CfResponse<T>> {
  await consumeBudget(ctx.accountId)

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), config.CLOUD_PROVIDER_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(`${CF_BASE()}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        authorization: `Bearer ${ctx.token}`,
        'content-type': 'application/json',
        ...init.headers,
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: ctrl.signal,
    })
  } catch (err) {
    throw cfError(502, `Cloudflare unreachable: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    clearTimeout(timer)
  }

  const body = (await res.json().catch(() => ({}))) as CfEnvelope<T>

  if (!res.ok || body.success === false) {
    throw cfError(res.status, envelopeMessage(body, `Cloudflare request failed (${res.status})`), {
      path,
      cloudflareErrors: body.errors ?? [],
    })
  }

  return { result: body.result as T, info: pageInfo(body) }
}

/**
 * Cached GET. `ttlMs` defaults to CLOUDFLARE_CACHE_TTL_MS; pass `refresh` to
 * bypass the cached copy and refill it.
 */
export async function cfGet<T>(
  ctx: CfContext,
  path: string,
  opts: { ttlMs?: number; refresh?: boolean } = {},
): Promise<CfResponse<T>> {
  const ttlMs = opts.ttlMs ?? config.CLOUDFLARE_CACHE_TTL_MS
  if (!opts.refresh) {
    const hit = await cacheGet<CfResponse<T>>(ctx.accountId, path)
    if (hit) return hit
  }
  const fresh = await cfFetch<T>(ctx, path)
  await cacheSet(ctx.accountId, path, fresh, ttlMs)
  return fresh
}

/**
 * Follow Cloudflare's page/per_page pagination to the end, bounded. `maxPages`
 * exists so one very large account cannot spend the whole rate budget on a
 * single list call.
 */
export async function cfGetAll<T>(
  ctx: CfContext,
  path: string,
  opts: { perPage?: number; maxPages?: number; ttlMs?: number; refresh?: boolean } = {},
): Promise<{ items: T[]; truncated: boolean; total: number }> {
  const perPage = opts.perPage ?? 50
  const maxPages = opts.maxPages ?? 10
  const sep = path.includes('?') ? '&' : '?'
  const out: T[] = []
  let page = 1
  let totalPages = 1
  let total = 0

  while (page <= totalPages && page <= maxPages) {
    const res = await cfGet<T[]>(ctx, `${path}${sep}page=${page}&per_page=${perPage}`, opts)
    out.push(...(res.result ?? []))
    totalPages = res.info?.totalPages ?? 1
    total = res.info?.total ?? out.length
    page += 1
  }

  return { items: out, truncated: totalPages > maxPages, total }
}
