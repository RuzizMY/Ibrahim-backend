import { createHash, randomUUID } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { applications } from '../../db/schema/applications.js'
import { rumAppSettings, rumKeys } from '../../db/schema/rum.js'
import { rumStoreAvailable } from '../../telemetry-store/index.js'
import { checkBackpressure } from '../telemetry/queue.js'
import { admitRum, countRum } from './guards.js'
import { originAllowed, originHost } from './keys.js'
import { normalizeBatch } from './normalize.js'
import { enqueueRum } from './queue.js'
import type { RumBatchInput } from './schemas.js'
import { DEFAULT_QUERY_ALLOW_LIST } from './scrub.js'
import { countryFromHeaders, isBot, parseUa, truncateIp } from './ua.js'

/**
 * docs/ANALYTICS.md R5 — the retired page-view beacon (`POST /beacon/:projectToken`) now
 * feeds real-user monitoring instead of `analytics_events`. A customer who hand-wrote the old
 * `fetch` keeps counting, and the numbers land where the Traffic tab now reads them.
 *
 * It goes through the RUM ingest path, not around it: the same scrubbing (query values off the
 * allow-list dropped, id/email/token path segments templated), the same bot filter, the same
 * per-application quota, rate and per-IP buckets, the same queue into `ibrahim-rum`.
 *
 * What the old payload cannot say, the bridge does not invent:
 * - no session: the beacon never had one. The session id is a hash of the application, the
 *   TRUNCATED IP (/24, /48), the user agent and the UTC day — the legacy visitor id's own
 *   recipe minus the full IP, so no identifier exists here that the old route did not already
 *   make. Its prefix `beacon-` marks these sessions as bridged.
 * - the payload's own `visitorId`, `device`, `browser` and `country` are ignored. The first is
 *   whatever id a customer chose to send (possibly a persistent one, which v1 never stores);
 *   the rest come from the UA and the CDN header, as for every RUM event.
 *
 * Origins: once the application has a RUM key, its allow-list is the declaration of where its
 * pages live, and the bridge enforces it (missing Origin = refused, like RUM ingest). An app
 * with no key yet is accepted from anywhere — exactly the old route's behaviour, which never
 * had an origin to check.
 */

export interface LegacyBeacon {
  path: string
  referrer?: string
}

export type BridgeResult =
  | { ok: true; accepted: number }
  | { ok: false; status: number; code: string; message: string; retryAfterSeconds?: number }

interface BridgeTenant {
  appId: string
  workspaceId: string
  origins: string[] | null
  queryAllowList: string[]
  eventsPerDay: number | null
  eventsPerSecond: number | null
}

const TTL_MS = 60_000
const cache = new Map<string, { at: number; value: BridgeTenant | null }>()

const resolveLimit = (column: number | null | undefined, fallback: number): number | null =>
  column === null || column === undefined ? (fallback > 0 ? fallback : null) : column > 0 ? column : null

async function tenantForProject(project: { id: string; workspaceId: string }): Promise<BridgeTenant | null> {
  const hit = cache.get(project.id)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value
  const [app] = await db
    .select({
      id: applications.id,
      queryAllowList: rumAppSettings.queryAllowList,
      eventsPerDay: rumAppSettings.eventsPerDay,
      eventsPerSecond: rumAppSettings.eventsPerSecond,
    })
    .from(applications)
    .leftJoin(rumAppSettings, eq(rumAppSettings.applicationId, applications.id))
    .where(and(eq(applications.projectId, project.id), eq(applications.workspaceId, project.workspaceId)))
    .limit(1)
  let value: BridgeTenant | null = null
  if (app) {
    const keys = await db
      .select({ origins: rumKeys.origins })
      .from(rumKeys)
      .where(and(eq(rumKeys.applicationId, app.id), isNull(rumKeys.revokedAt)))
    value = {
      appId: app.id,
      workspaceId: project.workspaceId,
      origins: keys.length ? [...new Set(keys.flatMap((k) => k.origins ?? []))] : null,
      queryAllowList: app.queryAllowList ?? [...DEFAULT_QUERY_ALLOW_LIST],
      eventsPerDay: resolveLimit(app.eventsPerDay, config.RUM_DEFAULT_EVENTS_PER_DAY),
      eventsPerSecond: resolveLimit(app.eventsPerSecond, config.RUM_DEFAULT_EVENTS_PER_SECOND),
    }
  }
  if (cache.size >= 10_000) cache.clear()
  cache.set(project.id, { at: Date.now(), value })
  return value
}

