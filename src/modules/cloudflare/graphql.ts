import { createHash } from 'node:crypto'
import { config } from '../../config.js'
import { AppError } from '../../lib/errors.js'
import { cfBaseUrl, cfCached, cfError, consumeBudget, type CfContext } from './client.js'

/**
 * CLOUDFLARE C3 — the GraphQL Analytics client.
 *
 * REST has no traffic analytics worth using, so every number on the Analytics and
 * Threats tabs comes from `POST /client/v4/graphql`. Three things are handled here
 * and nowhere above:
 *
 *   1. **Errors are not HTTP.** GraphQL answers 200 with `{ data: null, errors: [] }`,
 *      including for a missing token permission. That must map to the same
 *      `cloudflare_scope_missing` a REST 403 produces, or the capability probe in
 *      `service.ts` would report analytics as "broken" instead of "not permitted".
 *   2. **Windows.** Cloudflare's datasets have per-plan retention and per-plan
 *      granularity, so a range is resolved into (since, until, granularity) *here*
 *      and the caller is told when it was clamped — the UI then says why the range
 *      it asked for is not the range it got.
 *   3. **Sampling.** Adaptive datasets return a sampled `count` plus the interval
 *      that was sampled at. A raw count is a wrong number; every read multiplies it
 *      back out and reports that it did.
 */

// ---- transport --------------------------------------------------------------------------------

interface GqlError {
  message?: string
  path?: (string | number)[]
  extensions?: { code?: string }
}

interface GqlBody<T> {
  data?: T | null
  errors?: GqlError[] | null
}

const DENIED = /not authoriz|unauthoriz|forbidden|permission|authentication|access denied/i
const THROTTLED = /rate limit|too many requests|exceeded .*quota/i
/**
 * Cloudflare's schema differs by dataset and, for some fields, by plan: asking
 * `httpRequestsAdaptiveGroups` for a field only the legacy `httpRequests1dGroups`
 * has is a validation failure, not an outage. It gets its own code so a caller can
 * degrade the one slice that asked for it instead of failing the whole read.
 */
const UNSUPPORTED = /unknown field|cannot query field|unknown argument|not a valid|undefined field/i

/** Thrown when the query named something this dataset (or plan) does not have. */
export function isUnsupportedField(err: unknown): boolean {
  return err instanceof AppError && err.code === 'cloudflare_unsupported_field'
}

/** GraphQL failures arrive with a 200, so the status is inferred from the message. */
function graphqlError(errs: GqlError[]): Error {
  const message = errs.map((e) => e.message).filter(Boolean).join('; ') || 'Cloudflare GraphQL query failed'
  if (DENIED.test(message)) return cfError(403, message)
  if (THROTTLED.test(message)) return cfError(429, message)
  if (UNSUPPORTED.test(message)) {
    return new AppError('cloudflare_unsupported_field', message, 400, { graphql: true })
  }
  return cfError(502, message)
}

/**
 * One GraphQL round trip. `cacheId` participates in the account's read cache, so
 * two users looking at the same zone on the same range cost one query.
 */
