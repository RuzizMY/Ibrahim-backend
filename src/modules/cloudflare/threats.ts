import { cfGraphql, gqlLiteral as lit, resolveWindow, unsample, type AnalyticsRange } from './graphql.js'
import { getZone, type CloudflareAccountRef } from './service.js'

/**
 * CLOUDFLARE C3 — firewall events ("threats").
 *
 * Two shapes off two datasets, because they answer different questions and a
 * screen needs both at once:
 *
 *   - **grouped** (`firewallEventsAdaptiveGroups`) — what is being blocked, by
 *     action / rule / country / host. This is the facet rail and it is cheap.
 *   - **raw** (`firewallEventsAdaptive`) — the individual requests, which is the
 *     only way to answer "why was *this* visitor blocked".
 *
 * C3 is read-only: nothing here changes a rule. Editing rules is C4, and is
 * deliberately a separate surface with a confirmation — a bad WAF rule takes the
 * site down, so browsing events must never be one click from writing one.
 */

export const THREAT_FACETS = ['action', 'rule', 'country', 'host', 'source'] as const
export type ThreatFacet = (typeof THREAT_FACETS)[number]

const FACET_FIELD: Record<ThreatFacet, string> = {
  action: 'action',
  rule: 'ruleId',
  country: 'clientCountryName',
  host: 'clientRequestHTTPHost',
  source: 'source',
}

export interface CfThreatEvent {
  ts: string
  action: string
  /** which Cloudflare product blocked it (waf, firewallCustom, ratelimit, …) */
  source: string
  ruleId: string | null
  clientIp: string
  country: string | null
  host: string | null
  path: string | null
  method: string | null
  userAgent: string | null
  /** Cloudflare's per-request id — the handle a support ticket is opened with */
  rayId: string | null
}

export interface CfThreatBucket {
  key: string
  label: string
  count: number
  share: number
}

export interface CfThreatFilters {
  action?: string
  ruleId?: string
  country?: string
  host?: string
}

export interface CfZoneThreats {
  zoneId: string
  plan: string
  range: AnalyticsRange
  since: string
  until: string
  clamped: ReturnType<typeof resolveWindow>['clamped']
  filters: CfThreatFilters
  total: number
  facets: Record<ThreatFacet, CfThreatBucket[]>
  /** null unless `mode=raw` was asked for — the raw read is the expensive one */
  events: CfThreatEvent[] | null
  truncated: boolean
}

interface RawGroup {
  count?: number
  avg?: { sampleInterval?: number }
  dimensions?: Record<string, string | number>
}

interface RawEvent {
  datetime?: string
  action?: string
  source?: string
  ruleId?: string
  clientIP?: string
  clientCountryName?: string
  clientRequestHTTPHost?: string
  clientRequestPath?: string
  clientRequestHTTPMethodName?: string
  userAgent?: string
  rayName?: string
}

interface ThreatsResponse {
  viewer?: {
    zones?: ({
      total?: RawGroup[] | null
      events?: RawEvent[] | null
    } & Record<string, RawGroup[] | RawEvent[] | null | undefined>)[]
  }
}

/**
 * Cloudflare's firewall filter keys. Only the four the UI offers are accepted —
 * a generic pass-through would let a caller build a filter we cannot explain in
 * the response, and unknown keys fail the whole query rather than one facet.
 */
function filterClause(win: { since: string; until: string }, filters: CfThreatFilters): string {
  const parts = [`datetime_geq: ${lit(win.since)}`, `datetime_leq: ${lit(win.until)}`]
  if (filters.action) parts.push(`action: ${lit(filters.action)}`)
  if (filters.ruleId) parts.push(`ruleId: ${lit(filters.ruleId)}`)
  if (filters.country) parts.push(`clientCountryName: ${lit(filters.country)}`)
  if (filters.host) parts.push(`clientRequestHTTPHost: ${lit(filters.host)}`)
  return `{ ${parts.join(', ')} }`
}

