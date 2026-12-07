import { randomBytes } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { rumAppSettings, rumKeys } from '../../db/schema/rum.js'
import { DEFAULT_QUERY_ALLOW_LIST } from './scrub.js'

/**
 * docs/ANALYTICS.md §7.4 — the `rum_` key: write-only, one application, origin-bound.
 */

export const RUM_KEY_PREFIX = 'rum_'
const KEY_RE = /^rum_[A-Za-z0-9_-]{32}$/

export const newRumKey = (): string => `${RUM_KEY_PREFIX}${randomBytes(24).toString('base64url')}`
export const looksLikeRumKey = (key: string): boolean => KEY_RE.test(key)

// ---- origins ------------------------------------------------------------------------------

/**
 * An allow-list entry: `https://shop.example.com`, `http://localhost:5173`, or
 * `https://*.example.com` (ONE label — `a.example.com`, not `a.b.example.com`, and not the
 * apex). Normalised to scheme://host[:port] with the default port dropped, or null.
 */
export function normalizeOrigin(raw: string): string | null {
  const s = raw.trim().toLowerCase().replace(/\/+$/, '')
  const m = /^(https?):\/\/(\*\.)?([a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/.exec(s)
  if (!m) return null
  const [, scheme, wild, host, port] = m
  if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null
  // a wildcard over a bare TLD (`*.com`) would admit the whole internet
  if (wild && !host.includes('.')) return null
  const defaultPort = scheme === 'https' ? '443' : '80'
  return `${scheme}://${wild ?? ''}${host}${port && port !== defaultPort ? `:${port}` : ''}`
}

/** Does the request's `Origin` match the key's allow-list? A missing Origin never does (§7.5). */
export function originAllowed(origin: string | undefined, allow: readonly string[]): boolean {
  if (!origin || origin === 'null') return false
  const o = normalizeOrigin(origin)
  if (!o || o.includes('*')) return false
  for (const entry of allow) {
    if (entry === o) return true
    const star = entry.indexOf('://*.')
    if (star === -1) continue
    const scheme = entry.slice(0, star)
    const suffix = entry.slice(star + 4) // `.example.com[:port]`
    if (!o.startsWith(`${scheme}://`)) continue
    const rest = o.slice(scheme.length + 3)
    if (!rest.endsWith(suffix)) continue
    const label = rest.slice(0, rest.length - suffix.length)
    if (label && !label.includes('.')) return true
  }
  return false
}

export const originHost = (origin: string | undefined): string | null => {
  if (!origin) return null
  try {
    return new URL(origin).hostname.toLowerCase()
  } catch {
    return null
  }
}

// ---- resolution ---------------------------------------------------------------------------

export interface RumTenant {
  keyId: string
  workspaceId: string
  appId: string
  origins: string[]
  queryAllowList: string[]
  eventsPerDay: number | null
  eventsPerSecond: number | null
  /** R4 — session replay; `enabled: false` means the replay routes answer 404 */
  replay: {
    enabled: boolean
    sampleRate: number
    onErrorSampleRate: number
    allowUnmask: boolean
    sessionsPerDay: number | null
    bytesPerDay: number | null
  }
}

/**
 * key → tenant + the app's settings, cached per process for 30 s. A revoked key or an
 * origin edit therefore converges within that window on every ingest process; the
 * management routes clear this process's copy at once. Misses are cached too, so a
 * scraper replaying a dead key costs one query per 30 s, not one per request.
 */
const TTL_MS = 30_000
const cache = new Map<string, { at: number; value: RumTenant | null }>()

export function invalidateRumKeys(): void {
  cache.clear()
}

const resolveLimit = (column: number | null | undefined, fallback: number): number | null =>
  column === null || column === undefined ? (fallback > 0 ? fallback : null) : column > 0 ? column : null

export async function resolveRumKey(key: string): Promise<RumTenant | null> {
  if (!looksLikeRumKey(key)) return null
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  const [row] = await db
    .select({
      keyId: rumKeys.id,
      workspaceId: rumKeys.workspaceId,
      appId: rumKeys.applicationId,
      origins: rumKeys.origins,
      queryAllowList: rumAppSettings.queryAllowList,
      eventsPerDay: rumAppSettings.eventsPerDay,
      eventsPerSecond: rumAppSettings.eventsPerSecond,
      replayEnabled: rumAppSettings.replayEnabled,
      replaySampleRate: rumAppSettings.replaySampleRate,
      replayOnErrorSampleRate: rumAppSettings.replayOnErrorSampleRate,
      replayAllowUnmask: rumAppSettings.replayAllowUnmask,
      replaySessionsPerDay: rumAppSettings.replaySessionsPerDay,
      replayBytesPerDay: rumAppSettings.replayBytesPerDay,
    })
    .from(rumKeys)
    .leftJoin(rumAppSettings, eq(rumAppSettings.applicationId, rumKeys.applicationId))
    .where(and(eq(rumKeys.key, key), isNull(rumKeys.revokedAt)))
    .limit(1)
  const value: RumTenant | null = row
    ? {
        keyId: row.keyId,
        workspaceId: row.workspaceId,
        appId: row.appId,
        origins: row.origins ?? [],
        queryAllowList: row.queryAllowList ?? [...DEFAULT_QUERY_ALLOW_LIST],
        eventsPerDay: resolveLimit(row.eventsPerDay, config.RUM_DEFAULT_EVENTS_PER_DAY),
        eventsPerSecond: resolveLimit(row.eventsPerSecond, config.RUM_DEFAULT_EVENTS_PER_SECOND),
        // no settings row (left join) = replay off — never "on with defaults"
        replay: {
          enabled: row.replayEnabled === true,
          sampleRate: row.replaySampleRate ?? 0,
          onErrorSampleRate: row.replayOnErrorSampleRate ?? 0,
          allowUnmask: row.replayAllowUnmask === true,
          sessionsPerDay: resolveLimit(row.replaySessionsPerDay, config.RUM_DEFAULT_REPLAY_SESSIONS_PER_DAY),
          bytesPerDay: resolveLimit(row.replayBytesPerDay, config.RUM_DEFAULT_REPLAY_BYTES_PER_DAY),
        },
      }
    : null
  if (cache.size >= 10_000) cache.clear()
  cache.set(key, { at: Date.now(), value })
  return value
}
