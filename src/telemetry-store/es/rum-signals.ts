import type { estypes } from '@elastic/elasticsearch'
import { esClient } from './client.js'
import { esTimeout, esTransport } from './guard.js'
import { RUM_READ_INDEX } from './rum.js'
import type { RumReadScope, RumReadStatus } from './rum-read.js'

/**
 * docs/ANALYTICS.md R5 — the small, fixed reads that other modules ask of real-user
 * monitoring: one scalar for an alert rule, a canary-vs-stable split for a canary step, and
 * the traffic breakdowns the retired Postgres counter used to answer.
 *
 * Same rules as `rum-read.ts`: scoped by workspace AND application AND a bounded range the
 * caller resolved; `timedOut` / `partial` ride on every answer, because a partial count that
 * looks complete is a wrong number an alert would act on.
 */

type Q = estypes.QueryDslQueryContainer

const CARDINALITY_PRECISION = 3_000
const sessionsAgg = { cardinality: { field: 'session.id', precision_threshold: CARDINALITY_PRECISION } }
const type = (t: string): Q => ({ term: { 'event.type': t } })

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

async function search(body: Omit<estypes.SearchRequest, 'index'>): Promise<estypes.SearchResponse<unknown>> {
  return esClient.search(
    { index: RUM_READ_INDEX, ignore_unavailable: true, allow_no_indices: true, timeout: esTimeout(), track_total_hits: false, ...body },
    esTransport(),
  )
}

function status(res: estypes.SearchResponse<unknown>): RumReadStatus {
  const timedOut = res.timed_out ?? false
  return { timedOut, partial: timedOut || (res._shards?.failed ?? 0) > 0 }
}