/** The bridged session id: application + truncated IP + UA + UTC day, hashed. Pure. */
export function beaconSessionId(appId: string, ip: string, ua: string, now: number): string {
  const day = new Date(now).toISOString().slice(0, 10)
  return `beacon-${createHash('sha256').update(`${appId}|${truncateIp(ip)}|${ua}|${day}`).digest('hex').slice(0, 32)}`
}

/** The old payload as one RUM batch holding one `page_view`. Pure. */
export function beaconBatch(beacon: LegacyBeacon, sessionId: string, now: number): RumBatchInput {
  return {
    session: { id: sessionId },
    events: [
      {
        id: randomUUID(),
        type: 'page_view',
        ts: now,
        page: { url: beacon.path, ...(beacon.referrer ? { referrer: beacon.referrer } : {}) },
      },
    ],
  }
}

export async function acceptLegacyBeacon(input: {
  project: { id: string; workspaceId: string }
  beacon: LegacyBeacon
  headers: Record<string, string | string[] | undefined>
  ip: string
}): Promise<BridgeResult> {
  const tenant = await tenantForProject(input.project)
  if (!tenant) {
    return {
      ok: false,
      status: 410,
      code: 'beacon_retired',
      message: 'This beacon now feeds real-user monitoring, which needs the project to belong to an application',
    }
  }
  const origin = input.headers.origin as string | undefined
  if (tenant.origins && !originAllowed(origin, tenant.origins)) {
    return { ok: false, status: 403, code: 'rum_origin_refused', message: 'This page origin is not on the application’s RUM allow-list' }
  }
  if (!rumStoreAvailable()) {
    return { ok: false, status: 503, code: 'rum_store_unavailable', message: 'Real-user monitoring needs the platform Elasticsearch' }
  }
  const pressure = await checkBackpressure()
  if (pressure.shed) {
    return { ok: false, status: 429, code: 'ingest_overloaded', message: 'Ingest queue is saturated — retry shortly', retryAfterSeconds: pressure.retryAfterSeconds }
  }

  const ua = (input.headers['user-agent'] as string | undefined) ?? ''
  if (isBot(ua)) {
    await countRum(tenant.appId, { bots: 1 })
    return { ok: true, accepted: 0 }
  }
  const now = Date.now()
  const { docs, invalid } = normalizeBatch(beaconBatch(input.beacon, beaconSessionId(tenant.appId, input.ip, ua, now), now), {
    workspaceId: tenant.workspaceId,
    appId: tenant.appId,
    originHost: originHost(origin),
    ua: parseUa(ua),
    country: countryFromHeaders(input.headers),
    queryAllowList: tenant.queryAllowList,
    receivedAt: now,
  })
  if (docs.length) {
    // a fresh random event id per beacon, so there is nothing to dedup against
    const decision = await admitRum({
      appId: tenant.appId,
      events: docs.length,
      truncatedIp: truncateIp(input.ip),
      eventsPerDay: tenant.eventsPerDay,
      eventsPerSecond: tenant.eventsPerSecond,
      now,
    })
    if (!decision.allowed) {
      return { ok: false, status: 429, code: decision.code, message: decision.message, retryAfterSeconds: decision.retryAfterSeconds }
    }
    await enqueueRum(tenant.workspaceId, docs)
  }
  await countRum(tenant.appId, { invalid, beacon: docs.length }, now)
  return { ok: true, accepted: docs.length }
}