function normalizeBuckets(groups: RawGroup[], field: string, total: number): CfThreatBucket[] {
  return groups.map((g) => {
    const key = String(g.dimensions?.[field] ?? '')
    const count = unsample(g.count ?? 0, g.avg?.sampleInterval)
    return {
      key,
      label: key === '' ? 'unknown' : key.replace(/_/g, ' '),
      count,
      share: total > 0 ? count / total : 0,
    }
  })
}

export interface ThreatsArgs {
  range?: AnalyticsRange
  mode?: 'grouped' | 'raw'
  limit?: number
  refresh?: boolean
  filters?: CfThreatFilters
}

export async function getZoneThreats(
  ref: CloudflareAccountRef,
  zoneId: string,
  args: ThreatsArgs = {},
): Promise<CfZoneThreats> {
  const range = args.range ?? '24h'
  const mode = args.mode ?? 'grouped'
  const limit = args.limit ?? 50
  const filters = args.filters ?? {}

  const zone = await getZone(ref, zoneId)
  const win = resolveWindow(range, zone.plan)
  const filter = filterClause(win, filters)

  // Facets and the event list come from one document: five aliases against two
  // datasets cost one round trip, where five routes would cost five.
  const facetAliases = THREAT_FACETS.map(
    (facet) => `${facet}Facet: firewallEventsAdaptiveGroups(
        limit: 15
        filter: ${filter}
        orderBy: [count_DESC]
      ) {
        count
        avg { sampleInterval }
        dimensions { ${FACET_FIELD[facet]} }
      }`,
  ).join('\n      ')

  const eventsAlias =
    mode === 'raw'
      ? `events: firewallEventsAdaptive(
        limit: ${lit(limit)}
        filter: ${filter}
        orderBy: [datetime_DESC]
      ) {
        datetime action source ruleId clientIP clientCountryName
        clientRequestHTTPHost clientRequestPath clientRequestHTTPMethodName
        userAgent rayName
      }`
      : ''

  const query = `query IbrahimZoneThreats {
  viewer {
    zones(filter: { zoneTag: ${lit(zoneId)} }) {
      total: firewallEventsAdaptiveGroups(limit: 1, filter: ${filter}) {
        count
        avg { sampleInterval }
      }
      ${facetAliases}
      ${eventsAlias}
    }
  }
}`

  const data = await cfGraphql<ThreatsResponse>(ref.ctx, query, {}, {
    cacheId: `threats:${zoneId}:${win.range}:${mode}:${limit}:${JSON.stringify(filters)}`,
    refresh: args.refresh,
  })

  const zoneNode = data.viewer?.zones?.[0]
  const totalGroups = (zoneNode?.total ?? []) as RawGroup[]
  const total = totalGroups.reduce((sum, g) => sum + unsample(g.count ?? 0, g.avg?.sampleInterval), 0)

  const facets = Object.fromEntries(
    THREAT_FACETS.map((facet) => [
      facet,
      normalizeBuckets((zoneNode?.[`${facet}Facet`] ?? []) as RawGroup[], FACET_FIELD[facet], total),
    ]),
  ) as Record<ThreatFacet, CfThreatBucket[]>

  const rawEvents = (zoneNode?.events ?? null) as RawEvent[] | null
  const events =
    mode === 'raw'
      ? (rawEvents ?? []).map<CfThreatEvent>((e) => ({
          ts: e.datetime ?? '',
          action: e.action ?? 'unknown',
          source: e.source ?? 'unknown',
          ruleId: e.ruleId ?? null,
          clientIp: e.clientIP ?? '',
          country: e.clientCountryName ?? null,
          host: e.clientRequestHTTPHost ?? null,
          path: e.clientRequestPath ?? null,
          method: e.clientRequestHTTPMethodName ?? null,
          userAgent: e.userAgent ?? null,
          rayId: e.rayName ?? null,
        }))
      : null

  return {
    zoneId,
    plan: zone.plan,
    range: win.range,
    since: win.since,
    until: win.until,
    clamped: win.clamped,
    filters,
    total,
    facets,
    events,
    truncated: events !== null && events.length >= limit,
  }
}
