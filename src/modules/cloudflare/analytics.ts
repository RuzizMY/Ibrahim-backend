import {
  bucketMs,
  cfGraphql,
  gqlLiteral as lit,
  isUnsupportedField,
  resolveWindow,
  timeDimension,
  unsample,
  type AnalyticsRange,
  type Granularity,
  type ResolvedWindow,
} from './graphql.js'
import { getZone, type CloudflareAccountRef } from './service.js'

/**
 * CLOUDFLARE C3 — zone traffic analytics.
 *
 * Everything here is one dataset, `httpRequestsAdaptiveGroups`, sliced by a
 * dimension. Splitting it into one route per chart would mean one Cloudflare
 * query per chart and a rate-limit problem by the third tile, so a single request
 * returns the summary *and* the requested slice from one GraphQL document.
 */

export const ANALYTICS_DIMENSIONS = ['time', 'status', 'country', 'path', 'host', 'referer', 'cache'] as const
export type AnalyticsDimension = (typeof ANALYTICS_DIMENSIONS)[number]

/**
 * Our dimension name → Cloudflare's. `time` resolves through the granularity.
 *
 * `referer` is `clientRefererHost`, not `refererHost`: the latter belongs to the
 * older `httpRequests1dGroups` dataset, and asking the adaptive one for it fails
 * the *whole document* — summary included. Adaptive datasets use the
 * `clientReferer*` family.
 */
const DIMENSION_FIELD: Record<Exclude<AnalyticsDimension, 'time'>, string> = {
  status: 'edgeResponseStatus',
  country: 'clientCountryName',
  path: 'clientRequestPath',
  host: 'clientRequestHTTPHost',
  referer: 'clientRefererHost',
  cache: 'cacheStatus',
}

/**
 * Cloudflare counts these as served from cache. `hit` alone understates the ratio —
 * a revalidated or stale response never reached the origin either.
 */
const CACHED_STATUSES = new Set(['hit', 'stale', 'updating', 'revalidated'])

export interface CfAnalyticsPoint {
  ts: string
  requests: number
  bytes: number
}

export interface CfAnalyticsBucket {
  key: string
  label: string
  requests: number
  bytes: number
  /** share of the returned window's requests, 0–1 */
  share: number
}

export interface CfAnalyticsSummary {
  requests: number
  bytes: number
  cachedRequests: number
  uncachedRequests: number
  /** 0–1, null when the window had no requests at all */
  cacheHitRatio: number | null
}

export interface CfZoneAnalytics {
  zoneId: string
  plan: string
  /** C5 — the hostname every number here is narrowed to; null = the whole zone */
  host: string | null
  range: AnalyticsRange
  dimension: AnalyticsDimension
  granularity: Granularity
  since: string
  until: string
  /** the plan's retention forced a narrower range than the caller asked for */
  clamped: ResolvedWindow['clamped']
  /** minute buckets were asked for and hours were served (Enterprise-only feature) */
  granularityClamped: boolean
  /** Cloudflare sampled this window; every count here has been multiplied back out */
  sampled: boolean
  sampleInterval: number | null
  summary: CfAnalyticsSummary
  /** dimension=time only */
  series: CfAnalyticsPoint[] | null
  /** every other dimension; ordered by requests desc */
  breakdown: CfAnalyticsBucket[] | null
  /** the breakdown is a top-N and Cloudflare had more */
  truncated: boolean
  /**
   * Cloudflare would not group by this dimension — the dataset or the plan does
   * not carry the field. The summary above is still real; only this slice is
   * missing, and the reason is named rather than rendered as "no traffic".
   */
  breakdownUnavailable: string | null
}

// ---- query building ------------------------------------------------------------------------------

interface RawGroup {
  count?: number
  sum?: { edgeResponseBytes?: number }
  avg?: { sampleInterval?: number }
  dimensions?: Record<string, string | number>
}

interface AnalyticsResponse {
  viewer?: {
    zones?: { cache?: RawGroup[] | null; main?: RawGroup[] | null }[]
  }
}

function buildQuery(
  zoneId: string,
  win: ResolvedWindow,
  dimension: AnalyticsDimension,
  limit: number,
  host?: string,
): { query: string; dimensionField: string } {
  const dimensionField =
    dimension === 'time' ? timeDimension(win.granularity) : DIMENSION_FIELD[dimension]

  // C5: one hostname inside a zone. The filter is applied to *both* aliases, so
  // the summary a host chart sits under is that host's, not the whole zone's.
  const filterParts = [`datetime_geq: ${lit(win.since)}`, `datetime_leq: ${lit(win.until)}`]
  if (host) filterParts.push(`clientRequestHTTPHost: ${lit(host)}`)
  const filter = `{ ${filterParts.join(', ')} }`
  const metrics = 'count sum { edgeResponseBytes } avg { sampleInterval }'
  // time buckets read chronologically; every other dimension is a leaderboard
  const orderBy = dimension === 'time' ? `[${dimensionField}_ASC]` : '[count_DESC]'

  return {
    dimensionField,
    query: `query IbrahimZoneAnalytics {
  viewer {
    zones(filter: { zoneTag: ${lit(zoneId)} }) {
      cache: httpRequestsAdaptiveGroups(limit: 25, filter: ${filter}) {
        ${metrics}
        dimensions { cacheStatus }
      }
      main: httpRequestsAdaptiveGroups(limit: ${lit(limit)}, filter: ${filter}, orderBy: ${orderBy}) {
        ${metrics}
        dimensions { ${dimensionField} }
      }
    }
  }
}`,
  }
}