export async function cfGraphql<T>(
  ctx: CfContext,
  query: string,
  variables: Record<string, unknown>,
  opts: { cacheId: string; ttlMs?: number; refresh?: boolean } = { cacheId: '' },
): Promise<T> {
  const cacheId = opts.cacheId || `gql:${createHash('sha1').update(query + JSON.stringify(variables)).digest('hex')}`

  return cfCached<T>(ctx.accountId, `gql:${cacheId}`, { ttlMs: opts.ttlMs, refresh: opts.refresh }, async () => {
    await consumeBudget(ctx.accountId)

    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), config.CLOUDFLARE_GRAPHQL_TIMEOUT_MS)
    let res: Response
    try {
      res = await fetch(`${cfBaseUrl()}/graphql`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: ctrl.signal,
      })
    } catch (err) {
      throw cfError(502, `Cloudflare GraphQL unreachable: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      clearTimeout(timer)
    }

    const body = (await res.json().catch(() => ({}))) as GqlBody<T>

    if (!res.ok && !(body.errors?.length ?? 0)) {
      throw cfError(res.status, `Cloudflare GraphQL request failed (${res.status})`)
    }
    if (body.errors?.length) throw graphqlError(body.errors)
    if (!body.data) throw cfError(502, 'Cloudflare GraphQL returned no data')

    return body.data
  })
}

/**
 * GraphQL literals rather than variables, deliberately. Cloudflare's schema names
 * its scalars `string`/`int` (lowercase) and its filter inputs per dataset, so a
 * portable `$var: String!` declaration fails validation against the real API.
 * Values are JSON-escaped, which *is* GraphQL's string literal syntax — so user
 * input (a rule id, a country filter) cannot break out of the literal.
 */
export function gqlLiteral(value: string | number): string {
  return typeof value === 'number' ? String(value) : JSON.stringify(value)
}

// ---- ranges, plans and granularity --------------------------------------------------------------

export const ANALYTICS_RANGES = ['1h', '6h', '24h', '7d', '30d'] as const
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number]

export type Granularity = 'minute' | 'hour' | 'day'

const RANGE_MINUTES: Record<AnalyticsRange, number> = {
  '1h': 60,
  '6h': 360,
  '24h': 1440,
  '7d': 10080,
  '30d': 43200,
}

/**
 * Cloudflare's GraphQL retention, by plan. Clamping happens before the query so a
 * range picker cannot ask for data that does not exist — Cloudflare answers such a
 * query with an error, which would read to a user as "analytics is broken".
 *
 * One table covers every dataset we query: the tightest retention wins, because a
 * screen that mixes traffic and firewall numbers over different windows compares
 * two different weeks and says nothing.
 */
const RETENTION_DAYS: Record<string, number> = {
  free: 3,
  pro: 7,
  business: 7,
  enterprise: 30,
}

export function planTier(plan: string): keyof typeof RETENTION_DAYS {
  const p = plan.toLowerCase()
  if (p.includes('enterprise')) return 'enterprise'
  if (p.includes('business')) return 'business'
  if (p.includes('pro')) return 'pro'
  return 'free'
}

export interface ResolvedWindow {
  since: string
  until: string
  granularity: Granularity
  range: AnalyticsRange
  /** set when the plan's retention or granularity forced something narrower than asked */
  clamped: { requested: AnalyticsRange; granted: AnalyticsRange; retentionDays: number; plan: string } | null
  /** minute granularity is Enterprise-only, so short ranges fall back to hourly buckets */
  granularityClamped: boolean
}

/**
 * Resolve a requested range against the zone's plan. `now` is injectable so the
 * window is stable inside one request (and testable).
 */
export function resolveWindow(range: AnalyticsRange, plan: string, now = new Date()): ResolvedWindow {
  const tier = planTier(plan)
  const retentionDays = RETENTION_DAYS[tier] ?? 3
  const retentionMinutes = retentionDays * 1440

  let granted: AnalyticsRange = range
  if (RANGE_MINUTES[range] > retentionMinutes) {
    // widest range that still fits inside retention
    granted =
      [...ANALYTICS_RANGES].reverse().find((r) => RANGE_MINUTES[r] <= retentionMinutes) ?? '1h'
  }

  const minutes = RANGE_MINUTES[granted]
  const until = new Date(now.getTime())
  const since = new Date(until.getTime() - minutes * 60_000)

  // Enterprise gets 1-minute buckets on short ranges; everyone else gets hours.
  const wantsMinute = minutes <= 360
  const minuteAllowed = tier === 'enterprise'
  const granularity: Granularity = minutes > 1440 ? 'day' : wantsMinute && minuteAllowed ? 'minute' : 'hour'

  return {
    since: since.toISOString(),
    until: until.toISOString(),
    granularity,
    range: granted,
    clamped:
      granted === range ? null : { requested: range, granted, retentionDays, plan },
    granularityClamped: wantsMinute && !minuteAllowed,
  }
}

/** The `httpRequestsAdaptiveGroups` time dimension for a granularity. */
export function timeDimension(granularity: Granularity): string {
  return granularity === 'minute' ? 'datetimeMinute' : granularity === 'hour' ? 'datetimeHour' : 'date'
}

/** Bucket width in ms — used to zero-fill gaps so a chart cannot imply a traffic dip. */
export function bucketMs(granularity: Granularity): number {
  return granularity === 'minute' ? 60_000 : granularity === 'hour' ? 3_600_000 : 86_400_000
}

/**
 * Adaptive datasets return a sampled `count` and the interval it was sampled at:
 * 1 means every request was counted, 10 means one in ten. Reporting the raw count
 * as "requests" understates a busy zone by an order of magnitude.
 */
export function unsample(count: number, sampleInterval: number | null | undefined): number {
  const interval = sampleInterval && sampleInterval > 0 ? sampleInterval : 1
  return Math.round(count * interval)
}
