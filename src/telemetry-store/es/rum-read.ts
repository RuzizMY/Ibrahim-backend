import type { estypes } from '@elastic/elasticsearch'
import { esClient } from './client.js'
import { esTimeout, esTransport } from './guard.js'
import { RUM_READ_INDEX } from './rum.js'

/**
 * docs/ANALYTICS.md R2 — the read side of real-user monitoring: Overview, Pages, Errors,
 * Sessions and one session's timeline, all over `ibrahim-rum*`.
 *
 * Every read is scoped by workspace AND application AND a time range the route has already
 * checked through the O7 query guard; nothing here can be asked for "all time" or for
 * another tenant. Answers carry `timedOut` / `partial` the way the telemetry reader's do,
 * because a partial aggregation that looks complete is a wrong number.
 *
 * Counts are Elasticsearch's: `cardinality` (sessions, users) is HyperLogLog and exact
 * only below its precision threshold (3 000 here) — the routes say "about" past that.
 */

type Q = estypes.QueryDslQueryContainer
type Aggs = Record<string, estypes.AggregationsAggregationContainer>

export interface RumReadScope {
  workspaceId: string
  appId: string
  fromMs: number
  toMs: number
  env?: string
  version?: string
}

export interface RumReadStatus {
  timedOut: boolean
  partial: boolean
}

const CARDINALITY_PRECISION = 3_000

function scopeFilter(s: RumReadScope): Q[] {
  const f: Q[] = [
    { term: { workspaceId: s.workspaceId } },
    { term: { 'app.id': s.appId } },
    { range: { '@timestamp': { gte: new Date(s.fromMs).toISOString(), lte: new Date(s.toMs).toISOString() } } },
  ]
  if (s.env) f.push({ term: { 'app.env': s.env } })
  if (s.version) f.push({ term: { 'app.version': s.version } })
  return f
}

const type = (...types: string[]): Q => (types.length === 1 ? { term: { 'event.type': types[0]! } } : { terms: { 'event.type': types } })

async function search(body: Omit<estypes.SearchRequest, 'index'>): Promise<estypes.SearchResponse<Record<string, unknown>>> {
  return esClient.search<Record<string, unknown>>(
    {
      index: RUM_READ_INDEX,
      ignore_unavailable: true,
      allow_no_indices: true,
      timeout: esTimeout(),
      track_total_hits: true,
      ...body,
    },
    esTransport(),
  )
}

function status(res: estypes.SearchResponse<unknown>): RumReadStatus {
  const timedOut = res.timed_out ?? false
  const failed = res._shards?.failed ?? 0
  return { timedOut, partial: timedOut || failed > 0 }
}

// ---- small readers over the untyped aggregation tree -----------------------------------------

type Bucket = Record<string, unknown> & { key: unknown; doc_count: number }
const agg = (root: unknown, name: string): Record<string, unknown> =>
  ((root as Record<string, unknown> | undefined)?.[name] ?? {}) as Record<string, unknown>
