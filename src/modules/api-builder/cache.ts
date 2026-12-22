import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'
import type { EndpointCache } from './schemas.js'
import type { DeployedEndpointRow } from './service.js'

/**
 * §15.2 response cache — strategy "in-memory" (LRU per process) or "redis"
 * (cache-aside). Keys embed the endpoint's updatedAt, so any PATCH/undeploy
 * rotates the key space and stale entries simply expire (invalidate-on-update
 * without pattern deletes).
 */

const sha = (input: string): string => createHash('sha256').update(input).digest('hex')

class LruCache {
  private readonly map = new Map<string, { value: string; expiresAt: number }>()

  constructor(private readonly max: number) {}

  get(key: string): string | null {
    const entry = this.map.get(key)
    if (!entry) return null
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(key)
      return null
    }
    // refresh recency
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  set(key: string, value: string, ttlSeconds: number): void {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 })
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }
}

const memoryCache = new LruCache(1000)

/** key = endpoint version + varyByQuery (canonical query string) + varyByAuth (token hash). */
export function cacheKey(
  endpoint: DeployedEndpointRow,
  cache: EndpointCache,
  query: Record<string, string>,
  pathParams: Record<string, string>,
  token: string | null,
): string {
  const parts: string[] = [endpoint.id, endpoint.updatedAt]
  const canonicalPath = Object.entries(pathParams)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  parts.push(canonicalPath)
  if (cache.varyByQuery) {
    const canonical = Object.entries(query)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('&')
    parts.push(canonical)
  }
  if (cache.varyByAuth && token) parts.push(sha(token))
  return `xc:${sha(parts.join('|'))}`
}

export async function cacheGet(strategy: EndpointCache['strategy'], redis: Redis, key: string): Promise<string | null> {
  if (strategy === 'in-memory') return memoryCache.get(key)
  return redis.get(key).catch(() => null)
}

export async function cacheSet(
  strategy: EndpointCache['strategy'],
  redis: Redis,
  key: string,
  value: string,
  ttlSeconds: number,
): Promise<void> {
  if (strategy === 'in-memory') {
    memoryCache.set(key, value, ttlSeconds)
    return
  }
  await redis.set(key, value, 'EX', ttlSeconds).catch(() => {})
}