type Node = Record<string, unknown> | undefined
const child = (root: Node, name: string): Node => (root?.[name] as Node) ?? undefined
const docCount = (root: Node, name: string): number => Number(child(root, name)?.doc_count ?? 0)
const num = (root: Node, name: string): number | null => {
  const v = child(root, name)?.value
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
const p75 = (root: Node, name: string): number | null => {
  const v = (child(root, name)?.values as Record<string, number | null> | undefined)?.['75.0']
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
type Bucket = Record<string, unknown> & { key: unknown; doc_count: number }
const bucketsOf = (root: Node, name: string): Bucket[] => (child(root, name)?.buckets as Bucket[] | undefined) ?? []

// ---- one population's health ----------------------------------------------------------------

export type RumVitalName = 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB'

/** The aggregation one population (a window, a version set) is described by. */
const healthAggs = (vitals: readonly RumVitalName[]) => ({
  sessions: sessionsAgg,
  views: { filter: type('page_view') },
  errs: { filter: type('error'), aggregations: { sessions: sessionsAgg } },
  ...Object.fromEntries(
    vitals.map((v) => [
      `v_${v}`,
      {
        filter: { bool: { filter: [type('vital'), { term: { 'vital.name': v } }] } },
        aggregations: { p75: { percentiles: { field: 'vital.value', percents: [75] } } },
      },
    ]),
  ),
})

export interface RumHealth {
  sessions: number
  sessionsWithError: number
  pageViews: number
  errors: number
  /** p75 and sample count per vital asked for; p75 null with no samples (never 0) */
  vitals: Partial<Record<RumVitalName, { p75: number | null; samples: number }>>
}

function readHealth(root: Node, vitals: readonly RumVitalName[]): RumHealth {
  return {
    sessions: num(root, 'sessions') ?? 0,
    sessionsWithError: num(child(root, 'errs'), 'sessions') ?? 0,
    pageViews: docCount(root, 'views'),
    errors: docCount(root, 'errs'),
    vitals: Object.fromEntries(
      vitals.map((v) => {
        const node = child(root, `v_${v}`)
        const samples = Number(node?.doc_count ?? 0)
        return [v, { p75: samples ? p75(node, 'p75') : null, samples }]
      }),
    ),
  }
}

/** Sessions, errors, page views and the named vitals' p75 for one window. */
export async function rumHealth(s: RumReadScope, vitals: readonly RumVitalName[] = []): Promise<RumReadStatus & RumHealth> {
  const res = await search({ size: 0, query: { bool: { filter: scopeFilter(s) } }, aggregations: healthAggs(vitals) as never })
  return { ...status(res), ...readHealth(res.aggregations as Node, vitals) }
}

// ---- versions -------------------------------------------------------------------------------

/** Every `app.version` real users ran in the window, most sessions first (≤ 50). */
export async function rumVersionsIn(s: RumReadScope): Promise<Array<{ version: string; sessions: number }>> {
  const res = await search({
    size: 0,
    query: { bool: { filter: scopeFilter(s) } },
    aggregations: { versions: { terms: { field: 'app.version', size: 50 }, aggregations: { sessions: sessionsAgg } } },
  })
  return bucketsOf(res.aggregations as Node, 'versions').map((b) => ({ version: String(b.key), sessions: num(b, 'sessions') ?? 0 }))
}

/**
 * One window split in two: sessions that ran one of `versions` (the canary) against every
 * other version live at the same time (stable). Concurrent populations, so a traffic dip or a
 * slow CDN hour hits both sides alike — a fairer baseline than the window before the deploy.
 * Events with no `app.version` are on neither side: they say nothing about either release.
 */
export async function rumVersionSplit(
  s: RumReadScope,
  versions: string[],
  vitals: readonly RumVitalName[],
): Promise<RumReadStatus & { canary: RumHealth; stable: RumHealth }> {
  const aggs = healthAggs(vitals)
  const res = await search({
    size: 0,
    query: { bool: { filter: [...scopeFilter(s), { exists: { field: 'app.version' } }] } },
    aggregations: {
      canary: { filter: { terms: { 'app.version': versions } }, aggregations: aggs },
      stable: { filter: { bool: { must_not: [{ terms: { 'app.version': versions } }] } }, aggregations: aggs },
    } as never,
  })
  const a = res.aggregations as Node
  return { ...status(res), canary: readHealth(child(a, 'canary'), vitals), stable: readHealth(child(a, 'stable'), vitals) }
}

// ---- traffic (the retired Postgres counter's questions) -------------------------------------

/** Sessions with exactly one page view count as a bounce; past this many sessions it is not computed. */
export const RUM_BOUNCE_SESSION_CAP = 10_000

export interface RumTraffic extends RumReadStatus {
  sessions: number
  pageViews: number
  /** share of sessions (0–1) with a single page view; null with no sessions or past the cap */
  bounce: number | null
  series: Array<{ day: string; sessions: number; pageViews: number }>
  pages: Array<{ path: string; pageViews: number; sessions: number }>
  referrers: Array<{ host: string; sessions: number }>
  devices: Array<{ type: string; sessions: number }>
  countries: Array<{ country: string; sessions: number }>
}

export async function rumTraffic(s: RumReadScope): Promise<RumTraffic> {
  const views = type('page_view')
  const res = await search({
    size: 0,
    query: { bool: { filter: [...scopeFilter(s), views] } },
    aggregations: {
      sessions: sessionsAgg,
      perSession: { terms: { field: 'session.id', size: RUM_BOUNCE_SESSION_CAP, min_doc_count: 1 } },
      days: {
        date_histogram: {
          field: '@timestamp',
          calendar_interval: '1d',
          min_doc_count: 0,
          extended_bounds: { min: s.fromMs, max: s.toMs },
        },
        aggregations: { sessions: sessionsAgg },
      },
      pages: { terms: { field: 'page.path', size: 20 }, aggregations: { sessions: sessionsAgg } },
      referrers: { terms: { field: 'page.referrer', size: 20 }, aggregations: { sessions: sessionsAgg } },
      devices: { terms: { field: 'device.type', size: 6 }, aggregations: { sessions: sessionsAgg } },
      countries: { terms: { field: 'geo.country', size: 20 }, aggregations: { sessions: sessionsAgg } },
    },
  })
  const a = res.aggregations as Node
  const sessions = num(a, 'sessions') ?? 0
  const perSession = child(a, 'perSession') as { buckets?: Bucket[]; sum_other_doc_count?: number } | undefined
  const complete = (perSession?.sum_other_doc_count ?? 0) === 0
  const listed = perSession?.buckets ?? []
  const bounce = complete && listed.length > 0 ? listed.filter((b) => b.doc_count === 1).length / listed.length : null
  const totalViews = bucketsOf(a, 'days').reduce((n, b) => n + b.doc_count, 0)
  return {
    ...status(res),
    sessions,
    pageViews: totalViews,
    bounce,
    series: bucketsOf(a, 'days').map((b) => ({
      day: new Date(Number(b.key)).toISOString().slice(0, 10),
      sessions: num(b, 'sessions') ?? 0,
      pageViews: b.doc_count,
    })),
    pages: bucketsOf(a, 'pages').map((b) => ({ path: String(b.key), pageViews: b.doc_count, sessions: num(b, 'sessions') ?? 0 })),
    referrers: bucketsOf(a, 'referrers').map((b) => ({ host: String(b.key), sessions: num(b, 'sessions') ?? 0 })),
    devices: bucketsOf(a, 'devices').map((b) => ({ type: String(b.key), sessions: num(b, 'sessions') ?? 0 })),
    countries: bucketsOf(a, 'countries').map((b) => ({ country: String(b.key), sessions: num(b, 'sessions') ?? 0 })),
  }
}
