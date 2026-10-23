import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { createRedis } from '../../redis.js'

/**
 * P1 — ingest credential → tenant cache.
 *
 * Every ingest request used to cost a Postgres round trip just to learn who it was from.
 * A token's tenant almost never changes, so the answer is cached per process for
 * TELEMETRY_TOKEN_CACHE_TTL_MS, keyed by the token's SHA-256 (never the plaintext).
 *
 * Revocation must not wait out the TTL: every place that revokes, rotates or deletes an
 * ingest credential publishes on INGEST_TOKEN_REVOKE_CHANNEL and every process (Node and
 * the Go ingest, same channel, same JSON) evicts. A miss is cached only briefly
 * (TELEMETRY_TOKEN_CACHE_NEGATIVE_TTL_MS) — long enough to blunt a brute-force loop
 * against Postgres, short enough that a just-minted token is never refused for long.
 *
 * If the subscriber connection drops, messages may have been missed, so the whole
 * cache is cleared on every (re)subscribe.
 */

export const INGEST_TOKEN_REVOKE_CHANNEL = 'ibrahim:ingest-token-revoke'

const log = pino({ name: 'ingest-token-cache', level: config.LOG_LEVEL })

/** What an ingest credential resolves to. `null` = no such (live) credential. */
export interface CachedIngestTenant {
  workspaceId: string
  /** set for an agent token */
  nodeId: string | null
  /** ISO; an API token's own expiry is still enforced on a cache hit */
  expiresAt: string | null
  /** API token scopes include `ingest:telemetry` (always true for an agent token) */
  ingestScope: boolean
}

/** Any field present evicts every entry it matches. */
export interface TokenRevocation {
  hash?: string
  nodeId?: string
  workspaceId?: string
}

interface Entry {
  value: CachedIngestTenant | null
  expires: number
}

/**
 * A small LRU with per-entry TTL. Map iteration order is insertion order, so
 * re-inserting on a hit and evicting the first key is an LRU.
 */
export class IngestTokenCache {
  private readonly m = new Map<string, Entry>()

  constructor(
    private readonly opts: { ttlMs: number; negativeTtlMs: number; max: number; now?: () => number } = {
      ttlMs: config.TELEMETRY_TOKEN_CACHE_TTL_MS,
      negativeTtlMs: config.TELEMETRY_TOKEN_CACHE_NEGATIVE_TTL_MS,
      max: config.TELEMETRY_TOKEN_CACHE_MAX,
    },
  ) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  /** `undefined` = not cached (look it up); `null` = cached miss. */
  get(hash: string): CachedIngestTenant | null | undefined {
    const e = this.m.get(hash)
    if (!e) return undefined
    if (e.expires <= this.now()) {
      this.m.delete(hash)
      return undefined
    }
    this.m.delete(hash)
    this.m.set(hash, e)
    return e.value
  }

  set(hash: string, value: CachedIngestTenant | null): void {
    const ttl = value ? this.opts.ttlMs : this.opts.negativeTtlMs
    if (ttl <= 0) return
    this.m.delete(hash)
    this.m.set(hash, { value, expires: this.now() + ttl })
    while (this.m.size > this.opts.max) {
      const oldest = this.m.keys().next().value
      if (oldest === undefined) break
      this.m.delete(oldest)
    }
  }

  evict(msg: TokenRevocation): number {
    let n = 0
    for (const [hash, e] of this.m) {
      const v = e.value
      const hit =
        (msg.hash !== undefined && hash === msg.hash) ||
        (v !== null && msg.nodeId !== undefined && v.nodeId === msg.nodeId) ||
        (v !== null && msg.workspaceId !== undefined && v.workspaceId === msg.workspaceId)
      if (hit) {
        this.m.delete(hash)
        n += 1
      }
    }
    return n
  }

  clear(): void {
    this.m.clear()
  }

  get size(): number {
    return this.m.size
  }
}

export const ingestTokenCache = new IngestTokenCache()

// ---- pub/sub -------------------------------------------------------------------------

let sub: Redis | null = null
let pub: Redis | null = null

export function parseRevocation(raw: string): TokenRevocation | null {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    const out: TokenRevocation = {}
    if (typeof v.hash === 'string' && v.hash) out.hash = v.hash
    if (typeof v.nodeId === 'string' && v.nodeId) out.nodeId = v.nodeId
    if (typeof v.workspaceId === 'string' && v.workspaceId) out.workspaceId = v.workspaceId
    return Object.keys(out).length ? out : null
  } catch {
    return null
  }
}

/**
 * Start listening for revocations. Idempotent and lazy — the first cached lookup calls
 * it, so a process that never authenticates ingest never opens the connection.
 */
export function ensureTokenRevocationSubscriber(): void {
  if (sub || config.TELEMETRY_TOKEN_CACHE_TTL_MS <= 0) return
  sub = createRedis('ingest-token-sub')
  // ioredis re-subscribes on reconnect; anything published in between is lost, so the
  // only safe thing is to forget everything on every (re)subscribe
  sub.on('ready', () => ingestTokenCache.clear())
  sub.on('error', (err: Error) => log.warn({ err: err.message }, 'ingest token revocation subscriber error'))
  sub.on('message', (channel: string, raw: string) => {
    if (channel !== INGEST_TOKEN_REVOKE_CHANNEL) return
    const msg = parseRevocation(raw)
    if (msg) ingestTokenCache.evict(msg)
  })
  void sub.subscribe(INGEST_TOKEN_REVOKE_CHANNEL).catch((err: Error) => {
    log.error({ err: err.message }, 'could not subscribe to ingest token revocations — cache cleared')
    ingestTokenCache.clear()
  })
}

/**
 * Tell every process an ingest credential stopped being valid. Evicts locally at once;
 * the publish is best-effort (a failure is logged — the TTL is the backstop).
 */
export async function publishTokenRevocation(msg: TokenRevocation): Promise<void> {
  ingestTokenCache.evict(msg)
  try {
    pub ??= createRedis('ingest-token-pub')
    await pub.publish(INGEST_TOKEN_REVOKE_CHANNEL, JSON.stringify(msg))
  } catch (err) {
    log.error({ err: (err as Error).message, ...msg }, 'could not publish ingest token revocation; other processes converge within the cache TTL')
  }
}

export async function closeTokenCache(): Promise<void> {
  const conns = [sub, pub]
  sub = null
  pub = null
  ingestTokenCache.clear()
  await Promise.all(conns.map((c) => c?.quit().catch(() => c.disconnect())))
}