// ---- normalization -------------------------------------------------------------------------------

function avgSampleInterval(groups: RawGroup[]): number | null {
  const intervals = groups.map((g) => g.avg?.sampleInterval).filter((v): v is number => typeof v === 'number')
  if (intervals.length === 0) return null
  return intervals.reduce((a, b) => a + b, 0) / intervals.length
}

function summarize(cacheGroups: RawGroup[]): CfAnalyticsSummary {
  let requests = 0
  let bytes = 0
  let cached = 0
  for (const g of cacheGroups) {
    const n = unsample(g.count ?? 0, g.avg?.sampleInterval)
    requests += n
    bytes += g.sum?.edgeResponseBytes ?? 0
    const status = String(g.dimensions?.cacheStatus ?? '').toLowerCase()
    if (CACHED_STATUSES.has(status)) cached += n
  }
  return {
    requests,
    bytes,
    cachedRequests: cached,
    uncachedRequests: Math.max(0, requests - cached),
    cacheHitRatio: requests > 0 ? cached / requests : null,
  }
}

/**
 * Cloudflare omits a bucket with no traffic; a line chart drawn straight off that
 * closes the gap and shows a slope where there was silence. Zero-fill instead.
 */
function fillSeries(points: CfAnalyticsPoint[], win: ResolvedWindow): CfAnalyticsPoint[] {
  if (points.length === 0) return []
  const step = bucketMs(win.granularity)
  const byTs = new Map(points.map((p) => [new Date(p.ts).getTime(), p]))
  const start = Math.min(...byTs.keys())
  const end = new Date(win.until).getTime()
  const out: CfAnalyticsPoint[] = []
  for (let t = start; t <= end; t += step) {
    out.push(byTs.get(t) ?? { ts: new Date(t).toISOString(), requests: 0, bytes: 0 })
    // a day bucket at month scale is 30 points; a minute bucket at 6h is 360 — bounded either way
    if (out.length > 5000) break
  }
  return out
}

/**
 * Cloudflare's `date` dimension is a bare day ("2026-08-20") and `datetimeHour` is
 * already an instant. Both become an ISO instant so the frontend has one shape.
 */