const buckets = (root: unknown, name: string): Bucket[] => (agg(root, name).buckets as Bucket[] | undefined) ?? []
const count = (root: unknown, name: string): number => Number(agg(root, name).doc_count ?? 0)
const value = (root: unknown, name: string): number | null => {
  const v = agg(root, name).value
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
const pct = (root: unknown, name: string, p: string): number | null => {
  const v = (agg(root, name).values as Record<string, number | null> | undefined)?.[p]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
const firstKey = (root: unknown, name: string): string | null => {
  const b = buckets(root, name)[0]
  return b ? String(b.key) : null
}
const isoOf = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())
const topSource = (root: unknown, name: string): Record<string, unknown> | null => {
  const hits = (agg(root, name).hits as { hits?: Array<{ _source?: Record<string, unknown> }> } | undefined)?.hits
  return hits?.[0]?._source ?? null
}
/** `a.b.c` out of a stored document, whether written nested or dotted */
function pick(src: Record<string, unknown> | null | undefined, path: string): unknown {
  if (!src) return undefined
  if (path in src) return src[path]
  let cur: unknown = src
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

// ---- bucket width -----------------------------------------------------------------------------

const STEPS: Array<[string, number]> = [
  ['1m', 60_000],
  ['5m', 300_000],
  ['15m', 900_000],
  ['30m', 1_800_000],
  ['1h', 3_600_000],
  ['3h', 10_800_000],
  ['6h', 21_600_000],
  ['12h', 43_200_000],
  ['1d', 86_400_000],
]

/** The narrowest step that keeps a range at ≤ ~60 buckets. */
export function rumInterval(fromMs: number, toMs: number): { label: string; ms: number } {
  const span = Math.max(1, toMs - fromMs)
  for (const [label, ms] of STEPS) if (span / ms <= 60) return { label, ms }
  return { label: '1d', ms: 86_400_000 }
}

// ---- overview ---------------------------------------------------------------------------------

export const RUM_VITALS = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'] as const

export interface RumOverview extends RumReadStatus {
  interval: string
  totals: {
    events: number
    sessions: number
    pageViews: number
    errors: number
    sessionsWithError: number
    users: number
  }
  /** sessions that saw an error ÷ sessions; null with no sessions (never 0%) */
  errorRate: number | null
  vitals: Array<{ name: string; p75: number | null; samples: number; good: number; needsImprovement: number; poor: number }>
  series: Array<{ t: string; pageViews: number; sessions: number; errors: number }>
  /** each version seen in the window and when it first appeared in it — the R2 change markers */
  versions: Array<{ version: string; firstSeen: string; sessions: number }>
  environments: string[]
}

export async function rumOverview(s: RumReadScope): Promise<RumOverview> {
  const interval = rumInterval(s.fromMs, s.toMs)
  const sessions = { cardinality: { field: 'session.id', precision_threshold: CARDINALITY_PRECISION } }
  const res = await search({
    size: 0,
    query: { bool: { filter: scopeFilter(s) } },
    aggregations: {
      sessions,
      users: { cardinality: { field: 'user.id', precision_threshold: CARDINALITY_PRECISION } },
      views: { filter: type('page_view') },
      errs: { filter: type('error'), aggregations: { sessions } },
      vitals: {
        filter: type('vital'),
        aggregations: {
          names: {
            terms: { field: 'vital.name', size: 10 },
            aggregations: {
              p75: { percentiles: { field: 'vital.value', percents: [75] } },
              rating: { terms: { field: 'vital.rating', size: 3 } },
            },
          },
        },
      },
      series: {
        date_histogram: {
          field: '@timestamp',
          fixed_interval: interval.label,
          min_doc_count: 0,
          extended_bounds: { min: s.fromMs, max: s.toMs },
        },
        aggregations: { views: { filter: type('page_view') }, errs: { filter: type('error') }, sessions },
      },
      versions: {
        terms: { field: 'app.version', size: 20, order: { first: 'asc' } },
        aggregations: { first: { min: { field: '@timestamp' } }, sessions },
      },
      envs: { terms: { field: 'app.env', size: 20 } },
    },
  })
  const a = res.aggregations
  const sessionCount = value(a, 'sessions') ?? 0
  const withError = value(agg(a, 'errs'), 'sessions') ?? 0
  const vitalBuckets = buckets(agg(a, 'vitals'), 'names')
  const vitals = RUM_VITALS.map((name) => {
    const b = vitalBuckets.find((x) => x.key === name)
    const rating = (r: string) => buckets(b, 'rating').find((x) => x.key === r)?.doc_count ?? 0
    return {
      name,
      p75: b ? pct(b, 'p75', '75.0') : null,
      samples: b?.doc_count ?? 0,
      good: rating('good'),
      needsImprovement: rating('needs-improvement'),
      poor: rating('poor'),
    }
  })
  return {
    ...status(res),
    interval: interval.label,
    totals: {
      events: typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0),
      sessions: sessionCount,
      pageViews: count(a, 'views'),
      errors: count(a, 'errs'),
      sessionsWithError: withError,
      users: value(a, 'users') ?? 0,
    },
    errorRate: sessionCount > 0 ? Math.min(1, withError / sessionCount) : null,
    vitals,
    series: buckets(a, 'series').map((b) => ({
      t: new Date(Number(b.key)).toISOString(),
      pageViews: count(b, 'views'),
      errors: count(b, 'errs'),
      sessions: value(b, 'sessions') ?? 0,
    })),
    versions: buckets(a, 'versions')
      .map((b) => ({ version: String(b.key), firstSeen: isoOf(value(b, 'first')) ?? '', sessions: value(b, 'sessions') ?? 0 }))
      .filter((v) => v.firstSeen),
    environments: buckets(a, 'envs').map((b) => String(b.key)),
  }
}

// ---- every application at once ----------------------------------------------------------------

/**
 * One row per application for the workspace-wide Real users page: how many sessions, how
 * many of them saw an error, and the three Core Web Vitals at p75. The caller passes the
 * application ids it may see (TM3 visibility is decided in SQL, never here), and the
 * aggregation is filtered to exactly those ids, so a hidden app's numbers never leave ES.
 */
export interface RumAppSummary {
  appId: string
  sessions: number
  pageViews: number
  errors: number
  sessionsWithError: number
  /** sessionsWithError ÷ sessions; null with no sessions (never 0%) */
  errorRate: number | null
  vitals: Array<{ name: 'LCP' | 'INP' | 'CLS'; p75: number | null; samples: number }>
  lastSeen: string | null
}

export const RUM_WORKSPACE_APPS_MAX = 500

export async function rumWorkspaceApps(input: {
  workspaceId: string
  appIds: string[]
  fromMs: number
  toMs: number
  env?: string
}): Promise<RumReadStatus & { items: RumAppSummary[] }> {
  const appIds = input.appIds.slice(0, RUM_WORKSPACE_APPS_MAX)
  if (appIds.length === 0) return { timedOut: false, partial: false, items: [] }
  const filter: Q[] = [
    { term: { workspaceId: input.workspaceId } },
    { terms: { 'app.id': appIds } },
    { range: { '@timestamp': { gte: new Date(input.fromMs).toISOString(), lte: new Date(input.toMs).toISOString() } } },
  ]
  if (input.env) filter.push({ term: { 'app.env': input.env } })
  const sessions = { cardinality: { field: 'session.id', precision_threshold: CARDINALITY_PRECISION } }
  const res = await search({
    size: 0,
    track_total_hits: false,
    query: { bool: { filter } },
    aggregations: {
      apps: {
        terms: { field: 'app.id', size: appIds.length },
        aggregations: {
          sessions,
          last: { max: { field: '@timestamp' } },
          views: { filter: type('page_view') },
          errs: { filter: type('error'), aggregations: { sessions } },
          vitals: {
            filter: { bool: { filter: [type('vital'), { terms: { 'vital.name': ['LCP', 'INP', 'CLS'] } }] } },
            aggregations: {
              names: {
                terms: { field: 'vital.name', size: 3 },
                aggregations: { p75: { percentiles: { field: 'vital.value', percents: [75] } } },
              },
            },
          },
        },
      },
    },
  })
  const items = buckets(res.aggregations, 'apps').map((b): RumAppSummary => {
    const sessionCount = value(b, 'sessions') ?? 0
    const withError = value(agg(b, 'errs'), 'sessions') ?? 0
    const vb = buckets(agg(b, 'vitals'), 'names')
    return {
      appId: String(b.key),
      sessions: sessionCount,
      pageViews: count(b, 'views'),
      errors: count(b, 'errs'),
      sessionsWithError: withError,
      errorRate: sessionCount > 0 ? Math.min(1, withError / sessionCount) : null,
      vitals: (['LCP', 'INP', 'CLS'] as const).map((name) => {
        const v = vb.find((x) => x.key === name)
        return { name, p75: v ? pct(v, 'p75', '75.0') : null, samples: v?.doc_count ?? 0 }
      }),
      lastSeen: isoOf(value(b, 'last')),
    }
  })
  return { ...status(res), items }
}

// ---- pages ------------------------------------------------------------------------------------

export interface RumPageRow {
  path: string
  views: number
  sessions: number
  /** median time on the page, from `view_end` */
  medianDurationMs: number | null
  errors: number
  lcpP75: number | null
  inpP75: number | null
  clsP75: number | null
}

export async function rumPages(s: RumReadScope, limit: number): Promise<RumReadStatus & { items: RumPageRow[] }> {
  const vital = (name: string) => ({
    filter: { bool: { filter: [type('vital'), { term: { 'vital.name': name } }] } },
    aggregations: { p75: { percentiles: { field: 'vital.value', percents: [75] } } },
  })
  const res = await search({
    size: 0,
    track_total_hits: false,
    query: { bool: { filter: [...scopeFilter(s), type('page_view', 'view_end', 'error', 'vital'), { exists: { field: 'page.path' } }] } },
    aggregations: {
      pages: {
        // ordered by all activity on the path; re-sorted by views below. Ordering a terms agg
        // by a filter sub-aggregation's count is not worth the version-specific path syntax.
        terms: { field: 'page.path', size: Math.min(limit * 2, 500) },
        aggregations: {
          views: { filter: type('page_view') },
          sessions: { cardinality: { field: 'session.id', precision_threshold: CARDINALITY_PRECISION } },
          dur: { filter: type('view_end'), aggregations: { p50: { percentiles: { field: 'view.duration_ms', percents: [50] } } } },
          errs: { filter: type('error') },
          lcp: vital('LCP'),
          inp: vital('INP'),
          cls: vital('CLS'),
        },
      },
    },
  })
  const items = buckets(res.aggregations, 'pages')
    .map((b) => ({
      path: String(b.key),
      views: count(b, 'views'),
      sessions: value(b, 'sessions') ?? 0,
      medianDurationMs: count(b, 'dur') ? pct(agg(b, 'dur'), 'p50', '50.0') : null,
      errors: count(b, 'errs'),
      lcpP75: count(b, 'lcp') ? pct(agg(b, 'lcp'), 'p75', '75.0') : null,
      inpP75: count(b, 'inp') ? pct(agg(b, 'inp'), 'p75', '75.0') : null,
      clsP75: count(b, 'cls') ? pct(agg(b, 'cls'), 'p75', '75.0') : null,
    }))
    .sort((x, y) => y.views - x.views || y.errors - x.errors)
    .slice(0, limit)
  return { ...status(res), items }
}

// ---- errors -----------------------------------------------------------------------------------

export interface RumErrorGroup {
  group: string
  type: string | null
  count: number
  sessions: number
  firstSeen: string | null
  lastSeen: string | null
  versions: string[]
  pages: string[]
  sample: {
    message: string | null
    stack: string | null
    source: string | null
    path: string | null
    sessionId: string | null
    at: string | null
    browser: string | null
  } | null
}

export async function rumErrors(
  s: RumReadScope,
  limit: number,
): Promise<RumReadStatus & { total: number; items: RumErrorGroup[] }> {
  const res = await search({
    size: 0,
    query: { bool: { filter: [...scopeFilter(s), type('error')] } },
    aggregations: {
      groups: {
        terms: { field: 'error.group', size: limit },
        aggregations: {
          sessions: { cardinality: { field: 'session.id', precision_threshold: CARDINALITY_PRECISION } },
          first: { min: { field: '@timestamp' } },
          last: { max: { field: '@timestamp' } },
          type: { terms: { field: 'error.type', size: 1 } },
          versions: { terms: { field: 'app.version', size: 5 } },
          pages: { terms: { field: 'page.path', size: 5 } },
          sample: {
            top_hits: {
              size: 1,
              sort: [{ '@timestamp': { order: 'desc' } }],
              _source: { includes: ['error', 'page.path', 'session.id', '@timestamp', 'browser.name'] },
            },
          },
        },
      },
    },
  })
  const total = typeof res.hits.total === 'number' ? res.hits.total : (res.hits.total?.value ?? 0)
  const items = buckets(res.aggregations, 'groups').map((b): RumErrorGroup => {
    const src = topSource(b, 'sample')
    return {
      group: String(b.key),
      type: firstKey(b, 'type'),
      count: b.doc_count,
      sessions: value(b, 'sessions') ?? 0,
      firstSeen: isoOf(value(b, 'first')),
      lastSeen: isoOf(value(b, 'last')),
      versions: buckets(b, 'versions').map((x) => String(x.key)),
      pages: buckets(b, 'pages').map((x) => String(x.key)),
      sample: src
        ? {
            message: str(pick(src, 'error.message')),
            stack: str(pick(src, 'error.stack')),
            source: str(pick(src, 'error.source')),
            path: str(pick(src, 'page.path')),
            sessionId: str(pick(src, 'session.id')),
            at: str(pick(src, '@timestamp')),
            browser: str(pick(src, 'browser.name')),
          }
        : null,
    }
  })
  return { ...status(res), total, items }
}

// ---- sessions ---------------------------------------------------------------------------------

export interface RumSessionCriteria {
  hasError?: boolean
  /** a poor LCP (≥ 4 s, the web-vitals "poor" line) somewhere in the session */
  slowLcp?: boolean
  userId?: string
  path?: string
  /** R4 — sessions with at least one uploaded replay segment */
  hasReplay?: boolean
}

export const RUM_POOR_LCP_MS = 4_000

export interface RumSessionRow {
  id: string
  start: string | null
  end: string | null
  durationMs: number | null
  views: number
  errors: number
  actions: number
  userId: string | null
  version: string | null
  env: string | null
  device: string | null
  browser: string | null
  os: string | null
  country: string | null
  entryPath: string | null
  lcpMaxMs: number | null
  /** R4 — replay segments uploaded for this session in the window */
  replaySegments: number
}

/**
 * Two steps, so a criterion selects SESSIONS rather than events: step one finds the newest
 * sessions with at least one matching event; step two describes each of them from all of
 * its events in the window. Filtering in one query would describe a "has an error" session
 * by its errors alone (zero page views), and a bucket_selector after a size-limited terms
 * would return fewer sessions than asked for while more existed.
 */
export async function rumSessions(
  s: RumReadScope,
  criteria: RumSessionCriteria,
  limit: number,
): Promise<RumReadStatus & { items: RumSessionRow[] }> {
  const match: Q[] = []
  if (criteria.hasError) match.push(type('error'))
  if (criteria.slowLcp) {
    match.push(type('vital'), { term: { 'vital.name': 'LCP' } }, { range: { 'vital.value': { gte: RUM_POOR_LCP_MS } } })
  }
  if (criteria.userId) match.push({ term: { 'user.id': criteria.userId } })
  if (criteria.path) match.push({ term: { 'page.path': criteria.path } })
  if (criteria.hasReplay) match.push(type('replay_segment'))

  const pickRes = await search({
    size: 0,
    track_total_hits: false,
    query: { bool: { filter: [...scopeFilter(s), ...match] } },
    aggregations: {
      ids: {
        terms: { field: 'session.id', size: limit, order: { last: 'desc' } },
        aggregations: { last: { max: { field: '@timestamp' } } },
      },
    },
  })
  const ids = buckets(pickRes.aggregations, 'ids').map((b) => String(b.key))
  if (!ids.length) return { ...status(pickRes), items: [] }

  const res = await search({
    size: 0,
    track_total_hits: false,
    query: { bool: { filter: [...scopeFilter(s), { terms: { 'session.id': ids } }] } },
    aggregations: {
      sessions: {
        terms: { field: 'session.id', size: ids.length },
        aggregations: {
          start: { min: { field: '@timestamp' } },
          end: { max: { field: '@timestamp' } },
          views: { filter: type('page_view') },
          errs: { filter: type('error') },
          actions: { filter: type('action') },
          replay: { filter: type('replay_segment') },
          user: { terms: { field: 'user.id', size: 1 } },
          version: { terms: { field: 'app.version', size: 1 } },
          env: { terms: { field: 'app.env', size: 1 } },
          lcp: {
            filter: { bool: { filter: [type('vital'), { term: { 'vital.name': 'LCP' } }] } },
            aggregations: { max: { max: { field: 'vital.value' } } },
          },
          meta: {
            top_hits: {
              size: 1,
              sort: [{ '@timestamp': { order: 'asc' } }],
              _source: { includes: ['device.type', 'browser.name', 'os.name', 'geo.country'] },
            },
          },
          entry: {
            filter: type('page_view'),
            aggregations: {
              first: {
                top_hits: { size: 1, sort: [{ '@timestamp': { order: 'asc' } }], _source: { includes: ['page.path'] } },
              },
            },
          },
        },
      },
    },
  })
  const byId = new Map(buckets(res.aggregations, 'sessions').map((b) => [String(b.key), b]))
  const items: RumSessionRow[] = []
  // keep step one's order (newest activity first)
  for (const id of ids) {
    const b = byId.get(id)
    if (!b) continue
    const start = value(b, 'start')
    const end = value(b, 'end')
    const meta = topSource(b, 'meta')
    items.push({
      id,
      start: isoOf(start),
      end: isoOf(end),
      durationMs: start !== null && end !== null ? end - start : null,
      views: count(b, 'views'),
      errors: count(b, 'errs'),
      actions: count(b, 'actions'),
      userId: firstKey(b, 'user'),
      version: firstKey(b, 'version'),
      env: firstKey(b, 'env'),
      device: str(pick(meta, 'device.type')),
      browser: str(pick(meta, 'browser.name')),
      os: str(pick(meta, 'os.name')),
      country: str(pick(meta, 'geo.country')),
      entryPath: str(pick(topSource(agg(b, 'entry'), 'first'), 'page.path')),
      lcpMaxMs: count(b, 'lcp') ? value(agg(b, 'lcp'), 'max') : null,
      replaySegments: count(b, 'replay'),
    })
  }
  const st = status(res)
  const pst = status(pickRes)
  return { timedOut: st.timedOut || pst.timedOut, partial: st.partial || pst.partial, items }
}

// ---- one session ------------------------------------------------------------------------------

export interface RumTimelineEvent {
  id: string
  at: string
  type: string
  name?: string
  clockSkewed?: boolean
  page?: { path?: string; route?: string; query?: string; referrer?: string }
  view?: { duration_ms: number }
  action?: { target: string }
  error?: { message: string; group?: string; type?: string; stack?: string; source?: string }
  vital?: { name: string; value: number; rating?: string }
  resource?: { url: string; method?: string; status?: number; duration_ms: number; kind?: string }
  traceId?: string
  spanId?: string
  userId?: string
  props?: Record<string, unknown>
}

export interface RumSessionDetail extends RumReadStatus {
  id: string
  /** more events than `limit` — the timeline shows the first ones */
  truncated: boolean
  context: {
    version: string | null
    env: string | null
    device: string | null
    browser: string | null
    browserVersion: string | null
    os: string | null
    country: string | null
  }
  events: RumTimelineEvent[]
  /** R4 — segments of a recording exist for this session (the player asks for them separately) */
  replay: { segments: number; bytes: number }
}

const obj = <T>(v: unknown): T | undefined => (v && typeof v === 'object' ? (v as T) : undefined)

export async function rumSession(s: RumReadScope, sessionId: string, limit: number): Promise<RumSessionDetail | null> {
  const res = await search({
    size: limit + 1,
    track_total_hits: false,
    query: { bool: { filter: [...scopeFilter(s), { term: { 'session.id': sessionId } }] } },
    // replay segments are bookkeeping, not something the user did: counted, never on the timeline
    post_filter: { bool: { must_not: [type('replay_segment')] } },
    aggregations: { replay: { filter: type('replay_segment'), aggregations: { bytes: { sum: { field: 'replay.bytes' } } } } },
    sort: [{ '@timestamp': { order: 'asc' } }, { received_at: { order: 'asc', unmapped_type: 'date' } }],
    _source: { excludes: ['workspaceId'] },
  })
  const hits = res.hits.hits
  const replay = { segments: count(res.aggregations, 'replay'), bytes: value(agg(res.aggregations, 'replay'), 'bytes') ?? 0 }
  if (!hits.length && !replay.segments) return null
  const docs = hits.slice(0, limit).map((h) => h._source ?? {})
  const first = docs[0] ?? {}
  const events = docs.map((d): RumTimelineEvent => {
    const e: RumTimelineEvent = {
      id: String(pick(d, 'event.id') ?? ''),
      at: String(pick(d, '@timestamp') ?? ''),
      type: String(pick(d, 'event.type') ?? ''),
    }
    const name = str(pick(d, 'event.name'))
    if (name) e.name = name
    if (pick(d, 'clock_skewed') === true) e.clockSkewed = true
    const page = obj<RumTimelineEvent['page']>(pick(d, 'page'))
    if (page) e.page = page
    const view = obj<RumTimelineEvent['view']>(pick(d, 'view'))
    if (view) e.view = view
    const action = obj<RumTimelineEvent['action']>(pick(d, 'action'))
    if (action) e.action = action
    const error = obj<RumTimelineEvent['error']>(pick(d, 'error'))
    if (error) e.error = error
    const vital = obj<RumTimelineEvent['vital']>(pick(d, 'vital'))
    if (vital) e.vital = vital
    const resource = obj<RumTimelineEvent['resource']>(pick(d, 'resource'))
    if (resource) e.resource = resource
    const traceId = str(pick(d, 'trace.id'))
    if (traceId) e.traceId = traceId
    const spanId = str(pick(d, 'span.id'))
    if (spanId) e.spanId = spanId
    const userId = str(pick(d, 'user.id'))
    if (userId) e.userId = userId
    const props = obj<Record<string, unknown>>(pick(d, 'props'))
    if (props) e.props = props
    return e
  })
  return {
    ...status(res),
    id: sessionId,
    truncated: hits.length > limit,
    context: {
      version: str(pick(first, 'app.version')),
      env: str(pick(first, 'app.env')),
      device: str(pick(first, 'device.type')),
      browser: str(pick(first, 'browser.name')),
      browserVersion: str(pick(first, 'browser.version')),
      os: str(pick(first, 'os.name')),
      country: str(pick(first, 'geo.country')),
    },
    events,
    replay,
  }
}

// ---- R3: slow page loads ----------------------------------------------------------------------

/** the web-vitals "needs improvement" lines — anything at or past them is a slow load */
export const RUM_SLOW_LOAD_MS = { LCP: 2_500, TTFB: 800 } as const

export interface RumSlowLoad {
  at: string
  sessionId: string
  path: string | null
  vital: 'LCP' | 'TTFB'
  valueMs: number
  rating: string | null
  version: string | null
  /** the backend trace of the HTML response, when the server sent `Server-Timing: traceparent` */
  traceId: string | null
}

/**
 * docs/ANALYTICS.md R3 — the slowest page loads in the window, each with the backend trace
 * that served it (when there is one), so a slow load is one click from its trace. Reads
 * LCP and TTFB vitals at or past the "needs improvement" line, slowest first. TTFB is the
 * server's share of the wait; LCP is what the user saw.
 */
export async function rumSlowLoads(
  s: RumReadScope,
  limit: number,
): Promise<RumReadStatus & { items: RumSlowLoad[]; withTrace: number }> {
  const res = await search({
    size: limit,
    track_total_hits: false,
    query: {
      bool: {
        filter: [...scopeFilter(s), type('vital')],
        should: (Object.keys(RUM_SLOW_LOAD_MS) as Array<keyof typeof RUM_SLOW_LOAD_MS>).map((name) => ({
          bool: { filter: [{ term: { 'vital.name': name } }, { range: { 'vital.value': { gte: RUM_SLOW_LOAD_MS[name] } } }] },
        })),
        minimum_should_match: 1,
      },
    },
    sort: [{ 'vital.value': { order: 'desc' } }, { '@timestamp': { order: 'desc' } }],
    _source: { includes: ['@timestamp', 'session.id', 'page.path', 'vital', 'app.version', 'trace.id'] },
    aggregations: { traced: { filter: { exists: { field: 'trace.id' } } } },
  })
  const items = res.hits.hits.map((h): RumSlowLoad => {
    const d = h._source ?? {}
    const name = str(pick(d, 'vital.name'))
    return {
      at: String(pick(d, '@timestamp') ?? ''),
      sessionId: String(pick(d, 'session.id') ?? ''),
      path: str(pick(d, 'page.path')),
      vital: name === 'TTFB' ? 'TTFB' : 'LCP',
      valueMs: Number(pick(d, 'vital.value') ?? 0),
      rating: str(pick(d, 'vital.rating')),
      version: str(pick(d, 'app.version')),
      traceId: str(pick(d, 'trace.id')),
    }
  })
  return { ...status(res), items, withTrace: count(res.aggregations, 'traced') }
}

// ---- R3: which application a session belongs to -----------------------------------------------

export interface RumSessionLocation {
  appId: string
  firstSeen: string
  lastSeen: string
  version: string | null
}

/**
 * The application a session id was recorded under, inside one workspace, looking back from
 * `toMs` to `fromMs`. Used when a support report names a session: the report's own
 * application id is a claim, the session's events are what happened. null = not seen.
 */
export async function rumLocateSession(
  workspaceId: string,
  sessionId: string,
  fromMs: number,
  toMs: number,
): Promise<RumSessionLocation | null> {
  const res = await search({
    size: 0,
    track_total_hits: false,
    query: {
      bool: {
        filter: [
          { term: { workspaceId } },
          { term: { 'session.id': sessionId } },
          { range: { '@timestamp': { gte: new Date(fromMs).toISOString(), lte: new Date(toMs).toISOString() } } },
        ],
      },
    },
    aggregations: {
      apps: {
        terms: { field: 'app.id', size: 1 },
        aggregations: {
          first: { min: { field: '@timestamp' } },
          last: { max: { field: '@timestamp' } },
          version: { terms: { field: 'app.version', size: 1 } },
        },
      },
    },
  })
  const b = buckets(res.aggregations, 'apps')[0]
  if (!b) return null
  return {
    appId: String(b.key),
    firstSeen: isoOf(value(b, 'first')) ?? '',
    lastSeen: isoOf(value(b, 'last')) ?? '',
    version: firstKey(b, 'version'),
  }
}

// ---- R4: session replay segments ---------------------------------------------------------------

export interface RumReplaySegment {
  appId: string
  sessionId: string
  seq: number
  bytes: number
  enc: 'gzip' | 'none'
  day: string
  at: string
  final: boolean
  stopped: string | null
}

const segmentOf = (d: Record<string, unknown>): RumReplaySegment | null => {
  const seq = Number(pick(d, 'replay.seq'))
  const day = str(pick(d, 'replay.day'))
  const appId = str(pick(d, 'app.id'))
  const sessionId = str(pick(d, 'session.id'))
  if (!Number.isInteger(seq) || !day || !appId || !sessionId) return null
  return {
    appId,
    sessionId,
    seq,
    bytes: Number(pick(d, 'replay.bytes') ?? 0),
    enc: pick(d, 'replay.enc') === 'none' ? 'none' : 'gzip',
    day,
    at: String(pick(d, '@timestamp') ?? ''),
    final: pick(d, 'replay.final') === true,
    stopped: str(pick(d, 'replay.stopped')),
  }
}

/**
 * The `replay_segment` events of some sessions in one workspace (optionally one app), seq
 * order. These are what a player lists and what erasure deletes — the object key is derived
 * from them, never taken from a caller. Bounded by `sinceMs` (the replay retention).
 */
export async function rumReplaySegments(input: {
  workspaceId: string
  appId?: string
  sessionIds: string[]
  sinceMs: number
  limit?: number
}): Promise<RumReplaySegment[]> {
  if (!input.sessionIds.length) return []
  const filter: Q[] = [
    { term: { workspaceId: input.workspaceId } },
    type('replay_segment'),
    { terms: { 'session.id': input.sessionIds } },
    { range: { '@timestamp': { gte: new Date(input.sinceMs).toISOString() } } },
  ]
  if (input.appId) filter.push({ term: { 'app.id': input.appId } })
  const res = await search({
    size: input.limit ?? 5_000,
    track_total_hits: false,
    query: { bool: { filter } },
    sort: [{ 'replay.seq': { order: 'asc', unmapped_type: 'integer' } }],
    _source: { includes: ['@timestamp', 'app.id', 'session.id', 'replay'] },
  })
  return res.hits.hits.map((h) => segmentOf(h._source ?? {})).filter((x): x is RumReplaySegment => !!x)
}

/** Session ids a user id was seen in — what erasing a user's recordings needs. */
export async function rumSessionIdsForUser(input: {
  workspaceId: string
  appId?: string
  userId: string
  sinceMs: number
}): Promise<string[]> {
  const filter: Q[] = [
    { term: { workspaceId: input.workspaceId } },
    { term: { 'user.id': input.userId } },
    { range: { '@timestamp': { gte: new Date(input.sinceMs).toISOString() } } },
  ]
  if (input.appId) filter.push({ term: { 'app.id': input.appId } })
  const res = await search({
    size: 0,
    track_total_hits: false,
    query: { bool: { filter } },
    aggregations: { ids: { terms: { field: 'session.id', size: 10_000 } } },
  })
  return buckets(res.aggregations, 'ids').map((b) => String(b.key))
}