function bucketTimestamp(raw: string | number, granularity: Granularity): string {
  const value = String(raw)
  if (granularity === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T00:00:00Z`).toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString()
}

function labelFor(dimension: AnalyticsDimension, key: string): string {
  if (key === '' || key === 'null' || key === 'undefined') {
    return dimension === 'referer' ? 'direct / none' : 'unknown'
  }
  return key
}

// ---- entry point -----------------------------------------------------------------------------------

export interface AnalyticsArgs {
  range?: AnalyticsRange
  dimension?: AnalyticsDimension
  limit?: number
  /** C5 — narrow every number to one hostname inside the zone */
  host?: string
  refresh?: boolean
}

export async function getZoneAnalytics(
  ref: CloudflareAccountRef,
  zoneId: string,
  args: AnalyticsArgs = {},
): Promise<CfZoneAnalytics> {
  const range = args.range ?? '24h'
  const dimension = args.dimension ?? 'time'
  const limit = dimension === 'time' ? 5000 : (args.limit ?? 15)

  // The plan decides both retention and granularity, so the zone is read first.
  // It is a cached REST read, so this costs nothing on a warm account.
  const zone = await getZone(ref, zoneId)
  const win = resolveWindow(range, zone.plan)

  const cacheId = `analytics:${zoneId}:${win.range}:${dimension}:${limit}:${win.granularity}:${args.host ?? '*'}`
  const run = (dim: AnalyticsDimension, id: string) =>
    cfGraphql<AnalyticsResponse>(ref.ctx, buildQuery(zoneId, win, dim, limit, args.host).query, {}, {
      cacheId: id,
      refresh: args.refresh,
    })

  // One unknown field fails the *whole* document, summary included. Rather than
  // showing a dead screen because a single breakdown is unavailable on this
  // dataset or plan, fall back to the summary-only query and name what is missing.
  let breakdownUnavailable: string | null = null
  let data: AnalyticsResponse
  try {
    data = await run(dimension, cacheId)
  } catch (err) {
    if (dimension === 'time' || !isUnsupportedField(err)) throw err
    breakdownUnavailable =
      err instanceof Error
        ? `Cloudflare cannot group by this on your plan: ${err.message}`
        : 'Cloudflare cannot group by this.'
    data = await run('time', `${cacheId}:summary-only`)
  }

  const zoneNode = data.viewer?.zones?.[0]
  const cacheGroups = zoneNode?.cache ?? []
  const mainGroups = zoneNode?.main ?? []

  const summary = summarize(cacheGroups)
  const interval = avgSampleInterval([...cacheGroups, ...mainGroups])

  let series: CfAnalyticsPoint[] | null = null
  let breakdown: CfAnalyticsBucket[] | null = null

  if (dimension === 'time') {
    const dimensionField = timeDimension(win.granularity)
    const points = mainGroups.map<CfAnalyticsPoint>((g) => ({
      ts: bucketTimestamp(g.dimensions?.[dimensionField] ?? '', win.granularity),
      requests: unsample(g.count ?? 0, g.avg?.sampleInterval),
      bytes: g.sum?.edgeResponseBytes ?? 0,
    }))
    series = fillSeries(points, win)
  } else if (breakdownUnavailable) {
    // `main` holds time buckets from the fallback query — they are not this
    // dimension's rows, so the breakdown is empty and says why.
    breakdown = []
  } else {
    const field = DIMENSION_FIELD[dimension]
    const total = summary.requests
    breakdown = mainGroups.map<CfAnalyticsBucket>((g) => {
      const key = String(g.dimensions?.[field] ?? '')
      const requests = unsample(g.count ?? 0, g.avg?.sampleInterval)
      return {
        key,
        label: labelFor(dimension, key),
        requests,
        bytes: g.sum?.edgeResponseBytes ?? 0,
        share: total > 0 ? requests / total : 0,
      }
    })
  }

  return {
    zoneId,
    plan: zone.plan,
    host: args.host ?? null,
    range: win.range,
    dimension,
    granularity: win.granularity,
    since: win.since,
    until: win.until,
    clamped: win.clamped,
    granularityClamped: win.granularityClamped,
    sampled: interval !== null && interval > 1,
    sampleInterval: interval,
    summary,
    series,
    breakdown,
    truncated: dimension !== 'time' && !breakdownUnavailable && mainGroups.length >= limit,
    breakdownUnavailable,
  }
}

// ---- workers ---------------------------------------------------------------------------------------

export interface CfWorkerStats {
  scriptName: string
  requests: number
  errors: number
  /** 0–1 */
  errorRate: number
  /** microseconds, Cloudflare's own unit for CPU time */
  cpuTimeP50: number | null
  cpuTimeP99: number | null
  subrequests: number
}

interface WorkersResponse {
  viewer?: {
    accounts?: {
      workersInvocationsAdaptive?: {
        sum?: { requests?: number; errors?: number; subrequests?: number }
        quantiles?: { cpuTimeP50?: number; cpuTimeP99?: number }
        dimensions?: { scriptName?: string }
      }[]
    }[]
  }
}

/**
 * Account-wide Workers usage. This is the one analytics read that is not zone
 * scoped, which is why it hangs off the account and not a zone — a Worker can be
 * bound to several zones or to none.
 */
export async function getWorkersAnalytics(
  ref: CloudflareAccountRef,
  args: { range?: AnalyticsRange; limit?: number; refresh?: boolean } = {},
): Promise<{ range: AnalyticsRange; since: string; until: string; items: CfWorkerStats[] }> {
  const range = args.range ?? '24h'
  const limit = args.limit ?? 25
  // No plan to consult on an account-level dataset — take the range as asked.
  const win = resolveWindow(range, 'enterprise')

  const query = `query IbrahimWorkersAnalytics {
  viewer {
    accounts(filter: { accountTag: ${lit(ref.ctx.cfAccountId)} }) {
      workersInvocationsAdaptive(
        limit: ${lit(limit)}
        filter: { datetime_geq: ${lit(win.since)}, datetime_leq: ${lit(win.until)} }
        orderBy: [sum_requests_DESC]
      ) {
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 }
        dimensions { scriptName }
      }
    }
  }
}`

  const data = await cfGraphql<WorkersResponse>(ref.ctx, query, {}, {
    cacheId: `workers:${ref.ctx.cfAccountId}:${win.range}:${limit}`,
    refresh: args.refresh,
  })

  const rows = data.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? []
  return {
    range: win.range,
    since: win.since,
    until: win.until,
    items: rows.map<CfWorkerStats>((r) => {
      const requests = r.sum?.requests ?? 0
      const errs = r.sum?.errors ?? 0
      return {
        scriptName: r.dimensions?.scriptName ?? 'unknown',
        requests,
        errors: errs,
        errorRate: requests > 0 ? errs / requests : 0,
        cpuTimeP50: r.quantiles?.cpuTimeP50 ?? null,
        cpuTimeP99: r.quantiles?.cpuTimeP99 ?? null,
        subrequests: r.sum?.subrequests ?? 0,
      }
    }),
  }
}
